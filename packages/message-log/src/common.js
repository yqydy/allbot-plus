// 各后端共享的小工具：记录预处理、查询过滤、行映射、统计与错误码。
import { randomUUID } from 'node:crypto';
import {
  coerceBoolean,
  normalizeIso,
  resolveNowMs,
  sanitizeLogEntry,
} from './sanitize.js';

export const FILTER_COLUMNS = Object.freeze({
  channelId: 'channel_id',
  accountId: 'account_id',
  accessType: 'access_type',
  direction: 'direction',
  stage: 'stage',
  messageId: 'message_id',
  status: 'status',
});

export function makeLogError(code, message) {
  const error = new Error(message ?? code);
  error.code = code;
  error.logCode = code;
  return error;
}

export function errorCodeOf(error, fallback = 'LOG_ERROR') {
  const base = typeof error?.logCode === 'string'
    ? error.logCode
    : (typeof error?.code === 'string' ? error.code : null);
  let code = base && /^[A-Za-z0-9_:-]{1,64}$/.test(base) ? base : fallback;
  const pgCode = typeof error?.pgCode === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(error.pgCode)
    ? error.pgCode
    : null;
  if (pgCode && !code.includes(pgCode)) code = `${code}:${pgCode}`;
  return code.slice(0, 80);
}

export function logError(logger, message) {
  try {
    if (logger && typeof logger.error === 'function') logger.error(message);
  } catch {
    // 日志通道自身异常不能影响主流程。
  }
}

export function createStatsState() {
  return { recorded: 0, failed: 0, dropped: 0, lastError: null };
}

export function snapshotStats(state, pending = 0) {
  const output = {
    recorded: state.recorded,
    failed: state.failed,
    dropped: state.dropped,
    pending,
  };
  if (state.lastError) output.lastError = state.lastError;
  return output;
}

export function prepareRecordEntry(entry, { now = Date.now, contentMode = 'summary' } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, error: 'INVALID_ENTRY' };
  }
  try {
    const nowMs = resolveNowMs(now);
    const createdAt = normalizeIso(entry.createdAt) ?? new Date(nowMs).toISOString();
    const occurredAt = normalizeIso(entry.occurredAt) ?? createdAt;
    let id;
    if (typeof entry.id === 'string' && entry.id.trim() !== '') id = entry.id;
    else if (typeof entry.id === 'number' && Number.isFinite(entry.id)) id = String(entry.id);
    else id = randomUUID();
    const sanitized = sanitizeLogEntry({ ...entry, id, createdAt, occurredAt }, { contentMode });
    if (!sanitized) return { ok: false, error: 'INVALID_ENTRY' };
    return { ok: true, entry: sanitized };
  } catch {
    return { ok: false, error: 'INVALID_ENTRY' };
  }
}

export function normalizeQueryFilter(filter = {}) {
  const source = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {};
  const output = {};
  for (const key of Object.keys(FILTER_COLUMNS)) {
    if (typeof source[key] === 'string' && source[key] !== '') output[key] = source[key];
  }
  if (typeof source.viaAdapter === 'boolean') output.viaAdapter = source.viaAdapter;
  else {
    const viaAdapter = coerceBoolean(source.viaAdapter);
    if (viaAdapter !== undefined) output.viaAdapter = viaAdapter;
  }
  const since = normalizeIso(source.since);
  if (since) output.since = since;
  const until = normalizeIso(source.until);
  if (until) output.until = until;

  let limit = Number(source.limit);
  if (!Number.isFinite(limit)) limit = 100;
  limit = Math.trunc(limit);
  if (limit < 1) limit = 1;
  if (limit > 1000) limit = 1000;
  output.limit = limit;

  let offset = Number(source.offset);
  if (!Number.isFinite(offset)) offset = 0;
  offset = Math.trunc(offset);
  if (offset < 0) offset = 0;
  output.offset = offset;
  return output;
}

export function matchesLogFilter(entry, filter) {
  for (const key of ['channelId', 'accountId', 'accessType', 'direction', 'stage', 'messageId', 'status']) {
    if (filter[key] !== undefined && entry[key] !== filter[key]) return false;
  }
  if (filter.viaAdapter !== undefined && Boolean(entry.viaAdapter) !== filter.viaAdapter) return false;
  if (filter.since !== undefined && !(entry.createdAt >= filter.since)) return false;
  if (filter.until !== undefined && !(entry.createdAt <= filter.until)) return false;
  return true;
}

export function compareLogEntries(left, right) {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  const leftId = left.id ?? '';
  const rightId = right.id ?? '';
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

export function cloneLogEntry(entry) {
  const clone = { ...entry };
  clone.segmentTypes = Array.isArray(entry.segmentTypes) ? [...entry.segmentTypes] : [];
  try {
    clone.metadata = structuredClone(entry.metadata ?? {});
  } catch {
    clone.metadata = { ...(entry.metadata ?? {}) };
  }
  return clone;
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // 非法 JSON 按空数组处理
    }
  }
  return [];
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // 非法 JSON 按空对象处理
    }
  }
  return {};
}

export function rowToLogEntry(row) {
  const viaAdapter = row.via_adapter === true || row.via_adapter === 1
    || row.via_adapter === 't' || row.via_adapter === 'true' || row.via_adapter === '1';
  return {
    id: row.id,
    apiVersion: row.api_version,
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
    direction: row.direction,
    stage: row.stage,
    status: row.status,
    channelId: row.channel_id,
    accountId: row.account_id,
    accessType: row.access_type,
    viaAdapter,
    adapterType: row.adapter_type ?? null,
    messageId: row.message_id ?? null,
    sessionId: row.session_id ?? null,
    messageType: row.message_type ?? null,
    senderId: row.sender_id ?? null,
    senderName: row.sender_name ?? null,
    segmentTypes: parseJsonArray(row.segment_types),
    content: row.content ?? null,
    contentLength: row.content_length === null || row.content_length === undefined
      ? null
      : Number(row.content_length),
    contentHash: row.content_hash ?? null,
    metadata: parseJsonObject(row.metadata),
    errorCode: row.error_code ?? null,
  };
}

export function resolvePruneBefore({ before, retentionDays = 30, now = Date.now } = {}) {
  if (before !== undefined && before !== null && before !== '') {
    const iso = normalizeIso(before);
    if (!iso) throw makeLogError('INVALID_BEFORE', 'prune before 必须是合法时间');
    return iso;
  }
  const days = Number(retentionDays);
  const safeDays = Number.isFinite(days) && days >= 0 ? days : 30;
  return new Date(resolveNowMs(now) - safeDays * 86400000).toISOString();
}

export function normalizeRetentionDays(value, fallback = 30) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.min(Math.trunc(numeric), 36500);
}

export function positiveInteger(value, fallback, minimum = 1) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(minimum, Math.trunc(numeric));
}
