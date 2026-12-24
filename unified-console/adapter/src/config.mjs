// Adapter configuration: defaults < runtime/console.json < environment variables.
// Node 24 built-ins only, no third-party dependencies.

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADAPTER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(ADAPTER_DIR, '..', '..');

export const DEFAULT_PORT = 6180;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isPlainObject(override)) return base;
  const output = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(base?.[key])) {
      output[key] = deepMerge(base[key], value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

function parsePort(value, source) {
  if (value === undefined || value === null || value === '') return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`非法端口（${source}）：${value}`);
  }
  return port;
}

function portOf(url, fallback) {
  try {
    const parsed = new URL(String(url));
    return parsed.port ? Number(parsed.port) : fallback;
  } catch {
    return fallback;
  }
}

function readConfigFile(filePath) {
  if (!existsSync(filePath)) return {};
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`无法读取 ${filePath}：${error.message}`);
  }
  if (!text.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${filePath} 不是合法 JSON：${error.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${filePath} 必须是 JSON 对象`);
  }
  return parsed;
}

/**
 * Load adapter configuration.
 * @param {{rootDir?: string}} [options]
 */
export function loadConfig({ rootDir = PROJECT_ROOT } = {}) {
  const root = path.resolve(rootDir);
  const configuredRuntimeDir = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  const runtimeDir = configuredRuntimeDir ? path.resolve(configuredRuntimeDir) : path.join(root, 'runtime');
  const logsDir = path.join(runtimeDir, 'logs');

  const defaults = {
    version: '0.1.0',
    port: DEFAULT_PORT,
    host: '127.0.0.1',
    allbot: {
    // 8788 常被用户已有的 AllBot 实例占用；本项目用隔离实例 8787。
    baseUrl: 'http://127.0.0.1:8787',
    },
    skybot: {
      baseUrl: 'http://127.0.0.1:8789',
    },
    ui: {
      devUrl: 'http://127.0.0.1:6178',
      distDir: 'ui/dist',
    },
    paths: {
      runtimeDir,
      logsDir,
      pidsDir: path.join(runtimeDir, 'pids'),
    },
    model: {
      provider: 'mock',
      baseUrl: '',
      model: '',
      apiKey: '',
    },
  };

  const configPath = path.join(runtimeDir, 'console.json');
  const fileConfig = readConfigFile(configPath);
  const merged = deepMerge(defaults, fileConfig);
  // Backwards compatibility for existing runtime/console.json files.
  if (fileConfig && typeof fileConfig === 'object' && fileConfig.langbot && !fileConfig.skybot) {
    merged.skybot = { ...merged.skybot, ...fileConfig.langbot };
  }

  // Environment overrides (only the documented ones).
  const env = process.env;
  if (env.CONSOLE_ALLBOT_URL) merged.allbot.baseUrl = String(env.CONSOLE_ALLBOT_URL);
  const skybotUrl = env.CONSOLE_SKYBOT_URL || env.CONSOLE_LANGBOT_URL;
  if (skybotUrl) merged.skybot.baseUrl = String(skybotUrl);
  if (env.CONSOLE_UI_URL) merged.ui.devUrl = String(env.CONSOLE_UI_URL);
  const envPort = parsePort(env.CONSOLE_PORT, 'CONSOLE_PORT');
  if (envPort !== null) merged.port = envPort;

  merged.port = parsePort(merged.port, 'port') ?? DEFAULT_PORT;
  merged.host = merged.host || '127.0.0.1';

  merged.rootDir = root;
  merged.configPath = configPath;
  const resolvedRuntimeDir = path.resolve(root, merged.paths?.runtimeDir || runtimeDir);
  merged.paths = {
    ...merged.paths,
    runtimeDir: resolvedRuntimeDir,
    logsDir: path.resolve(root, merged.paths?.logsDir || path.join(resolvedRuntimeDir, 'logs')),
    pidsDir: path.resolve(root, merged.paths?.pidsDir || path.join(resolvedRuntimeDir, 'pids')),
  };
  merged.runtimeDir = merged.paths.runtimeDir;
  merged.logsDir = merged.paths.logsDir;
  merged.pidsDir = merged.paths.pidsDir;
  merged.ui.distDir = merged.ui.distDir || 'ui/dist';
  merged.ui.distDirPath = path.resolve(root, merged.ui.distDir);

  merged.ports = {
    adapter: merged.port,
    allbot: portOf(merged.allbot.baseUrl, 8787),
    skybot: portOf(merged.skybot.baseUrl, 8789),
    ui: portOf(merged.ui.devUrl, 6178),
    httpInbound: 8790,
    testPeer: 8791,
  };

  return merged;
}

/**
 * Create runtime/, runtime/logs/ and runtime/pids/.
 * @param {ReturnType<typeof loadConfig>|{rootDir?: string, paths?: object}} [config]
 */
export function ensureRuntime(config = loadConfig()) {
  const root = path.resolve(config.rootDir || PROJECT_ROOT);
  const configuredRuntimeDir = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  const runtimeDir = path.resolve(
    config.paths?.runtimeDir || (configuredRuntimeDir ? path.resolve(configuredRuntimeDir) : path.join(root, 'runtime')),
  );
  const logsDir = path.resolve(config.paths?.logsDir || path.join(runtimeDir, 'logs'));
  const pidsDir = path.resolve(config.paths?.pidsDir || path.join(runtimeDir, 'pids'));
  const dirs = { runtimeDir, logsDir, pidsDir };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return dirs;
}
