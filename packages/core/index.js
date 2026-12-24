// AllBot core：统一消息模型 + 渠道注册表 + 事件总线 + 去重。
// 铁律：去重 / 会话键 / 统计 / 串行归这里，provider 只做平台翻译。

import {
  DIRECTIONS,
  deriveText,
  mediaFromSegments,
  normalizeInboundSegments,
  prepareAmsDelivery,
  validateExtensions,
  validateReplyTo,
} from './ams.js';
import { normalizeAccessDeclaration, resolveAccessType } from '../contracts/index.js';
import { createDefaultAccessRegistry, createIngressPipeline } from '../access/index.js';
import { buildMessageLogEntry, createMessageLog } from '../message-log/index.js';

export {
  AMS_VERSION,
  SEGMENT_TYPES,
  OUTBOUND_SEGMENT_TYPES,
  DIRECTIONS,
  FALLBACK_POLICIES,
  MEDIA_KINDS,
  CONVERSATION_KINDS,
  VISIBILITIES,
  REPLY_MODES,
  AmsValidationError,
  deriveText,
  applyFallbackSegments,
  prepareAmsDelivery,
  mediaFromSegments,
  normalizeInboundSegments,
  validateOutboundSegments,
  validateReplyTo,
  validateMediaRef,
  validateExtensions,
  normalizeAmsMessage,
  normalizeAmsOutgoing,
  validateAmsCapability,
} from './ams.js';

export const WAY = Object.freeze({
  official: 'official',
  protocol: 'protocol',
  cli: 'cli',
  automation: 'automation',
  webhook: 'webhook',
});

export const STATUS = Object.freeze({
  implemented: 'implemented',
  planned: 'planned',
  unavailable: 'unavailable',
});

export const RISK = Object.freeze({
  none: 'none',
  low: 'low',
  medium: 'medium',
  high: 'high',
});

const WAY_VALUES = new Set(Object.values(WAY));
const STATUS_VALUES = new Set(Object.values(STATUS));
const RISK_VALUES = new Set(Object.values(RISK));
const LOGIN_KINDS = new Set(['qr', 'credentials', 'external']);
const CHAT_TYPES = new Set(['dm', 'group']);
// AMS §14.2：事件类型使用 `<domain>.<action>`；message.created 只能走消息通道。
const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$/;
const INTERACTION_KINDS = new Set(['card_action', 'button', 'menu', 'feedback']);
const MAX_EVENT_DATA_BYTES = 32 * 1024;

// 这些能力字段由 provider 自描述，core 只做浅校验与透传。
const EXTRA_CAPABILITY_KEYS = [
  'segments',
  'custom',
  'extensions',
  'mentions',
  'reply',
  'events',
  'edit',
  'delete',
  'read',
  'maxTextLength',
  'maxSegments',
  'reliability',
];

