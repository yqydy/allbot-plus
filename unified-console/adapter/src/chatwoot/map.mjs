// AllBot（AMS）→ Chatwoot 兼容结构的映射。
//
// 事实源：markdown/unified-console-api-contract.md §2.3 / §3.1，形状以
// Chatwoot standalone/mock-api.js 的兼容层契约。
//
// ID 约定：所有数字 id 走 store.idMap(kind, uuid)，kind ∈ conversation | message |
// contact | inbox。未提供 store（纯单测）时退化为 ids.mjs 的确定性哈希 toCid()。

import { toCid } from '../ids.mjs';

export const ACCOUNT_ID = 1;
export const LOCAL_OWNER_NAME = '本地管理员';
export const LOCAL_OWNER_EMAIL = 'local@console';

const INBOUND = 0;
const OUTBOUND = 1;
const ACTIVITY = 2;

const MEDIA_SEGMENT_TYPES = new Set(['image', 'file', 'audio', 'video']);
// AMS 只定义 sticker；矩阵里的「emoji」是 console_segments 的归一化类型，两者都接。
const EMOJI_SEGMENT_TYPES = new Set(['sticker', 'emoji']);
const MEDIA_KINDS = new Set(['url', 'uploadId', 'native', 'data']);
const MEDIA_PROXY_PREFIX = '/api/console/media';
// 与 AllBot AMS validateMediaRef 一致：media.data 的 base64 字符数上限 256 KiB。
const MEDIA_DATA_MAX_LENGTH = 349526;
const QUOTE_SCHEMA_SUFFIX = '.quote.v1';

// AllBot deliveryStatus → 控制台投递语义（第二轮设计 §2.1）。
// 原样保留 AllBot 的七态语义，只有 accepted 归一成 submitted；
// 未知值不进 content_attributes，由调用方/UI 兜底。
const DELIVERY_TO_CONSOLE = {
  accepted: 'submitted',
  submitted: 'submitted',
  queued: 'queued',
  sending: 'sending',
  retry_wait: 'retry_wait',
  failed: 'failed',
  unknown: 'unknown',
  expired: 'expired',
};

// AllBot deliveryStatus / command.status → Chatwoot message.status。
// 仅是兼容层：只有 failed（以及已确认过期、无法再投递的 expired）才是 failed；
// queued / sending / retry_wait / unknown 都仍算已发出，避免 UI 误报红色失败。
// 权威展示看 console_delivery（unknown 的标签是「结果未知」，不是成功也不是失败）。
const DELIVERY_TO_CHATWOOT_STATUS = {
  accepted: 'sent',
  submitted: 'sent',
  queued: 'sent',
  retry_wait: 'sent',
  sending: 'sent',
  failed: 'failed',
  expired: 'failed',
  unknown: 'sent',
};

const FAILED_DELIVERY_ERROR = '发送失败';

const MIME_BY_EXTENSION = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.amr': 'audio/amr',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
};

/**
 * 只接受能安全字符串化的标量；对象（包括 `{ id }` 之类上游漏投影的形状）一律
 * 返回 null，避免 `String({})` 变成 `[object Object]` 泄漏到 UI。
 */
export function scalarText(value, { max = 200 } = {}) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || trimmed === '[object Object]') return null;
    return trimmed.slice(0, max);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  return null;
}

/** AllBot 投递状态 → Chatwoot message.status（兼容层；权威展示看 console_delivery）。 */
export function chatwootStatusForDelivery(deliveryStatus) {
  const key = typeof deliveryStatus === 'string' ? deliveryStatus.trim().toLowerCase() : '';
  return DELIVERY_TO_CHATWOOT_STATUS[key] ?? 'sent';
}

/** AllBot 投递状态 → content_attributes.console_delivery；不认识的返回 null。 */
export function consoleDeliveryForStatus(deliveryStatus) {
  const key = typeof deliveryStatus === 'string' ? deliveryStatus.trim().toLowerCase() : '';
  return DELIVERY_TO_CONSOLE[key] ?? null;
}

/**
 * delivery.error 可能是字符串码、`{code}` / `{message}` 对象；统一成可读错误码。
 * 空值返回 null，由调用方决定是否回退「发送失败」。
 */
export function deliveryErrorText(error) {
  if (typeof error === 'string') {
    const trimmed = error.trim();
    return trimmed === '' ? null : trimmed.slice(0, 200);
  }
  if (isPlainObject(error)) {
    return scalarText(error.code, { max: 200 })
      ?? scalarText(error.error, { max: 200 })
      ?? scalarText(error.message, { max: 200 });
  }
  return scalarText(error, { max: 200 });
}

/** 诊断标记：AllBot 已接收但网关没有逐条送达回执（delivery.status='unknown' 且无 error）。 */
export const ACCEPTED_UNCONFIRMED_NOTE = 'accepted_unconfirmed';
/** 抖音 RPA 原生引用后台发送成功（WP-DOUYIN 约定值，UI 只做补充说明）。 */
export const RPA_NATIVE_QUOTE_NOTE = 'rpa_native_quote';

const DELIVERY_NOTE_MAX = 64;

function normalizedDeliveryNote(value) {
  const text = scalarText(value, { max: DELIVERY_NOTE_MAX });
  return text ? text.toLowerCase() : null;
}

/**
 * 源头消息上已有的投递备注（如 WP-DOUYIN 写回的 rpa_native_quote）。
 * 兼容 Chatwoot content_attributes 与 AMS delivery 两种承载位置。
 * 只信任源头显式字段，绝不按消息结构推断（历史字面文本引用不能被误标）。
 */
function sourceDeliveryNoteOf(message) {
  const delivery = isPlainObject(message?.delivery) ? message.delivery : {};
  const attributes = isPlainObject(message?.content_attributes)
    ? message.content_attributes
    : (isPlainObject(message?.contentAttributes) ? message.contentAttributes : {});
  const candidates = [
    delivery.note,
    delivery.deliveryNote,
    delivery.console_delivery_note,
    delivery.consoleDeliveryNote,
    message?.console_delivery_note,
    message?.consoleDeliveryNote,
    attributes.console_delivery_note,
    attributes.consoleDeliveryNote,
    message?.delivery_note,
    message?.deliveryNote,
  ];
  for (const candidate of candidates) {
    const note = normalizedDeliveryNote(candidate);
    if (note) return note;
  }
  // AllBot 持久化后计划从 delivery 暴露原生引用成功标记（WP-DELIVERY-PERSIST）。
  if (delivery.nativeQuote === true) return RPA_NATIVE_QUOTE_NOTE;
  return null;
}

