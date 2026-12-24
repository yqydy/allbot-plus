// 日志配置解析：环境变量 > config.messageLog > 默认值。
import { normalizeContentMode } from './sanitize.js';
import { normalizeRetentionDays, positiveInteger } from './common.js';

function readText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function pickText(...values) {
  for (const value of values) {
    const text = readText(value);
    if (text !== '') return text;
  }
  return undefined;
}

function parseBoolean(value) {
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

function configError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function resolveMessageLogConfig({ config, env = process.env, sqlitePath, logger } = {}) {
  const root = config && typeof config === 'object' ? config : {};
  const cfg = root.messageLog && typeof root.messageLog === 'object' && !Array.isArray(root.messageLog)
    ? root.messageLog
    : {};
  const variables = env && typeof env === 'object' ? env : {};

  const backend = (pickText(variables.ALLBOT_LOG_BACKEND, cfg.backend) ?? 'sqlite').toLowerCase();
  if (!['sqlite', 'postgres', 'memory'].includes(backend)) throw configError('INVALID_LOG_BACKEND');

  const contentModeRaw = pickText(variables.ALLBOT_LOG_CONTENT_MODE, cfg.contentMode) ?? 'summary';
  const contentMode = normalizeContentMode(contentModeRaw);
  if (!contentMode) throw configError('INVALID_LOG_CONTENT_MODE');

  const strict = parseBoolean(variables.ALLBOT_LOG_STRICT)
    ?? parseBoolean(cfg.strict)
    ?? false;

  const retentionDays = normalizeRetentionDays(
    pickText(variables.ALLBOT_LOG_RETENTION_DAYS) ?? cfg.retentionDays,
    30,
  );
  const flushBatch = positiveInteger(
    pickText(variables.ALLBOT_LOG_FLUSH_BATCH) ?? cfg.flushBatch,
    50,
    1,
  );
  const flushIntervalMs = positiveInteger(
    pickText(variables.ALLBOT_LOG_FLUSH_INTERVAL_MS) ?? cfg.flushIntervalMs,
    250,
    1,
  );
  const maxBuffer = positiveInteger(
    pickText(variables.ALLBOT_LOG_BUFFER_MAX) ?? cfg.maxBuffer,
    1000,
    1,
  );

  const sqlite = cfg.sqlite && typeof cfg.sqlite === 'object' && !Array.isArray(cfg.sqlite) ? cfg.sqlite : {};
  // 未显式给出 CLI dbPath 时使用内存库，避免库函数默认在当前目录落盘；CLI 会传入 dbPath。
  const resolvedSqlitePath = pickText(
    variables.ALLBOT_LOG_SQLITE_PATH,
    sqlite.path,
    sqlitePath,
  ) ?? ':memory:';

  // PostgreSQL：URL 优先；未设置 URL 时逐字段合并 env 与 config。
  let postgres = {};
  const configuredPostgres = cfg.postgres;
  if (typeof configuredPostgres === 'string' && configuredPostgres !== '') {
    postgres = { url: configuredPostgres };
  } else if (configuredPostgres && typeof configuredPostgres === 'object' && !Array.isArray(configuredPostgres)) {
    postgres = { ...configuredPostgres };
  }
  const envPgUrl = pickText(variables.ALLBOT_LOG_PG_URL);
  if (envPgUrl) {
    postgres = { url: envPgUrl };
  } else {
    const envPgFields = {
      host: pickText(variables.ALLBOT_LOG_PG_HOST),
      port: pickText(variables.ALLBOT_LOG_PG_PORT),
      user: pickText(variables.ALLBOT_LOG_PG_USER),
      password: typeof variables.ALLBOT_LOG_PG_PASSWORD === 'string' && variables.ALLBOT_LOG_PG_PASSWORD !== ''
        ? variables.ALLBOT_LOG_PG_PASSWORD
        : undefined,
      database: pickText(variables.ALLBOT_LOG_PG_DATABASE),
      ssl: pickText(variables.ALLBOT_LOG_PG_SSL),
    };
    for (const [key, value] of Object.entries(envPgFields)) {
      if (value !== undefined) postgres[key] = value;
    }
  }

  return {
    backend,
    contentMode,
    strict,
    retentionDays,
    flushBatch,
    flushIntervalMs,
    maxBuffer,
    sqlite: { path: resolvedSqlitePath },
    postgres,
    logger,
  };
}
