// wechat-selkies「纯 UI 入站」：不读数据库密钥、不调导出 API，只轮询 Pelorus 主窗口大纲。
//
// 设计边界（docs/plans/2026-12-10-wechat-selkies-channel.md、docs/channel-setup/wechat-selkies.md）：
// - 入站靠轮询 `window/{id}/outline` 纯文本；没有推送、没有稳定 messageId。
// - 会话列表项形如 `"<显示名> <最后一条预览> <时间>"`，预览变化即视为该会话有新消息。
// - 打开会话后 `label "<显示名>"` 给出精确会话名，`list "消息"` 按顺序给出消息正文。
// - 没有发送者/方向字段：单聊场景下对方就是发送者，因此 sender.id/name 用会话显示名。
// - `messageId` 只能合成 `ui:<会话名>:<序号>`；它不是平台原生 ID，仅用于本 UI 模式去重与入库。
// - 首次轮询只记录会话项基线，不点击、不发消息；之后只有预览变化的会话才点击，避免频繁切换界面。
//
// 所有外部能力（Pelorus、时钟、等待）都可注入，测试不碰网络与真实桌面。

import { clickConversationItem, isTimeOnlyText, parseOutline } from './outbound.js';

const DEFAULT_INTERVAL_MS = 3000;
const DEFAULT_MAX_CHATS = 10;
const CLICK_SETTLE_MS = 600;
// 消息列表只暴露可视区几条；图片气泡高，一次涌入多张时更早的消息会滚出视窗。
// 发现视窗被新内容整体替换时向上补扫，直到与上一次列表重新接上。
const CATCHUP_MAX_STEPS = 5;
const CATCHUP_ANCHOR = 3;
// 视窗整体被替换时一次性最多接收多少条，防止异常界面把整屏历史灌进收件箱。
const MAX_BURST_ITEMS = 30;
const MAX_OUTBOUND_NOTES = 200;
// 图片/引用的媒体解析会持有 UI 锁数秒，回显可能要几十秒后才被轮询读到；
// 窗口太短会把己方消息误判成入站。文本相同才会命中，放长到 10 分钟是安全的。
const OUTBOUND_ECHO_WINDOW_MS = 600_000;
const MAX_BACKOFF_MS = 60_000;
// 会话项末尾的时间戳：昨天 13:55 / 13:55 / 2026/12/10 等。
const TRAILING_TIME = /(?:\s+)(?:(?:昨天|今天|前天|星期[一二三四五六日天]|周[一二三四五六日天])(?:\s+\d{1,2}:\d{2})?|(?:上午|下午|晚上|凌晨)\s*\d{1,2}:\d{2}|\d{1,2}:\d{2}|\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?)$/u;
const CONVERSATION_LIST = /会话|聊天|conversations?|chats?/i;
const MESSAGE_LIST = /消息|messages?/i;

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function normalizeName(value) {
  return normalizeText(value);
}

function isUsable(node) {
  if (!Number.isFinite(node?.x) || !Number.isFinite(node?.y)) return false;
  return !(node?.flags ?? []).some((flag) => /covered|no[ _-]?position/.test(flag));
}

// 取列表下的子节点：优先按缩进判定；大纲没有缩进时以下一个 list/window 为界。
function listChildren(nodes, listNode) {
  const start = nodes.indexOf(listNode);
  if (start === -1) return [];
  const children = [];
  let sawIndented = false;
  for (let index = start + 1; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node.indent > listNode.indent) {
      sawIndented = true;
      children.push(node);
      continue;
    }
    if (sawIndented) break;
    if (node.role === 'list' || node.role === 'window') break;
    children.push(node);
  }
  return children;
}

function findList(nodes, pattern) {
  return nodes.find((node) => node.role === 'list' && pattern.test(node.name)) ?? null;
}

// 会话项正文「显示名 + 预览 + 时间」没有分隔符，只能按尾部时间与首个空格做启发式拆分。
// 显示名本身含空格时无法精确还原；打开会话后的 header label 才是权威会话名。
function splitConversationText(value) {
  const text = normalizeText(value);
  const body = text.replace(TRAILING_TIME, '').trim();
  if (body === '') return { name: undefined, preview: undefined };
  const separator = body.search(/\s/);
  if (separator === -1) return { name: body, preview: undefined };
  const name = body.slice(0, separator).trim();
  const preview = body.slice(separator + 1).trim();
  return {
    name: name === '' ? undefined : name,
    preview: preview === '' ? undefined : preview,
  };
}

/**
 * 解析主窗口大纲里的会话列表。
 *
 * @param {string} outlineText Pelorus outline 原文
 * @returns {Array<{ text: string, name?: string, preview?: string, x: number, y: number }>}
 *   `text` 是完整会话项文字，作为「预览是否变化」的比较键。
 */