/**
 * AllBot 投递状态 + 错误 → 控制台展示语义（全适配层唯一规则）。
 *
 * 2026-12-14 二次修正：AllBot 对「网关已接收但没有逐条回执」的消息（如微信 iPad
 * 图片接口只返回 imageId）记录 delivery.status='unknown' 且 error 为空
 * （outbox.last_error=null）。这种 unknown 不是结果未知，而是平台已接受，只是没有
 * 送达确认 → 归一成 submitted + note='accepted_unconfirmed'；带 error 的 unknown
 * 仍保持 unknown + 原因。failed/expired 无原因时回退「发送失败」。
 *
 * @param {string} deliveryStatus AllBot delivery.status / command.status
 * @param {*} error 原始 error（字符串 / {code} / {message} / 空）
 * @returns {{delivery: string|null, note: string|null, errorText: string|null}}
 */
export function resolveConsoleDelivery(deliveryStatus, error = null) {
  const consoleDelivery = consoleDeliveryForStatus(deliveryStatus);
  if (!consoleDelivery) return { delivery: null, note: null, errorText: null };
  const errorText = deliveryErrorText(error);
  if (consoleDelivery === 'unknown') {
    if (errorText) return { delivery: 'unknown', note: null, errorText };
    return { delivery: 'submitted', note: ACCEPTED_UNCONFIRMED_NOTE, errorText: null };
  }
  if (consoleDelivery === 'submitted') {
    return { delivery: 'submitted', note: null, errorText: null };
  }
  return {
    delivery: consoleDelivery,
    note: null,
    errorText: errorText
      ?? ((consoleDelivery === 'failed' || consoleDelivery === 'expired')
        ? FAILED_DELIVERY_ERROR
        : null),
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** ISO / 毫秒 / 秒 → 秒级 Unix 整数。 */
export function toEpochSec(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return fallback;
    // 大于 1e11 的数值只可能是毫秒（1e11 秒 ≈ 公元 5138 年）。
    return Math.floor(value > 1e11 ? value / 1000 : value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return fallback;
    if (/^\d+(\.\d+)?$/.test(trimmed)) return toEpochSec(Number(trimmed), fallback);
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.floor(parsed / 1000);
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? Math.floor(time / 1000) : fallback;
  }
  return fallback;
}

/**
 * 取 (kind, uuid) 的 Chatwoot 数字 id。
 * 有 store 时持久化映射（发消息要靠 uuidOf 反查），否则用确定性哈希。
 */
export function resolveId(kind, uuid, store = null) {
  const key = uuid === null || uuid === undefined ? '' : String(uuid);
  if (store && typeof store.idMap === 'function' && key !== '') {
    return store.idMap(kind, key);
  }
  return toCid(key === '' ? `${kind}:anonymous` : key);
}

/** 渠道账号 → inbox 的稳定 uuid。 */
export function inboxUuid(channelId, accountId) {
  return `${channelId ?? 'unknown'}|${accountId ?? 'unknown'}`;
}

/** 会话所属 inbox 的数字 id。 */
export function inboxIdFor(summary = {}, store = null) {
  if (Number.isInteger(summary?.inboxId)) return summary.inboxId;
  return resolveId('inbox', inboxUuid(summary?.providerId ?? summary?.channelId, summary?.accountId), store);
}

export function senderUser() {
  return {
    id: 1,
    account_id: ACCOUNT_ID,
    name: LOCAL_OWNER_NAME,
    available_name: LOCAL_OWNER_NAME,
    email: LOCAL_OWNER_EMAIL,
    role: 'administrator',
    type: 'user',
    thumbnail: null,
    avatar_url: null,
    availability_status: 'online',
    confirmed: true,
    custom_attributes: {},
  };
}

function peerIdOf(summary = {}) {
  const candidates = [
    summary.peerId,
    summary.peer_id,
    summary.nativeId,
    summary.native_id,
    summary.senderId,
    summary.sender_id,
    summary.conversationId,
    summary.id,
  ];
  for (const value of candidates) {
    const text = scalarText(value);
    if (text) return text;
  }
  return 'unknown';
}

export function peerNameOf(summary = {}, peerId = '') {
  const candidates = [
    summary.peerName,
    summary.peer_name,
    summary.senderName,
    summary.sender_name,
    summary.name,
  ];
  for (const value of candidates) {
    const text = scalarText(value);
    if (text) return text;
  }
  return peerId;
}

/** 会话摘要 → Chatwoot contact。 */
export function contactFromSummary(summary = {}, { store = null } = {}) {
  const peerId = peerIdOf(summary);
  const name = peerNameOf(summary, peerId);
  return {
    id: resolveId('contact', peerId, store),
    name,
    identifier: peerId,
    email: '',
    phone_number: '',
    thumbnail: '',
    avatar_url: null,
    blocked: false,
    additional_attributes: {},
    custom_attributes: {},
    type: 'contact',
    contact_type: 'visitor',
    availability_status: 'offline',
  };
}

/** 渠道账号 → Chatwoot inbox。 */
export function inboxFromChannelAccount(channelId, accountId, meta = {}) {
  const store = meta.store ?? null;
  const label = typeof meta.label === 'string' && meta.label.trim() !== '' ? meta.label : channelId;
  const id = typeof channelId === 'string' && channelId !== '' && accountId !== undefined && accountId !== null
    ? resolveId('inbox', inboxUuid(channelId, accountId), store)
    : resolveId('inbox', inboxUuid(meta.id ?? channelId, accountId), store);
  return {
    id,
    name: typeof meta.name === 'string' && meta.name.trim() !== '' ? meta.name : `${label} · ${accountId ?? 'default'}`,
    channel_type: 'Channel::Api',
    channel_id: id,
    avatar_url: null,
    greeting_enabled: false,
    working_hours_enabled: false,
    csat_survey_enabled: false,
    enable_auto_assignment: true,
    timezone: 'UTC',
    additional_attributes: {
      channelId: channelId ?? null,
      accountId: accountId ?? null,
      platform: meta.platform ?? null,
      state: meta.state ?? 'unknown',
    },
  };
}

function messageIdOf(message = {}) {
  return scalarText(message.messageId)
    ?? scalarText(message.message_id)
    ?? scalarText(message.id)
    ?? scalarText(message.nativeId)
    ?? null;
}

/** 只接受 http(s) URL；其它协议（javascript:/data:/file:）一律 null。 */
function httpUrlOrNull(value, { max = 2048 } = {}) {
  const text = scalarText(value, { max });
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export function inferMimeFromFilename(filename) {
  if (typeof filename !== 'string') return null;
  const name = filename.trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  return MIME_BY_EXTENSION[name.slice(dot)] ?? null;
}

// ---- 发送侧 id 对齐 ------------------------------------------------------
//
// AllBot 202 回执里 commandId 一定有、messageId 只有消息已落库时才有。若只拿到
// commandId，发送响应必须给出一个稳定 id，而随后 SSE `message.created` 又会给出
// 真实 messageId —— 两处 id 不一致时 Chatwoot 会渲染成两条气泡（12-14 16:20 的
// 用户截图即此形态）。这里用「commandId → Chatwoot message id」内存别名把两侧
// 钉在同一个 id 上；冲突时以先到者为准（后到的真实 messageId 只补 uuid 反查）。
const COMMAND_ALIAS_LIMIT = 500;
const commandMessageIds = new Map();
const messageUuidByCid = new Map();

function boundedSet(map, key, value) {
  if (!map.has(key) && map.size >= COMMAND_ALIAS_LIMIT) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * 登记 `commandId → Chatwoot 消息 id`。已存在时保留先到的 id（先到者为准），
 * 返回当前生效的 id。
 *
 * 传入 `store` 时把 command 前缀映射持久化（`id_map` 的 `command:<id>` 行），
 * 这样适配层重启后，带真实 messageId 的 SSE 仍能回读到发送响应使用的同一个
 * Chatwoot id（R8）。只持久化「id 确实由 command 派生」的别名：若发送回执已带
 * messageId，真实 messageId 的持久化映射本身就能对齐，不能另造一个 command id。
 */
export function rememberCommandMessageId(commandId, chatwootMessageId, messageUuid = null, store = null) {
  const key = scalarText(commandId, { max: 200 });
  const cid = Number(chatwootMessageId);
  if (!key || !Number.isInteger(cid) || cid <= 0) return null;
  if (!commandMessageIds.has(key)) boundedSet(commandMessageIds, key, cid);
  const effective = commandMessageIds.get(key);
  if (store && typeof store.idMap === 'function') {
    const commandUuid = `command:${key}`;
    if (toCid(commandUuid) === effective) {
      try {
        store.idMap('message', commandUuid);
      } catch {
        // 持久化失败不能破坏内存快速路径；重启后最坏退化为按 messageId 解析。
      }
    }
  }
  // 别名 id 与真实 messageId 不同时，记下真实 uuid，引用回复仍能反查到上游消息。
  const uuid = scalarText(messageUuid, { max: 200 });
  if (uuid && !/^command:/.test(uuid)) boundedSet(messageUuidByCid, effective, uuid);
  return effective;
}

/**
 * 只在 store 中已持久化 `command:<id>` 映射时返回对应 Chatwoot id。
 * 用 uuidOf + 确定性哈希回读，不会为新 commandId 凭空创建映射。
 */
function persistedCommandMessageId(store, commandId) {
  if (!store || typeof store.uuidOf !== 'function') return null;
  const commandUuid = `command:${commandId}`;
  try {
    const cid = toCid(commandUuid);
    return store.uuidOf('message', cid) === commandUuid ? cid : null;
  } catch {
    return null;
  }
}

/**
 * `commandId → Chatwoot 消息 id`：先查内存快速路径，未命中时（例如适配层重启）
 * 回读 store 里 `command:<id>` 的持久化映射；都没有返回 null。
 */
export function commandMessageIdOf(commandId, store = null) {
  const key = scalarText(commandId, { max: 200 });
  if (!key) return null;
  return commandMessageIds.get(key) ?? persistedCommandMessageId(store, key);
}

/**
 * Chatwoot 消息 id → AllBot message uuid。优先用内存里补记的 uuid（command
 * 别名场景），否则走 store.uuidOf 持久化映射。
 */
export function messageUuidForCid(store, chatwootMessageId) {
  const cid = Number(chatwootMessageId);
  if (!Number.isInteger(cid)) return null;
  const known = messageUuidByCid.get(cid);
  if (known) return known;
  return store?.uuidOf?.('message', cid) ?? null;
}

/** 测试用：清空 command 别名（生产代码只在进程内使用，无需清理）。 */
export function clearCommandMessageAliases() {
  commandMessageIds.clear();
  messageUuidByCid.clear();
}

/** 判定 media 的 kind；兼容历史数据里「没有 kind，只有 url」的形状。 */
function mediaKindOf(segment, media) {
  if (isPlainObject(media) && MEDIA_KINDS.has(media.kind)) return media.kind;
  if (typeof segment?.url === 'string' || typeof segment?.fileUrl === 'string') return 'url';
  if (isPlainObject(media)) {
    if (typeof media.url === 'string') return 'url';
    if (typeof media.uploadId === 'string') return 'uploadId';
    if (isPlainObject(media.native)) return 'native';
    if (typeof media.data === 'string') return 'data';
  }
  return null;
}

/**
 * media.mime 来自上游、不可信：只接受 `type/subtype`。
 * 拒绝 `text/html` 之外的畸形值（例如带 `;base64,` 的注入片段）；不合法时回退。
 */
function safeMimeType(value, fallback = null) {
  const text = scalarText(value, { max: 120 });
  if (!text) return fallback;
  const mime = text.split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(mime) ? mime : fallback;
}

/**
 * 解析媒体为浏览器可访问的 data_url（矩阵 §2）：
 *   url      → 原 URL（校验 http/https）
 *   uploadId → /api/console/media/upload/<uploadId>
 *   native   → /api/console/media/message/<messageUuid>/<segmentIndex>
 *   data     → data:<mime>;base64,<data>（超过 256 KiB 则不塞进响应）
 */
function resolveSegmentMedia(segment, index, messageUuid) {
  const media = isPlainObject(segment?.media) ? segment.media : {};
  const kind = mediaKindOf(segment, media);

  if (kind === 'url') {
    const url = httpUrlOrNull(media.url ?? segment.url ?? segment.fileUrl);
    return {
      kind,
      dataUrl: url,
      externalUrl: url,
      ...(url ? {} : { reason: 'MEDIA_URL_INVALID' }),
    };
  }
  if (kind === 'uploadId') {
    const uploadId = scalarText(media.uploadId, { max: 128 });
    if (!uploadId) return { kind, dataUrl: null, externalUrl: null, reason: 'MEDIA_UPLOAD_ID_MISSING' };
    const proxyPath = `${MEDIA_PROXY_PREFIX}/upload/${encodeURIComponent(uploadId)}`;
    return { kind, dataUrl: proxyPath, externalUrl: proxyPath };
  }
  if (kind === 'native') {
    // native 媒体必须靠「消息 uuid + 段下标」回源；缺一不可。
    if (!messageUuid || !Number.isInteger(index) || index < 0) {
      return { kind, dataUrl: null, externalUrl: null, reason: 'MEDIA_MESSAGE_UUID_MISSING' };
    }
    const proxyPath = `${MEDIA_PROXY_PREFIX}/message/${encodeURIComponent(messageUuid)}/${index}`;
    return { kind, dataUrl: proxyPath, externalUrl: proxyPath };
  }
  if (kind === 'data') {
    const data = typeof media.data === 'string' ? media.data : '';
    if (data === '') return { kind, dataUrl: null, externalUrl: null, reason: 'MEDIA_DATA_MISSING' };
    if (data.length > MEDIA_DATA_MAX_LENGTH) {
      return { kind, dataUrl: null, externalUrl: null, reason: 'MEDIA_DATA_TOO_LARGE' };
    }
    const mime = safeMimeType(media.mime) ?? 'application/octet-stream';
    return { kind, dataUrl: `data:${mime};base64,${data}`, externalUrl: null };
  }
  return { kind: kind ?? 'unknown', dataUrl: null, externalUrl: null, reason: 'MEDIA_KIND_UNKNOWN' };
}

/**
 * 由 segments 里带媒体的段生成 Chatwoot attachments。
 *
 * 下标必须是**段在 segments 数组里的真实下标**（native 媒体的回源 URL 依赖它），
 * 所以 text/mention 段也占位遍历、只是不产出 attachment。
 *
 * @param {Array} segments
 * @param {string} messageUuid AMS messageId（native 媒体回源用）
 */
export function attachmentsFromSegments(segments, messageUuid = '') {
  const attachments = [];
  if (!Array.isArray(segments)) return attachments;
  segments.forEach((segment, index) => {
    if (!isPlainObject(segment) || !MEDIA_SEGMENT_TYPES.has(segment.type)) return;
    const media = isPlainObject(segment.media) ? segment.media : {};
    const resolved = resolveSegmentMedia(segment, index, messageUuid);
    const filename = scalarText(segment.filename, { max: 200 })
      ?? scalarText(media.filename, { max: 200 });
    const contentType = safeMimeType(media.mime)
      ?? safeMimeType(segment.mime)
      ?? inferMimeFromFilename(filename);

    const attachment = {
      id: toCid(`${messageUuid}#${index}`),
      message_id: null,
      file_type: segment.type,
      // 兼容字段：url 类保持原直链；代理/内联媒体没有「外部 URL」。
      file_url: resolved.kind === 'url' ? (resolved.dataUrl ?? '') : '',
      thumb_url: null,
      data_url: resolved.dataUrl ?? null,
      file_size: Number.isFinite(media.size) ? Math.max(0, Math.trunc(media.size)) : 0,
      filename: filename ?? null,
      content_type: contentType ?? null,
      external_url: resolved.externalUrl ?? null,
    };
    if (Number.isFinite(media.width)) attachment.width = media.width;
    if (Number.isFinite(media.height)) attachment.height = media.height;
    const durationMs = Number.isFinite(media.durationMs) ? media.durationMs : segment.durationMs;
    if (Number.isFinite(durationMs)) attachment.duration_ms = durationMs;
    if (segment.type === 'audio' && typeof segment.audioKind === 'string' && segment.audioKind !== '') {
      attachment.audio_kind = segment.audioKind;
    }
    if (resolved.reason) attachment.media_unavailable_reason = resolved.reason;
    attachments.push(attachment);
  });
  return attachments;
}

/**
 * 入站消息的发送者 → Chatwoot contact。
 *
 * AllBot 的 AMS 投影保证 `message.sender` 是 `{ senderId, name? }`；但历史数据/上游
 * 回归曾把对象直接塞进字符串字段，导致 UI 显示 `[object Object]`。这里对每种候选值
 * 都做标量校验，并按「sender.name → message.senderName → summary peerName → unknown」
 * 的顺序取名字，identifier 绝不出现 `[object Object]`。
 *
 * @param {object} message
 * @param {object|null} store
 * @param {{peerId?: string, peerName?: string}} [fallback] 会话级兜底（summary 的 peer）
 */
function senderForMessage(message, store, fallback = {}) {
  const direction = typeof message.direction === 'string' ? message.direction : 'unknown';
  if (direction === 'outbound') return senderUser();
  if (direction === 'system') {
    return { id: resolveId('contact', 'system', store), name: '系统', type: 'contact', identifier: 'system', thumbnail: '', avatar_url: null };
  }

  const sender = isPlainObject(message.sender) ? message.sender : null;
  const senderIdCandidates = [
    sender?.senderId,
    sender?.sender_id,
    sender?.id,
    sender?.nativeId,
    message.senderId,
    message.sender_id,
    typeof message.sender === 'string' ? message.sender : null,
  ];
  const senderNameCandidates = [
    sender?.name,
    sender?.displayName,
    sender?.display_name,
    message.senderName,
    message.sender_name,
    fallback.peerName,
  ];

  let senderId = null;
  for (const value of senderIdCandidates) {
    senderId = scalarText(value);
    if (senderId) break;
  }
  let senderName = null;
  for (const value of senderNameCandidates) {
    senderName = scalarText(value);
    if (senderName) break;
  }
  if (!senderId) senderId = scalarText(fallback.peerId) ?? 'unknown';
  if (!senderName) senderName = senderId;

  return {
    id: resolveId('contact', senderId, store),
    name: senderName,
    type: 'contact',
    identifier: senderId,
    thumbnail: '',
    avatar_url: null,
  };
}

// ---- 富段 / 引用 ---------------------------------------------------------

/**
 * 清洗任意 JSON 载荷：限制深度/宽度/字符串长度，丢掉 `data`/`bytes`/`base64`
 * 这类二进制或大块载荷，保证 console_segments 不会把 base64 撑进响应。
 */
function sanitizeJsonValue(value, { depth = 0, maxDepth = 5, maxString = 4000 } = {}) {
  if (value === null || value === undefined) return null;
  const kind = typeof value;
  if (kind === 'string') {
    return value.length > maxString ? `${value.slice(0, maxString)}…` : value;
  }
  if (kind === 'number' || kind === 'boolean') return value;
  if (kind === 'bigint') return String(value);
  if (kind !== 'object' || depth >= maxDepth) return null;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeJsonValue(item, { depth: depth + 1, maxDepth, maxString }));
  }
  const result = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (count >= 60) break;
    // 二进制/大块内容不进 console_segments（前端只做展示，不需要原文）。
    if (/^(data|bytes|base64|raw|buffer)$/i.test(key)) continue;
    const sanitized = sanitizeJsonValue(item, { depth: depth + 1, maxDepth, maxString });
    if (sanitized === null && item !== null) continue;
    result[key] = sanitized;
    count += 1;
  }
  return result;
}

function optionalScalar(value, max = 200) {
  const text = scalarText(value, { max });
  return text ?? undefined;
}

/** 单个非 text/mention 段 → `{type, ...}` 的 console_segments 条目。 */
function normalizeConsoleSegment(segment, index, messageUuid) {
  const type = typeof segment.type === 'string' ? segment.type : 'unknown';

  if (type === 'link') {
    const url = httpUrlOrNull(segment.url);
    const title = optionalScalar(segment.title, 200);
    const description = optionalScalar(segment.description, 500);
    if (!url) {
      return {
        type: 'unsupported',
        nativeType: 'link',
        summary: title ?? description ?? '链接不可用',
        fallbackText: title ?? description ?? '链接不可用',
      };
    }
    return {
      type: 'link',
      url,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      fallbackText: title ?? url,
    };
  }

  if (type === 'location') {
    const latitude = Number(segment.latitude);
    const longitude = Number(segment.longitude);
    const title = optionalScalar(segment.title, 200);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return {
        type: 'unsupported',
        nativeType: 'location',
        summary: title ?? '位置不可用',
        fallbackText: title ?? '位置不可用',
      };
    }
    return {
      type: 'location',
      latitude,
      longitude,
      ...(title ? { title } : {}),
      fallbackText: optionalScalar(segment.fallbackText, 200) ?? (title ? `[位置: ${title}]` : `[位置: ${latitude},${longitude}]`),
    };
  }

  if (EMOJI_SEGMENT_TYPES.has(type)) {
    const alt = optionalScalar(segment.alt, 100);
    const media = isPlainObject(segment.media) ? segment.media : null;
    const resolved = media ? resolveSegmentMedia(segment, index, messageUuid) : null;
    const stickerId = optionalScalar(segment.stickerId ?? media?.stickerId, 100);
    return {
      type: 'emoji',
      kind: optionalScalar(segment.kind, 20) ?? 'emoji',
      ...(alt ? { alt } : {}),
      ...(stickerId ? { stickerId } : {}),
      ...(resolved?.dataUrl
        ? {
          dataUrl: resolved.dataUrl,
          data_url: resolved.dataUrl,
          ...(resolved.reason ? { media_unavailable_reason: resolved.reason } : {}),
        }
        : {}),
      fallbackText: alt ?? '[表情]',
    };
  }

  if (type === 'card') {
    const title = optionalScalar(segment.title, 200);
    const text = optionalScalar(segment.text, 4000);
    const url = httpUrlOrNull(segment.url);
    const actions = Array.isArray(segment.actions) ? sanitizeJsonValue(segment.actions.slice(0, 3)) : undefined;
    return {
      type: 'card',
      ...(title ? { title } : {}),
      ...(text ? { text } : {}),
      ...(Array.isArray(segment.fields) ? { fields: sanitizeJsonValue(segment.fields) } : {}),
      ...(url ? { url } : {}),
      ...(actions && actions.length > 0 ? { actions } : {}),
      ...(Array.isArray(segment.blocks) ? { blocks: sanitizeJsonValue(segment.blocks) } : {}),
      ...(isPlainObject(segment.media) ? { media: sanitizeJsonValue(segment.media) } : {}),
      fallbackText: optionalScalar(segment.fallbackText, 2000) ?? title ?? text ?? '[卡片]',
    };
  }

  if (type === 'custom') {
    return {
      type: 'custom',
      ...(optionalScalar(segment.platform, 60) ? { platform: optionalScalar(segment.platform, 60) } : {}),
      ...(optionalScalar(segment.schema, 160) ? { schema: optionalScalar(segment.schema, 160) } : {}),
      ...(optionalScalar(segment.description, 200) ? { description: optionalScalar(segment.description, 200) } : {}),
      payload: sanitizeJsonValue(isPlainObject(segment.payload) ? segment.payload : {}),
      fallbackText: optionalScalar(segment.fallbackText, 2000) ?? '',
      ...(optionalScalar(segment.visibility, 20) ? { visibility: optionalScalar(segment.visibility, 20) } : {}),
    };
  }

  if (type === 'unsupported') {
    return {
      type: 'unsupported',
      nativeType: optionalScalar(segment.nativeType, 120) ?? 'unknown',
      summary: optionalScalar(segment.summary, 300) ?? '[暂不支持的消息段]',
      fallbackText: optionalScalar(segment.fallbackText, 1000) ?? optionalScalar(segment.summary, 300) ?? '[暂不支持的消息段]',
    };
  }

  // 未来出现的新段类型：明确降级，不静默丢弃。
  return {
    type: 'unsupported',
    nativeType: type,
    summary: optionalScalar(segment.summary, 300) ?? '[暂不支持的消息段]',
    fallbackText: optionalScalar(segment.fallbackText, 1000) ?? optionalScalar(segment.summary, 300) ?? '[暂不支持的消息段]',
  };
}

