// 从入站草稿构造 canonical 日志记录；只读取草稿，不修改、不写入 raw/headers。
import { randomUUID } from 'node:crypto';
import {
  LOG_API_VERSION,
  normalizeContentMode,
  normalizeIso,
  resolveNowMs,
  redactText,
  sha256Hex,
  truncateText,
} from './sanitize.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickNullableString(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value === '' ? null : value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    const text = String(value);
    return text === '' ? null : text;
  }
  return null;
}

function pickProviderId(provider, channelId) {
  let id;
  if (typeof provider === 'string') id = provider;
  else if (provider && typeof provider === 'object') id = provider.id;
  if (id === undefined || id === null || id === '') id = channelId;
  if (id === undefined || id === null) return '';
  if (typeof id === 'string') return id;
  if (typeof id === 'number' || typeof id === 'bigint') return String(id);
  return '';
}

function pickDraftText(draft) {
  // 优先 messageStr → text → content；对象/数组不序列化进正文，跳到下一个来源。
  for (const key of ['messageStr', 'text', 'content']) {
    const value = draft[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  }
  return '';
}

function normalizeDraftTimestamp(value, nowMs) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? value.toISOString() : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // 小于 1e11 的数字按秒处理（当前秒级约 1.7e9），其余按毫秒。
    const ms = value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (/^\d{10,17}$/.test(trimmed)) {
      const numeric = Number(trimmed);
      const ms = numeric < 1e11 ? numeric * 1000 : numeric;
      const date = new Date(ms);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    const time = Date.parse(trimmed);
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  }
  return null;
}

function extractSegmentTypes(draft) {
  const output = [];
  if (!Array.isArray(draft.segments)) return output;
  const seen = new Set();
  for (const segment of draft.segments) {
    if (!segment || typeof segment !== 'object') continue;
    const type = segment.type;
    if (typeof type !== 'string' || type === '') continue;
    if (seen.has(type)) continue;
    seen.add(type);
    output.push(type);
  }
  return output;
}

export function buildMessageLogEntry(input = {}) {
  const source = isPlainObject(input) ? input : {};
  const draftSource = source.draft;
  const draft = isPlainObject(draftSource) ? draftSource : {};
  const nowMs = resolveNowMs(source.now);
  const nowIso = new Date(nowMs).toISOString();

  const direction = source.direction === 'outbound' ? 'outbound' : 'inbound';
  const accessTypeRaw = pickNullableString(source.accessType);
  const accessType = accessTypeRaw ?? 'custom';
  let viaAdapter = typeof source.viaAdapter === 'boolean' ? source.viaAdapter : accessType !== 'rpa';
  if (accessType === 'rpa') viaAdapter = false;
  let adapterType = pickNullableString(source.adapterType);
  if (!viaAdapter) adapterType = null;
  else if (!adapterType) adapterType = accessType;

  const sender = isPlainObject(draft.sender) ? draft.sender : null;
  const text = pickDraftText(draft);

  const metadata = {};
  if (isPlainObject(source.metadata)) Object.assign(metadata, source.metadata);
  let errorCode = pickNullableString(source.errorCode);
  const extra = isPlainObject(source.extra) ? source.extra : null;
  if (extra) {
    if (isPlainObject(extra.metadata)) Object.assign(metadata, extra.metadata);
    if (errorCode === null && extra.errorCode !== undefined) errorCode = pickNullableString(extra.errorCode);
    for (const [key, value] of Object.entries(extra)) {
      if (key === 'metadata' || key === 'errorCode') continue;
      metadata[key] = value;
    }
  }

  let senderName = pickNullableString(sender?.name ?? draft.senderName);
  if (senderName !== null) senderName = truncateText(redactText(senderName), 1024);

  const entry = {
    id: pickNullableString(source.id) ?? randomUUID(),
    apiVersion: LOG_API_VERSION,
    occurredAt: normalizeDraftTimestamp(draft.timestamp, nowMs) ?? normalizeIso(source.occurredAt) ?? nowIso,
    createdAt: nowIso,
    direction,
    stage: pickNullableString(source.stage) ?? (direction === 'outbound' ? 'outbound' : 'ingress'),
    status: pickNullableString(source.status) ?? 'received',
    channelId: pickProviderId(source.provider, source.channelId),
    accountId: pickNullableString(source.accountId) ?? pickNullableString(draft.accountId) ?? '',
    accessType,
    viaAdapter,
    adapterType,
    messageId: pickNullableString(draft.messageId ?? draft.id),
    sessionId: pickNullableString(draft.sessionId ?? draft.conversationId),
    messageType: draft.messageType === 'dm' || draft.messageType === 'group' ? draft.messageType : null,
    senderId: pickNullableString(sender?.id ?? draft.senderId),
    senderName,
    segmentTypes: extractSegmentTypes(draft),
    // 正文完整保留到 sanitize/record 阶段，由 contentMode 统一截断 + 脱敏。
    content: text,
    contentLength: text.length,
    contentHash: sha256Hex(text),
    metadata,
    errorCode,
  };
  // 记录级 contentMode 透传给 record/sanitizeLogEntry 使用（不落库）。
  const contentMode = normalizeContentMode(source.contentMode);
  if (contentMode) entry.contentMode = contentMode;
  return entry;
}
