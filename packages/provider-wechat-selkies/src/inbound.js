// wechat-selkies 入站轮询：导出 API 没有推送，只能定时拉 /chats 与 /messages。
// 水位用导出 DB 的 local_id（只当游标，不当 AMS messageId），去重用平台 server_id。
// 首次启动默认只建基线；initialLookbackMs > 0 时先回看窗口内的消息再建水位。
// 两轮之间新增超过一页时按 timestamp 向前翻页回补。
// 规格：docs/plans/2026-12-10-wechat-selkies-channel.md §6.4。

import { mapExportMessage } from './mapper.js';

// 最近 5 分钟内活跃的会话进入“热集合”：同秒新消息不会改变 last_timestamp，只靠变化检测会漏收。
const HOT_WINDOW_MS = 5 * 60 * 1000;
// 轮询内去重集合上限，避免长时间运行内存无界增长。
const MAX_SEEN_IDS = 5000;
const MAX_BACKOFF_MS = 60_000;

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

// 导出 API 的 local_id 实际字段名是 id；Task 4 的客户端会归一化成 local_id，两者都兼容。
function localIdOf(message) {
  return message?.local_id ?? message?.id ?? '';
}

function bigintOf(value) {
  const text = textOf(value);
  if (text === '') return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

// 比较 local_id；非法值按空处理，避免 Number 丢失 19 位精度。
function compareLocalIds(left, right) {
  const a = bigintOf(left);
  if (a === null) return 0;
  const b = bigintOf(right);
  const base = b === null ? 0n : b;
  return a > base ? 1 : a < base ? -1 : 0;
}

function maxLocalIdOf(messages) {
  let max = null;
  for (const message of messages) {
    const value = bigintOf(localIdOf(message));
    if (value !== null && (max === null || value > max)) max = value;
  }
  return max === null ? null : max.toString();
}

function minLocalIdOf(messages) {
  let min = null;
  for (const message of messages) {
    const value = bigintOf(localIdOf(message));
    if (value !== null && (min === null || value < min)) min = value;
  }
  return min === null ? null : min.toString();
}

function timestampSecondsOf(message) {
  const seconds = Number(message?.timestamp);
  if (Number.isFinite(seconds) && seconds > 0) return seconds;
  if (typeof message?.time === 'string') {
    const parsed = Date.parse(message.time);
    if (!Number.isNaN(parsed)) return parsed / 1000;
  }
  return null;
}

// 回看窗口内按时间升序，同一秒按 local_id 升序，保证回放顺序稳定。
function compareChronologically(left, right) {
  const a = timestampSecondsOf(left) ?? 0;
  const b = timestampSecondsOf(right) ?? 0;
  if (a !== b) return a - b;
  return compareLocalIds(localIdOf(left), localIdOf(right));
}

// 本页最早一条消息的时间，用于向前翻页。
function minTimestampOf(messages) {
  let min = null;
  for (const message of messages) {
    const seconds = timestampSecondsOf(message);
    if (seconds !== null && (min === null || seconds < min)) min = seconds;
  }
  return min;
}

function chatsOf(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.chats) ? result.chats : [];
}

function messagesOf(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.messages) ? result.messages : [];
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 创建入站轮询器。
 *
 * @param {object} options
 * @param {{chats: Function, messages: Function}} options.client 导出 API 客户端（注入，便于测试）
 * @param {(draft: object) => void} options.emit 草稿出口，通常交给 core 去重/入库
 * @param {AbortSignal} [options.signal] 中止信号
 * @param {number} [options.intervalMs] 轮询间隔
 * @param {number} [options.perChatLimit] 每个会话单页消息数
 * @param {number} [options.maxPages] 单轮最多翻页数
 * @param {boolean} [options.includeSelf] 是否把自发消息也作为 outbound 草稿发出
 * @param {number} [options.initialLookbackMs] 首次建基线时回看最近多少毫秒的消息，默认 0（只看新消息）
 * @param {object} [options.logger] 日志对象，只用 warn
 * @param {() => number} [options.now] 可注入时钟
 * @returns {{start: Function, stop: Function}}
 */
