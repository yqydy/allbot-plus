// 控制台事件流与统一发送：
//   GET  /api/console/events         SSE（Accept: text/event-stream）或长轮询
//   POST /api/console/actions/send   页面快捷发送
//
// 上游是 AllBot GET /api/events（SSE，cursor = 事件游标）。这里维护 500 条内存
// ring buffer，供长轮询与 SSE 回放共用；订阅在 register 时后台启动，不阻塞监听。

import { sendJson } from '../http.mjs';
import { AllBotError } from '../allbot/client.mjs';
import {
  ACCEPTED_UNCONFIRMED_NOTE,
  chatwootStatusForDelivery,
  commandMessageIdOf,
  consoleDeliveryForStatus,
  conversationToChatwoot,
  deliveryErrorText,
  inboxIdFor,
  messageToChatwoot,
  resolveConsoleDelivery,
  scalarText,
  toEpochSec,
} from '../chatwoot/map.mjs';
import { SendError, sendViaAllBot } from '../chatwoot/outbound.mjs';

export const name = 'events';

const BUFFER_LIMIT = 500;
const HEARTBEAT_MS = 15000;
const DEFAULT_WAIT_SEC = 20;
const MAX_WAIT_SEC = 25;
const INDEX_TTL_MS = 3000;
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
};

const MESSAGE_EVENTS = new Set(['message.created', 'message.updated', 'message.deleted']);
// Chatwoot 前端 actionCable.js#onMessageCreated 会读 data.conversation，只有这两个
// 事件需要随消息带会话快照（message.deleted 的前端处理器不读它）。
const MESSAGE_EVENTS_WITH_CONVERSATION = new Set(['message.created', 'message.updated']);
// AllBot command.status 的合法状态；unknown 等已知状态即使带了 error.code
// （例如租约过期的 LEASE_EXPIRED）也不能误判成最终 failed。
const KNOWN_COMMAND_STATUSES = new Set([
  'accepted', 'submitted', 'queued', 'retry_wait', 'sending', 'unknown', 'failed', 'expired',
]);
const MESSAGE_CACHE_LIMIT = 500;
// AllBot command.status 只会在 error.code 里给这几个泛化公开码（store-sqlite
// publishCommandStatus）；真正的失败原因（如 `fetch failed`）在 outbox.last_error，
// 只通过会话读回的 `delivery.error` 暴露。泛化码不能覆盖/清除消息上已有的详细原因。
const GENERIC_COMMAND_ERROR_CODES = new Set(['OUTCOME_UNKNOWN', 'SEND_RETRY', 'SEND_FAILED']);

function isGenericCommandErrorCode(code) {
  return typeof code === 'string' && GENERIC_COMMAND_ERROR_CODES.has(code.trim().toUpperCase());
}

/** 消息 content_attributes 上已有的投递错误原因（非空字符串）。 */
function commandDeliveryErrorOf(message) {
  const raw = message?.content_attributes?.console_delivery_error;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

/** 消息 content_attributes 上已有的投递诊断标记（如 accepted_unconfirmed）。 */
function commandDeliveryNoteOf(message) {
  const raw = message?.content_attributes?.console_delivery_note;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

/**
 * command.status 只能在水合出完整 Chatwoot 消息时才推 message.updated。
 * 半成品（只有 id/status/content_attributes）会被 UI 整条替换，冲掉正文、附件与类型。
 */
function isCompleteChatwootMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  const attributes = message.content_attributes && typeof message.content_attributes === 'object'
    ? message.content_attributes
    : {};
  const hasContent = typeof message.content === 'string'
    || (Array.isArray(message.attachments) && message.attachments.length > 0)
    || (Array.isArray(attributes.console_segments) && attributes.console_segments.length > 0);
  const hasType = Number.isInteger(message.message_type);
  const hasSender = Boolean(
    message.sender
    && typeof message.sender === 'object'
    && !Array.isArray(message.sender)
    && message.sender.id !== undefined
    && message.sender.id !== null,
  );
  return hasContent && hasType && hasSender;
}

function toInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, code, message });
}

function upstreamFailure(res, error, action) {
  if (error instanceof AllBotError) {
    if (error.transport || error.code === 'ALLBOT_UNREACHABLE') {
      fail(res, 503, 'ALLBOT_UNREACHABLE', 'AllBot 不可达');
      return;
    }
    if (error.code === 'ALLBOT_AUTH_FAILED') {
      fail(res, 401, 'ALLBOT_AUTH_FAILED', 'AllBot 登录失败');
      return;
    }
    if (error.code === 'UPSTREAM_TIMEOUT') {
      fail(res, 504, 'UPSTREAM_TIMEOUT', 'AllBot 请求超时');
      return;
    }
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600
      ? error.status
      : 502;
    fail(res, status, error.code || 'ALLBOT_ERROR', error.message || `${action}失败`);
    return;
  }
  fail(res, 502, 'ALLBOT_ERROR', `${action}失败：${error?.message ?? error}`);
}