/** 只保留 text/mention/mention_all 的可读文本（custom 的 fallback 不重复进正文）。 */
function readableTextOf(segments) {
  const parts = [];
  for (const segment of segments) {
    if (!isPlainObject(segment)) continue;
    if (segment.type === 'text') {
      if (typeof segment.text === 'string') parts.push(segment.text);
      continue;
    }
    if (segment.type === 'mention') {
      const label = scalarText(segment.name, { max: 60 })
        ?? scalarText(segment.userId, { max: 60 })
        ?? scalarText(segment.nativeId, { max: 60 });
      if (label) parts.push(`${segment.kind === 'channel' ? '#' : '@'}${label}`);
      continue;
    }
    if (segment.type === 'mention_all') {
      parts.push(segment.scope === 'here' ? '@在线成员' : '@所有人');
    }
  }
  return parts.join('');
}

/** `*.quote.v1` custom 段 → console_quote。 */
function quoteFromCustomSegment(segment) {
  const schema = scalarText(segment.schema, { max: 160 });
  if (!schema || !schema.endsWith(QUOTE_SCHEMA_SUFFIX)) return null;
  const payload = isPlainObject(segment.payload) ? segment.payload : {};
  const user = scalarText(payload.quoteUser, { max: 100 })
    ?? scalarText(payload.user, { max: 100 })
    ?? scalarText(payload.senderName, { max: 100 });
  const quoteText = scalarText(payload.quoteText, { max: 2000 })
    ?? scalarText(payload.text, { max: 2000 });
  const fallback = scalarText(segment.fallbackText, { max: 2000 });
  const text = quoteText ?? fallback;
  if (!user && !text) return null;
  return {
    schema,
    user: user ?? null,
    text: text ?? '',
    fallback: fallback ?? text ?? '',
  };
}

