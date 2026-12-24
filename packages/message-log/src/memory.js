// 内存日志后端：测试与短命令默认，语义与 SQLite/PostgreSQL 一致。
import {
  DEFAULT_CONTENT_MODE,
  LOG_API_VERSION,
  normalizeContentMode,
} from './sanitize.js';
import {
  cloneLogEntry,
  compareLogEntries,
  createStatsState,
  makeLogError,
  matchesLogFilter,
  normalizeQueryFilter,
  normalizeRetentionDays,
  prepareRecordEntry,
  resolvePruneBefore,
  snapshotStats,
} from './common.js';

export function createMemoryLogStore(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = opts.now ?? Date.now;
  const contentMode = normalizeContentMode(opts.contentMode) ?? DEFAULT_CONTENT_MODE;
  const retentionDays = normalizeRetentionDays(opts.retentionDays, 30);
  const logger = opts.logger;
  const state = createStatsState();
  const rows = new Map();
  let closed = false;

  function record(input) {
    try {
      if (closed) {
        state.failed += 1;
        state.lastError = 'LOG_CLOSED';
        return { ok: false, error: 'LOG_CLOSED' };
      }
      const prepared = prepareRecordEntry(input, { now, contentMode });
      if (!prepared.ok) {
        state.failed += 1;
        state.lastError = prepared.error;
        return { ok: false, error: prepared.error };
      }
      const entry = prepared.entry;
      if (rows.has(entry.id)) {
        // 幂等：不覆盖已有记录；计入已接受但不重复写入。
        state.recorded += 1;
        return { ok: true, id: entry.id, duplicate: true };
      }
      rows.set(entry.id, entry);
      state.recorded += 1;
      return { ok: true, id: entry.id };
    } catch (error) {
      state.failed += 1;
      state.lastError = error?.code ?? 'LOG_RECORD_FAILED';
      return { ok: false, error: 'LOG_RECORD_FAILED' };
    }
  }

  async function init() {
    if (closed) throw makeLogError('LOG_CLOSED');
  }

  async function flush() {
    return undefined;
  }

  async function query(filter = {}) {
    if (closed) throw makeLogError('LOG_CLOSED');
    const normalized = normalizeQueryFilter(filter);
    return [...rows.values()]
      .filter((entry) => matchesLogFilter(entry, normalized))
      .sort(compareLogEntries)
      .slice(normalized.offset, normalized.offset + normalized.limit)
      .map(cloneLogEntry);
  }

  async function count(filter = {}) {
    if (closed) throw makeLogError('LOG_CLOSED');
    const normalized = normalizeQueryFilter(filter);
    let total = 0;
    for (const entry of rows.values()) {
      if (matchesLogFilter(entry, normalized)) total += 1;
    }
    return total;
  }

  async function prune({ before } = {}) {
    if (closed) throw makeLogError('LOG_CLOSED');
    const threshold = resolvePruneBefore({ before, retentionDays, now });
    let deleted = 0;
    for (const [id, entry] of rows.entries()) {
      if (entry.createdAt < threshold) {
        rows.delete(id);
        deleted += 1;
      }
    }
    return { deleted };
  }

  async function close() {
    closed = true;
  }

  function stats() {
    return snapshotStats(state, 0);
  }

  return {
    apiVersion: LOG_API_VERSION,
    backend: 'memory',
    init,
    record,
    flush,
    query,
    count,
    prune,
    close,
    stats,
  };
}
