// PostgreSQL 日志后端：record 同步入队并返回 queued，flush 单飞异步批量写入（事务）。
import {
  DEFAULT_CONTENT_MODE,
  LOG_API_VERSION,
  normalizeContentMode,
  resolveNowMs,
} from './sanitize.js';
import {
  createPgClient,
  escapeLiteral,
  parsePostgresConfig,
  quoteIdentifier,
} from './pg-wire.js';
import {
  FILTER_COLUMNS,
  createStatsState,
  errorCodeOf,
  logError,
  makeLogError,
  normalizeQueryFilter,
  normalizeRetentionDays,
  positiveInteger,
  prepareRecordEntry,
  resolvePruneBefore,
  rowToLogEntry,
  snapshotStats,
} from './common.js';

const TABLE_NAME = 'message_logs';
const MIGRATIONS_TABLE_NAME = 'message_log_schema_migrations';
const MIGRATION_VERSION = '001_message_logs';

const SELECT_COLUMNS = [
  'id', 'api_version', 'occurred_at', 'created_at', 'direction', 'stage',
  'channel_id', 'account_id', 'access_type', 'via_adapter', 'adapter_type',
  'message_id', 'session_id', 'message_type', 'sender_id', 'sender_name',
  'segment_types', 'content', 'content_length', 'content_hash', 'metadata',
  'status', 'error_code',
].join(', ');

const INSERT_COLUMNS = [
  'id', 'api_version', 'occurred_at', 'created_at', 'direction', 'stage',
  'channel_id', 'account_id', 'access_type', 'via_adapter', 'adapter_type',
  'message_id', 'session_id', 'message_type', 'sender_id', 'sender_name',
  'segment_types', 'content', 'content_length', 'content_hash', 'metadata',
  'status', 'error_code',
].join(', ');

const CONNECTION_ERROR_CODES = new Set([
  'PG_CONNECT_FAILED',
  'PG_CONNECT_TIMEOUT',
  'PG_CONNECTION_CLOSED',
  'PG_NOT_CONNECTED',
  'PG_AUTH_FAILED',
  'PG_SSL_FAILED',
  'PG_SSL_UNSUPPORTED',
  'PG_PROTOCOL_ERROR',
  'PG_CLOSED',
]);

function isConnectionError(error) {
  return CONNECTION_ERROR_CODES.has(error?.code);
}

function publicError(error, fallbackCode, prefix) {
  const code = errorCodeOf(error, fallbackCode);
  const wrapped = new Error(`${prefix}（${code}）`);
  wrapped.code = fallbackCode;
  wrapped.logCode = fallbackCode;
  if (error?.pgCode) wrapped.pgCode = error.pgCode;
  wrapped.cause = error;
  return wrapped;
}

function tableNameFor(config) {
  return `${quoteIdentifier(config.schema, 'schema')}.${quoteIdentifier(TABLE_NAME, 'table')}`;
}

function buildWhereSql(filter) {
  const clauses = [];
  for (const [key, column] of Object.entries(FILTER_COLUMNS)) {
    if (filter[key] !== undefined) clauses.push(`${column} = ${escapeLiteral(filter[key])}`);
  }
  if (filter.viaAdapter !== undefined) clauses.push(`via_adapter = ${filter.viaAdapter ? 'TRUE' : 'FALSE'}`);
  if (filter.since !== undefined) clauses.push(`created_at >= ${escapeLiteral(filter.since)}`);
  if (filter.until !== undefined) clauses.push(`created_at <= ${escapeLiteral(filter.until)}`);
  return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
}

function buildInsertSql(entry, config) {
  const table = tableNameFor(config);
  const values = [
    escapeLiteral(entry.id),
    escapeLiteral(entry.apiVersion),
    escapeLiteral(entry.occurredAt),
    escapeLiteral(entry.createdAt),
    escapeLiteral(entry.direction),
    escapeLiteral(entry.stage),
    escapeLiteral(entry.channelId),
    escapeLiteral(entry.accountId),
    escapeLiteral(entry.accessType),
    entry.viaAdapter ? 'TRUE' : 'FALSE',
    escapeLiteral(entry.adapterType),
    escapeLiteral(entry.messageId),
    escapeLiteral(entry.sessionId),
    escapeLiteral(entry.messageType),
    escapeLiteral(entry.senderId),
    escapeLiteral(entry.senderName),
    `${escapeLiteral(JSON.stringify(entry.segmentTypes ?? []))}::jsonb`,
    escapeLiteral(entry.content),
    escapeLiteral(entry.contentLength),
    escapeLiteral(entry.contentHash),
    `${escapeLiteral(JSON.stringify(entry.metadata ?? {}))}::jsonb`,
    escapeLiteral(entry.status),
    escapeLiteral(entry.errorCode),
  ];
  return `INSERT INTO ${table} (${INSERT_COLUMNS}) VALUES (${values.join(', ')}) ON CONFLICT (id) DO NOTHING`;
}