/**
 * segments → { consoleSegments, quote }。
 * - text/mention/mention_all 只进 content；
 * - 媒体段只进 attachments；
 * - `.quote.v1` custom 变成 console_quote（不再重复进 console_segments）；
 * - 其余富段（link/location/emoji/card/custom/unsupported）规范化后进 console_segments。
 */
function mapRichSegments(segments, messageUuid = '') {
  const consoleSegments = [];
  let quote = null;
  if (!Array.isArray(segments)) return { consoleSegments, quote };

  segments.forEach((segment, index) => {
    if (!isPlainObject(segment)) return;
    const type = typeof segment.type === 'string' ? segment.type : '';
    if (type === 'text' || type === 'mention' || type === 'mention_all') return;
    if (MEDIA_SEGMENT_TYPES.has(type)) return;

    if (type === 'custom') {
      const customQuote = quoteFromCustomSegment(segment);
      if (customQuote) {
        // 第一条 quote 作为引用块；极端情况下多出来的 quote 段仍保留给通用渲染。
        if (!quote) {
          quote = customQuote;
          return;
        }
        consoleSegments.push(normalizeConsoleSegment(segment, index, messageUuid));
        return;
      }
    }

    // 已知富段与未知类型走同一入口：未知类型归一化为 unsupported，不静默丢弃。
    consoleSegments.push(normalizeConsoleSegment(segment, index, messageUuid));
  });

  return { consoleSegments, quote };
}