export class InvalidMessageError extends Error {
  constructor(message, code = 'INVALID_MESSAGE') {
    super(message);
    this.name = 'InvalidMessageError';
    this.code = code;
  }
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function buildCapabilities(raw = {}, chatTypes = [], media = {}) {
  const capabilities = {
    chatTypes: Object.freeze([...chatTypes]),
    media: Object.freeze({
      inbound: Object.freeze([...(media.inbound ?? [])]),
      outbound: Object.freeze([...(media.outbound ?? [])]),
    }),
  };
  for (const key of EXTRA_CAPABILITY_KEYS) {
    if (raw[key] !== undefined) capabilities[key] = raw[key];
  }
  return capabilities;
}

// 定义并校验 provider。缺字段直接抛，防止半成品混进注册表。
export function defineProvider(spec) {
  requireValue(spec && typeof spec === 'object', 'provider spec 必须是对象');
  requireValue(isNonEmptyString(spec.id), 'provider.id 必填');
  requireValue(isNonEmptyString(spec.label), 'provider.label 必填');
  requireValue(isNonEmptyString(spec.platform), 'provider.platform 必填');
  requireValue(WAY_VALUES.has(spec.way), `provider.way 非法：${spec.way}`);

  const status = spec.status ?? STATUS.implemented;
  const risk = spec.risk ?? RISK.none;
  requireValue(STATUS_VALUES.has(status), `provider.status 非法：${status}`);
  requireValue(RISK_VALUES.has(risk), `provider.risk 非法：${risk}`);

  requireValue(spec.login && LOGIN_KINDS.has(spec.login.kind), 'provider.login.kind 必须是 qr / credentials / external');
  const chatTypes = spec.capabilities?.chatTypes;
  requireValue(Array.isArray(chatTypes) && chatTypes.length > 0, 'provider.capabilities.chatTypes 必填');
  for (const type of chatTypes) {
    requireValue(CHAT_TYPES.has(type), `provider.capabilities.chatTypes 非法：${type}`);
  }

  const media = spec.capabilities?.media ?? {};
  requireValue(Array.isArray(media.inbound ?? []), 'provider.capabilities.media.inbound 必须是数组');
  requireValue(Array.isArray(media.outbound ?? []), 'provider.capabilities.media.outbound 必须是数组');

  const events = spec.capabilities?.events;
  if (events !== undefined) {
    requireValue(events && typeof events === 'object' && !Array.isArray(events), 'provider.capabilities.events 必须是对象');
    if (events.receive !== undefined) {
      requireValue(Array.isArray(events.receive), 'provider.capabilities.events.receive 必须是数组');
      for (const type of events.receive) {
        requireValue(typeof type === 'string' && EVENT_TYPE_PATTERN.test(type),
          `provider.capabilities.events.receive 非法：${type}`);
      }
    }
    if (events.interactions !== undefined) {
      requireValue(Array.isArray(events.interactions), 'provider.capabilities.events.interactions 必须是数组');
      for (const kind of events.interactions) {
        requireValue(INTERACTION_KINDS.has(kind), `provider.capabilities.events.interactions 非法：${kind}`);
      }
    }
  }

  // 入站媒体按需下载：native 引用没有 URL 时，页面通过 provider.media.fetch 取回字节。
  if (spec.media !== undefined) {
    requireValue(spec.media && typeof spec.media === 'object', 'provider.media 必须是对象');
    requireValue(typeof spec.media.fetch === 'function', 'provider.media.fetch 必须是函数');
  }

  // 群成员目录是可选能力；页面 @ 选择器通过 provider.directory.list 读取。
  if (spec.directory !== undefined) {
    requireValue(spec.directory && typeof spec.directory === 'object', 'provider.directory 必须是对象');
    requireValue(typeof spec.directory.list === 'function', 'directory.list 必须是函数');
  }

  if (status === STATUS.implemented) {
    requireValue(typeof spec.accounts?.listAccountIds === 'function', 'implemented provider 必须有 accounts.listAccountIds');
    requireValue(typeof spec.accounts?.resolveAccount === 'function', 'implemented provider 必须有 accounts.resolveAccount');
    requireValue(typeof spec.inbound?.start === 'function', 'implemented provider 必须有 inbound.start');
    requireValue(typeof spec.outbound?.sendText === 'function', 'implemented provider 必须有 outbound.sendText');
  }
  // 账号接入与状态检测是可选能力；一旦提供，形状必须成立，避免页面拿到半成品。
  if (spec.accounts?.status !== undefined) {
    requireValue(typeof spec.accounts.status === 'function', 'accounts.status 必须是函数');
  }
  if (spec.accounts?.configPath !== undefined) {
    requireValue(typeof spec.accounts.configPath === 'function', 'accounts.configPath 必须是函数');
  }
  if (spec.accounts?.logout !== undefined) {
    requireValue(typeof spec.accounts.logout === 'function', 'accounts.logout 必须是函数');
  }
  if (spec.accounts?.launch !== undefined) {
    requireValue(typeof spec.accounts.launch === 'function', 'accounts.launch 必须是函数');
  }
  if (spec.accounts?.resolvePeerName !== undefined) {
    requireValue(typeof spec.accounts.resolvePeerName === 'function', 'accounts.resolvePeerName 必须是函数');
  }
  if (spec.directory !== undefined) {
    requireValue(spec.directory && typeof spec.directory.list === 'function', 'directory.list 必须是函数');
  }
  if (spec.accounts?.login !== undefined) {
    const login = spec.accounts.login;
    requireValue(login && typeof login === 'object', 'accounts.login 必须是对象');
    requireValue(typeof login.start === 'function', 'accounts.login.start 必填');
    requireValue(typeof login.poll === 'function', 'accounts.login.poll 必填');
    requireValue(login.submit === undefined || typeof login.submit === 'function', 'accounts.login.submit 必须是函数');
    requireValue(login.cancel === undefined || typeof login.cancel === 'function', 'accounts.login.cancel 必须是函数');
  }

  // 渠道插件接入声明：未声明时归一化为 custom，保持旧 provider 测试与 planned 登记兼容。
  const access = normalizeAccessDeclaration(spec.access);

  return Object.freeze({
    id: spec.id,
    label: spec.label,
    platform: spec.platform,
    ...(spec.amsPlatform ? { amsPlatform: spec.amsPlatform } : {}),
    way: spec.way,
    status,
    risk,
    access,
    login: Object.freeze({ ...spec.login }),
    capabilities: Object.freeze(buildCapabilities(spec.capabilities, chatTypes, media)),
    accounts: spec.accounts,
    ...(spec.directory ? { directory: spec.directory } : {}),
    inbound: spec.inbound,
    outbound: spec.outbound,
    ...(spec.media ? { media: Object.freeze({ fetch: spec.media.fetch }) } : {}),
    ...(spec.directory ? { directory: spec.directory } : {}),
    note: spec.note,
    source: spec.source ?? '',
  });
}

// 把平台草稿规范化为统一消息模型。缺 messageId 直接抛，由 Hub 统一计入 rejected。
export function normalizeInbound(provider, accountId, draft, { now = Date.now } = {}) {
  requireValue(draft && typeof draft === 'object', '消息草稿必须是对象');

  const messageId = draft.messageId ?? draft.id;
  if (!isNonEmptyString(String(messageId ?? ''))) {
    throw new InvalidMessageError('messageId 必填，拿不到就拒收', 'MISSING_MESSAGE_ID');
  }

  const sessionId = draft.sessionId ?? draft.conversationId;
  if (!isNonEmptyString(String(sessionId ?? ''))) {
    throw new InvalidMessageError('sessionId 必填', 'MISSING_SESSION_ID');
  }

  const messageType = draft.messageType ?? 'dm';
  if (!CHAT_TYPES.has(messageType)) {
    throw new InvalidMessageError(`messageType 非法：${messageType}`, 'INVALID_MESSAGE_TYPE');
  }

  const sender = draft.sender ?? { id: draft.senderId ?? '' };
  const direction = draft.direction ?? (draft.isSelf ? 'outbound' : 'inbound');
  if (!DIRECTIONS.includes(direction)) {
    throw new InvalidMessageError(`direction 非法：${direction}`, 'INVALID_DIRECTION');
  }

  const isAms = draft.segmentsFormat === 'ams';
  const segments = isAms
    ? normalizeInboundSegments(draft.segments ?? [], { direction })
    : (Array.isArray(draft.segments) ? draft.segments : []);
  // AMS §9.3：扩展必须自描述；core 负责校验并原样保留，不透传裸键。
  const extensions = draft.extensions !== undefined
    ? validateExtensions(draft.extensions)
    : draft.extensions;
  // 与 normalizeAmsMessage 共用 replyTo 校验；时间仍由 provider 归一化，
  // 不因为平台时间格式异常而拒收整条消息。
  const replyTo = isAms && draft.replyTo !== undefined && draft.replyTo !== null
    ? validateReplyTo(draft.replyTo)
    : draft.replyTo;
  const timestamp = draft.timestamp ?? new Date(now()).toISOString();

  return {
    platform: provider.platform,
    channel: provider.id,
    way: provider.way,
    accountId,
    messageType,
    sessionId: String(sessionId),
    sessionKey: `${provider.id}:${messageType}:${sessionId}`,
    messageId: String(messageId),
    sender: {
      id: String(sender?.id ?? ''),
      ...(sender?.name ? { name: String(sender.name) } : {}),
    },
    // AMS §5.3：有 segments 时 text 必须由同一函数确定性生成；
    // messageStr 只在没有段时兜底，避免平台文案和富媒体段不一致。
    messageStr: isAms
      ? (segments.length > 0 ? deriveText(segments) : String(draft.messageStr ?? ''))
      : String(draft.messageStr ?? draft.text ?? ''),
    segments,
    media: Array.isArray(draft.media)
      ? draft.media
      : (isAms ? mediaFromSegments(segments) : []),
    direction,
    isSelf: Boolean(draft.isSelf ?? false),
    threadId: draft.threadId ?? null,
    ...(replyTo ? { replyTo } : {}),
    ...(extensions ? { extensions } : {}),
    timestamp,
    raw: draft.raw ?? null,
  };
}

export function normalizeEvent(provider, accountId, draft, { now = Date.now, connectionId = null } = {}) {
  requireValue(draft && typeof draft === 'object', '事件草稿必须是对象');

  const eventId = draft.eventId ?? draft.id;
  if (!isNonEmptyString(String(eventId ?? ''))) {
    throw new InvalidMessageError('eventId 必填，拿不到就拒收', 'MISSING_EVENT_ID');
  }

  const eventType = draft.eventType;
  if (!isNonEmptyString(String(eventType ?? ''))
    || !EVENT_TYPE_PATTERN.test(String(eventType))
    || eventType === 'message.created') {
    throw new InvalidMessageError(`eventType 非法：${eventType}`, 'INVALID_EVENT_TYPE');
  }

  const data = draft.data === undefined ? {} : draft.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new InvalidMessageError('event.data 必须是对象', 'INVALID_EVENT_DATA');
  }
  // 与 platform.event.payload 的上限一致，防止单条事件撑爆 event_log。
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_EVENT_DATA_BYTES) {
    throw new InvalidMessageError('event.data 超过 32 KiB', 'EVENT_DATA_TOO_LARGE');
  }

  const conversation = draft.conversation;
  if (conversation !== undefined && conversation !== null) {
    if (!conversation || typeof conversation !== 'object'
      || !CHAT_TYPES.has(conversation.kind)
      || !isNonEmptyString(String(conversation.nativeId ?? ''))) {
      throw new InvalidMessageError('event.conversation 非法', 'INVALID_EVENT_CONVERSATION');
    }
  }

  return {
    protocolVersion: '1.0',
    eventId: String(eventId),
    eventType,
    // 无 store 时也必须给出稳定的连接标识，满足事件信封的必填字段。
    source: { channelId: provider.id, connectionId: connectionId ?? `${provider.id}:${accountId}` },
    ...(draft.occurredAt ? { occurredAt: String(draft.occurredAt) } : {}),
    receivedAt: new Date(now()).toISOString(),
    ...(conversation ? {
      conversation: {
        kind: conversation.kind,
        nativeId: String(conversation.nativeId),
        threadId: conversation.threadId ?? null,
      },
    } : {}),
    ...(draft.messageRef ? { messageRef: { ...draft.messageRef } } : {}),
    data,
  };
}