export function parseConversationItems(outlineText) {
  if (typeof outlineText !== 'string') return [];
  const nodes = parseOutline(outlineText);
  const list = findList(nodes, CONVERSATION_LIST);
  if (!list) return [];
  const items = [];
  for (const node of listChildren(nodes, list)) {
    if (node.role !== 'list item' || !isUsable(node)) continue;
    const parts = splitConversationText(node.name);
    items.push({
      text: node.name,
      ...(parts.name === undefined ? {} : { name: parts.name }),
      ...(parts.preview === undefined ? {} : { preview: parts.preview }),
      ...((node.flags ?? []).includes('selected') ? { selected: true } : {}),
      x: node.x,
      y: node.y,
    });
  }
  return items;
}

/**
 * 解析当前会话标题：取大纲里第一个 label。
 *
 * @param {string} outlineText
 * @returns {string|null}
 */
export function parseHeaderLabel(outlineText) {
  if (typeof outlineText !== 'string') return null;
  const nodes = parseOutline(outlineText);
  const label = nodes.find((node) => node.role === 'label');
  return label ? label.name : null;
}

/**
 * 按顺序解析消息列表正文。
 *
 * @param {string} outlineText
 * @returns {string[]}
 */
export function parseMessageItems(outlineText) {
  if (typeof outlineText !== 'string') return [];
  const nodes = parseOutline(outlineText);
  const list = findList(nodes, MESSAGE_LIST);
  if (!list) return [];
  return listChildren(nodes, list)
    .filter((node) => node.role === 'list item' && !isTimeOnlyText(node.name))
    .map((node) => node.name);
}

/**
 * 解析群聊信息面板里的成员列表（`list "聊天成员"`）。
 * 面板还会列出「添加」按钮，不能当作成员。
 *
 * @param {string} outlineText
 * @returns {string[]}
 */
export function parseGroupMembers(outlineText) {
  if (typeof outlineText !== 'string') return [];
  const nodes = parseOutline(outlineText);
  const list = findList(nodes, /聊天成员|群成员|members/i);
  if (!list) return [];
  return listChildren(nodes, list)
    .filter((node) => node.role === 'list item')
    .map((node) => normalizeName(node.name))
    .filter((name) => name !== '' && name !== '添加');
}

/**
 * 解析聊天标题并区分单聊/群聊。
 * 群聊标题形如「群名 (2)」；返回的 name 去掉成员数后缀，作为稳定的会话键。
 * 注意：昵称本身以「(数字)」结尾时会被误判成群聊，这是无导出 API 时的已知限制。
 *
 * @param {string} outlineText
 * @returns {{ raw: string, name: string, isGroup: boolean, memberCount: number|null }|null}
 */
export function parseChatHeader(outlineText) {
  const raw = parseHeaderLabel(outlineText);
  if (typeof raw !== 'string') return null;
  const text = normalizeText(raw);
  if (text === '') return null;
  const match = text.match(/^(.*?)\s*[(（]\s*(\d+)\s*[)）]$/u);
  if (match && match[1].trim() !== '') {
    return { raw: text, name: match[1].trim(), isGroup: true, memberCount: Number(match[2]) };
  }
  return { raw: text, name: text, isGroup: false, memberCount: null };
}

function windowListOf(listed) {
  if (Array.isArray(listed)) return listed;
  return Array.isArray(listed?.windows) ? listed.windows : [];
}

function windowWidth(window) {
  const raw = window?.rect ?? window?.bounds ?? window?.geometry;
  if (Array.isArray(raw) && raw.length >= 3) {
    const width = Number(raw[2]);
    return Number.isFinite(width) ? width : null;
  }
  if (raw && typeof raw === 'object') {
    const width = Number(raw.width ?? raw.w);
    return Number.isFinite(width) ? width : null;
  }
  return null;
}

function windowIdOf(window) {
  if (window && typeof window === 'object') {
    return window.id ?? window.windowId ?? window.window ?? null;
  }
  return window ?? null;
}

// 主窗口：标题是微信/WeChat、不是登录窗口，且宽度 > 500（宽度缺失时保守放行）。
function pickMainWindow(listed) {
  return windowListOf(listed).find((window) => {
    const title = String(window?.title ?? window?.name ?? '');
    if (!/微信|wechat/i.test(title)) return false;
    if (/登录|login/i.test(title)) return false;
    const width = windowWidth(window);
    return width === null || width > 500;
  }) ?? null;
}

function defaultWait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 每个账号共享一份「最近出站文字」记录：出站发送后写入，UI 入站轮询读到相同正文时跳过，
 * 避免把自己的回显当成新消息。返回的函数本身可调用（写入），并带 `matches()`（读取并消费）。
 *
 * @param {{ now?: () => number, windowMs?: number, maxEntries?: number }} [options]
 */