/** replyTo / quoted 引用目标 → { targetUuid, user, text, fallback }。 */
function replyReferenceOf(message = {}) {
  const replyTo = isPlainObject(message.replyTo) ? message.replyTo : null;
  const quoted = isPlainObject(message.quoted) ? message.quoted : null;
  const ref = replyTo ?? quoted;
  if (!ref && !quoted) return null;

  // AllBot 会话接口已按同会话解析出 quoted 预览（内部 messageId、nativeId、原文）。
  // replyTo.messageId 在入站映射阶段可能只是暂填的平台消息 ID（AMS §8.1 允许），
  // 直接映射会指向一个不存在的 Chatwoot 消息 id（悬空引用）。因此 in_reply_to 的
  // 目标只接受 quoted 的内部 messageId；quoted 缺失/未解析时不写 in_reply_to，
  // 正文与 console_quote 兜底不受影响。
  const quotedText = quoted
    ? scalarText(quoted.text, { max: 2000 })
      ?? (Array.isArray(quoted.segments) ? readableTextOf(quoted.segments) : null)
    : null;
  const targetUuid = scalarText(quoted?.messageId, { max: 200 })
    ?? scalarText(quoted?.id, { max: 200 });
  const user = scalarText(quoted?.senderName, { max: 100 })
    ?? scalarText(quoted?.sender?.name, { max: 100 })
    ?? scalarText(quoted?.user, { max: 100 })
    ?? scalarText(replyTo?.senderName, { max: 100 })
    ?? scalarText(replyTo?.sender?.name, { max: 100 })
    ?? scalarText(replyTo?.user, { max: 100 });
  const text = quotedText
    ?? scalarText(replyTo?.text, { max: 2000 })
    ?? (Array.isArray(replyTo?.segments) ? readableTextOf(replyTo.segments) : null)
    ?? scalarText(replyTo?.fallbackText, { max: 2000 });
  const fallback = quotedText
    ?? scalarText(replyTo?.fallbackText, { max: 2000 })
    ?? text;
  if (!targetUuid && !text && !fallback) return null;
  return { targetUuid, user, text, fallback };
}