export function createEventHub({ store, allbot, log }) {
  const buffer = [];
  const waiters = new Set();
  const sseClients = new Set();
  let cursor = 0;
  let lastEventAt = null;
  let subscription = null;
  // close 之后 setImmediate 才跑到 startWatching 时不能重新订阅。
  let stopped = false;
  let index = new Map();
  let indexAt = 0;
  let indexInFlight = null;
  const detailInFlight = new Map();
  // 最近映射过的 Chatwoot 消息（按数字 id）。command.status 只带 messageId/commandId，
  // 不带正文；保留完整消息后，失败回执才能用同一 id 替换而不是把内容冲掉。
  const messageCache = new Map();

  function rememberMessage(message) {
    const id = Number(message?.id);
    if (!Number.isInteger(id) || id <= 0) return;
    if (!messageCache.has(id) && messageCache.size >= MESSAGE_CACHE_LIMIT) {
      const oldest = messageCache.keys().next().value;
      messageCache.delete(oldest);
    }
    messageCache.set(id, message);
  }

  function eventsAfter(after) {
    const floor = Number.isFinite(after) ? after : -1;
    return buffer.filter((entry) => (entry.eventId ?? 0) > floor);
  }

  function writeEvent(res, entry) {
    try {
      res.write(`event: ${entry.type}\ndata: ${JSON.stringify(entry.data ?? {})}\n\n`);
    } catch {
      // 连接已断开，close 事件会清理
    }
  }

  function push(entry) {
    buffer.push(entry);
    if (buffer.length > BUFFER_LIMIT) buffer.splice(0, buffer.length - BUFFER_LIMIT);
    cursor = Math.max(cursor, entry.eventId ?? cursor);
    lastEventAt = entry.at;

    for (const waiter of [...waiters]) {
      if ((entry.eventId ?? 0) > (waiter.after ?? 0)) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
    for (const client of [...sseClients]) {
      if ((entry.eventId ?? 0) <= client.after) continue;
      client.after = entry.eventId ?? client.after;
      writeEvent(client.res, entry);
    }
  }

  // 会话索引：事件信封只带 conversationId，inbox_id 要从 /api/inbox 摘要里取。
  // 命中失败必须在 TTL 内主动回读一次（并发调用共用同一个 in-flight 请求）；
  // 旧实现只在 TTL 过期时刷新，新会话的首条消息会拿到 null 摘要，退化成
  // inbox_id=0 / meta.sender=会话 uuid。
  function refreshIndex({ force = false } = {}) {
    if (indexInFlight) return indexInFlight;
    if (!force && Date.now() - indexAt < INDEX_TTL_MS) return Promise.resolve(index);
    // 先记账再请求：失败时也等一个 TTL 再重试，避免上游故障时每条事件都打一次。
    indexAt = Date.now();
    indexInFlight = (async () => {
      try {
        const body = await allbot.inbox({ limit: 50 });
        const next = new Map();
        for (const summary of body?.conversations ?? []) {
          if (!summary || summary.id === undefined || summary.id === null) continue;
          next.set(String(summary.id), summary);
        }
        index = next;
      } catch (error) {
        log?.warn?.(`events: 刷新会话索引失败：${error?.code ?? error?.message}`);
      }
      return index;
    })().finally(() => {
      indexInFlight = null;
    });
    return indexInFlight;
  }

  function hasInboxInfo(summary) {
    if (!summary || typeof summary !== 'object') return false;
    if (Number.isInteger(summary.inboxId) && summary.inboxId > 0) return true;
    const channelId = scalarText(summary.providerId, { max: 80 })
      ?? scalarText(summary.channelId, { max: 80 });
    const accountId = scalarText(summary.accountId, { max: 200 });
    return Boolean(channelId && accountId);
  }

  function hasPeerInfo(summary) {
    if (!summary || typeof summary !== 'object') return false;
    return ['peerId', 'peer_id', 'nativeId', 'native_id', 'senderId', 'sender_id']
      .some((key) => scalarText(summary[key], { max: 200 }) !== null);
  }

  // 可生成与列表接口一致的会话快照：inbox 与联系人（peer）都不能缺，否则会
  // 得到 inbox_id=0 或把会话 uuid 当成 sender 的退化数据。
  function isUsableSummary(summary) {
    return Boolean(
      summary
      && typeof summary === 'object'
      && scalarText(summary.id, { max: 200 })
      && hasInboxInfo(summary)
      && hasPeerInfo(summary),
    );
  }

  // AllBot 会话详情（connection + conversation + messages）→ 摘要形状，
  // 仅在 /api/inbox 摘要确实取不到时兜底使用。
  function summaryFromConversationDetail(detail, conversationUuid) {
    if (!detail || typeof detail !== 'object') return null;
    const conversation = detail.conversation && typeof detail.conversation === 'object'
      ? detail.conversation
      : {};
    const connection = detail.connection && typeof detail.connection === 'object'
      ? detail.connection
      : {};
    const messages = Array.isArray(detail.messages) ? detail.messages : [];
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
    const senderNames = [...messages]
      .reverse()
      .filter((message) => message?.direction === 'inbound')
      .map((message) => scalarText(message?.senderName ?? message?.sender?.name, { max: 200 }))
      .filter(Boolean);
    return {
      id: String(conversationUuid),
      providerId: scalarText(
        connection.providerId ?? conversation.providerId ?? connection.channelId,
        { max: 80 },
      ),
      accountId: scalarText(connection.accountId ?? conversation.accountId, { max: 200 }),
      connectionId: scalarText(
        connection.connectionId ?? connection.id ?? conversation.connectionId,
        { max: 200 },
      ),
      kind: scalarText(conversation.kind, { max: 40 }),
      nativeId: scalarText(conversation.nativeId, { max: 200 }),
      threadId: scalarText(conversation.threadId, { max: 200 }),
      peerName: scalarText(conversation.peerName, { max: 200 }) ?? senderNames[0] ?? null,
      createdAt: conversation.createdAt ?? null,
      lastMessageAt: conversation.lastMessageAt
        ?? lastMessage?.receivedAt
        ?? lastMessage?.occurredAt
        ?? null,
      lastMessage: lastMessage
        ? {
          messageId: scalarText(lastMessage.messageId ?? lastMessage.id, { max: 200 }),
          text: typeof lastMessage.text === 'string' ? lastMessage.text : '',
          segments: Array.isArray(lastMessage.segments) ? lastMessage.segments : [],
          direction: scalarText(lastMessage.direction, { max: 40 }),
          senderName: scalarText(
            lastMessage.senderName ?? lastMessage.sender?.name,
            { max: 200 },
          ),
          occurredAt: lastMessage.occurredAt ?? null,
          receivedAt: lastMessage.receivedAt ?? null,
        }
        : null,
    };
  }

  function summaryFromDetail(conversationUuid) {
    if (typeof allbot?.conversation !== 'function') return Promise.resolve(null);
    const key = String(conversationUuid);
    if (detailInFlight.has(key)) return detailInFlight.get(key);
    const request = Promise.resolve()
      .then(() => allbot.conversation(key, { limit: 50 }))
      .then((detail) => summaryFromConversationDetail(detail, key))
      .catch((error) => {
        log?.warn?.(
          `events: 会话摘要回读失败（${key}）：${error?.code ?? error?.message}`,
        );
        return null;
      })
      .finally(() => {
        detailInFlight.delete(key);
      });
    detailInFlight.set(key, request);
    return request;
  }

  // 详情兜底只补齐已有摘要里缺的字段，不能用 null/空值把已有有效字段冲掉。
  function mergeSummary(base, extra) {
    const merged = { ...(base || {}), ...(extra || {}) };
    for (const [key, value] of Object.entries(extra || {})) {
      const isEmpty = value === undefined
        || value === null
        || value === ''
        || (Array.isArray(value) && value.length === 0)
        || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
      if (isEmpty && base && base[key] !== undefined && base[key] !== null && base[key] !== '') {
        merged[key] = base[key];
      }
    }
    return merged;
  }

  async function summaryFor(conversationUuid) {
    const key = String(conversationUuid);
    let summary = index.get(key) ?? null;
    const indexExpired = Date.now() - indexAt >= INDEX_TTL_MS;
    if (indexExpired || !isUsableSummary(summary)) {
      // 索引过期走正常刷新；仍在 TTL 内却缺目标（典型：新会话刚出现）则强制回读一次。
      const fresh = await refreshIndex({
        force: !indexExpired && !isUsableSummary(summary),
      });
      summary = fresh.get(key) ?? summary;
    }
    if (isUsableSummary(summary)) return summary;
    // 摘要仍缺失/不完整：AllBot 会话详情兜底。只回填可验证字段，是否可用由调用方再判断。
    const detailSummary = await summaryFromDetail(key);
    if (detailSummary) {
      const merged = { ...mergeSummary(summary, detailSummary), id: key };
      if (isUsableSummary(merged)) return merged;
      return merged;
    }
    return summary;
  }

  // 与 messageToChatwoot 的 created_at 取值顺序保持一致。
  function messageOccurredAt(message = {}) {
    return message.occurredAt ?? message.createdAt ?? message.receivedAt ?? message.timestamp ?? null;
  }

  /**
   * 消息事件里附带的会话快照，形状与 GET /api/v1/accounts/1/conversations/:id 一致。
   *
   * Chatwoot 前端 actionCable.js#onMessageCreated 直接解构 `data.conversation.last_activity_at`
   * 用来把会话上浮，缺这个对象每条真实消息都会抛 TypeError。这里复用
   * conversationToChatwoot（含 store 的 id 映射、会话状态、inbox 与 sender），
   * 只把活跃时间对齐到本次消息的 occurredAt 秒——会话摘要缓存（3s）可能还没刷新到这条消息。
   *
   * @param {{conversationUuid: string, summary: object|null, message: object,
   *   chatwootMessage: object, inboxId: number}} params
   */
  function conversationForMessage({ conversationUuid, summary, message, chatwootMessage, inboxId }) {
    const uuid = String(conversationUuid);
    const occurredAt = messageOccurredAt(message);
    const base = summary && typeof summary === 'object' ? summary : { id: uuid };
    const conversation = conversationToChatwoot(
      occurredAt === null || occurredAt === '' ? base : { ...base, lastMessageAt: occurredAt },
      {
        store,
        state: store.getConversationState(uuid),
        inboxId,
        lastMessage: chatwootMessage,
        // 本事件的这条消息就是最新消息：用它更新未读判断（入站且晚于已读时间 → 未读）。
        lastMessageDirection: message?.direction ?? null,
        ...(typeof store.getConversationReadState === 'function'
          ? { readState: store.getConversationReadState(uuid) }
          : {}),
      },
    );
    if (occurredAt !== null && occurredAt !== '') {
      const lastAt = toEpochSec(occurredAt, conversation.last_activity_at);
      if (Number.isFinite(lastAt) && lastAt > 0) {
        conversation.last_activity_at = lastAt;
        conversation.timestamp = lastAt;
        conversation.last_message_at = lastAt;
        conversation.updated_at = lastAt;
      }
    }
    return conversation;
  }

  /**
   * command.status 的 messageId → 完整 Chatwoot 消息：优先用事件流里刚见过的快照，
   * 其次回读一次 AllBot 会话时间线。读不到就返回 null（调用方跳过推送）。
   * forceReadBack=true 时跳过缓存，用于缓存消息缺详细投递原因时回读补齐。
   */
  async function loadMessageForCommandStatus({
    mappedId, messageUuid, conversationUuid, forceReadBack = false,
  }) {
    const cached = !forceReadBack && mappedId ? messageCache.get(mappedId) : null;
    if (cached) return cached;
    if (!messageUuid || !conversationUuid || typeof allbot.conversation !== 'function') return null;
    let detail;
    try {
      detail = await allbot.conversation(String(conversationUuid), { limit: 50 });
    } catch (error) {
      log?.warn?.(`events: command.status 回读会话失败（${conversationUuid}）：${error?.code ?? error?.message}`);
      return null;
    }
    const upstream = (Array.isArray(detail?.messages) ? detail.messages : [])
      .find((item) => String(item?.messageId ?? item?.id ?? '') === String(messageUuid));
    if (!upstream) return null;
    const summary = await summaryFor(conversationUuid).catch(() => null);
    const inboxId = summary && hasInboxInfo(summary) ? inboxIdFor(summary, store) : 0;
    const mapped = messageToChatwoot(upstream, {
      conversationUuid: String(conversationUuid),
      inboxId,
      chatwootConversationId: store.idMap('conversation', String(conversationUuid)),
      store,
    });
    // 发送响应可能已用 commandId 建立了别名 id；回执必须复用同一个 id。
    const normalized = Number.isInteger(mapped.id) && mapped.id > 0 && mapped.id !== mappedId
      ? { ...mapped, id: mappedId }
      : mapped;
    rememberMessage(normalized);
    return normalized;
  }

  /**
   * AllBot `command.status` → Chatwoot `message.updated`（设计 §4.3）。
   *
   * 状态映射：console_delivery 原样保留 AllBot 语义（accepted → submitted，
   * queued/sending/submitted/failed/unknown/retry_wait/expired 原样）；
   * Chatwoot status 仅作兼容层：submitted/accepted/queued/sending/retry_wait/unknown
   * → sent，failed/expired → failed。权威展示看 console_delivery。
   * 任意非 submitted 状态带 error.code 都写入 console_delivery_error（含 unknown）；
   * failed/expired 无 error 时回退「发送失败」。AllBot 的泛化公开码
   * （OUTCOME_UNKNOWN / SEND_RETRY / SEND_FAILED）不直接覆盖详细原因：
   * 优先保留消息上已有的详细 error，其次回读会话取 delivery.error，最后才回退泛化码。
   *
   * 只有水合出完整消息（正文/附件、message_type、sender 等）才返回
   * message.updated；水合失败返回 null，由 onUpstreamEvent 跳过推送——否则
   * 只有 {id,status,content_attributes} 的半成品会被 UI 整条替换、冲掉正文。
   */
  async function mapCommandStatusMessage(payload) {
    const envelope = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const data = envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? envelope.data
      : envelope;
    const rawStatus = (scalarText(data.status, { max: 40 }) ?? '').toLowerCase();
    const errorCode = deliveryErrorText(data.error ?? data.errorCode ?? null);
    // 源头备注（WP-DOUYIN 的 rpa_native_quote 等）可能随发送响应/事件透传；
    // map.mjs 的通用 resolveConsoleDelivery 不认识这类成功备注，不能在重算时丢。
    const eventNote = scalarText(
      data.note
        ?? data.deliveryNote
        ?? data.console_delivery_note
        ?? data.delivery?.note
        ?? null,
      { max: 200 },
    );
    const commandId = scalarText(data.commandId ?? envelope.commandId, { max: 200 });
    const messageUuid = scalarText(envelope.messageId ?? data.messageId, { max: 200 });
    const conversationUuid = scalarText(
      envelope.conversationId
        ?? data.conversationId
        ?? data.conversation?.conversationId,
      { max: 200 },
    );

    // commandId 别名必须在 messageId 的确定性 id 之前：发送响应只拿到 commandId 时，
    // 两处必须落在同一个 Chatwoot 数字 id 上（否则 UI 认不出同一条消息）。
    const mappedId = (commandId ? commandMessageIdOf(commandId, store) : null)
      ?? (messageUuid ? store.idMap('message', messageUuid) : null);
    if (!Number.isInteger(mappedId) || mappedId <= 0) {
      // 无法定位消息时原样透传，绝不凭空造一个消息 id 推给 UI。
      return { type: 'command.status', data: envelope };
    }

    let conversationId = conversationUuid
      ? store.idMap('conversation', String(conversationUuid))
      : 0;
    const cachedBase = mappedId ? messageCache.get(mappedId) : null;
    const base = await loadMessageForCommandStatus({ mappedId, messageUuid, conversationUuid });
    if (!base || !isCompleteChatwootMessage(base)) {
      log?.warn?.(
        `events: command.status 无法水合完整消息，跳过推送（commandId=${commandId ?? '-'}, `
        + `messageId=${messageUuid ?? '-'}, conversation=${conversationUuid ?? '-'}）`,
      );
      return null;
    }
    if (!conversationId && Number.isInteger(base?.conversation_id) && base.conversation_id > 0) {
      conversationId = base.conversation_id;
    }
    let sourceNote = commandDeliveryNoteOf(base);
    if (eventNote) sourceNote = eventNote;

    // failed 是终态失败；expired 表示命令已过期、不可能再投递，也必须是失败。
    // error.code 只在状态本身未知（或没有 status）时作为失败兜底，避免把
    // retry_wait 携带的上次错误码、unknown 的 LEASE_EXPIRED 误报成终态失败。
    const isFailed = chatwootStatusForDelivery(rawStatus) === 'failed'
      || (errorCode !== null && !KNOWN_COMMAND_STATUSES.has(rawStatus));
    // 交给 map.mjs 的统一投递规则归一化；未知状态只有在带 error.code 时才兜底成 failed。
    const resolveStatus = consoleDeliveryForStatus(rawStatus) ?? (isFailed ? 'failed' : null);

    const contentAttributes = {
      ...(base && base.content_attributes && typeof base.content_attributes === 'object'
        ? base.content_attributes
        : {}),
    };
    // 没有可识别的 status 时保留缓存里已有的投递语义与错误原因，不做无依据的清除。
    if (resolveStatus) {
      const existingError = commandDeliveryErrorOf(base);
      const existingNote = commandDeliveryNoteOf(base);
      const existingDelivery = scalarText(contentAttributes.console_delivery, { max: 40 });
      // 已水合消息是否已证明「平台已接收但无回执」：map 会写 accepted_unconfirmed
      // note；同时兼容旧缓存里 unknown 且没有任何 error 的形状。
      let acceptedUnconfirmed = existingNote === ACCEPTED_UNCONFIRMED_NOTE
        || (existingDelivery === 'unknown' && !existingError);
      let deliveryError = null;
      const rawConsoleDelivery = consoleDeliveryForStatus(rawStatus);

      if (rawConsoleDelivery === 'unknown') {
        if (errorCode !== null && !isGenericCommandErrorCode(errorCode)) {
          // 事件带具体错误码（如 LEASE_EXPIRED）：unknown + 原因。
          deliveryError = errorCode;
        } else if (isGenericCommandErrorCode(errorCode)) {
          // 泛化公开码（OUTCOME_UNKNOWN）：按已水合/回读消息的真实 delivery.error 判断：
          // 有详细 error → unknown + error；无 error 且确认是已接收无回执 → submitted；
          // 两者都拿不到时保守保留 unknown + 泛化码。
          let detailed = existingError && !isGenericCommandErrorCode(existingError)
            ? existingError
            : null;
          if (!detailed && !acceptedUnconfirmed && cachedBase) {
            const fresh = await loadMessageForCommandStatus({
              mappedId,
              messageUuid,
              conversationUuid,
              forceReadBack: true,
            });
            const freshError = commandDeliveryErrorOf(fresh);
            if (freshError && !isGenericCommandErrorCode(freshError)) detailed = freshError;
            const freshNote = commandDeliveryNoteOf(fresh);
            if (freshNote && freshNote !== ACCEPTED_UNCONFIRMED_NOTE) sourceNote = freshNote;
            if (commandDeliveryNoteOf(fresh) === ACCEPTED_UNCONFIRMED_NOTE) {
              acceptedUnconfirmed = true;
            }
          }
          if (detailed) deliveryError = detailed;
          else if (acceptedUnconfirmed) deliveryError = null;
          else deliveryError = errorCode;
        } else {
          // 事件没有 error.code：保留已有原因；已有 accepted_unconfirmed 时交给统一规则归一。
          deliveryError = existingError;
        }
      } else if (rawConsoleDelivery === 'submitted') {
        deliveryError = null;
      } else if (errorCode !== null && !isGenericCommandErrorCode(errorCode)) {
        // 事件带了具体错误码（如 PROVIDER_SEND_FAILED / LEASE_EXPIRED）时优先采用。
        deliveryError = errorCode;
      } else if (isGenericCommandErrorCode(errorCode)) {
        // 泛化公开码（OUTCOME_UNKNOWN / SEND_RETRY / SEND_FAILED）只是兜底：
        // 先保留消息上已有的详细原因，其次回读 AllBot 会话取 delivery.error，
        // 两者都拿不到时才回退泛化码。
        let detailed = existingError && !isGenericCommandErrorCode(existingError)
          ? existingError
          : null;
        if (!detailed && cachedBase) {
          const fresh = await loadMessageForCommandStatus({
            mappedId,
            messageUuid,
            conversationUuid,
            forceReadBack: true,
          });
          const freshError = commandDeliveryErrorOf(fresh);
          if (freshError && !isGenericCommandErrorCode(freshError)) detailed = freshError;
          const freshNote = commandDeliveryNoteOf(fresh);
          if (freshNote && freshNote !== ACCEPTED_UNCONFIRMED_NOTE) sourceNote = freshNote;
        }
        deliveryError = detailed ?? errorCode;
      } else {
        // 事件没有 error.code：保留已有原因，不无依据删除。
        deliveryError = existingError;
      }

      // 唯一归一化规则：unknown 且 error 为空 → submitted + accepted_unconfirmed；
      // 带 error 的 unknown / failed / expired 等保持原语义与错误原因。
      const resolved = resolveConsoleDelivery(resolveStatus, deliveryError);
      if (resolved.delivery) {
        contentAttributes.console_delivery = resolved.delivery;
        // 成功/发送中的源头自定义备注（如 rpa_native_quote）优先于通用规则：
        // submitted 时不能把它覆盖成 accepted_unconfirmed，也不能直接删除；
        // failed / expired / 带 error 的 unknown 仍清空备注并保留失败+错误原因。
        const keepSourceNote = ['submitted', 'queued', 'sending', 'retry_wait']
          .includes(resolved.delivery)
          && sourceNote
          && sourceNote !== ACCEPTED_UNCONFIRMED_NOTE;
        const nextNote = keepSourceNote ? sourceNote : resolved.note;
        if (nextNote) contentAttributes.console_delivery_note = nextNote;
        else delete contentAttributes.console_delivery_note;
        if (resolved.errorText) contentAttributes.console_delivery_error = resolved.errorText;
        else delete contentAttributes.console_delivery_error;
      }
    }

    const message = {
      ...base,
      id: mappedId,
      status: isFailed ? 'failed' : 'sent',
      content_attributes: contentAttributes,
    };
    if (!Number.isInteger(message.conversation_id) || message.conversation_id <= 0) {
      message.conversation_id = conversationId;
    }
    rememberMessage(message);

    return {
      type: 'message.updated',
      data: {
        conversation_id: conversationId,
        message,
      },
    };
  }

  /**
   * SSE 事件里的 AMS 消息可能没带 quoted 预览（AllBot 只在会话接口补）。
   * 带 replyTo 时回读一次同会话消息，拿到 AllBot 已解析好的 quoted（内部 messageId + 原文）。
   */
  async function hydrateQuotedPreview(message, conversationUuid) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
    if (!message.replyTo || message.quoted || !conversationUuid) return message;
    if (typeof allbot?.conversation !== 'function') return message;
    try {
      const detail = await allbot.conversation(String(conversationUuid), { limit: 50 });
      const list = Array.isArray(detail?.messages) ? detail.messages : [];
      const self = list.find(item =>
        (message.messageId && item?.messageId === message.messageId)
        || (message.nativeId && item?.nativeId === message.nativeId));
      if (self?.quoted) return { ...message, quoted: self.quoted };
      const replyTo = message.replyTo;
      const ids = [replyTo.messageId, replyTo.nativeMessageId]
        .filter(Boolean)
        .map(value => String(value));
      const target = list.find(item =>
        ids.includes(String(item?.messageId ?? ''))
        || ids.includes(String(item?.nativeId ?? '')));
      if (target) {
        return {
          ...message,
          quoted: {
            messageId: target.messageId ?? target.id ?? null,
            nativeId: target.nativeId ?? null,
            direction: target.direction ?? null,
            senderName: target.senderName ?? target.sender?.name ?? null,
            text: target.text ?? '',
            segments: Array.isArray(target.segments) ? target.segments : [],
          },
        };
      }
    } catch (error) {
      log?.warn?.(`events: 引用预览回读失败（${conversationUuid}）：${error?.code ?? error?.message}`);
    }
    return message;
  }

  async function mapEnvelope(envelope, eventName) {
    const payload = envelope && typeof envelope === 'object' ? envelope : {};

    if (eventName === 'command.status') {
      return mapCommandStatusMessage(payload);
    }

    if (MESSAGE_EVENTS.has(eventName)) {
      const message = payload.data && typeof payload.data === 'object' ? payload.data : {};
      const conversationUuid = payload.conversationId
        ?? message.conversationId
        ?? payload.messageRef?.conversationId
        ?? payload.data?.conversationId
        ?? null;
      let summary = null;
      let inboxId = 0;
      if (conversationUuid) {
        summary = await summaryFor(conversationUuid);
        if (summary && hasInboxInfo(summary)) inboxId = inboxIdFor(summary, store);
      }
      const chatwootConversationId = conversationUuid
        ? store.idMap('conversation', String(conversationUuid))
        : 0;
      const hydratedMessage = await hydrateQuotedPreview(message, conversationUuid);
      const chatwootMessage = messageToChatwoot(
        { ...hydratedMessage, conversationId: hydratedMessage.conversationId ?? conversationUuid },
        {
          conversationUuid: conversationUuid ? String(conversationUuid) : '',
          inboxId,
          chatwootConversationId,
          store,
        },
      );
      // 供后续 command.status 回执复用完整消息（正文/发送者/附件不被状态更新冲掉）。
      rememberMessage(chatwootMessage);
      const data = {
        conversation_id: chatwootConversationId,
        message: chatwootMessage,
      };
      if (conversationUuid && MESSAGE_EVENTS_WITH_CONVERSATION.has(eventName)) {
        if (isUsableSummary(summary)) {
          const conversation = conversationForMessage({
            conversationUuid: String(conversationUuid),
            summary,
            message,
            chatwootMessage,
            inboxId,
          });
          data.conversation = conversation;
          // Chatwoot 的真实载荷里，message.created 的 data 就是「消息对象本身 +
          // 内嵌 conversation」（dashboard 的 ADD_MESSAGE 也是读 message.conversation），
          // 而 UI 的 standalone/actioncable-poll 分发前会解包 data.message。会话快照
          // 必须同时挂在消息上，否则 onMessageCreated 解构 data.conversation 仍会 TypeError。
          // 用浅拷贝承载内嵌会话：conversation.messages[0] 是未内嵌的同一消息，
          // 避免 message ↔ conversation 循环引用导致 JSON.stringify 失败。
          data.message = { ...chatwootMessage, conversation };
        } else {
          // 摘要始终拿不到时，不带退化的 conversation（inbox_id=0 / sender=uuid）：
          // 消息事件本身照常推送，UI 收到后会用消息里的 conversation_id 更新已有会话，
          // 新会话则由 UI 触发一次列表刷新补齐。
          log?.warn?.(
            `events: ${eventName} 缺少可用会话摘要（${conversationUuid}），不附带 conversation 快照`,
          );
        }
      }
      return {
        type: eventName,
        data,
      };
    }

    if (eventName === 'conversation.updated') {
      const conversationUuid = payload.conversationId
        ?? payload.conversation?.id
        ?? payload.data?.conversationId
        ?? payload.data?.id
        ?? null;
      if (!conversationUuid) return { type: eventName, data: payload };
      const summary = await summaryFor(conversationUuid);
      if (!isUsableSummary(summary)) {
        log?.warn?.(
          `events: conversation.updated 缺少可用会话摘要（${conversationUuid}），跳过推送`,
        );
        return null;
      }
      const state = store.getConversationState(String(summary.id));
      return {
        type: eventName,
        data: {
          conversation: conversationToChatwoot(summary, {
            store,
            state,
            inboxId: inboxIdFor(summary, store),
            ...(typeof store.getConversationReadState === 'function'
              ? { readState: store.getConversationReadState(String(summary.id)) }
              : {}),
          }),
        },
      };
    }

    return { type: eventName, data: payload };
  }

  async function onUpstreamEvent({ event, data, eventId }) {
    const eventIdNumber = Number.isInteger(eventId) ? eventId : toInt(data?.cursor, null);
    let mapped;
    try {
      mapped = await mapEnvelope(data, event);
    } catch (error) {
      log?.warn?.(`events: 事件映射失败（${event}）：${error?.message ?? error}`);
      // 不把原始上游载荷当正常事件推给 UI：原始载荷没有 account_id，会被
      // UI 的 isAValidEvent 丢弃；已知消息事件宁可不推半成品，也不推坏数据。
      return;
    }
    // 水合失败（或其它明确不安全的映射）返回 null：跳过推送而不是发半成品事件。
    if (!mapped) return;
    push({
      type: mapped.type,
      data: mapped.data,
      eventId: eventIdNumber,
      at: new Date().toISOString(),
    });
  }

  // 后台订阅：失败由 AllBotClient 自己按 2s→30s 退避重连，这里不阻塞、不抛出。
  function startWatching({ after } = {}) {
    if (stopped) return null;
    if (subscription) return subscription;
    subscription = allbot.subscribe((payload) => onUpstreamEvent(payload), {
      ...(Number.isInteger(after) ? { after } : {}),
    });
    return subscription;
  }

  function waitForEvents(after, waitMs) {
    const existing = eventsAfter(after);
    if (existing.length > 0) return Promise.resolve(existing);
    return new Promise((resolve) => {
      let done = false;
      const waiter = {
        after,
        resolve: () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(eventsAfter(after));
        },
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        waiters.delete(waiter);
        resolve([]);
      }, waitMs);
      timer.unref?.();
      waiters.add(waiter);
    });
  }

  function attachSse(req, res, after) {
    res.writeHead(200, SSE_HEADERS);
    res.flushHeaders?.();
    res.write('retry: 2000\n\n');

    for (const entry of eventsAfter(after)) writeEvent(res, entry);

    const client = { res, after: Number.isFinite(after) ? after : cursor };
    sseClients.add(client);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    function cleanup() {
      clearInterval(heartbeat);
      sseClients.delete(client);
    }
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  async function handleEvents(req, res) {
    const query = req.query ?? {};
    const accept = String(req.headers?.accept ?? '');
    const rawAfter = req.headers['last-event-id'] ?? query.after;
    const after = rawAfter === undefined || rawAfter === null || rawAfter === ''
      ? cursor
      : toInt(rawAfter, cursor);

    startWatching();

    if (accept.includes('text/event-stream')) {
      attachSse(req, res, after);
      return;
    }

    const waitSec = Math.min(MAX_WAIT_SEC, Math.max(0, toInt(query.wait, DEFAULT_WAIT_SEC)));
    const events = await waitForEvents(after, waitSec * 1000);
    sendJson(res, 200, {
      ok: true,
      cursor: events.length > 0 ? events[events.length - 1].eventId : after,
      events: events.map((entry) => ({ type: entry.type, data: entry.data, eventId: entry.eventId })),
    });
  }

  async function handleSend(req, res) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawId = body.conversationId ?? body.conversation_id;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (rawId === undefined || rawId === null || rawId === '') {
      fail(res, 400, 'INVALID_INPUT', '缺少 conversationId');
      return;
    }
    if (text === '') {
      fail(res, 400, 'TEXT_REQUIRED', '消息内容不能为空');
      return;
    }

    let conversationUuid;
    if (typeof rawId === 'number' || /^\d+$/.test(String(rawId))) {
      conversationUuid = store.uuidOf('conversation', Number(rawId));
      if (!conversationUuid) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', '会话不存在');
        return;
      }
    } else {
      conversationUuid = String(rawId);
    }

    // 与 Chatwoot `/messages` 共用唯一构造器：引用/媒体/幂等/失败语义完全一致。
    // 快捷发送接受可选的 echo_id / idempotencyKey 作为本次 attempt 身份；
    // 都没有时由 buildOutboundBody 每次随机 UUID，绝不做内容去重。
    const outboundInput = { content: text };
    const echoId = scalarText(body.echo_id ?? body.echoId, { max: 200 });
    const attemptKey = scalarText(body.idempotencyKey ?? body.idempotency_key, { max: 200 });
    if (echoId) outboundInput.echo_id = echoId;
    if (attemptKey) outboundInput.idempotency_key = attemptKey;
    let sent;
    try {
      sent = await sendViaAllBot({
        body: outboundInput,
        uuid: conversationUuid,
        store,
        allbot,
        log,
      });
    } catch (error) {
      if (error instanceof SendError) {
        sendJson(res, error.status, {
          ok: false,
          error: error.message,
          code: error.code,
          ...(error.commandId !== undefined ? { commandId: error.commandId } : {}),
          ...(error.hint !== undefined ? { hint: error.hint } : {}),
        });
        return;
      }
      upstreamFailure(res, error, '发送消息');
      return;
    }

    const summary = await summaryFor(conversationUuid).catch(() => null);
    const inboxId = summary && hasInboxInfo(summary) ? inboxIdFor(summary, store) : 0;
    const chatwootConversationId = store.idMap('conversation', conversationUuid);
    const outbound = sent.outbound ?? {};
    const message = messageToChatwoot({
      messageId: sent.identityUuid,
      ...(sent.commandId ? { commandId: sent.commandId } : {}),
      delivery: { status: sent.delivery, error: sent.deliveryError ?? null },
      direction: 'outbound',
      text: outbound.text ?? text,
      segments: [{ type: 'text', text: outbound.text ?? text }],
      occurredAt: new Date().toISOString(),
      sender: { senderId: 'self', name: '本地管理员' },
    }, {
      conversationUuid,
      inboxId,
      chatwootConversationId,
      store,
    });
    if (Number.isInteger(sent.chatwootMessageId) && sent.chatwootMessageId > 0) {
      message.id = sent.chatwootMessageId;
    }
    message.content_attributes ??= {};
    if (sent.commandId) message.content_attributes.console_command_id = sent.commandId;
    message.content_attributes.console_delivery = sent.delivery;
    if (sent.deliveryError) {
      message.content_attributes.console_delivery_error = sent.deliveryError;
    } else {
      delete message.content_attributes.console_delivery_error;
    }
    if (sent.deliveryNote) {
      message.content_attributes.console_delivery_note = sent.deliveryNote;
    } else {
      delete message.content_attributes.console_delivery_note;
    }

    sendJson(res, 200, {
      ok: true,
      message,
      commandId: sent.commandId,
      delivery: sent.delivery,
    });
  }

  return {
    handleEvents,
    handleSend,
    startWatching,
    stop() {
      stopped = true;
      subscription?.stop?.();
      subscription = null;
      for (const client of [...sseClients]) sseClients.delete(client);
    },
    get cursor() {
      return cursor;
    },
    get lastEventAt() {
      return lastEventAt;
    },
    get watching() {
      return Boolean(subscription?.connected) || Boolean(allbot.watching);
    },
    /** 测试与内部调试用：手工注入一条上游事件。 */
    inject(payload) {
      return onUpstreamEvent(payload);
    },
  };
}

export function register({ route, config, store, allbot, log, onShutdown }) {
  if (!allbot) throw new Error('events 路由模块需要 allbot 客户端');
  const hub = createEventHub({ store, allbot, log });

  route('GET', '/api/console/events', async (req, res) => hub.handleEvents(req, res));
  route('POST', '/api/console/actions/send', async (req, res) => hub.handleSend(req, res));

  // 后台订阅：不 await，不阻塞 server 监听。
  setImmediate(() => {
    try {
      hub.startWatching();
    } catch (error) {
      log?.warn?.(`events: 订阅启动失败：${error?.message ?? error}`);
    }
  });

  // 后台 SSE 订阅必须在 adapter close 时停止，否则测试/脚本进程无法退出。
  if (typeof onShutdown === 'function') onShutdown(() => hub.stop());

  if (typeof config?.onEventHubReady === 'function') {
    try {
      config.onEventHubReady(hub);
    } catch {
      // 可选钩子
    }
  }

  return hub;
}