export function createOutboundNotes({
  now = Date.now,
  windowMs = OUTBOUND_ECHO_WINDOW_MS,
  maxEntries = MAX_OUTBOUND_NOTES,
} = {}) {
  const entries = [];

  function prune() {
    const cutoff = now() - windowMs;
    while (entries.length > 0 && entries[0].at < cutoff) entries.shift();
    while (entries.length > maxEntries) entries.shift();
  }

  // 图片消息在出站协议里是「[图片]」，UI 大纲里是「图片」，比较前统一。
  function echoTextOf(value) {
    return normalizeText(value).replace(/^\[(图片)\]$/u, '$1');
  }

  function noteOutbound(chatName, text) {
    const name = normalizeName(chatName);
    const body = echoTextOf(text);
    if (name === '' || body === '') return;
    entries.push({ chatName: name, text: body, at: now() });
    prune();
  }

  // 命中后消费一条记录：同为出站的同一句话连续发送时，每条回显只跳过一次。
  noteOutbound.matches = (chatName, text) => {
    const name = normalizeName(chatName);
    const body = echoTextOf(text);
    if (name === '' || body === '') return false;
    prune();
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (entry.chatName === name && entry.text === body) {
        entries.splice(index, 1);
        return true;
      }
    }
    return false;
  };

  // 发送明确失败（界面没留下回显）时撤回预记的记录，避免误伤对方发来的相同正文。
  noteOutbound.discard = (chatName, text) => {
    const name = normalizeName(chatName);
    const body = echoTextOf(text);
    if (name === '' || body === '') return false;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry.chatName === name && entry.text === body) {
        entries.splice(index, 1);
        return true;
      }
    }
    return false;
  };

  return noteOutbound;
}

/**
 * 创建纯 UI 入站轮询器。
 *
 * @param {object} options
 * @param {{ listWindows: Function, outline: Function, invokeTool: Function }} options.pelorus
 * @param {(draft: object) => void} options.emit 草稿出口
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.intervalMs] 轮询间隔
 * @param {number} [options.maxChats] 单轮最多打开多少个变化会话
 * @param {string[]} [options.groupNames] 视为群聊的显示名
 * @param {object} [options.logger] 只用 warn
 * @param {() => number} [options.now]
 * @param {(ms: number) => Promise<void>} [options.wait] 点击后等待界面刷新
 * @param {(chatName: string, text: string) => boolean} [options.noteOutbound]
 *   最近出站记录（createOutboundNotes 的返回值）；`.matches()` 命中时跳过回显
 * @returns {{ start: () => Promise<void>, stop: () => void }}
 */