export function createInboundPoller({
  client,
  emit,
  signal,
  intervalMs = 5000,
  perChatLimit = 100,
  maxPages = 10,
  includeSelf = false,
  initialLookbackMs = 0,
  logger,
  now = Date.now,
} = {}) {
  if (!client || typeof client.chats !== 'function' || typeof client.messages !== 'function') {
    throw new TypeError('createInboundPoller 需要提供 chats()/messages() 客户端');
  }

  const cursors = new Map(); // chat_id -> 最大 local_id（字符串）
  const chatStates = new Map(); // chat_id -> { lastTimestamp, unread }
  const seen = new Set();
  const seenQueue = [];

  let stopped = false;
  let waiter = null;
  let running = null;

  function rememberSeen(nativeMessageId) {
    if (!nativeMessageId || seen.has(nativeMessageId)) return false;
    seen.add(nativeMessageId);
    seenQueue.push(nativeMessageId);
    while (seenQueue.length > MAX_SEEN_IDS) {
      seen.delete(seenQueue.shift());
    }
    return true;
  }

  function rememberChat(chatId, chat) {
    chatStates.set(chatId, {
      lastTimestamp: Number(chat?.last_timestamp) || 0,
      unread: Number(chat?.unread) || 0,
    });
  }

  // 统一映射、去重并 emit；返回 false 表示中途收到中止信号。
  // 回看与增量轮询共用，保证 server_id 去重也覆盖回看消息。
  function emitDrafts(chatId, chat, messages) {
    for (const message of messages) {
      if (stopped || signal?.aborted) return false;
      const result = mapExportMessage(chat, message, { includeSelf });
      if (!result.ok) {
        if (result.code === 'SELF_MESSAGE') continue;
        if (result.code === 'MISSING_MESSAGE_ID') {
          logger?.warn?.(
            `[wechat-selkies] 拒收无 server_id 的消息（chat=${chatId}, local_id=${textOf(localIdOf(message))}）`,
          );
        } else {
          logger?.warn?.(`[wechat-selkies] 映射失败（${result.code}，chat=${chatId}）`);
        }
        continue;
      }
      if (!rememberSeen(result.draft.nativeMessageId)) continue;
      try {
        emit?.(result.draft);
      } catch (error) {
        // emit 异常不能杀掉轮询；该消息已计入去重集合，避免下一轮重复灌入。
        logger?.warn?.(`[wechat-selkies] emit 失败（${result.draft.nativeMessageId}）：${errorMessage(error)}`);
      }
    }
    return true;
  }

  function waitForNext(ms) {
    return new Promise((resolve) => {
      if (stopped || signal?.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        if (waiter === done) waiter = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiter = done;
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  // 首次见到某个会话：默认只把水位推到当前最新、不回补历史；
  // initialLookbackMs > 0 时先把窗口内的消息按时间顺序回放，再推进水位。
  async function baselineChat(chatId, chat) {
    let page;
    try {
      page = await client.messages(chatId, { limit: perChatLimit });
    } catch (error) {
      // 不写水位，下一轮继续尝试建基线，避免把历史当新消息灌进收件箱。
      logger?.warn?.(`[wechat-selkies] 建立基线失败（${chatId}）：${errorMessage(error)}`);
      return;
    }
    const messages = messagesOf(page);

    if (initialLookbackMs > 0 && messages.length > 0) {
      const cutoffMs = now() - initialLookbackMs;
      const backlog = messages
        .filter((message) => {
          const seconds = timestampSecondsOf(message);
          // 时间未知的消息无法判断是否在窗口内，按历史处理。
          return seconds !== null && seconds * 1000 >= cutoffMs;
        })
        .sort(compareChronologically);
      if (!emitDrafts(chatId, chat, backlog)) return;
    }

    cursors.set(chatId, maxLocalIdOf(messages) ?? '0');
    rememberChat(chatId, chat);
  }

  async function pollChat(chatId, chat) {
    const cursor = cursors.get(chatId) ?? '0';

    let collected;
    try {
      collected = messagesOf(await client.messages(chatId, { limit: perChatLimit })).slice();
    } catch (error) {
      logger?.warn?.(`[wechat-selkies] 拉取消息失败（${chatId}）：${errorMessage(error)}`);
      return;
    }

    // 本页最早一条仍高于水位，说明两轮之间新增超过一页，继续向前翻。
    let earliest = minLocalIdOf(collected);
    let pages = 1;
    while (
      earliest !== null
      && compareLocalIds(earliest, cursor) > 0
      && pages < maxPages
      && !stopped
      && !signal?.aborted
    ) {
      const before = minTimestampOf(collected);
      if (before === null) break;
      let older;
      try {
        // 导出 API 的 before 是秒级时间戳；+1 兜住同秒消息，重复项由 server_id 去重。
        older = messagesOf(await client.messages(chatId, { limit: perChatLimit, before: before + 1 }));
      } catch (error) {
        logger?.warn?.(`[wechat-selkies] 回补翻页失败（${chatId}）：${errorMessage(error)}`);
        break;
      }
      const olderEarliest = minLocalIdOf(older);
      if (older.length === 0 || olderEarliest === null) break;
      collected = older.concat(collected);
      // 同一秒内消息过多时 before 无法再前进；记录并停止，避免死循环。
      if (compareLocalIds(olderEarliest, earliest) >= 0) {
        logger?.warn?.(`[wechat-selkies] 回补无法继续前进（${chatId}，最早 local_id=${earliest}）`);
        break;
      }
      earliest = olderEarliest;
      pages += 1;
    }

    // 跨页去重：优先用平台 server_id，没有时退回 local_id（仅用于批内去重，不参与 AMS）。
    const unique = new Map();
    for (const message of collected) {
      const serverId = textOf(message?.server_id);
      const key = serverId !== '' && serverId !== '0' ? `s:${serverId}` : `l:${textOf(localIdOf(message))}`;
      if (!unique.has(key)) unique.set(key, message);
    }

    const fresh = [...unique.values()]
      .filter((message) => compareLocalIds(localIdOf(message), cursor) > 0)
      .sort((left, right) => compareLocalIds(localIdOf(left), localIdOf(right)));

    if (!emitDrafts(chatId, chat, fresh)) return;

    const max = maxLocalIdOf(collected);
    if (max !== null && compareLocalIds(max, cursor) > 0) {
      cursors.set(chatId, max);
    }
    rememberChat(chatId, chat);
  }

  async function poll() {
    const chats = chatsOf(await client.chats());
    const nowMs = now();
    for (const chat of chats) {
      if (stopped || signal?.aborted) return;
      const chatId = textOf(chat?.chat_id);
      if (chatId === '') continue;

      // 还没建过水位：新会话只建基线。
      if (!cursors.has(chatId)) {
        await baselineChat(chatId, chat);
        continue;
      }

      const previous = chatStates.get(chatId);
      const lastTimestamp = Number(chat?.last_timestamp) || 0;
      const unread = Number(chat?.unread) || 0;
      const changed = !previous
        || previous.lastTimestamp !== lastTimestamp
        || previous.unread !== unread;
      const hot = lastTimestamp > 0 && nowMs - lastTimestamp * 1000 <= HOT_WINDOW_MS;
      if (!changed && !hot) {
        rememberChat(chatId, chat);
        continue;
      }

      await pollChat(chatId, chat);
    }
  }

  return {
    start() {
      if (running) return running;
      running = (async () => {
        if (stopped || signal?.aborted) return;
        let failures = 0;
        while (!stopped && !signal?.aborted) {
          try {
            await poll();
            failures = 0;
          } catch (error) {
            failures += 1;
            logger?.warn?.(`[wechat-selkies] 入站轮询失败：${errorMessage(error)}`);
          }
          if (stopped || signal?.aborted) break;
          const delay = failures === 0
            ? intervalMs
            : Math.min(intervalMs * 2 ** Math.min(failures, 6), MAX_BACKOFF_MS);
          await waitForNext(delay);
        }
      })();
      return running;
    },
    stop() {
      stopped = true;
      waiter?.();
    },
  };
}
