// 日志脱敏与字段白名单：所有后端写库前统一经过这里。
import { createHash } from 'node:crypto';

export const LOG_API_VERSION = '1.0';
export const REDACTED = '[REDACTED]';
export const TRUNCATED = '[TRUNCATED]';
export const DEFAULT_CONTENT_MODE = 'summary';
export const CONTENT_MODE_LIMITS = Object.freeze({ none: 0, summary: 512, full: 8192 });
export const METADATA_LIMITS = Object.freeze({ depth: 6, string: 1024, array: 100, keys: 50 });

const CONTENT_MODES = new Set(['none', 'summary', 'full']);
// 设计文档 §2.2：键名大小写不敏感匹配即脱敏（宁可误伤）。
const SENSITIVE_KEY_PATTERN = /token|secret|password|passwd|api[-_]?key|apikey|access[-_]?key|cookie|authorization|credential|encodingAesKey|deviceKey|private[-_]?key|session[-_]?key/i;
const DROPPED_KEY_PATTERN = /^(raw|headers|requestHeaders)$/i;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

// 正文中的常见凭据形态；只在明显的 token 边界上替换，避免误伤普通数字/消息 ID。
const TEXT_REDACTION_RULES = [
  [/(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+\/=-]{6,}/gi, 'Bearer [REDACTED]'],
  [/\b(token|access_token|refresh_token|id_token|api_key|apikey|api-key|secret|password|passwd|session_key|sessionKey|appSecret|encodingAesKey|deviceKey)=([^&\s"'<>]{4,})/gi, '$1=[REDACTED]'],
  [/(?<![A-Za-z0-9_-])sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{6,}/g, '[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]'],
  [/\b(?:xox[baprs])-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]'],
];

export function normalizeContentMode(value) {
  if (typeof value !== 'string') return undefined;
  const mode = value.trim().toLowerCase();
  return CONTENT_MODES.has(mode) ? mode : undefined;
}

export function redactText(text) {
  if (typeof text !== 'string' || text === '') return text;
  let output = text;
  for (const [pattern, replacement] of TEXT_REDACTION_RULES) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function resolveNowMs(now) {
  if (typeof now === 'function') {
    const value = now();
    if (value instanceof Date) {
      const time = value.getTime();
      return Number.isFinite(time) ? time : Date.now();
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : Date.now();
  }
  if (now instanceof Date) {
    const time = now.getTime();
    return Number.isFinite(time) ? time : Date.now();
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  return Date.now();
}

export function normalizeIso(value) {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? value.toISOString() : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (/^\d{10,17}$/.test(trimmed)) {
      const numeric = Number(trimmed);
      const seconds = numeric < 1e11 ? numeric : null;
      const date = new Date(seconds !== null ? seconds * 1000 : numeric);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    const time = Date.parse(trimmed);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  }
  return null;
}

export function coerceBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'off'].includes(text)) return false;
  }
  return undefined;
}

export function truncateText(text, maxLength) {
  if (typeof text !== 'string' || text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1)}…`;
}

function textValue(value, maxLength = 1024) {
  let text;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') text = String(value);
  else return '';
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function nullableTextValue(value) {
  if (value === null || value === undefined) return null;
  const text = textValue(value, 1024);
  return text === '' ? null : text;
}

const ERROR_CODE_MAX_LENGTH = 256;

// errorCode 可能来自 provider 错误文本：先限长，再走与正文相同的凭据脱敏，
// 最后再限长兜底（脱敏替换可能扩写）。空值保持 null。
function errorCodeValue(value) {
  if (value === null || value === undefined) return null;
  const text = textValue(value, 1024);
  if (text === '') return null;
  return truncateText(
    redactText(truncateText(text, ERROR_CODE_MAX_LENGTH)),
    ERROR_CODE_MAX_LENGTH,
  );
}

function nonNegativeIntegerValue(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.trunc(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const numeric = Number(value.trim());
    return Number.isSafeInteger(numeric) ? numeric : null;
  }
  return null;
}

function sanitizeMetadataValue(value, state, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') return truncateText(redactText(value), state.maxString);
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'boolean') return value;
  if (type === 'bigint') return truncateText(String(value), state.maxString);
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? value.toISOString() : null;
  }
  if (value instanceof Uint8Array) return undefined;
  // 递归深度上限：容器本身计入深度，超过即截断标记。
  if (depth >= state.maxDepth) return TRUNCATED;
  if (state.seen.has(value)) return '[CIRCULAR]';
  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      const output = [];
      const limit = Math.min(value.length, state.maxArray);
      for (let index = 0; index < limit; index += 1) {
        const item = sanitizeMetadataValue(value[index], state, depth + 1);
        if (item !== undefined) output.push(item);
      }
      return output;
    }
    const output = {};
    const keys = Object.keys(value).slice(0, state.maxKeys);
    for (const key of keys) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (DROPPED_KEY_PATTERN.test(key)) continue;
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        output[key] = REDACTED;
        continue;
      }
      const item = sanitizeMetadataValue(value[key], state, depth + 1);
      if (item !== undefined) output[key] = item;
    }
    return output;
  } finally {
    state.seen.delete(value);
  }
}

export function sanitizeMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const state = {
    seen: new WeakSet(),
    maxDepth: METADATA_LIMITS.depth,
    maxString: METADATA_LIMITS.string,
    maxArray: METADATA_LIMITS.array,
    maxKeys: METADATA_LIMITS.keys,
  };
  const result = sanitizeMetadataValue(metadata, state, 0);
  return result && typeof result === 'object' && !Array.isArray(result) ? result : {};
}

// 字段白名单 + 脱敏/截断。非对象返回 null（record 会映射为 INVALID_ENTRY）。
export function sanitizeLogEntry(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const contentMode = normalizeContentMode(entry.contentMode)
    ?? normalizeContentMode(opts.contentMode)
    ?? DEFAULT_CONTENT_MODE;

  const direction = entry.direction === 'outbound' ? 'outbound' : 'inbound';
  const accessType = textValue(entry.accessType, 64) || 'custom';
  let viaAdapter = coerceBoolean(entry.viaAdapter);
  if (viaAdapter === undefined) viaAdapter = accessType !== 'rpa';
  let adapterType = nullableTextValue(entry.adapterType);
  if (accessType === 'rpa') viaAdapter = false;
  if (!viaAdapter) adapterType = null;
  else if (!adapterType) adapterType = accessType;

  const messageType = entry.messageType === 'dm' || entry.messageType === 'group' ? entry.messageType : null;

  const segmentTypes = [];
  if (Array.isArray(entry.segmentTypes)) {
    const seen = new Set();
    for (const item of entry.segmentTypes) {
      if (typeof item !== 'string' || item === '') continue;
      const type = item.slice(0, 128);
      if (seen.has(type)) continue;
      seen.add(type);
      segmentTypes.push(type);
      if (segmentTypes.length >= METADATA_LIMITS.array) break;
    }
  }

  const rawContent = typeof entry.content === 'string' ? entry.content : null;
  let contentLength = nonNegativeIntegerValue(entry.contentLength);
  let contentHash = typeof entry.contentHash === 'string' && /^[a-fA-F0-9]{64}$/.test(entry.contentHash)
    ? entry.contentHash.toLowerCase()
    : null;
  let content = null;
  if (rawContent !== null) {
    if (contentLength === null) contentLength = rawContent.length;
    if (!contentHash) contentHash = sha256Hex(rawContent);
    if (contentMode !== 'none') {
      const limit = CONTENT_MODE_LIMITS[contentMode];
      // 先截断再脱敏（设计文档 §2.1）。
      let text = rawContent.slice(0, limit);
      if (contentMode === 'summary' && rawContent.length > limit) text += '…';
      content = redactText(text);
    }
  }

  let senderName = nullableTextValue(entry.senderName);
  if (senderName !== null) senderName = truncateText(redactText(senderName), 1024);

  return {
    id: nullableTextValue(entry.id),
    apiVersion: textValue(entry.apiVersion, 32) || LOG_API_VERSION,
    occurredAt: normalizeIso(entry.occurredAt),
    createdAt: normalizeIso(entry.createdAt),
    direction,
    stage: textValue(entry.stage, 64) || (direction === 'outbound' ? 'outbound' : 'ingress'),
    status: textValue(entry.status, 64) || 'received',
    channelId: textValue(entry.channelId, 512),
    accountId: textValue(entry.accountId, 512),
    accessType,
    viaAdapter,
    adapterType,
    messageId: nullableTextValue(entry.messageId),
    sessionId: nullableTextValue(entry.sessionId),
    messageType,
    senderId: nullableTextValue(entry.senderId),
    senderName,
    segmentTypes,
    content,
    contentLength,
    contentHash,
    metadata: sanitizeMetadata(entry.metadata),
    errorCode: errorCodeValue(entry.errorCode),
  };
}
