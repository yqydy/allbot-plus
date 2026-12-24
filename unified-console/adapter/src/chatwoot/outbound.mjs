// Chatwoot 发送语义 → AllBot AMS 的唯一翻译器。
//
// 职责（设计 §4.2，适配层只做翻译，不做能力降级）：
//   - `content` → `text`；带附件时统一走 `segments`（text 段在前）；
//   - `content_attributes.in_reply_to`（Chatwoot 数字 id）→ 反查 AllBot message uuid
//     → `replyTo:{messageId, mode:'quote'}`（AllBot validateReplyTo 强制要求 mode），
//     是否原生引用/降级由 AllBot 按 provider 能力决定；
//   - `attachments[]` → 逐个取字节 → `POST /api/uploads` → `segments[].media.kind='uploadId'`；
//     拿不到字节一律 422 `ATTACHMENT_UNRESOLVED`，**禁止静默丢附件**；
//   - 显式 attempt 身份的 `idempotencyKey`：`console:<conversation>:<attemptId>`，
//     attemptId 来自 echo_id / idempotency_key / clientMessageId，缺省每次随机 UUID；
//     同一 attempt 的网络重试命中 AllBot 命令重放，新一次用户发送是新 key；
//   - 响应映射：`status:'failed'` → 502 `SEND_FAILED`（不假装成功）。
//
// 事实源：
//   AllBot packages/server/src/inbox.js（send 入参/回执）
//   AllBot packages/core/ams.js（OUTBOUND_SEGMENT_TYPES、MEDIA_KINDS、validateOutboundSegments）
//   AllBot packages/server/index.js（/api/messages 202、/api/uploads 201）

import { createHash, randomUUID } from 'node:crypto';

import {
  deliveryErrorText,
  inferMimeFromFilename,
  messageUuidForCid,
  rememberCommandMessageId,
  resolveConsoleDelivery,
} from './map.mjs';

/** 与 AllBot media store 一致：单文件上限 8MB。 */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
/** 单条消息最多带的媒体段数（防御异常请求）。 */
export const MAX_ATTACHMENTS = 10;

const IDEMPOTENCY_PREFIX = 'console:';
const ATTEMPT_ID_MAX = 200;
const EXPLICIT_KEY_MAX = 400;
const ATTACHMENT_FETCH_TIMEOUT_MS = 15_000;

/** AllBot `status` → 控制台投递语义（第二轮设计 §2.1）：七态原样，accepted → submitted。 */
const STATUS_TO_DELIVERY = {
  accepted: 'submitted',
  submitted: 'submitted',
  queued: 'queued',
  sending: 'sending',
  retry_wait: 'retry_wait',
  failed: 'failed',
  unknown: 'unknown',
  expired: 'expired',
};

/** 上游错误码 → 中文可读提示（响应映射表 §4.2）。 */
const UPSTREAM_MESSAGES = {
  IDEMPOTENCY_CONFLICT: '同一幂等键对应不同内容（疑似重复提交），请稍后重试',
  UNSUPPORTED_SEGMENT: '上游渠道不支持该消息段',
  EMPTY_MESSAGE: '消息内容不能为空',
  TEXT_REQUIRED: '消息内容不能为空',
  INVALID_MEDIA: '附件格式不被上游接受',
  INVALID_SEGMENT: '消息段格式不被上游接受',
  UNSUPPORTED_CAPABILITY: '当前渠道不支持该消息类型或引用方式',
  FORBIDDEN: '该消息类型或扩展不允许发送到当前渠道',
  CONVERSATION_NOT_FOUND: '会话不存在或已解绑',
  INVALID_INPUT: '发送参数不被 AllBot 接受',
  TEXT_TOO_LONG: '消息内容过长',
};

/**
 * 发送失败。构造器兼容两种写法：
 *   new SendError('ATTACHMENT_UNRESOLVED', 422, '…')
 *   new SendError(422, 'ATTACHMENT_UNRESOLVED')
 */
