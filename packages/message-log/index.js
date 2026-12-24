// packages/message-log：统一日志接口 + SQLite/PostgreSQL/memory 后端 + 脱敏与配置。
// 零第三方运行时依赖；调用方只依赖本文件的统一接口。
import {
  LOG_API_VERSION,
  normalizeContentMode,
  sanitizeLogEntry,
} from './src/sanitize.js';
import { buildMessageLogEntry } from './src/entry.js';
import { normalizeRetentionDays } from './src/common.js';
import { createMemoryLogStore } from './src/memory.js';
import { createSqliteLogStore } from './src/sqlite.js';
import { createPostgresLogStore } from './src/postgres.js';
import { resolveMessageLogConfig } from './src/config.js';

export {
  LOG_API_VERSION,
  buildMessageLogEntry,
  sanitizeLogEntry,
  createMemoryLogStore,
  createSqliteLogStore,
  createPostgresLogStore,
  resolveMessageLogConfig,
};

export function createMessageLog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const backend = String(opts.backend ?? 'sqlite').trim().toLowerCase();
  const common = {
    now: opts.now,
    retentionDays: normalizeRetentionDays(opts.retentionDays, 30),
    contentMode: normalizeContentMode(opts.contentMode) ?? 'summary',
    logger: opts.logger,
  };

  let store;
  if (backend === 'memory') {
    store = createMemoryLogStore(common);
  } else if (backend === 'sqlite') {
    const sqlite = opts.sqlite && typeof opts.sqlite === 'object' && !Array.isArray(opts.sqlite) ? opts.sqlite : {};
    const path = typeof opts.path === 'string' && opts.path !== ''
      ? opts.path
      : (typeof opts.sqlitePath === 'string' && opts.sqlitePath !== '' ? opts.sqlitePath : sqlite.path);
    store = createSqliteLogStore({
      ...common,
      ...sqlite,
      path,
      now: opts.now ?? sqlite.now,
      contentMode: common.contentMode,
      retentionDays: common.retentionDays,
      logger: common.logger,
    });
  } else if (backend === 'postgres') {
    store = createPostgresLogStore({
      ...common,
      postgres: opts.postgres ?? opts.pg ?? {},
      url: opts.url,
      host: opts.host,
      port: opts.port,
      user: opts.user,
      password: opts.password,
      database: opts.database,
      ssl: opts.ssl,
      connectionTimeoutMs: opts.connectionTimeoutMs,
      schema: opts.schema,
      flushBatch: opts.flushBatch,
      flushIntervalMs: opts.flushIntervalMs,
      maxBuffer: opts.maxBuffer,
      maxRetries: opts.maxRetries,
      clientFactory: opts.clientFactory,
      pgWire: opts.pgWire,
    });
  } else {
    const error = new Error('INVALID_LOG_BACKEND');
    error.code = 'INVALID_LOG_BACKEND';
    throw error;
  }

  // 暴露非敏感运行参数，供 CLI / pipeline 读取（绝不包含连接密码）。
  const metadata = {
    strict: Boolean(opts.strict),
    retentionDays: common.retentionDays,
    contentMode: common.contentMode,
    flushBatch: opts.flushBatch,
    flushIntervalMs: opts.flushIntervalMs,
    maxBuffer: opts.maxBuffer,
  };
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== undefined) {
      try {
        store[key] = value;
      } catch {
        // 只读实现时忽略附加元数据
      }
    }
  }
  return store;
}

export function createMessageLogFromConfig({ config, env = process.env, sqlitePath, logger } = {}) {
  const resolved = resolveMessageLogConfig({ config, env, sqlitePath, logger });
  return createMessageLog({
    backend: resolved.backend,
    contentMode: resolved.contentMode,
    strict: resolved.strict,
    retentionDays: resolved.retentionDays,
    logger,
    path: resolved.sqlite.path,
    postgres: resolved.postgres,
    flushBatch: resolved.flushBatch,
    flushIntervalMs: resolved.flushIntervalMs,
    maxBuffer: resolved.maxBuffer,
  });
}