export function createUiInboundPoller({
  pelorus,
  emit,
  signal,
  intervalMs = DEFAULT_INTERVAL_MS,
  maxChats = DEFAULT_MAX_CHATS,
  groupNames = [],
  logger,
  now = Date.now,
  wait = defaultWait,
  noteOutbound,
  noteChatKind,
  uiLock,
  shouldPause,
  sessionId,
  scrollToBottom = true,
  resolveImages = null,
} = {}) {
  if (!pelorus || typeof pelorus.listWindows !== 'function' || typeof pelorus.outline !== 'function') {
    throw new TypeError('createUiInboundPoller 需要提供 pelorus.listWindows()/outline()');
  }

  // 合成 messageId 里的会话令牌：服务重启后序号归零，没有令牌会与旧库里的
  // `ui:<kind>:<name>:<序号>` 撞车，被入库去重静默丢弃。
  const pollerSession = normalizeName(sessionId)
    || `${now().toString(36)}${Math.floor(Math.random() * 0x100000).toString(36)}`;

  const baselines = new Map(); // 显示名 -> { texts: string[], single: boolean }
  const chatStates = new Map(); // 「单聊/群聊 + 显示名」 -> { lastMessages, baselineDone, sequence }
  const groups = new Set((Array.isArray(groupNames) ? groupNames : []).map(normalizeName));

  let baselineReady = false;
  let stopped = false;
  let waiter = null;
  let running = null;

  function stateFor(chatName, isGroup) {
    const key = `${isGroup ? 'group' : 'dm'}\u0000${chatName}`;
    let state = chatStates.get(key);
    if (!state) {
      state = {
        // 上一次看到的完整可见消息列表。消息列表是滑动窗口，用尾部重叠识别新消息，
        // 不能只看正文计数：重复图片/重复正文会因窗口里数量不变而被误判成旧消息。
        lastMessages: [],
        // 上一次的「底部一屏」原文。补扫会向上多读几屏，lastMessages 会比视窗更长；
        // 用它判断这次是否需要补扫，避免底部没变时每轮都上下滚动。
        lastBottom: [],
        baselineDone: false,
        sequence: 0,
        isGroup,
      };
      chatStates.set(key, state);
    }
    return state;
  }

  function normalizeMessages(messages) {
    return messages.map(normalizeText).filter((text) => text !== '');
  }

  // 找上一次列表的尾部与本次列表开头的最长重叠，重叠之后的才是新消息。
  function freshAfter(previous, current) {
    let overlap = Math.min(previous.length, current.length);
    while (overlap > 0) {
      let same = true;
      for (let index = 0; index < overlap; index += 1) {
        if (previous[previous.length - overlap + index] !== current[index]) {
          same = false;
          break;
        }
      }
      if (same) break;
      overlap -= 1;
    }
    return { fresh: current.slice(overlap), overlap };
  }

  function sameItems(left, right) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }

  // 补扫后的列表可能包含比上一次更多的历史（补扫会多滚几屏），
  // 上一次列表不一定落在前缀；按「包含的整块」找它的位置，返回块之后的新消息。
  // 相同图片有多个候选位置时取最靠前的一个：宁可多补，不漏。
  function freshAfterBlock(previous, current) {
    if (previous.length === 0) return current;
    for (let start = 0; start + previous.length <= current.length; start += 1) {
      let same = true;
      for (let index = 0; index < previous.length; index += 1) {
        if (current[start + index] !== previous[index]) {
          same = false;
          break;
        }
      }
      if (same) return current.slice(start + previous.length);
    }
    return null;
  }

  // 把上一屏（新视图在上）与已收集列表按最长重叠拼起来；重复的「图片」按出现次数保留。
  function mergeViews(upper, lower) {
    const max = Math.min(upper.length, lower.length);
    for (let overlap = max; overlap >= 1; overlap -= 1) {
      let same = true;
      for (let index = 0; index < overlap; index += 1) {
        if (upper[upper.length - overlap + index] !== lower[index]) {
          same = false;
          break;
        }
      }
      if (same) {
        return [...upper.slice(0, upper.length - overlap), ...lower];
      }
    }
    return [...upper, ...lower];
  }

  function isImageMessageText(text) {
    return /^(?:\[图片\]|图片)$/u.test(normalizeText(text));
  }

  // 视窗可能整体被新消息替换（图片较高，一条就占满一屏），
  // 此时既不能当成「滚动跳转」丢弃，也不能只凭最后一条判断。
  // 末尾是图片时，更早到达的图片可能已经滚出视窗：向上补扫把它们重新渲染出来，
  // 微信才会写解密副本；正文完全无重叠的批次也要补扫，避免把历史当新消息。
  function needsCatchUp(previous, current) {
    if (previous.length === 0 || current.length === 0) return false;
    if (sameItems(previous, current)) return false;
    if (isImageMessageText(current[current.length - 1])) return true;
    return freshAfter(previous, current).overlap === 0;
  }

  // 微信 UI 引用气泡在大纲里是一行：
  //   <自己输入的正文> 引用 <被引用人> 的消息 : <被引用内容>
  // 转成 AMS custom 引用段，页面才能画成引用块而不是一整行降级文本。
  const INLINE_QUOTE = /^(?<body>[\s\S]*?)\s+引用\s+(?<user>.+?)\s+的消息\s*[:：]\s*(?<text>[\s\S]*)$/u;

  function parseInlineQuote(text) {
    if (typeof text !== 'string') return null;
    const match = text.match(INLINE_QUOTE);
    if (!match) return null;
    return {
      body: normalizeText(match.groups.body ?? ''),
      user: normalizeText(match.groups.user ?? ''),
      quoted: normalizeText(match.groups.text ?? ''),
    };
  }

  // 出站引用气泡的正文是我们自己输入的文本，前面会被大纲拼上引用信息；
  // 回显判断要用「引用」之前的正文去匹配出站记录。
  function isOutboundEcho(chatName, text) {
    if (typeof noteOutbound?.matches !== 'function') return false;
    if (noteOutbound.matches(chatName, text) === true) return true;
    const quote = parseInlineQuote(text);
    return quote !== null
      && quote.body !== ''
      && noteOutbound.matches(chatName, quote.body) === true;
  }

  const MENTION_ZWSP = '​';

  // 微信 @ 提及在大纲里是零宽空格包裹的 token（​@名字​）；
  // 手工输入的纯文本「@名字」没有标记，按第一个空白前的名字兜底。
  // 解析成 mention 段后，页面才能画成蓝色 chip，而不是普通正文。
  function splitMentions(text, isGroup) {
    const input = String(text ?? '');
    const segments = [];
    let buffer = '';
    const flush = () => {
      const plain = buffer.split(MENTION_ZWSP).join('');
      if (plain !== '') segments.push({ type: 'text', text: plain });
      buffer = '';
    };
    let index = 0;
    while (index < input.length) {
      if (input[index] === MENTION_ZWSP && input[index + 1] === '@') {
        const end = input.indexOf(MENTION_ZWSP, index + 2);
        const name = end > index + 2 ? input.slice(index + 2, end).trim() : '';
        if (name !== '') {
          flush();
          segments.push({ type: 'mention', kind: 'user', name, nativeId: name });
          index = end + 1;
          continue;
        }
      }
      if (
        input[index] === '@'
        && (index === 0 || /\s/.test(input[index - 1]))
        && isGroup
      ) {
        let end = index + 1;
        while (end < input.length && !/[\s​]/.test(input[end])) end += 1;
        const name = input.slice(index + 1, end).trim();
        if (name !== '') {
          flush();
          segments.push({ type: 'mention', kind: 'user', name, nativeId: name });
          index = end;
          continue;
        }
      }
      buffer += input[index];
      index += 1;
    }
    flush();
    return segments.length > 0 ? segments : [{ type: 'text', text: input.split(MENTION_ZWSP).join('') }];
  }

  function inboundSegments(text, isGroup) {
    const quote = parseInlineQuote(text);
    if (!quote) return splitMentions(text, isGroup);
    const quoted = quote.quoted.split(MENTION_ZWSP).join('');
    const segments = [{
      type: 'custom',
      platform: 'wechat-selkies',
      schema: 'wechat-selkies.quote.v1',
      description: '微信引用消息：被引用者与被引用内容',
      payload: { quoteUser: quote.user, quoteText: quoted },
      fallbackText: `[引用 ${quote.user || '未知'}] ${quoted}`.trim(),
    }];
    if (quote.body !== '') segments.push(...splitMentions(quote.body, isGroup));
    return segments;
  }

  function buildDraft(chatName, text, sequence, isGroup) {
    return {
      // 同名单聊/群聊必须有不同的合成 ID，否则入库去重键会互相覆盖。
      // 会话令牌保证服务重启后不会与历史序号碰撞。
      messageId: `ui:${isGroup ? 'group' : 'dm'}:${chatName}:${pollerSession}:${sequence}`,
      messageType: isGroup ? 'group' : 'dm',
      sessionId: chatName,
      sender: { id: chatName, name: chatName },
      segments: inboundSegments(text, isGroup),
      segmentsFormat: 'ams',
      direction: 'inbound',
      isSelf: false,
      threadId: null,
      timestamp: new Date(now()).toISOString(),
      raw: { source: 'ui', chatName, text },
    };
  }

  async function emitDraft(chatName, text, state, isGroup, { handledImage = false } = {}) {
    state.sequence += 1;
    const draft = buildDraft(chatName, text, state.sequence, isGroup);
    if (handledImage) draft.raw = { ...draft.raw, imageHandled: true };
    try {
      emit?.(draft);
    } catch (error) {
      logger?.warn?.(`[wechat-selkies] UI 入站 emit 失败（${chatName}）：${error?.message ?? error}`);
    }
  }

  // 处理消息：emitFrom >= 0 表示首次访问按锚点只取之后的（历史不回灌）；
  // emitFrom < 0 表示用上一次可见列表的尾部重叠识别新消息。
  // atBottom 为 true 说明本次读到的是滚动到底部后的最新一屏。
  async function processMessages(
    state,
    chatName,
    messages,
    emitFrom,
    isGroup,
    { atBottom = false, resolveImages = null, blockAnchor = false } = {},
  ) {
    const current = normalizeMessages(messages);
    let fresh;
    if (emitFrom >= 0) {
      fresh = current.slice(emitFrom);
    } else {
      const previous = state.lastMessages;
      // 整屏完全没变：没有新消息。
      if (sameItems(previous, current)) {
        state.lastMessages = current;
        return;
      }
      if (blockAnchor) {
        // 补扫后的列表可能多出更早的历史；按整块定位上一次列表。
        const after = freshAfterBlock(previous, current);
        fresh = after === null ? current.slice(-MAX_BURST_ITEMS) : after;
      } else {
        const result = freshAfter(previous, current);
        if (previous.length > 0 && current.length > 0 && result.overlap === 0) {
          // 已经滚到最底部时，无重叠说明视窗被新消息整体替换（例如连续图片占满一屏），
          // 不能当成滚动跳转丢掉。
          if (!atBottom) {
            state.lastMessages = current;
            return;
          }
          fresh = current.slice(-MAX_BURST_ITEMS);
        } else {
          fresh = result.fresh;
        }
      }
    }
    state.lastMessages = current;

    // 图片消息委派给渠道：按微信写出的解密副本数量补齐。
    // 连续图片正文完全相同，单看消息列表无法区分张数；副本文档数才是权威计数。
    const items = fresh.map((text) => ({
      text,
      echo: isOutboundEcho(chatName, text),
      image: isImageMessageText(text) && typeof resolveImages === 'function',
    }));
    const imageCount = items.filter((item) => !item.echo && item.image).length;
    let mediaList = [];
    if (imageCount > 0) {
      try {
        mediaList = (await resolveImages(chatName, isGroup)) ?? [];
      } catch (error) {
        logger?.warn?.(`[wechat-selkies] 读取入站图片失败（${chatName}）：${error?.message ?? error}`);
      }
    }

    const emitImage = async (media) => {
      if (!media) {
        await emitDraft(chatName, '图片', state, isGroup, { handledImage: true });
        return;
      }
      state.sequence += 1;
      const draft = buildDraft(chatName, '图片', state.sequence, isGroup);
      draft.segments = [{ type: 'image', media }];
      draft.segmentsFormat = 'ams';
      draft.raw = { ...draft.raw, text: '图片', imageHandled: true };
      try {
        emit?.(draft);
      } catch (error) {
        logger?.warn?.(`[wechat-selkies] UI 入站 emit 失败（${chatName}）：${error?.message ?? error}`);
      }
    };

    let mediaIndex = 0;
    for (const item of items) {
      if (item.echo) continue;
      if (item.image) {
        await emitImage(mediaList[mediaIndex]);
        mediaIndex += 1;
        continue;
      }
      await emitDraft(chatName, item.text, state, isGroup);
    }
    // 解密副本比消息列表里的图片多时，说明更早的图片已经滚出视窗，仍要补齐。
    for (; mediaIndex < mediaList.length; mediaIndex += 1) {
      await emitImage(mediaList[mediaIndex]);
    }
  }

  // 当前打开的会话每轮都直接读消息列表：预览文字可能因为同一分钟内的
  // 相同内容（例如连续图片）而没有变化，不能只靠预览变化触发。
  async function visitOpenConversation(windowId, item, currentOutlineText, window) {
    await uiLock?.acquire?.();
    try {
      const header = parseChatHeader(currentOutlineText);
      if (!header || header.name !== normalizeName(item.name ?? item.text)) return;
      try {
        noteChatKind?.(header.name, header.isGroup);
      } catch {
        // 记录失败不影响入站。
      }
      const state = stateFor(header.name, header.isGroup);
      // 先滚到最底部再读：否则读到的是上次引用搜索留下的历史位置，
      // 既会漏新消息，也可能把历史消息误判成新消息。
      const bottomOutline = await scrollMessagesToBottom(windowId, window);
      const atBottom = typeof bottomOutline === 'string';
      const viewText = atBottom ? bottomOutline : currentOutlineText;
      const bottomMessages = normalizeMessages(parseMessageItems(viewText));
      let messages = bottomMessages;
      if (!state.baselineDone) {
        // 启动后第一次：记为基线，不回灌历史（可能是自己的出站回显）。
        state.lastMessages = bottomMessages;
        state.lastBottom = bottomMessages;
        state.baselineDone = true;
        return;
      }
      let caughtUp = false;
      if (atBottom) {
        const result = await readMessagesWithCatchUp(
          windowId,
          window,
          viewText,
          state.lastMessages,
          state.lastBottom,
        );
        messages = result.messages;
        caughtUp = result.caughtUp;
      }
      await processMessages(state, header.name, messages, -1, header.isGroup, {
        atBottom,
        resolveImages,
        blockAnchor: caughtUp,
      });
      state.lastBottom = bottomMessages;
    } finally {
      uiLock?.release?.();
    }
  }

  async function visitConversation(windowId, item, previousText, currentOutlineText, window) {
    // 与出站发送共用 UI：出站期间不切会话，避免把消息发到轮询刚打开的另一个会话。
    await uiLock?.acquire?.();
    try {
      await visitConversationInner(windowId, item, previousText, currentOutlineText, window);
    } finally {
      uiLock?.release?.();
    }
  }

  // Pelorus 工具成功时也可能返回 failed: [] / {} / ''，不能按真值判断。
  function toolFailed(result) {
    const failed = result?.failed;
    if (failed === undefined || failed === null || failed === false) return false;
    if (typeof failed === 'string') return failed.trim() !== '';
    if (Array.isArray(failed)) return failed.length > 0;
    if (typeof failed === 'object') return Object.keys(failed).length > 0;
    return true;
  }

  function messageScrollPoint(window) {
    const raw = window?.rect ?? window?.bounds ?? window?.geometry;
    if (!Array.isArray(raw) || raw.length < 4) return null;
    const rect = raw.map(Number);
    if (!rect.every(Number.isFinite)) return null;
    return [Math.round(rect[0] + rect[2] * 0.65), Math.round(rect[1] + rect[3] * 0.35)];
  }

  // 向上滚动一屏用于补扫被图片顶出视窗的消息；返回滚动后的新大纲。
  async function scrollMessagesUp(windowId, window) {
    if (!scrollToBottom || typeof pelorus.invokeTool !== 'function') return null;
    const at = messageScrollPoint(window);
    if (!at) return null;
    try {
      const scrolled = await pelorus.invokeTool('scroll', { direction: 'up', amount: 16, at });
      if (toolFailed(scrolled)) return null;
      await wait(150);
      const outline = await pelorus.outline(windowId);
      return typeof outline === 'string' ? outline : null;
    } catch {
      return null;
    }
  }

  // 消息列表只暴露可视区的几条；上一次访问可能停在历史位置，滚动到最底部才能
  // 读到最新消息。连续滚动到列表内容不再变化为止。
  async function scrollMessagesToBottom(windowId, window) {
    if (!scrollToBottom || typeof pelorus.invokeTool !== 'function') return null;
    const at = messageScrollPoint(window);
    if (!at) return null;
    let lastKey = '';
    let stable = 0;
    let outline = null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      let scrolled;
      try {
        scrolled = await pelorus.invokeTool('scroll', { direction: 'down', amount: 16, at });
      } catch {
        return outline;
      }
      if (toolFailed(scrolled)) return outline;
      await wait(120);
      let last;
      try {
        last = await pelorus.outline(windowId);
      } catch {
        return outline;
      }
      if (typeof last !== 'string') return outline;
      outline = last;
      const key = parseMessageItems(last).slice(-3).join('\u0000');
      if (key === lastKey) {
        stable += 1;
        if (stable >= 2) return outline;
      } else {
        stable = 0;
        lastKey = key;
      }
    }
    return outline;
  }

  // 读消息列表；如果底部这一屏和上一次接不上（图片顶满视窗、整屏被替换），
  // 向上逐屏补扫直到看到上一次列表的尾部，再滚回底部。
  // 末尾是图片时要一直扫满步数：即使相邻视图正文完全相同（连续图片），
  // 每多露出的图片都会让微信生成一份解密副本，媒体按副本数补齐。
  async function readMessagesWithCatchUp(windowId, window, bottomOutline, previous, previousBottom) {
    let merged = parseMessageItems(bottomOutline);
    if (!needsCatchUp(previousBottom, merged)) return { messages: merged, caughtUp: false };
    const imageEnding = isImageMessageText(merged[merged.length - 1]);
    for (let step = 0; step < CATCHUP_MAX_STEPS; step += 1) {
      if (!imageEnding) {
        const { overlap } = freshAfter(previous, merged);
        if (overlap >= Math.min(previous.length, CATCHUP_ANCHOR)) break;
      }
      const upOutline = await scrollMessagesUp(windowId, window);
      if (upOutline === null) break;
      const view = parseMessageItems(upOutline);
      if (view.length > 0) merged = mergeViews(view, merged);
    }
    // 补扫把视图留在了历史位置；滚回底部，下一轮从最新一屏开始。
    await scrollMessagesToBottom(windowId, window);
    return { messages: merged, caughtUp: true };
  }

  async function visitConversationInner(windowId, item, previousText, currentOutlineText, window) {
    // 点击已选中的会话会收起聊天面板；如果当前打开的正是它，直接读当前大纲。
    const currentHeader = typeof currentOutlineText === 'string'
      ? parseChatHeader(currentOutlineText)
      : null;
    const alreadyOpen = item.selected === true
      && currentHeader !== null
      && currentHeader.name === normalizeName(item.name ?? item.text);

    let outlineText;
    if (alreadyOpen) {
      outlineText = currentOutlineText;
    } else {
      const clicked = await clickConversationItem(pelorus, windowId, item);
      if (!clicked.ok) throw new Error(clicked.error ?? '点击会话失败');
      await wait(CLICK_SETTLE_MS);
      outlineText = await pelorus.outline(windowId);
    }
    if (typeof outlineText !== 'string') {
      throw new Error('Pelorus outline 未返回文本');
    }
    // 群聊标题带成员数「群名 (2)」；去掉后缀作为稳定会话键，并记录群聊类型供出站消歧。
    const header = parseChatHeader(outlineText);
    if (!header) {
      // 点击后没有读到聊天标题，说明界面还没切过去；此时消息列表可能仍属于上一个会话，
      // 不能把旧会话的消息记到当前会话名下。
      throw new Error('打开会话后没有读到聊天标题');
    }
    const chatName = normalizeName(header.name);
    if (chatName === '') return;

    // 先把消息列表滚到最新，否则读到的是上次停留的历史位置。
    const bottomOutline = await scrollMessagesToBottom(windowId, window);
    const atBottom = typeof bottomOutline === 'string';
    if (atBottom) outlineText = bottomOutline;

    const bottomMessages = normalizeMessages(parseMessageItems(outlineText));
    let messages = bottomMessages;
    // 同名单聊与群聊是两条会话：状态必须按类型隔离，否则已读集合、序号和去重会互相污染。
    const isGroup = header ? header.isGroup : groups.has(chatName);
    const state = stateFor(chatName, isGroup);
    if (header) {
      // 把「同名会话里哪一个是群聊」共享给出站，避免回复时点错同名单聊。
      try {
        noteChatKind?.(chatName, header.isGroup);
      } catch {
        // 记录失败不影响入站。
      }
    }

    let caughtUp = false;
    if (state.baselineDone && atBottom) {
      const result = await readMessagesWithCatchUp(
        windowId,
        window,
        outlineText,
        state.lastMessages,
        state.lastBottom,
      );
      messages = result.messages;
      caughtUp = result.caughtUp;
    }

    if (!state.baselineDone) {
      // 首次打开：用「上一次会话预览」作为锚点，锚点之后的可见消息才算本次新增，
      // 避免把历史消息整屏灌进收件箱。
      const previous = splitConversationText(previousText).preview;
      let anchor = -1;
      const target = normalizeText(previous);
      if (target !== '') {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          if (normalizeText(messages[index]) === target) {
            anchor = index;
            break;
          }
        }
      }
      // 没有可信锚点（同名会话的旧预览属于兄弟会话，或旧消息已滚出可见区）：
      // 只把最后一条当新消息，其余标已读。整屏标已读会静默丢掉刚到的消息。
      // 锚点恰好是最后一条时同理：预览文字可能重复（固定回复），最后一条仍可能是新消息。
      const emitFrom = messages.length === 0
        ? 0
        : (anchor === -1 || anchor === messages.length - 1
          ? messages.length - 1
          : anchor + 1);
      await processMessages(state, chatName, messages, emitFrom, isGroup, {
        atBottom,
        resolveImages,
      });
      state.lastBottom = bottomMessages;
      state.baselineDone = true;
      return;
    }

    await processMessages(state, chatName, messages, -1, isGroup, {
      atBottom,
      resolveImages,
      blockAnchor: caughtUp,
    });
    state.lastBottom = bottomMessages;
  }

  async function pollOnce() {
    if (stopped || signal?.aborted) return;
    if (shouldPause?.() === true) return;
    const listed = await pelorus.listWindows();
    const window = pickMainWindow(listed);
    if (!window) return;
    const windowId = windowIdOf(window);
    if (windowId === null || windowId === undefined) return;

    const outlineText = await pelorus.outline(windowId);
    if (typeof outlineText !== 'string') {
      throw new Error('Pelorus outline 未返回文本');
    }
    const conversations = parseConversationItems(outlineText);

    // 第一轮只记录基线，不点击、不发消息。同名会话要记录每一条的预览，
    // 否则另一条同名会话变化时会误以为整屏都是历史消息。
    if (!baselineReady) {
      const counts = new Map();
      for (const item of conversations) {
        const key = normalizeName(item.name ?? item.text);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      for (const item of conversations) {
        const key = normalizeName(item.name ?? item.text);
        let base = baselines.get(key);
        if (!base) {
          base = { texts: [], single: counts.get(key) === 1 };
          baselines.set(key, base);
        }
        if (!base.texts.includes(item.text)) {
          base.texts.push(item.text);
          while (base.texts.length > 20) base.texts.shift();
        }
      }
      baselineReady = true;
      return;
    }

    let clicked = 0;
    const handled = new Set();
    const visited = new Set();
    for (const item of conversations) {
      if (stopped || signal?.aborted) return;
      if (clicked >= maxChats) break;
      const key = normalizeName(item.name ?? item.text);
      const dedupe = `${key}\u0000${item.text}`;
      if (handled.has(dedupe)) continue;
      handled.add(dedupe);

      let base = baselines.get(key);
      let previous = '';
      let changed = false;
      if (!base) {
        base = { texts: [item.text], single: true };
        baselines.set(key, base);
        changed = true;
      } else if (base.single) {
        previous = base.texts[base.texts.length - 1] ?? '';
        changed = item.text !== previous;
        if (changed) base.texts = [item.text];
      } else {
        // 同名会话有多个，无法只凭显示名把预览对到具体会话；
        // 任一预览文本变化都点击，打开后再用 header 的群成员数区分类型。
        changed = !base.texts.includes(item.text);
        if (changed) {
          base.texts.push(item.text);
          while (base.texts.length > 20) base.texts.shift();
        }
      }
      if (!changed) continue;

      clicked += 1;
      try {
        await visitConversation(windowId, item, previous, outlineText, window);
        visited.add(dedupe);
      } catch (error) {
        // 打开失败时撤回本轮基线，下一轮仍会重试，不把消息静默吞掉。
        if (base.single) base.texts = previous === '' ? [] : [previous];
        else {
          const index = base.texts.indexOf(item.text);
          if (index >= 0) base.texts.splice(index, 1);
        }
        logger?.warn?.(
          `[wechat-selkies] UI 入站打开会话失败（${key}）：${error?.message ?? error}`,
        );
      }
    }

    // 当前打开的会话每轮都读一次：相同预览文字（连续图片、同一分钟的重复消息）
    // 不会触发上面基于预览变化的访问，但消息列表里其实已经有新消息。
    // 本轮已经点开过别的会话时跳过：conversations 来自点击前的大纲，
    // 界面这时已经切走，再用旧 selected 项会把新会话的消息记到旧会话名下。
    const selected = conversations.find((item) => item.selected === true);
    if (selected && clicked === 0 && !stopped && !signal?.aborted) {
      const key = normalizeName(selected.name ?? selected.text);
      const dedupe = `${key}\u0000${selected.text}`;
      if (!visited.has(dedupe)) {
        try {
          await visitOpenConversation(windowId, selected, outlineText, window);
        } catch (error) {
          logger?.warn?.(
            `[wechat-selkies] UI 入站读取当前会话失败（${key}）：${error?.message ?? error}`,
          );
        }
      }
    }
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

  return {
    start() {
      if (running) return running;
      running = (async () => {
        let failures = 0;
        while (!stopped && !signal?.aborted) {
          try {
            await pollOnce();
            failures = 0;
          } catch (error) {
            failures += 1;
            logger?.warn?.(`[wechat-selkies] UI 入站轮询失败：${error?.message ?? error}`);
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