function quoteFromReplyReference(ref) {
  if (!ref) return null;
  const text = ref.text ?? ref.fallback;
  if (!text) return null;
  return {
    user: ref.user ?? null,
    text,
    fallback: ref.fallback ?? text,
  };
}

/**
 * AllBot 消息（AMS 投影）→ Chatwoot Message。
 * @param {object} message
 * @param {{conversationUuid?: string, inboxId?: number, chatwootConversationId?: number, store?: object,
 *   peerId?: string, peerName?: string}} options
 */
export function messageToChatwoot(message = {}, options = {}) {
  const {
    conversationUuid = '',
    inboxId = 0,
    chatwootConversationId = 0,
    store = null,
    peerId = '',
    peerName = '',
  } = options;
  const uuid = messageIdOf(message) ?? `${conversationUuid}:anonymous`;
  const commandId = scalarText(message.commandId, { max: 200 });
  // 同一 commandId 可能先在发送响应里出现（只有 commandId、没有 messageId），
  // 随后才由 SSE 带来真实 messageId。别名保证两处解析出同一个 Chatwoot id，
  // 否则 UI 会把同一条消息渲染成两条气泡（先到者为准）。内存里没有时回读 store，
  // 适配层重启（内存别名清空）也不会出现双气泡。
  const aliasedMessageId = commandId ? commandMessageIdOf(commandId, store) : null;
  const privateMessage = options.private === true
    || message.private === true
    || message.isPrivate === true;
  const direction = typeof message.direction === 'string' ? message.direction : 'unknown';
  const messageType = direction === 'outbound'
    ? OUTBOUND
    : direction === 'system'
      ? ACTIVITY
      : INBOUND;
  const segments = Array.isArray(message.segments) ? message.segments : [];
  const attachments = attachmentsFromSegments(segments, uuid);
  const { consoleSegments, quote: customQuote } = mapRichSegments(segments, uuid);

  const contentAttributes = {};

  if (commandId) contentAttributes.console_command_id = commandId;
  // message.delivery 可能是 AllBot store-sqlite listMessages 的 {status,error} 对象，
  // 也可能是旧投影里的字符串状态；两种都兼容。
  const delivery = isPlainObject(message.delivery) ? message.delivery : {};
  const deliveryStatus = scalarText(
    (typeof message.delivery === 'string' ? message.delivery : delivery.status)
      ?? message.deliveryStatus
      ?? message.delivery_status
      ?? message.status,
    { max: 40 },
  );
  let chatwootStatus = 'sent';
  if (deliveryStatus) {
    const key = deliveryStatus.toLowerCase();
    const consoleDelivery = consoleDeliveryForStatus(key);
    chatwootStatus = chatwootStatusForDelivery(key);
    if (consoleDelivery) {
      // 统一规则：unknown 且无 error = 已接收但无回执 → submitted + accepted_unconfirmed；
      // 带 error 的 unknown 仍为 unknown + 原因。error 可能来自 delivery.error 或旧投影字段。
      const errorText = deliveryErrorText(
        delivery.error
          ?? message.deliveryError
          ?? message.console_delivery_error
          ?? message.delivery_error
          ?? message.consoleDeliveryError,
      );
      const resolved = resolveConsoleDelivery(key, errorText);
      if (resolved.delivery) contentAttributes.console_delivery = resolved.delivery;
      // 投递备注：源头备注（如 rpa_native_quote）优先于 accepted_unconfirmed，
      // 但只在非失败投递时保留；failed/expired/unknown 只留失败原因，不误导成功。
      // 只信任源头显式字段（delivery.note / delivery.nativeQuote 等），不按消息
      // 结构推断，避免把历史字面文本引用误标成 RPA 原生引用。
      const failure = resolved.delivery === 'failed'
        || resolved.delivery === 'expired'
        || resolved.delivery === 'unknown';
      const sourceNote = sourceDeliveryNoteOf(message);
      let note = resolved.note;
      if (!failure) {
        note = (sourceNote && sourceNote !== ACCEPTED_UNCONFIRMED_NOTE ? sourceNote : null)
          ?? resolved.note;
      }
      if (note) contentAttributes.console_delivery_note = note;
      if (resolved.errorText) contentAttributes.console_delivery_error = resolved.errorText;
    }
  }

  // 引用：只有 AllBot 解析出的 quoted 内部 messageId 才写 in_reply_to（Chatwoot
  // 原生引用块）。replyTo 里的平台消息 ID 不能直接映射（会指向不存在的消息），
  // quoted 无法解析时不写 in_reply_to；console_quote 仍按已有字段生成作为静态
  // 兜底——目标可能已被删除或不在最近消息窗口，此时 UI 仍能渲染引用原文。
  // 前端优先展示原生引用块，console_quote 只在解析失败时出现，不会重复。
  const replyReference = replyReferenceOf(message);
  if (replyReference?.targetUuid) {
    contentAttributes.in_reply_to = resolveId('message', replyReference.targetUuid, store);
  }
  const replyQuote = quoteFromReplyReference(replyReference);
  // 微信 iPad 的 custom quote 自带原文，优先级高于 replyTo 的纯文本兜底。
  const quote = customQuote ?? replyQuote;
  if (quote) contentAttributes.console_quote = quote;

  if (consoleSegments.length > 0) contentAttributes.console_segments = consoleSegments;

  if (attachments.length > 0) {
    // 只有 data_url 缺失才算「媒体不可用」：native 媒体有代理 URL，不再误标。
    const unavailable = attachments.filter((item) => !item.data_url);
    contentAttributes.media_unavailable = unavailable.length > 0;
    if (unavailable.length > 0) {
      contentAttributes.media_count = unavailable.length;
      contentAttributes.media_types = unavailable.map((item) => item.file_type);
      const reasons = [...new Set(unavailable.map((item) => item.media_unavailable_reason).filter(Boolean))];
      if (reasons.length > 0) contentAttributes.media_unavailable_reasons = reasons;
    }
  }

  if (message.deletedAt) contentAttributes.deleted = true;

  const sender = senderForMessage(message, store, { peerId, peerName });
  // content 只保留 text/mention 可读文本：custom 的 fallbackText 由 console_quote /
  // console_segments 呈现，避免正文重复。
  const content = segments.length > 0
    ? readableTextOf(segments)
    : (typeof message.text === 'string' ? message.text : '');

  // 真实 messageId 与别名 id 可能不同；把两者都记下来，引用回复仍能反查上游 uuid。
  const deterministicId = resolveId('message', uuid, store);
  const effectiveId = commandId
    ? (rememberCommandMessageId(commandId, aliasedMessageId ?? deterministicId, uuid, store)
      ?? (aliasedMessageId ?? deterministicId))
    : deterministicId;

  return {
    id: effectiveId,
    content,
    account_id: ACCOUNT_ID,
    conversation_id: Number.isInteger(chatwootConversationId) && chatwootConversationId > 0
      ? chatwootConversationId
      : (message.conversationId ? resolveId('conversation', String(message.conversationId), store) : 0),
    inbox_id: Number.isInteger(inboxId) ? inboxId : 0,
    message_type: messageType,
    content_type: 'text',
    content_attributes: contentAttributes,
    created_at: toEpochSec(message.occurredAt ?? message.createdAt ?? message.receivedAt ?? message.timestamp, 0),
    private: privateMessage,
    status: chatwootStatus,
    source_id: null,
    sender,
    sender_type: messageType === OUTBOUND ? 'User' : 'Contact',
    attachments,
  };
}