function createStats() {
  return {
    inbound: 0,
    rejected: 0,
    deduped: 0,
    outbound: 0,
    failed: 0,
    events: 0,
    eventsRejected: 0,
    eventsDeduped: 0,
  };
}

export function createHub({
  dedupeTtlMs = 600000,
  dedupeMax = 20000,
  now = Date.now,
  logger = { error() {} },
  store = null,
  tenantId = 'default',
  userId = 'default',
  messageLog = null,
  accessRegistry = null,
  strictLog = false,
} = {}) {
  const providers = new Map();
  const listeners = new Set();
  const eventListeners = new Set();
  const running = new Map();
  const dedupe = new Map();
  const counters = createStats();

  // 入站统一日志与接入适配器：未显式注入时使用内存日志与默认注册表，
  // 保证消息始终经过日志层。memory 后端无需等待异步 init 即可 record，
  // 因此 createHub 仍保持同步返回。
  const log = messageLog ?? createMessageLog({ backend: 'memory' });
  const registry = accessRegistry ?? createDefaultAccessRegistry();
  const pipeline = createIngressPipeline({ registry, log, strictLog, logger, now });

  function emit(message) {
    for (const listener of listeners) {
      try {
        listener(message);
      } catch (error) {
        logger.error('消息监听器抛错', error);
      }
    }
  }

  function emitEvent(event) {
    for (const listener of eventListeners) {
      try {
        listener(event);
      } catch (error) {
        logger.error('事件监听器抛错', error);
      }
    }
  }

  // 键 = `${channel}|${accountId}|${messageId}`，TTL + 上限 LRU。
  function isDuplicate(key) {
    const current = now();
    const seenAt = dedupe.get(key);
    if (seenAt !== undefined) {
      if (current - seenAt <= dedupeTtlMs) return true;
      dedupe.delete(key);
    }
    dedupe.set(key, current);
    if (dedupe.size > dedupeMax) {
      const oldest = dedupe.keys().next().value;
      dedupe.delete(oldest);
    }
    return false;
  }

  function ingest(provider, accountId, draft) {
    // 入站主链路：先同步经过接入适配与日志层（RPA 跳过适配器），
    // 再用适配后的草稿走原有 normalizeInbound → 持久化/去重/分发。
    const ingress = pipeline.runIngress(provider, accountId, draft);
    if (!ingress.ok) {
      counters.rejected += 1;
      return { ok: false, problem: ingress.problem };
    }
    const sourceDraft = ingress.draft;

    let message;
    try {
      message = normalizeInbound(provider, accountId, sourceDraft, { now });
    } catch (error) {
      counters.rejected += 1;
      return { ok: false, problem: error.code ?? 'INVALID_MESSAGE' };
    }

    if (store) {
      try {
        const persisted = store.recordInbound({
          tenantId,
          userId,
          providerId: provider.id,
          accountId,
          eventId: sourceDraft.eventId,
          commandId: message.direction === 'outbound' && message.isSelf ? sourceDraft.commandId : undefined,
          eventType: 'message.created',
          conversation: {
            kind: message.messageType,
            nativeId: message.sessionId,
            threadId: message.threadId ?? null,
          },
          message: {
            nativeId: message.messageId,
            direction: message.direction ?? 'inbound',
            senderId: message.sender.id,
            senderName: message.sender.name,
            text: message.messageStr,
            segments: message.segments,
            media: message.media,
            occurredAt: message.timestamp,
            receivedAt: now(),
            replyTo: message.replyTo ?? null,
            extensions: message.extensions ?? {},
          },
        });

        if (!persisted.ok) {
          if (persisted.duplicate) {
            counters.deduped += 1;
            return { ok: false, problem: 'duplicate' };
          }
          counters.rejected += 1;
          return { ok: false, problem: 'STORE_ERROR' };
        }

        // 后续消息拿到了昵称，顺手回填该发送者在同会话里的旧消息。
        if (message.sender.name && typeof store.updateSenderName === 'function') {
          try {
            store.updateSenderName({
              tenantId,
              conversationId: persisted.conversationId,
              senderId: message.sender.id,
              name: message.sender.name,
            });
          } catch (error) {
            logger.error('回填发送者昵称失败', error);
          }
        }

        counters.inbound += 1;
        if (!persisted.reconciled) emit(message);
        return { ok: true, message };
      } catch (error) {
        logger.error('持久化入站失败', error);
        counters.rejected += 1;
        return { ok: false, problem: 'STORE_ERROR' };
      }
    }

    const key = `${provider.id}|${accountId}|${message.messageId}`;
    if (isDuplicate(key)) {
      counters.deduped += 1;
      return { ok: false, problem: 'duplicate' };
    }

    counters.inbound += 1;
    emit(message);
    return { ok: true, message };
  }

  // 事件与消息分开入库、分开去重、分开通知；事件不会进入聊天/自动回复管线。
  function ingestEvent(provider, accountId, draft) {
    let event;
    try {
      event = normalizeEvent(provider, accountId, draft, { now });
    } catch (error) {
      counters.eventsRejected += 1;
      return { ok: false, problem: error.code ?? 'INVALID_EVENT' };
    }

    if (store && typeof store.recordEvent === 'function') {
      try {
        const persisted = store.recordEvent({
          tenantId,
          userId,
          providerId: provider.id,
          accountId,
          eventId: event.eventId,
          eventType: event.eventType,
          conversation: event.conversation,
          messageRef: event.messageRef,
          occurredAt: event.occurredAt,
          receivedAt: event.receivedAt,
          data: event.data,
        });

        if (!persisted.ok) {
          if (persisted.duplicate) {
            counters.eventsDeduped += 1;
            return { ok: false, problem: 'duplicate' };
          }
          counters.eventsRejected += 1;
          return { ok: false, problem: 'STORE_ERROR' };
        }

        if (persisted.connectionId) event.source.connectionId = persisted.connectionId;
        counters.events += 1;
        emitEvent(event);
        return { ok: true, event };
      } catch (error) {
        logger.error('持久化事件失败', error);
        counters.eventsRejected += 1;
        return { ok: false, problem: 'STORE_ERROR' };
      }
    }

    const key = `event:${provider.id}|${accountId}|${event.eventId}`;
    if (isDuplicate(key)) {
      counters.eventsDeduped += 1;
      return { ok: false, problem: 'duplicate' };
    }

    counters.events += 1;
    emitEvent(event);
    return { ok: true, event };
  }

  function startChannel(channelId, accountId) {
    const provider = providers.get(channelId);
    if (!provider) return { ok: false, error: `未知渠道：${channelId}` };
    if (provider.status !== STATUS.implemented) {
      return { ok: false, error: `渠道未实现：${channelId}` };
    }
    if (!provider.accounts.listAccountIds().includes(accountId)) {
      return { ok: false, error: `未知账号：${accountId}` };
    }

    const key = `${channelId}|${accountId}`;
    const existing = running.get(key);
    if (existing) {
      return { ok: true, promise: existing.promise, alreadyRunning: true };
    }

    const entry = { controller: new AbortController(), promise: null };
    running.set(key, entry);

    // emit 默认发消息；emit.event 发事件。保持函数签名不变，旧 provider 无需改。
    const emitMessage = (draft) => ingest(provider, accountId, draft);
    emitMessage.event = (draft) => ingestEvent(provider, accountId, draft);

    // 同步返回；长任务交给 promise，必须挂 .catch()，否则 unhandled rejection 会杀进程。
    const promise = Promise.resolve()
      .then(() => provider.inbound.start(accountId, emitMessage, entry.controller.signal))
      .catch((error) => {
        counters.failed += 1;
        logger.error(`渠道 ${key} 异常退出`, error);
      })
      .finally(() => {
        if (running.get(key) === entry) running.delete(key);
      });

    entry.promise = promise;
    return { ok: true, promise };
  }

  function stopChannel(channelId, accountId) {
    const key = `${channelId}|${accountId}`;
    const entry = running.get(key);
    if (!entry) return { ok: true, stopped: false };
    entry.controller.abort();
    running.delete(key);
    return { ok: true, stopped: true, promise: entry.promise };
  }

  function startAll() {
    const promises = [];
    let started = 0;
    for (const provider of providers.values()) {
      if (provider.status !== STATUS.implemented) continue;
      for (const accountId of provider.accounts.listAccountIds()) {
        const result = startChannel(provider.id, accountId);
        if (result.ok) {
          started += 1;
          promises.push(result.promise);
        }
      }
    }
    return { started, promises };
  }

  function stopAll() {
    const promises = [];
    for (const entry of running.values()) {
      entry.controller.abort();
      if (entry.promise) promises.push(entry.promise);
    }
    running.clear();
    return promises;
  }

  // 出站日志是增强能力：尽力记录，但任何日志/解析异常都不能改变 send 的返回值与既有语义。
  function logOutbound(provider, channelId, accountId, peer, message, result) {
    try {
      let accessType;
      try {
        accessType = resolveAccessType(provider, { accountId, draft: message, provider });
      } catch (error) {
        logger.error('解析出站接入类型失败', error);
        return;
      }
      const segments = Array.isArray(message?.segments) ? message.segments : [];
      let text = '';
      if (typeof message?.text === 'string') text = message.text;
      else if (typeof message?.messageStr === 'string') text = message.messageStr;
      else if (segments.length > 0) text = deriveText(segments);
      const peerId = peer && typeof peer === 'object' ? (peer.id ?? peer.sessionId ?? null) : null;
      const outboundDraft = {
        messageStr: text,
        segments,
        messageId: result?.platformMessageId ?? message?.messageId ?? message?.id ?? null,
        sessionId: peerId,
        messageType: peer?.messageType === 'group' ? 'group' : (peer?.messageType === 'dm' ? 'dm' : null),
      };
      const entry = buildMessageLogEntry({
        provider,
        channelId,
        accountId,
        accessType,
        direction: 'outbound',
        stage: 'outbound',
        status: result?.ok ? 'sent' : 'failed',
        errorCode: result?.ok ? null : (result?.code ?? 'OUTBOUND_FAILED'),
        draft: outboundDraft,
        now,
      });
      const recorded = log.record(entry);
      if (!recorded || recorded.ok !== true) {
        logger.error('出站日志记录失败', recorded?.error ?? 'OUTBOUND_LOG_FAILED');
      }
    } catch (error) {
      try {
        logger.error('出站日志记录失败', error);
      } catch {
        // 日志通道自身异常也不能影响发送结果
      }
    }
  }

  async function send(channelId, accountId, peer, message, signal) {
    const provider = providers.get(channelId);
    if (!provider) return { ok: false, error: `未知渠道：${channelId}`, retryable: false };
    if (provider.status !== STATUS.implemented) {
      return { ok: false, error: `渠道未实现：${channelId}`, retryable: false };
    }

    let result;
    try {
      const hasSegments = Array.isArray(message?.segments) && message.segments.length > 0;
      const needsPolicy = message?.extensions !== undefined || message?.fallbackPolicy !== undefined
        || message?.replyTo !== undefined
        || (hasSegments && message.segments.some((segment) => segment?.type === 'custom' || segment?.extensions !== undefined));
      if (needsPolicy) {
        const content = prepareAmsDelivery({
          segments: hasSegments ? message.segments : [{ type: 'text', text: message.text }],
          extensions: message.extensions,
          replyTo: message.replyTo,
        }, provider, message.fallbackPolicy);
        if (!content.ok) result = { ok: false, error: content.code, code: content.code, retryable: false };
        else if (typeof provider.outbound?.send === 'function') {
          result = await provider.outbound.send(accountId, peer, {
            protocolVersion: '1.0',
            segments: content.segments,
            text: deriveText(content.segments),
            ...(Object.keys(content.extensions).length ? { extensions: content.extensions } : {}),
            ...(content.replyTo ? { replyTo: content.replyTo } : {}),
          }, signal);
        } else if (!content.replyTo && !Object.keys(content.extensions).length
          && content.segments.every((segment) => segment.type === 'text' && !segment.extensions)) {
          result = await provider.outbound.sendText(accountId, peer, { text: deriveText(content.segments) }, signal);
        } else {
          const code = content.replyTo ? 'UNSUPPORTED_CAPABILITY' : 'UNSUPPORTED_SEGMENT';
          result = { ok: false, error: code, code, retryable: false };
        }
      } else if (hasSegments && typeof provider.outbound?.send === 'function') {
        result = await provider.outbound.send(accountId, peer, {
          protocolVersion: '1.0',
          segments: message.segments,
          text: message.text ?? deriveText(message.segments),
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        }, signal);
      } else {
        result = await provider.outbound.sendText(accountId, peer, message, signal);
      }
    } catch (error) {
      result = { ok: false, error: error.message, ...(error.code ? { code: error.code } : {}), retryable: !error.path };
    }

    if (result?.ok) {
      counters.outbound += 1;
    } else {
      counters.failed += 1;
      result = result ?? { ok: false, error: '出站失败', retryable: false };
    }
    logOutbound(provider, channelId, accountId, peer, message, result);
    return result;
  }

  // 页面用它判断「账号凭据有效但监听没起来」：例如回调端口被占用、热加载失败。
  function isChannelRunning(channelId, accountId) {
    return running.has(`${channelId}|${accountId}`);
  }

  function stats() {
    const flow = pipeline.stats();
    return {
      ...counters,
      running: running.size,
      channels: providers.size,
      ingress: flow.ingress,
      adapterCalls: flow.adapterCalls,
      rpaBypass: flow.rpaBypass,
      logCalls: flow.logCalls,
      logged: flow.logCalls,
      logFailures: flow.logFailures,
      byAccessType: flow.byAccessType,
    };
  }

  function channels() {
    return [...providers.values()].map((provider) => ({
      id: provider.id,
      label: provider.label,
      platform: provider.platform,
      way: provider.way,
      status: provider.status,
      risk: provider.risk,
      login: provider.login,
      capabilities: provider.capabilities,
      access: normalizeAccessDeclaration(provider.access),
      note: provider.note,
      source: provider.source,
    }));
  }

  // 停掉某个渠道正在跑的全部账号（热替换 / 解绑前调用），返回旧监听的完成 promise。
  function stopProviderChannels(channelId) {
    const prefix = `${channelId}|`;
    const promises = [];
    for (const [key, entry] of running) {
      if (!key.startsWith(prefix)) continue;
      entry.controller.abort();
      running.delete(key);
      if (entry.promise) promises.push(entry.promise);
    }
    return promises;
  }

  function unregister(channelId) {
    const existing = providers.get(channelId);
    // 先解除旧插件的适配器绑定，再走原有停止监听与移除逻辑。
    if (existing) registry.detachPlugin(existing);
    const promises = stopProviderChannels(channelId);
    providers.delete(channelId);
    return promises;
  }

  return {
    register(provider, { replace = false } = {}) {
      if (!provider || typeof provider !== 'object') {
        throw new TypeError('provider 必须是对象');
      }
      // 校验 access 声明合法，并确认除 rpa（跳过适配器的接入方式）外的每个能力类型都有适配器。
      const declaration = normalizeAccessDeclaration(provider.access);
      for (const type of declaration.capabilities) {
        if (type === 'rpa') continue;
        if (!registry.has(type)) {
          const error = new Error(`NO_ACCESS_ADAPTER：渠道 ${provider.id ?? ''} 的接入类型 ${type} 没有可用适配器`);
          error.code = 'NO_ACCESS_ADAPTER';
          throw error;
        }
      }
      const existing = providers.has(provider.id);
      if (existing && !replace) throw new Error(`渠道 id 重复：${provider.id}`);
      const previous = existing ? providers.get(provider.id) : null;
      // replace 时先解除旧插件的适配器绑定，再绑定新插件。
      if (previous) registry.detachPlugin(previous);
      try {
        registry.bindPlugin(provider);
      } catch (error) {
        // 新插件绑定失败时恢复旧插件绑定，避免注册表与 providers 不一致。
        if (previous) {
          try { registry.bindPlugin(previous); } catch { /* 恢复失败时保留原始错误 */ }
        }
        throw error;
      }
      if (previous) stopProviderChannels(provider.id);
      providers.set(provider.id, provider);
      return () => unregister(provider.id);
    },
    unregister,
    channels,
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    ingest,
    ingestEvent,
    startChannel,
    stopChannel,
    stopProviderChannels,
    startAll,
    stopAll,
    send,
    isChannelRunning,
    stats,
  };
}