export class SendError extends Error {
  constructor(codeOrStatus, statusOrCode, message, options = {}) {
    let code;
    let status;
    if (typeof codeOrStatus === 'number') {
      status = codeOrStatus;
      code = String(statusOrCode ?? 'SEND_FAILED');
    } else {
      code = String(codeOrStatus ?? 'SEND_FAILED');
      status = Number.isInteger(statusOrCode) ? statusOrCode : 502;
    }
    super(message ?? code);
    this.name = 'SendError';
    this.code = code;
    this.status = status;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.commandId !== undefined) this.commandId = options.commandId;
    if (options.upstreamCode !== undefined) this.upstreamCode = options.upstreamCode;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function scalarString(value, max = 500) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed.slice(0, max);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseContentAttributes(value) {
  if (isPlainObject(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const parsed = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function toPositiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function normalizeMime(value) {
  const raw = String(value ?? '').split(';')[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$^_.+-]*$/.test(raw) ? raw : null;
}

function decodeBase64Payload(value) {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (text === '') return null;
  const dataUrl = /^data:[^,]*;base64,/i.exec(text);
  if (dataUrl) text = text.slice(dataUrl[0].length);
  if (!/^[A-Za-z0-9+/_\-\s]*={0,2}$/.test(text)) return null;
  const normalized = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  try {
    const bytes = Buffer.from(normalized, 'base64');
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

function dataUrlBytes(value) {
  if (typeof value !== 'string') return null;
  return /^data:/i.test(value) ? decodeBase64Payload(value) : null;
}

/** 只允许回环地址回源，避免把发送接口变成 SSRF 跳板。 */
async function fetchLoopbackAttachment(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
  if (!loopback) return null;
  try {
    const response = await fetch(parsed, { signal: AbortSignal.timeout(ATTACHMENT_FETCH_TIMEOUT_MS) });
    if (!response.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

// ---- 图片尺寸嗅探（AllBot AMS 要求 image 段带 width/height）--------------

function jpegSize(bytes) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/**
 * 从常见图片文件头读取像素尺寸（PNG/GIF/BMP/JPEG/WebP）。
 * 读不出时返回 null，由调用方决定报错（不伪造尺寸）。
 */
export function imageSizeOf(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 10) return null;
  // PNG: 89 50 4E 47 ... IHDR width/height 在 16/20 字节处。
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  // GIF: GIF87a/GIF89a + 逻辑屏幕宽高（小端）。
  if (bytes.toString('ascii', 0, 3) === 'GIF') {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  // BMP: 'BM' + DIB 头宽高。
  if (bytes.toString('ascii', 0, 2) === 'BM' && bytes.length >= 26) {
    return { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) };
  }
  // JPEG: 扫描 SOFn。
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegSize(bytes);
  // WebP: RIFF....WEBP
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
    }
    if (chunk === 'VP8 ') {
      for (let index = 20; index + 10 < bytes.length; index += 1) {
        if (bytes[index] === 0x9d && bytes[index + 1] === 0x01 && bytes[index + 2] === 0x2a) {
          return {
            width: bytes.readUInt16LE(index + 3) & 0x3fff,
            height: bytes.readUInt16LE(index + 5) & 0x3fff,
          };
        }
      }
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

// ---- 附件解析 -----------------------------------------------------------

function collectAttachments(input) {
  const raw = Array.isArray(input?.attachments) ? input.attachments : [];
  return raw.filter((item) => item !== null && item !== undefined);
}

function attachmentUrlOf(source) {
  for (const key of ['data_url', 'dataUrl', 'file_url', 'fileUrl', 'url']) {
    const value = scalarString(source?.[key], 4096);
    if (value) return value;
  }
  return null;
}

/**
 * 把一个 Chatwoot 附件解析为可上传的字节与元数据。
 * 支持：Buffer/Uint8Array、base64（data/base64/data_url）、回环 http(s) URL。
 * 只要拿不到字节就抛 422，绝不静默丢附件。
 */
async function resolveAttachment(attachment, { log } = {}) {
  const source = isPlainObject(attachment) ? attachment : {};
  const filename = scalarString(
    source.filename ?? source.name ?? source.file_name ?? source.fileName,
    200,
  );
  let bytes = null;
  if (Buffer.isBuffer(source.bytes)) bytes = source.bytes;
  else if (source.bytes instanceof Uint8Array) bytes = Buffer.from(source.bytes);
  else if (Buffer.isBuffer(source.buffer)) bytes = source.buffer;
  else if (source.buffer instanceof Uint8Array) bytes = Buffer.from(source.buffer);
  else if (source.data instanceof Uint8Array) bytes = Buffer.from(source.data);
  else if (typeof source.data === 'string') bytes = decodeBase64Payload(source.data);
  else if (typeof source.base64 === 'string') bytes = decodeBase64Payload(source.base64);
  else {
    const url = attachmentUrlOf(source);
    if (url) {
      bytes = dataUrlBytes(url) ?? await fetchLoopbackAttachment(url);
      if (!bytes) {
        log?.warn?.(`chatwoot/outbound: 附件 URL 无法回源（${url.slice(0, 80)}）`);
      }
    }
  }

  if (!bytes || bytes.length === 0) {
    throw new SendError(
      'ATTACHMENT_UNRESOLVED',
      422,
      filename ? `无法读取附件内容：${filename}` : '无法读取附件内容',
      {
        hint: '附件必须携带文件内容（multipart 文件、base64 或可回源的本地 URL）；'
          + '仅有 Chatwoot 附件 id/远端 URL 时适配层无法读取',
      },
    );
  }
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new SendError(413, 'ATTACHMENT_TOO_LARGE', `附件超过 8MB 上限${filename ? `：${filename}` : ''}`);
  }

  const mime = normalizeMime(
    source.content_type ?? source.contentType ?? source.mime ?? source.mime_type,
  ) ?? inferMimeFromFilename(filename) ?? 'application/octet-stream';
  const segmentType = mime.startsWith('image/')
    ? 'image'
    : mime.startsWith('video/')
      ? 'video'
      : mime.startsWith('audio/')
        ? 'audio'
        : 'file';

  let width = toPositiveInteger(source.width);
  let height = toPositiveInteger(source.height);
  if ((width === null || height === null) && segmentType === 'image') {
    const sniffed = imageSizeOf(bytes);
    width = width ?? (Number.isInteger(sniffed?.width) && sniffed.width > 0 ? sniffed.width : null);
    height = height ?? (Number.isInteger(sniffed?.height) && sniffed.height > 0 ? sniffed.height : null);
  }
  if (segmentType === 'image' || segmentType === 'video') {
    if (width === null || height === null) {
      throw new SendError(
        422,
        'ATTACHMENT_METADATA_UNRESOLVED',
        `无法确定${segmentType === 'video' ? '视频' : '图片'}尺寸${filename ? `：${filename}` : ''}`,
        { hint: '请在附件元数据里提供 width/height' },
      );
    }
  }

  const durationCandidate = Number(
    source.duration_ms ?? source.durationMs ?? source.duration,
  );
  const durationMs = Number.isInteger(durationCandidate) && durationCandidate >= 0
    ? durationCandidate
    : 0;
  const audioKind = ['voice', 'music'].includes(source.audio_kind)
    ? source.audio_kind
    : (['voice', 'music'].includes(source.audioKind) ? source.audioKind : null);

  return {
    filename: filename ?? `attachment-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}.bin`,
    mime,
    bytes,
    segmentType,
    width,
    height,
    durationMs,
    audioKind,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function uploadAttachment(attachment, allbot, log) {
  if (typeof allbot?.upload !== 'function') {
    throw new SendError('UPLOAD_UNAVAILABLE', 502, 'AllBot 客户端未提供上传接口', {
      hint: '升级 adapter/src/allbot/client.mjs 后重试',
    });
  }
  const payload = {
    filename: attachment.filename,
    mime: attachment.mime,
    data: attachment.bytes.toString('base64'),
  };
  if (attachment.width) payload.width = attachment.width;
  if (attachment.height) payload.height = attachment.height;
  let response;
  try {
    response = await allbot.upload(payload);
  } catch (error) {
    log?.warn?.(`chatwoot/outbound: 上传附件失败（${error?.code ?? error?.message}）`);
    throw toSendError(error);
  }
  const uploadId = scalarString(response?.upload?.uploadId ?? response?.uploadId, 128);
  if (!uploadId) {
    throw new SendError('UPLOAD_FAILED', 502, 'AllBot 上传附件未返回 uploadId');
  }
  return uploadId;
}

function segmentFor(attachment, uploadId) {
  const media = {
    kind: 'uploadId',
    uploadId,
    mime: attachment.mime,
    size: attachment.bytes.length,
  };
  if (attachment.segmentType === 'image' || attachment.segmentType === 'video') {
    media.width = attachment.width;
    media.height = attachment.height;
  }
  if (attachment.segmentType === 'audio' || attachment.segmentType === 'video') {
    media.durationMs = attachment.durationMs;
  }
  // image/video 也带 filename：AllBot 抖音等 provider 需要原始文件名/MIME 才能
  // 把 uploadId 还原成图片（而不是 upl_*.bin 文件卡）；其它字段保持不变。
  if (attachment.segmentType === 'file'
    || attachment.segmentType === 'image'
    || attachment.segmentType === 'video') {
    media.filename = attachment.filename;
  }

  const segment = { type: attachment.segmentType, media };
  if (attachment.segmentType === 'audio' && attachment.audioKind) {
    segment.audioKind = attachment.audioKind;
  }
  return segment;
}

// ---- 错误映射 -----------------------------------------------------------

function deliveryOf(status) {
  const key = scalarString(status, 40)?.toLowerCase();
  return STATUS_TO_DELIVERY[key] ?? 'unknown';
}

/** AllBotError（或任意上游异常）→ SendError。 */
export function toSendError(error) {
  if (error instanceof SendError) return error;
  const code = scalarString(error?.code, 80) ?? 'SEND_FAILED';
  if (error?.transport || code === 'ALLBOT_UNREACHABLE') {
    return new SendError('ALLBOT_UNREACHABLE', 503, 'AllBot 不可达，消息未发出', {
      upstreamCode: code,
      cause: error,
    });
  }
  if (code === 'UPSTREAM_TIMEOUT') {
    return new SendError('UPSTREAM_TIMEOUT', 504, 'AllBot 请求超时，消息未确认', {
      upstreamCode: code,
      cause: error,
    });
  }
  if (code === 'ALLBOT_AUTH_FAILED') {
    return new SendError('ALLBOT_AUTH_FAILED', 401, 'AllBot 登录失败，消息未发出', {
      upstreamCode: code,
      cause: error,
    });
  }
  const upstreamStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
    ? error.status
    : null;
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return new SendError('IDEMPOTENCY_CONFLICT', 409, UPSTREAM_MESSAGES.IDEMPOTENCY_CONFLICT, {
      upstreamCode: code,
      cause: error,
    });
  }
  if (code === 'FORBIDDEN') {
    return new SendError('FORBIDDEN', 403, UPSTREAM_MESSAGES.FORBIDDEN, {
      upstreamCode: code,
      cause: error,
    });
  }
  const clientError = upstreamStatus !== null && upstreamStatus < 500;
  if (clientError) {
    return new SendError(code, upstreamStatus, UPSTREAM_MESSAGES[code] ?? (error?.message || '发送失败'), {
      upstreamCode: code,
      cause: error,
    });
  }
  return new SendError(code, upstreamStatus ?? 502, error?.message || '发送失败', {
    upstreamCode: code,
    cause: error,
  });
}

// ---- 公开接口 -----------------------------------------------------------

/**
 * 解析本次发送的 attempt 身份：优先 Chatwoot echo_id（/ echoId），
 * 其次调用方显式 idempotency_key / clientMessageId；都没有则随机 UUID。
 */
function attemptIdOf(input) {
  const candidates = [
    input.echo_id,
    input.echoId,
    input.idempotency_key,
    input.clientMessageId,
  ];
  for (const candidate of candidates) {
    const value = scalarString(candidate, ATTEMPT_ID_MAX);
    if (value) return value;
  }
  return randomUUID();
}

/**
 * 构造可直接交给 `allbot.sendMessage` 的 AMS body。
 *
 * @param {object} params
 * @param {object} params.body Chatwoot `/messages` 请求体（content / content_attributes / attachments）
 * @param {string} params.uuid AllBot conversation uuid
 * @param {object} params.store 需提供 idMap / uuidOf
 * @param {object} params.allbot AllBot 客户端（需要 upload()）
 * @param {object} [params.log]
 * @param {string} [params.idempotencyKey] 显式幂等键（AI 自动回复等非 Chatwoot attempt 场景）
 * @param {number} [params.now] 保留参数（时间源；幂等键不再使用时间窗口）
 * @returns {Promise<{conversationId: string, text?: string, segments?: object[], replyTo?: object, idempotencyKey: string}>}
 */
export async function buildOutboundBody({
  body, uuid, store, allbot, log, idempotencyKey, now = Date.now,
}) {
  const conversationId = scalarString(uuid, 200);
  if (!conversationId) {
    throw new SendError('CONVERSATION_REQUIRED', 400, '缺少会话 id，无法发送');
  }
  const input = isPlainObject(body) ? body : {};
  const attributes = parseContentAttributes(input.content_attributes ?? input.contentAttributes);
  const text = typeof input.content === 'string' ? input.content.trim() : '';
  const attachments = collectAttachments(input);
  if (attachments.length > MAX_ATTACHMENTS) {
    throw new SendError(413, 'TOO_MANY_ATTACHMENTS', `单条消息最多 ${MAX_ATTACHMENTS} 个附件`);
  }

  let replyTo;
  const inReplyTo = toPositiveInteger(attributes.in_reply_to ?? input.in_reply_to);
  if (inReplyTo !== null) {
    const targetUuid = messageUuidForCid(store, inReplyTo);
    if (!targetUuid) {
      throw new SendError(422, 'REPLY_TARGET_UNRESOLVED', `引用的消息不存在（in_reply_to=${inReplyTo}）`, {
        hint: '目标消息可能已删除，或不在本机消息映射中；适配层不会把引用降级成纯文本',
      });
    }
    // AllBot validateReplyTo 强制要求 mode ∈ quote|thread|passive；Chatwoot 只有
    // 一种「引用回复」语义，这里固定 quote，是否原生引用由 provider 能力决定。
    replyTo = { messageId: targetUuid, mode: 'quote' };
  }

  if (text === '' && attachments.length === 0) {
    throw new SendError(422, 'EMPTY_MESSAGE', '消息内容不能为空');
  }

  const resolved = [];
  for (const attachment of attachments) {
    resolved.push(await resolveAttachment(attachment, { log }));
  }

  void now;
  // 幂等键 = 会话 + 显式 attempt 身份。相同 echo_id 的网络重试复用同一 key，
  // 用户新一次发送由 Chatwoot 生成新 echo_id → 新 key；没有 attempt 时每次随机，
  // 绝不按内容/分钟窗口去重（否则同一分钟两条真实相同消息会被折叠成一次）。
  const explicitKey = scalarString(idempotencyKey, EXPLICIT_KEY_MAX);
  const resolvedKey = explicitKey
    ?? `${IDEMPOTENCY_PREFIX}${conversationId}:${attemptIdOf(input)}`;

  const base = {
    conversationId,
    idempotencyKey: resolvedKey,
    ...(replyTo ? { replyTo } : {}),
  };

  if (resolved.length === 0) return { ...base, text };

  const segments = [];
  if (text !== '') segments.push({ type: 'text', text });
  for (const attachment of resolved) {
    const uploadId = await uploadAttachment(attachment, allbot, log);
    segments.push(segmentFor(attachment, uploadId));
  }
  return { ...base, segments };
}

/**
 * 通过 AllBot AMS 发送一条消息。
 *
 * @returns {Promise<{result: object, chatwootMessageId: number|null, commandId: string|null,
 *   delivery: string, deliveryNote: string|null, deliveryError: string|null,
 *   identityUuid: string, outbound: object}>}
 */
export async function sendViaAllBot({
  body, uuid, store, allbot, log, idempotencyKey, now = Date.now,
}) {
  const outbound = await buildOutboundBody({ body, uuid, store, allbot, log, idempotencyKey, now });
  const send = typeof allbot?.sendMessage === 'function' ? allbot.sendMessage : allbot?.send;
  if (typeof send !== 'function') {
    throw new SendError('SEND_UNAVAILABLE', 502, 'AllBot 客户端未提供发送接口');
  }

  let result;
  try {
    result = await send.call(allbot, outbound);
  } catch (error) {
    throw toSendError(error);
  }

  if (!isPlainObject(result) || result.ok === false) {
    throw new SendError('SEND_FAILED', 502, 'AllBot 拒绝发送请求', {
      commandId: scalarString(result?.commandId, 200) ?? undefined,
    });
  }
  // 保留 AllBot 回执里的详细失败原因/备注，不用泛化文案覆盖供应商错误。
  const upstreamError = result.error ?? result.delivery?.error ?? result.deliveryError ?? result.lastError ?? null;
  const upstreamDetail = deliveryErrorText(upstreamError);
  if (result.status === 'failed') {
    throw new SendError('SEND_FAILED', 502, upstreamDetail ? `AllBot 投递失败：${upstreamDetail}` : 'AllBot 投递失败', {
      commandId: scalarString(result.commandId, 200) ?? undefined,
      upstreamCode: scalarString(result.code, 80) ?? undefined,
    });
  }

  const commandId = scalarString(result.commandId, 200);
  const messageId = scalarString(result.messageId, 200);
  const identityUuid = messageId ?? (commandId ? `command:${commandId}` : null);
  if (!identityUuid) {
    throw new SendError('SEND_FAILED', 502, 'AllBot 未返回 messageId/commandId，无法定位消息', {
      upstreamCode: 'MISSING_RECEIPT',
    });
  }

  if (!store || typeof store.idMap !== 'function') {
    throw new SendError('SEND_FAILED', 500, '适配层 store 不可用，无法建立消息 id 映射');
  }
  const chatwootMessageId = store.idMap('message', identityUuid);
  if (commandId) {
    // 与 map.mjs 的别名保持一致：先到者为准，后续 SSE 复用同一个 Chatwoot id。
    rememberCommandMessageId(commandId, chatwootMessageId, messageId, store);
  }

  // 发送响应消息的投递语义：走 map 的统一规则。result.status='unknown' 且无 error
  // 是「平台已接收但无逐条回执」→ submitted + accepted_unconfirmed；带 error 仍是 unknown。
  const resolved = resolveConsoleDelivery(deliveryOf(result.status), upstreamError);
  const delivery = resolved.delivery;
  const resultDelivery = isPlainObject(result.delivery) ? result.delivery : {};
  const upstreamNote = scalarString(
    result.deliveryNote
      ?? result.delivery_note
      ?? result.note
      ?? resultDelivery.note
      ?? resultDelivery.console_delivery_note,
    120,
  ) ?? (resultDelivery.nativeQuote === true ? 'rpa_native_quote' : null);
  const deliveryNote = upstreamNote ?? resolved.note;
  // submitted 时统一规则不产出 error，但若上游确实带了详细错误，保留给 UI 做 tooltip，
  // 不能因为状态归一就把真实原因覆盖掉。
  const deliveryError = resolved.errorText ?? (delivery === 'submitted' ? upstreamDetail : null);

  return {
    result,
    chatwootMessageId,
    commandId,
    delivery,
    deliveryNote,
    deliveryError,
    identityUuid,
    outbound,
  };
}