/**
 * 会话摘要的 lastMessage（非完整 AMS 消息）→ Chatwoot Message。
 *
 * AllBot 会话摘要的 lastMessage 只带 messageId/direction/text/segments/occurredAt，
 * 不含 delivery。调用方回读完整消息后，可以把 delivery / deliveryStatus / deliveryError /
 * commandId 通过 options（或直接挂在 last）传入补齐；不传时行为与旧 preview 完全一致。
 */
export function previewMessageToChatwoot(summary = {}, options = {}) {
  const last = summary.lastMessage;
  if (!last || typeof last !== 'object') return null;
  const peerId = peerIdOf(summary);
  const peerName = peerNameOf(summary, peerId);
  const direction = typeof last.direction === 'string' ? last.direction : 'inbound';
  const sender = direction === 'outbound'
    ? { senderId: 'self', name: LOCAL_OWNER_NAME }
    : { senderId: peerId, name: scalarText(last.senderName) ?? peerName };
  const delivery = last.delivery ?? options.delivery;
  const deliveryStatus = last.deliveryStatus
    ?? last.delivery_status
    ?? options.deliveryStatus
    ?? options.delivery_status;
  const deliveryError = last.deliveryError
    ?? last.delivery_error
    ?? options.deliveryError
    ?? options.delivery_error;
  const commandId = last.commandId ?? options.commandId;
  return messageToChatwoot(
    {
      messageId: last.messageId ?? `${summary.id}:last`,
      ...(delivery === undefined ? {} : { delivery }),
      ...(deliveryStatus === undefined ? {} : { deliveryStatus }),
      ...(deliveryError === undefined ? {} : { deliveryError }),
      ...(commandId === undefined ? {} : { commandId }),
      direction,
      text: last.text ?? '',
      segments: last.segments ?? [],
      occurredAt: last.occurredAt ?? last.receivedAt ?? summary.lastMessageAt,
      receivedAt: last.receivedAt ?? null,
      sender,
    },
    { ...options, peerId, peerName },
  );
}

