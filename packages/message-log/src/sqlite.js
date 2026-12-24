// SQLite 日志后端：node:sqlite DatabaseSync，同步直写、参数化查询。
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CONTENT_MODE,
  LOG_API_VERSION,
  normalizeContentMode,
} from './sanitize.js';
import {
  FILTER_COLUMNS,
  createStatsState,
  errorCodeOf,
  logError,
  makeLogError,
  normalizeQueryFilter,
  normalizeRetentionDays,
  prepareRecordEntry,
  resolvePruneBefore,
  rowToLogEntry,
  snapshotStats,
} from './common.js';

const SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS message_logs (
  id TEXT PRIMARY KEY,
  api_version TEXT NOT NULL DEFAULT '1.0',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  direction TEXT NOT NULL,
  stage TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  access_type TEXT NOT NULL,
  via_adapter INTEGER NOT NULL,
  adapter_type TEXT,
  message_id TEXT,
  session_id TEXT,
  message_type TEXT,
  sender_id TEXT,
  sender_name TEXT,
  segment_types TEXT NOT NULL DEFAULT '[]',
  content TEXT,
  content_length INTEGER,
  content_hash TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_message_logs_created_at ON message_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_message_logs_channel_created ON message_logs (channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_message_logs_message_id ON message_logs (message_id);
`;

const INSERT_SQL = `
INSERT INTO message_logs (
  id, api_version, occurred_at, created_at, direction, stage, channel_id, account_id,
  access_type, via_adapter, adapter_type, message_id, session_id, message_type,
  sender_id, sender_name, segment_types, content, content_length, content_hash,
  metadata, status, error_code
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO NOTHING
`;

function entryToSqlValues(entry) {
  return [
    entry.id,
    entry.apiVersion,
    entry.occurredAt,
    entry.createdAt,
    entry.direction,
    entry.stage,
    entry.channelId,
    entry.accountId,
    entry.accessType,
    entry.viaAdapter ? 1 : 0,
    entry.adapterType ?? null,
    entry.messageId ?? null,
    entry.sessionId ?? null,
    entry.messageType ?? null,
    entry.senderId ?? null,
    entry.senderName ?? null,
    JSON.stringify(entry.segmentTypes ?? []),
    entry.content ?? null,
    entry.contentLength ?? null,
    entry.contentHash ?? null,
    JSON.stringify(entry.metadata ?? {}),
    entry.status,
    entry.errorCode ?? null,
  ];
}

function buildWhere(filter) {
  const clauses = [];
  const params = [];
  for (const [key, column] of Object.entries(FILTER_COLUMNS)) {
    if (filter[key] !== undefined) {
      clauses.push(`${column} = ?`);
      params.push(filter[key]);
    }
  }
  if (filter.viaAdapter !== undefined) {
    clauses.push('via_adapter = ?');
    params.push(filter.viaAdapter ? 1 : 0);
  }
  if (filter.since !== undefined) {
    clauses.push('created_at >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    clauses.push('created_at <= ?');
    params.push(filter.until);
  }
  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function createSqliteLogStore(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const dbPath = typeof opts.path === 'string' && opts.path !== '' ? opts.path : ':memory:';
  const now = opts.now ?? Date.now;
  const contentMode = normalizeContentMode(opts.contentMode) ?? DEFAULT_CONTENT_MODE;
  const retentionDays = normalizeRetentionDays(opts.retentionDays, 30);
  const logger = opts.logger;
  const state = createStatsState();
  let db = null;
  let insertStmt = null;
  let closed = false;

  function openDb() {
    if (closed) throw makeLogError('LOG_CLOSED');
    if (db) return db;
    const database = new DatabaseSync(dbPath);
    try {
      if (dbPath !== ':memory:') {
        try {
          database.exec('PRAGMA journal_mode = WAL');
        } catch {
          // 受限文件系统不支持 WAL 时保持默认模式
        }
      }
      // 与 store-sqlite 同库并发时等待写锁。
      database.exec('PRAGMA busy_timeout = 5000');
      database.exec(SQLITE_DDL);
    } catch (error) {
      try {
        database.close();
      } catch {
        // ignore
      }
      throw error;
    }
    db = database;
    insertStmt = database.prepare(INSERT_SQL);
    return db;
  }

  async function init() {
    if (closed) throw makeLogError('LOG_CLOSED');
    openDb();
  }

  function failWrite(id, error) {
    state.failed += 1;
    state.lastError = errorCodeOf(error, 'SQLITE_WRITE_FAILED');
    logError(logger, `[message-log] sqlite 写入失败：${state.lastError}`);
    return id ? { ok: false, id, error: 'LOG_WRITE_FAILED' } : { ok: false, error: 'LOG_WRITE_FAILED' };
  }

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
      try {
        openDb();
      } catch (error) {
        return failWrite(entry.id, error);
      }
      try {
        const result = insertStmt.run(...entryToSqlValues(entry));
        const duplicate = Number(result.changes) === 0;
        state.recorded += 1;
        return duplicate
          ? { ok: true, id: entry.id, duplicate: true }
          : { ok: true, id: entry.id };
      } catch (error) {
        return failWrite(entry.id, error);
      }
    } catch (error) {
      return failWrite(null, error);
    }
  }

  async function flush() {
    return undefined;
  }

  async function query(filter = {}) {
    if (closed) throw makeLogError('LOG_CLOSED');
    const database = openDb();
    const normalized = normalizeQueryFilter(filter);
    const where = buildWhere(normalized);
    const statement = database.prepare(`
      SELECT * FROM message_logs
      ${where.sql}
      ORDER BY created_at ASC, id ASC
      LIMIT ? OFFSET ?
    `);
    try {
      const rows = statement.all(...where.params, normalized.limit, normalized.offset);
      return rows.map(rowToLogEntry);
    } catch (error) {
      throw makeLogError('SQLITE_QUERY_FAILED', `sqlite 查询失败（${errorCodeOf(error, 'SQLITE_QUERY_FAILED')}）`);
    }
  }

  async function count(filter = {}) {
    if (closed) throw makeLogError('LOG_CLOSED');
    const database = openDb();
    const normalized = normalizeQueryFilter(filter);
    const where = buildWhere(normalized);
    const row = database.prepare(`SELECT COUNT(*) AS n FROM message_logs ${where.sql}`).get(...where.params);
    return Number(row?.n ?? 0);
  }

  async function prune({ before } = {}) {
    if (closed) throw makeLogError('LOG_CLOSED');
    const database = openDb();
    const threshold = resolvePruneBefore({ before, retentionDays, now });
    const result = database.prepare('DELETE FROM message_logs WHERE created_at < ?').run(threshold);
    return { deleted: Number(result.changes) };
  }

  async function close() {
    if (closed) return;
    closed = true;
    insertStmt = null;
    if (db) {
      try {
        db.close();
      } catch {
        // 已关闭或无连接时忽略
      }
      db = null;
    }
  }

  function stats() {
    return snapshotStats(state, 0);
  }

  return {
    apiVersion: LOG_API_VERSION,
    backend: 'sqlite',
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