function buildRawPgConfig(options) {
  const source = options.postgres ?? options.pg ?? {};
  const base = typeof source === 'string'
    ? { url: source }
    : (source && typeof source === 'object' && !Array.isArray(source) ? { ...source } : {});
  for (const key of ['url', 'host', 'port', 'user', 'password', 'database', 'ssl', 'connectionTimeoutMs', 'schema']) {
    if (options[key] !== undefined) base[key] = options[key];
  }
  return base;
}

export function createPostgresLogStore(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = opts.now ?? Date.now;
  const contentMode = normalizeContentMode(opts.contentMode) ?? DEFAULT_CONTENT_MODE;
  const retentionDays = normalizeRetentionDays(opts.retentionDays, 30);
  const flushBatch = positiveInteger(opts.flushBatch, 50, 1);
  const flushIntervalMs = positiveInteger(opts.flushIntervalMs, 250, 1);
  const maxBuffer = positiveInteger(opts.maxBuffer, 1000, 1);
  const maxRetries = positiveInteger(opts.maxRetries, 1, 0);
  const logger = opts.logger;
  const clientFactory = typeof opts.clientFactory === 'function' ? opts.clientFactory : null;
  const pgWire = opts.pgWire && typeof opts.pgWire === 'object' ? opts.pgWire : null;
  const rawPgConfig = buildRawPgConfig(opts);

  const state = createStatsState();
  const buffer = [];
  let parsedConfig = null;
  let client = null;
  let clientAlive = false;
  let connectingPromise = null;
  let initPromise = null;
  let initialized = false;
  let timer = null;
  let activeFlush = null;
  let closing = false;
  let closed = false;
  let closePromise = null;
  let disposed = false;

  function getConfig() {
    if (!parsedConfig) parsedConfig = parsePostgresConfig(rawPgConfig);
    return parsedConfig;
  }

  function createUnderlyingClient(config) {
    if (clientFactory) return clientFactory({ ...config });
    if (pgWire && typeof pgWire.createPgClient === 'function') return pgWire.createPgClient({ ...config });
    return createPgClient({ ...config });
  }

  async function dropClient() {
    const old = client;
    client = null;
    clientAlive = false;
    if (old) {
      try {
        await old.close?.();
      } catch {
        // 关闭旧连接失败不影响后续重连
      }
    }
  }

  function ensureConnected() {
    if (disposed) return Promise.reject(makeLogError('LOG_CLOSED'));
    if (client && clientAlive) return Promise.resolve(client);
    if (connectingPromise) return connectingPromise;
    connectingPromise = (async () => {
      await dropClient();
      const config = getConfig();
      const nextClient = createUnderlyingClient(config);
      if (!nextClient || typeof nextClient.connect !== 'function' || typeof nextClient.query !== 'function') {
        throw makeLogError('PG_CLIENT_INVALID', 'PostgreSQL 客户端实现不完整');
      }
      try {
        await nextClient.connect();
      } catch (error) {
        try {
          await nextClient.close?.();
        } catch {
          // ignore
        }
        throw error;
      }
      if (disposed) {
        try {
          await nextClient.close?.();
        } catch {
          // ignore
        }
        throw makeLogError('LOG_CLOSED');
      }
      client = nextClient;
      clientAlive = true;
      return client;
    })().finally(() => {
      connectingPromise = null;
    });
    return connectingPromise;
  }

  async function runMigrations(dbClient, config) {
    const table = tableNameFor(config);
    const schema = quoteIdentifier(config.schema, 'schema');
    const migrationsTable = `${schema}.${quoteIdentifier(MIGRATIONS_TABLE_NAME, 'table')}`;
    const indexCreated = quoteIdentifier('idx_message_logs_created_at', 'index');
    const indexChannel = quoteIdentifier('idx_message_logs_channel_created', 'index');
    const indexMessage = quoteIdentifier('idx_message_logs_message_id', 'index');
    const appliedAt = new Date(resolveNowMs(now)).toISOString();

    await dbClient.query('BEGIN');
    try {
      await dbClient.query(`
        CREATE TABLE IF NOT EXISTS ${migrationsTable} (
          version TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL
        )
      `);
      await dbClient.query(`
        CREATE TABLE IF NOT EXISTS ${table} (
          id TEXT PRIMARY KEY,
          api_version TEXT NOT NULL DEFAULT '1.0',
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          direction TEXT NOT NULL,
          stage TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          access_type TEXT NOT NULL,
          via_adapter BOOLEAN NOT NULL,
          adapter_type TEXT,
          message_id TEXT,
          session_id TEXT,
          message_type TEXT,
          sender_id TEXT,
          sender_name TEXT,
          segment_types JSONB NOT NULL DEFAULT '[]'::jsonb,
          content TEXT,
          content_length INTEGER,
          content_hash TEXT,
          metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          status TEXT NOT NULL,
          error_code TEXT
        )
      `);
      await dbClient.query(`CREATE INDEX IF NOT EXISTS ${indexCreated} ON ${table} (created_at)`);
      await dbClient.query(`CREATE INDEX IF NOT EXISTS ${indexChannel} ON ${table} (channel_id, created_at)`);
      await dbClient.query(`CREATE INDEX IF NOT EXISTS ${indexMessage} ON ${table} (message_id)`);
      await dbClient.query(`
        INSERT INTO ${migrationsTable} (version, applied_at)
        VALUES (${escapeLiteral(MIGRATION_VERSION)}, ${escapeLiteral(appliedAt)})
        ON CONFLICT (version) DO NOTHING
      `);
      await dbClient.query('COMMIT');
    } catch (error) {
      try {
        await dbClient.query('ROLLBACK');
      } catch {
        // 回滚失败时保留原始错误
      }
      throw error;
    }
  }

  function startTimer() {
    if (timer || closing || closed) return;
    timer = setInterval(() => {
      if (buffer.length > 0 && !activeFlush) runFlush();
    }, flushIntervalMs);
    // 定时器不应阻止进程退出。
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function init() {
    if (closing || closed) throw makeLogError('LOG_CLOSED');
    if (initialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        const dbClient = await ensureConnected();
        const config = getConfig();
        await runMigrations(dbClient, config);
        startTimer();
        initialized = true;
      } catch (error) {
        await dropClient();
        throw publicError(error, 'PG_INIT_FAILED', 'message-log postgres 初始化失败');
      } finally {
        initPromise = null;
      }
    })();
    return initPromise;
  }

  async function writeBatch(batch) {
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const config = getConfig();
        const dbClient = await ensureConnected();
        await dbClient.query('BEGIN');
        try {
          for (const entry of batch) {
            await dbClient.query(buildInsertSql(entry, config));
          }
          await dbClient.query('COMMIT');
        } catch (error) {
          try {
            await dbClient.query('ROLLBACK');
          } catch {
            // 回滚失败时连接大概率已失效，由外层丢弃客户端
          }
          throw error;
        }
        return true;
      } catch (error) {
        lastError = error;
        await dropClient();
      }
    }
    state.failed += batch.length;
    state.dropped += batch.length;
    state.lastError = errorCodeOf(lastError, 'PG_WRITE_FAILED');
    logError(logger, `[message-log] postgres 批量写入失败，丢弃 ${batch.length} 条（${state.lastError}）`);
    return false;
  }

  function runFlush() {
    if (activeFlush) return activeFlush;
    const run = (async () => {
      try {
        while (buffer.length > 0) {
          const batch = buffer.splice(0, flushBatch);
          if (batch.length === 0) break;
          await writeBatch(batch);
        }
      } catch (error) {
        // writeBatch 已自行处理失败；这里是最后一道兜底，避免未处理拒绝。
        state.failed += 1;
        state.lastError = errorCodeOf(error, 'PG_FLUSH_FAILED');
        logError(logger, `[message-log] postgres flush 异常（${state.lastError}）`);
      } finally {
        activeFlush = null;
      }
    })();
    activeFlush = run;
    return run;
  }

  async function flush() {
    while (buffer.length > 0 || activeFlush) {
      if (activeFlush) {
        try {
          await activeFlush;
        } catch {
          // runFlush 不抛出，此处仅防御
        }
      } else if (buffer.length > 0) {
        try {
          await runFlush();
        } catch {
          // ignore
        }
      } else {
        break;
      }
    }
  }

  function record(input) {
    try {
      if (closing || closed) {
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
      if (buffer.length >= maxBuffer) {
        state.failed += 1;
        state.dropped += 1;
        state.lastError = 'LOG_BUFFER_FULL';
        logError(logger, `[message-log] postgres 缓冲区已满（maxBuffer=${maxBuffer}），丢弃记录`);
        return { ok: false, id: entry.id, error: 'LOG_BUFFER_FULL' };
      }
      buffer.push(entry);
      state.recorded += 1;
      startTimer();
      if (buffer.length >= flushBatch) {
        runFlush().catch(() => {});
      }
      return { ok: true, id: entry.id, queued: true };
    } catch (error) {
      state.failed += 1;
      state.lastError = errorCodeOf(error, 'LOG_RECORD_FAILED');
      logError(logger, `[message-log] postgres 记录入队失败（${state.lastError}）`);
      return { ok: false, error: 'LOG_RECORD_FAILED' };
    }
  }

  async function query(filter = {}) {
    if (closing || closed) throw makeLogError('LOG_CLOSED');
    const normalized = normalizeQueryFilter(filter);
    let config;
    try {
      config = getConfig();
    } catch (error) {
      throw publicError(error, 'PG_QUERY_FAILED', 'message-log postgres 配置非法');
    }
    const table = tableNameFor(config);
    const where = buildWhereSql(normalized);
    const limit = Math.trunc(normalized.limit);
    const offset = Math.trunc(normalized.offset);
    const sql = `SELECT ${SELECT_COLUMNS} FROM ${table} ${where} ORDER BY created_at ASC, id COLLATE "C" ASC LIMIT ${limit} OFFSET ${offset}`;
    try {
      const dbClient = await ensureConnected();
      const result = await dbClient.query(sql);
      return result.rows.map(rowToLogEntry);
    } catch (error) {
      if (isConnectionError(error)) await dropClient();
      throw publicError(error, 'PG_QUERY_FAILED', 'message-log postgres 查询失败');
    }
  }

  async function count(filter = {}) {
    if (closing || closed) throw makeLogError('LOG_CLOSED');
    const normalized = normalizeQueryFilter(filter);
    let config;
    try {
      config = getConfig();
    } catch (error) {
      throw publicError(error, 'PG_QUERY_FAILED', 'message-log postgres 配置非法');
    }
    const table = tableNameFor(config);
    const where = buildWhereSql(normalized);
    const sql = `SELECT COUNT(*) AS n FROM ${table} ${where}`;
    try {
      const dbClient = await ensureConnected();
      const result = await dbClient.query(sql);
      return Number(result.rows[0]?.n ?? 0);
    } catch (error) {
      if (isConnectionError(error)) await dropClient();
      throw publicError(error, 'PG_QUERY_FAILED', 'message-log postgres 计数失败');
    }
  }

  async function prune({ before } = {}) {
    if (closing || closed) throw makeLogError('LOG_CLOSED');
    const threshold = resolvePruneBefore({ before, retentionDays, now });
    let config;
    try {
      config = getConfig();
    } catch (error) {
      throw publicError(error, 'PG_QUERY_FAILED', 'message-log postgres 配置非法');
    }
    const table = tableNameFor(config);
    const sql = `DELETE FROM ${table} WHERE created_at < ${escapeLiteral(threshold)}`;
    try {
      const dbClient = await ensureConnected();
      const result = await dbClient.query(sql);
      return { deleted: Number(result.rowCount ?? 0) };
    } catch (error) {
      if (isConnectionError(error)) await dropClient();
      throw publicError(error, 'PG_QUERY_FAILED', 'message-log postgres 清理失败');
    }
  }

  function close() {
    if (closePromise) return closePromise;
    if (closed) return Promise.resolve();
    closing = true;
    stopTimer();
    closePromise = (async () => {
      try {
        await flush();
      } catch {
        // flush 不抛出，此处仅防御
      }
      try {
        await dropClient();
      } catch {
        // ignore
      }
      closed = true;
      closing = false;
      disposed = true;
    })();
    return closePromise;
  }

  function stats() {
    return snapshotStats(state, buffer.length);
  }

  return {
    apiVersion: LOG_API_VERSION,
    backend: 'postgres',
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