/**
 * AllBot 会话摘要 → Chatwoot Conversation（§2.3 字段顺序保持契约一致）。
 * @param {object} summary
 * @param {{inboxId?: number, contact?: object, lastMessage?: object|null, store?: object, state?: object|null}} options
 */
export function conversationToChatwoot(summary = {}, options = {}) {
  const { store = null, state = null } = options;
  const uuid = String(summary.id ?? summary.conversationId ?? '');
  if (uuid === '') throw new TypeError('conversationToChatwoot: summary.id 不能为空');

  const contact = options.contact ?? contactFromSummary(summary, { store });
  const inboxId = Number.isInteger(options.inboxId) ? options.inboxId : inboxIdFor(summary, store);
  const chatwootConversationId = resolveId('conversation', uuid, store);
  const lastMessage = options.lastMessage === undefined
    ? previewMessageToChatwoot(summary, {
      conversationUuid: uuid,
      inboxId,
      chatwootConversationId,
      store,
    })
    : options.lastMessage;

  const createdAt = toEpochSec(summary.createdAt ?? summary.lastMessageAt, 0);
  const lastAt = toEpochSec(
    summary.lastMessageAt
      ?? summary.lastMessage?.occurredAt
      ?? summary.lastMessage?.receivedAt
      ?? summary.createdAt,
    createdAt,
  );
  const status = typeof state?.status === 'string' && state.status !== '' ? state.status : 'open';
  const priority = state?.priority ?? null;

  // 统一控制台的已读/未读语义（见 store.mjs#getConversationReadState）：
  // 传入 readState 时，「未读」= 最后一条消息是入站且晚于已读时间，或用户手动
  // 标记未读。unread_count 用 0/1 表示是否有未读（1 = 有未读，列表角标显示 1）；
  // 未传 readState 时保持旧口径，兼容未启用已读存储的调用方。
  const readTracked = options.readState !== undefined;
  const readState = options.readState ?? null;
  const lastReadAt = Number(readState?.lastReadAt) || 0;
  const lastDirection = options.lastMessageDirection
    ?? summary.lastMessage?.direction
    ?? null;
  const hasUnreadInbound = lastDirection === 'inbound' && lastAt * 1000 > lastReadAt;
  const unreadCount = readTracked
    ? ((readState?.markedUnread === true || hasUnreadInbound) ? 1 : 0)
    : (Number.isFinite(summary.unreadCount)
      ? Math.max(0, Math.trunc(summary.unreadCount))
      : (Number.isFinite(state?.unread) ? Math.max(0, Math.trunc(state.unread)) : 0));
  // 从未标记过已读（lastReadAt=0）时保留旧的 agent_last_seen_at=最后活跃时间，
  // 避免消息区把整段历史都当成未读、打开会话时跳到顶部。
  const agentLastSeenAt = readTracked
    ? (lastReadAt > 0 ? Math.floor(lastReadAt / 1000) : lastAt)
    : lastAt;

  return {
    id: chatwootConversationId,
    account_id: ACCOUNT_ID,
    inbox_id: inboxId,
    uuid,
    status,
    unread_count: unreadCount,
    labels: Array.isArray(state?.labels) ? state.labels : [],
    priority,
    muted: false,
    snoozed_until: null,
    can_reply: true,
    created_at: createdAt,
    updated_at: lastAt,
    timestamp: lastAt,
    last_activity_at: lastAt,
    last_message_at: lastAt,
    first_reply_created_at: 0,
    waiting_since: createdAt,
    agent_last_seen_at: agentLastSeenAt,
    contact_last_seen_at: lastAt,
    assignee_last_seen_at: lastAt,
    additional_attributes: {
      providerId: summary.providerId ?? null,
      accountId: summary.accountId ?? null,
      connectionId: summary.connectionId ?? null,
      kind: summary.kind ?? null,
      peerName: peerNameOf(summary, peerIdOf(summary)),
    },
    custom_attributes: {},
    meta: {
      sender: contact,
      channel: 'Channel::Api',
      assignee: senderUser(),
      assignee_type: 'User',
    },
    messages: lastMessage ? [lastMessage] : [],
    last_non_activity_message: lastMessage ?? null,
  };
}

/**
 * 会话统计（列表接口、`/conversations/meta` 与 live_reports 共用）。
 *
 * 归属语义：
 *   mine_count        指派给本地管理员的会话数
 *   assigned_count    有负责人的会话数
 *   unassigned_count  无负责人的会话数
 *   all_count         集合总数
 *
 * `unassigned` 是 live_reports 用的旧字段名，含义与 `unassigned_count` 一致。
 * 它历史上等于 `open`（因为默认所有会话都指派给本地管理员），现在改为真实值。
 */
export function conversationMetrics(conversations = [], { localUserId = 1 } = {}) {
  const list = Array.isArray(conversations) ? conversations : [];
  const open = list.filter((item) => item.status === 'open').length;
  const pending = list.filter((item) => item.status === 'pending').length;
  // 统一控制台的「未处理」= 未读。不再限定 open：已解决会话被手动标记未读时
  // 也必须进入未处理计数，与侧栏角标、会话列表过滤保持同一口径。
  const unattended = list.filter((item) => Number(item.unread_count) > 0).length;

  const withAssignee = list.filter((item) => item?.meta?.assignee);
  const unassigned = list.length - withAssignee.length;
  const mine = withAssignee.filter(
    (item) => item.meta.assignee.id === localUserId,
  ).length;

  return {
    open,
    unattended,
    unassigned,
    pending,
    mine_count: mine,
    assigned_count: withAssignee.length,
    unassigned_count: unassigned,
    all_count: list.length,
  };
}
