#!/usr/bin/env node
// Start AllBot, SkyBot kit, the adapter and the UI.
//
// UI 默认托管 `ui/dist-standalone` 的生产构建（首屏约 1s）；设
// `CONSOLE_UI_MODE=dev` 则改用 Vite dev server（有 HMR，但首屏要按需编译 200+ 模块）。
// 构建产物缺失或比源码旧时，本脚本会自动先跑 `scripts/build-ui.mjs`。
//
// Requirements: Node 24, no third-party dependencies. Child stdout/stderr is
// redirected to files (never piped) so detached processes survive this script
// and local sandboxes that restrict pipes keep working.
//
// Usage: node scripts/start-all.mjs [--no-ui]
//
// 本目录位于 AllBot 仓库的 `unified-console/` 下，AllBot 源码根目录默认取上一级
// （项目根）。可用 `CONSOLE_ALLBOT_DIR` 覆盖；为兼容既有环境，未设置
// `CONSOLE_ALLBOT_DIR` 时也接受 `CONSOLE_ALLBOT_ROOT`（adapter 渠道环境服务与
// ensure-channel-envs 使用该变量）。

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensurePgvector, enforcePgvectorConfig, resolveVdbMode } from './ensure-pgvector.mjs';
import { ensureWxipadGateway } from './ensure-wxipad-gateway.mjs';
import { ensureChannelEnvsForStartup } from './ensure-channel-envs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLBOT_CHILD_SHIM = path.join(ROOT, 'scripts', 'allbot-child-shim.cjs');
/** Runtime root: short path on Windows (SkyBot plugin deps need <260 chars). */
const RUNTIME_DIR = resolveRuntimeDir();
const LOGS_DIR = path.join(ROOT, 'logs');
const PIDS_DIR = path.join(RUNTIME_DIR, 'pids');
const DOUYIN_QUOTE_JOBS_DIR = path.join(RUNTIME_DIR, 'douyin-quote-jobs');
const DOUYIN_RPA_PORT = Number(process.env.CONSOLE_DOUYIN_RPA_PORT) || 8797;

const DEFAULT_ALLBOT_DIR = path.resolve(ROOT, '..');
const ALLBOT_DIR = resolveAllbotDir();
const configuredKitDir = String(process.env.CONSOLE_KIT_DIR ?? '').trim();
const KIT_DIR = configuredKitDir ? path.resolve(configuredKitDir) : path.join(ROOT, 'skybot-kit');
// 用项目内虚拟环境的 Python 直接以模块方式启动，避免复制/移动 venv 后
// Scripts\skybot.exe 内嵌的旧绝对解释器路径继续指向原 SkyBot 仓库。
const KIT_PYTHON = path.join(KIT_DIR, '.venv', 'Scripts', 'python.exe');
// Windows 的 venv python.exe 是重定向启动器：父进程无控制台时，它会再拉起
// 真实 python.exe，并额外创建一个可见控制台窗口。服务模式改用同目录的
// pythonw.exe（GUI 子系统）避免黑框；-u 保持重定向到日志文件的输出即时刷新。
const KIT_PYTHONW = path.join(KIT_DIR, '.venv', 'Scripts', 'pythonw.exe');
const KIT_SERVER_PYTHON = process.platform === 'win32' && existsSync(KIT_PYTHONW)
  ? KIT_PYTHONW
  : KIT_PYTHON;

// 8788 常被用户已有的 AllBot 占用；隔离实例固定 8787（可用 CONSOLE_ALLBOT_PORT 覆盖）。
const ALLBOT_PORT = Number(process.env.CONSOLE_ALLBOT_PORT) || 8787;
const SKYBOT_PORT = 8789;
const ADAPTER_PORT = Number(process.env.CONSOLE_PORT) || 6180;
const UI_PORT = 6178;
const UI_DIST_DIR = path.join(ROOT, 'ui', 'dist-standalone');

// UI 运行模式：static（默认，托管生产构建）| dev（Vite dev server，热更新）
let uiMode = String(process.env.CONSOLE_UI_MODE ?? 'static').trim().toLowerCase();
if (uiMode !== 'dev') uiMode = 'static';

const args = new Set(process.argv.slice(2));
const skipUi = args.has('--no-ui');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message = '') {
  console.log(message);
}

function resolveRuntimeDir() {
  const configured = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  if (configured) return path.resolve(configured);
  return path.join(ROOT, 'runtime');
}

/** AllBot 根目录：CONSOLE_ALLBOT_DIR 优先，其次 CONSOLE_ALLBOT_ROOT，最后取项目根。 */
function resolveAllbotDir() {
  const configured = String(process.env.CONSOLE_ALLBOT_DIR ?? '').trim()
    || String(process.env.CONSOLE_ALLBOT_ROOT ?? '').trim();
  return configured ? path.resolve(configured) : DEFAULT_ALLBOT_DIR;
}

/**
 * Create the runtime root. On Windows the default `<ROOT>/runtime` is a
 * junction to `<ROOT>/../rt` (short path); when the target is missing (fresh
 * clone) fall back to a plain directory and warn.
 */
function ensureRuntimeRoot() {
  if (existsSync(RUNTIME_DIR)) return;
  const fallback = path.resolve(ROOT, '..', 'rt');
  const sameDrive = path.parse(fallback).root.toLowerCase() === path.parse(RUNTIME_DIR).root.toLowerCase();
  if (process.platform === 'win32' && sameDrive && existsSync(fallback)) {
    try {
      symlinkSync(fallback, RUNTIME_DIR, 'junction');
      log(`[INIT] runtime junction ${RUNTIME_DIR} → ${fallback}`);
      return;
    } catch (error) {
      log(`[WARN] 无法创建 runtime junction（${error?.message ?? error}），回退为普通目录`);
    }
  }
  mkdirSync(RUNTIME_DIR, { recursive: true });
  log(`[INIT] runtime 目录 ${RUNTIME_DIR}${existsSync(fallback) ? '（未使用短路径 target）' : ''}`);
}

function ensureDirs() {
  ensureRuntimeRoot();
  for (const dir of [RUNTIME_DIR, LOGS_DIR, PIDS_DIR, path.join(RUNTIME_DIR, 'skybot')]) {
    mkdirSync(dir, { recursive: true });
  }
}

function userHome() {
  return process.env.USERPROFILE || homedir();
}

function tomlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveUvCacheDir() {
  const cacheDir = path.join(RUNTIME_DIR, 'uv-cache');
  mkdirSync(cacheDir, { recursive: true });
  try {
    return realpathSync(cacheDir);
  } catch {
    return cacheDir;
  }
}

/**
 * Plugin dependency installation drops most inherited env, so uv can only be
 * pointed at the project cache through the user-level config.
 *
 * 用户可能已有 `~/.config/uv/uv.toml`。不能整文件覆盖（会丢用户配置），也不能
 * 因为文件存在就跳过——缺 cache-dir 时长路径/缓存锁问题依旧。这里只在缺少
 * `cache-dir` 时**前置**一行（顶层键必须在第一个表头之前，前置最安全），
 * 已有键与注释原样保留。
 */
function ensureUvConfig() {
  const configDir = path.join(userHome(), '.config', 'uv');
  const configFile = path.join(configDir, 'uv.toml');
  const cacheDir = resolveUvCacheDir();
  const keyLine = `cache-dir = "${tomlString(cacheDir)}"`;

  if (existsSync(configFile)) {
    let existing = '';
    try {
      existing = readFileSync(configFile, 'utf8');
    } catch (error) {
      log(`[WARN] 无法读取 uv config ${configFile}：${error?.message ?? error}`);
      return;
    }
    // 只看顶层键（TOML 顶层键不允许缩进；表内的 cache-dir 是别的路径）。
    if (/^cache-dir\s*=/m.test(existing)) {
      log(`[SKIP] uv config 已包含 cache-dir：${configFile}`);
      return;
    }
    const bom = existing.startsWith('\uFEFF') ? '\uFEFF' : '';
    const body = existing.slice(bom.length);
    try {
      writeFileSync(configFile, `${bom}${keyLine}\n${body}`, 'utf8');
      log(`[INIT] ${configFile}：补写 cache-dir=${cacheDir}（已有键保持不变）`);
    } catch (error) {
      log(`[WARN] 无法更新 uv config ${configFile}：${error?.message ?? error}`);
    }
    return;
  }

  mkdirSync(configDir, { recursive: true });
  const body = `${keyLine}\n`;
  try {
    writeFileSync(configFile, body, { encoding: 'utf8', flag: 'wx' });
    log(`[INIT] ${configFile}（cache-dir=${cacheDir}）`);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      log(`[WARN] 无法写入 uv config ${configFile}：${error?.message ?? error}`);
    }
  }
}

/** http 渠道入站端口与对端回投端口（与 README / e2e 约定一致）。 */
const HTTP_INBOUND_PORT = 8790;
const HTTP_REPLY_PORT = 8791;
const LOCAL_HTTP_CHANNEL_ID = 'x-local';
const LOCAL_HTTP_ACCOUNT_ID = 'local';

/** 生成入站 token：只在首次创建配置时写入，之后复用文件里的值。 */
function createInboundToken() {
  return randomBytes(24).toString('hex');
}

/**
 * AllBot 的 `http` provider 有两种配置形状：
 * - legacy `http.accounts`：provider 名固定为 `http`，忽略 host（绑 `::`）且 token 为空时无鉴权；
 * - 新式 `http.channels`：channel id 必须以 `x-` 开头，强制 token，`accounts[].host` 生效。
 *
 * 本栈只用新式形状（绑 127.0.0.1 + 强制 token）。已存在的文件绝不覆盖：
 * 只在新式形状缺失/仍是 legacy 时打印告警，由人决定是否迁移。
 */
function ensureAllbotConfig() {
  const filePath = path.join(RUNTIME_DIR, 'allbot.config.json');
  if (existsSync(filePath)) {
    warnIfLegacyInbound(filePath);
    return filePath;
  }
  const body = {
    http: {
      channels: [
        {
          id: LOCAL_HTTP_CHANNEL_ID,
          label: '本地 HTTP 测试',
          platform: 'http',
          accounts: [
            {
              id: LOCAL_HTTP_ACCOUNT_ID,
              host: '127.0.0.1',
              port: HTTP_INBOUND_PORT,
              path: '/inbound',
              token: createInboundToken(),
              replyUrl: `http://127.0.0.1:${HTTP_REPLY_PORT}/reply`,
            },
          ],
        },
      ],
    },
  };
  try {
    writeFileSync(filePath, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    log(`[INIT] ${filePath}（http 渠道 ${LOCAL_HTTP_CHANNEL_ID} 绑 127.0.0.1:${HTTP_INBOUND_PORT}，已生成 token）`);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return filePath;
}

/** 检测遗留的 legacy `http.accounts`（8788 时代）并提示迁移，不打印 token。 */
function warnIfLegacyInbound(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return;
  }
  const http = parsed?.http;
  if (!http || typeof http !== 'object') return;
  const channels = Array.isArray(http.channels) ? http.channels : [];
  const legacy = Array.isArray(http.accounts) ? http.accounts : [];
  const localChannel = channels.find((channel) => channel?.id === LOCAL_HTTP_CHANNEL_ID);
  const localAccount = localChannel?.accounts?.find?.((account) => account?.id === LOCAL_HTTP_ACCOUNT_ID);
  if (localAccount && String(localAccount.host ?? '') === '127.0.0.1' && String(localAccount.token ?? '') !== '') {
    return;
  }
  if (channels.length === 0 && legacy.length > 0) {
    log(
      `[WARN] ${filePath} 仍是 legacy http.accounts：AllBot 会忽略 host 并绑 ::，`
      + '且空 token 等于无鉴权。请迁移为 http.channels（id 以 x- 开头、host=127.0.0.1、token 非空），'
      + '或删除该文件让本脚本重新生成（会丢失旧 token）。',
    );
    return;
  }
  if (channels.length > 0 && !localAccount) {
    log(`[WARN] ${filePath} 的 http.channels 里没有 ${LOCAL_HTTP_CHANNEL_ID}/${LOCAL_HTTP_ACCOUNT_ID} 账号，e2e 与文档示例会失效。`);
  }
}

function pidFile(name) {
  return path.join(PIDS_DIR, `${name}.json`);
}

function readPidRecord(name) {
  try {
    const data = JSON.parse(readFileSync(pidFile(name), 'utf8'));
    return Number.isInteger(data.pid) && data.pid > 0 ? data : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function tailLog(logPath, lines = 4) {
  try {
    const text = readFileSync(logPath, 'utf8');
    const parts = text.trimEnd().split(/\r?\n/);
    return parts.slice(-lines).map((line) => line.slice(0, 300)).join(' | ');
  } catch {
    return '';
  }
}

function logContains(logPath, needle) {
  try {
    return readFileSync(logPath, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

function startService(service) {
  const existing = readPidRecord(service.name);
  if (existing && isPidAlive(existing.pid)) {
    log(`[SKIP] ${service.name} 已在运行 (pid ${existing.pid})`);
    return { ...service, pid: existing.pid, reused: true, child: null };
  }
  if (existing) {
    try {
      unlinkSync(pidFile(service.name));
    } catch {
      // Ignore stale pid file cleanup errors.
    }
  }

  const logPath = path.join(LOGS_DIR, service.logFile);
  const fd = openSync(logPath, 'a');
  let child;
  try {
    child = spawn(service.command, service.args, {
      cwd: service.cwd,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      detached: true,
      env: { ...process.env, ...(service.env ?? {}) },
    });
  } finally {
    closeSync(fd);
  }

  child.on('error', (error) => {
    log(`[ERROR] ${service.name} 子进程错误：${error.message}`);
  });

  if (!child.pid) {
    log(`[FAIL] ${service.name} 启动失败（spawn 未返回 pid，见 ${logPath}）`);
    return { ...service, pid: null, child, logPath, error: 'spawn failed' };
  }

  child.unref();
  const record = {
    name: service.name,
    pid: child.pid,
    startedAt: new Date().toISOString(),
    cmd: [service.command, ...service.args].join(' '),
    cwd: service.cwd,
    log: logPath,
  };
  writeFileSync(pidFile(service.name), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  log(`[START] ${service.name} pid ${child.pid} → ${path.relative(ROOT, logPath)}`);
  return { ...service, pid: child.pid, child, logPath };
}

/** Stop one service this script owns (pid file + process tree), then clean up. */
async function stopService(name) {
  const record = readPidRecord(name);
  if (!record || !isPidAlive(record.pid)) {
    try {
      unlinkSync(pidFile(name));
    } catch {
      // Ignore stale pid file cleanup errors.
    }
    return;
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(record.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch {
      // Ignore.
    }
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!isPidAlive(record.pid)) break;
    await sleep(150);
  }
  try {
    unlinkSync(pidFile(name));
  } catch {
    // Ignore.
  }
  log(`[STOP] ${name} pid ${record.pid}`);
}

async function alreadyHealthy(service) {
  try {
    const response = await fetch(service.healthUrl, { signal: AbortSignal.timeout(1000) });
    await response.text().catch(() => '');
    return response.status >= 200 && response.status < 400;
  } catch {
    return false;
  }
}

async function waitForService(service) {
  const startedAt = Date.now();
  let lastStatus = null;
  let lastError = null;

  while (Date.now() - startedAt < service.timeoutMs) {
    if (service.child && service.child.exitCode !== null) {
      const tail = service.logPath ? tailLog(service.logPath) : '';
      return {
        name: service.name,
        ok: false,
        ms: Date.now() - startedAt,
        url: service.healthUrl,
        error: `进程已退出 code=${service.child.exitCode}${tail ? `；日志：${tail}` : ''}`,
      };
    }

    try {
      const response = await fetch(service.healthUrl, { signal: AbortSignal.timeout(1500) });
      lastStatus = response.status;
      await response.text().catch(() => '');
      if (response.status >= 200 && response.status < 400) {
        return {
          name: service.name,
          ok: true,
          ms: Date.now() - startedAt,
          status: response.status,
          url: service.healthUrl,
        };
      }
    } catch (error) {
      lastError = error?.message ?? String(error);
    }
    await sleep(500);
  }

  const tail = service.logPath ? tailLog(service.logPath) : '';
  return {
    name: service.name,
    ok: false,
    ms: Date.now() - startedAt,
    status: lastStatus,
    url: service.healthUrl,
    error: `${lastError ?? 'timeout'}${tail ? `；日志：${tail}` : ''}`,
  };
}

function serviceDefinitions(allbotConfigPath) {
  const node = process.execPath;
  return [
    {
      name: 'allbot',
      command: node,
      args: [
        path.join(ALLBOT_DIR, 'packages', 'cli', 'index.js'),
        'serve',
        '--config',
        allbotConfigPath,
        '--db',
        path.join(RUNTIME_DIR, 'allbot.db'),
        '--port',
        String(ALLBOT_PORT),
      ],
      cwd: ALLBOT_DIR,
      logFile: 'allbot-serve.log',
      healthUrl: `http://127.0.0.1:${ALLBOT_PORT}/api/health`,
      timeoutMs: 60_000,
      // 与用户自己的 AllBot 一致：子进程不弹命令行窗口；同时记录抖音 bridge 的退出原因。
      env: {
        NODE_OPTIONS: [
          String(process.env.NODE_OPTIONS ?? '').trim(),
          `--require=${ALLBOT_CHILD_SHIM.replace(/\\/g, '/')}`,
        ].filter(Boolean).join(' '),
        CONSOLE_CHILD_SHIM_LOG: path.join(LOGS_DIR, 'allbot-children.log'),
        CONSOLE_QUOTE_JOBS_DIR: DOUYIN_QUOTE_JOBS_DIR,
        DOUYIN_RPA_PORT: String(DOUYIN_RPA_PORT),
        DOUYIN_RPA_BROWSER: process.env.DOUYIN_RPA_BROWSER || 'auto',
      },
      precheck: () => {
        const cli = path.join(ALLBOT_DIR, 'packages', 'cli', 'index.js');
        return existsSync(cli) ? null : `未找到 AllBot CLI：${cli}`;
      },
    },
    {
      name: 'douyin-rpa',
      command: node,
      args: [path.join(ROOT, 'scripts', 'douyin-edge-rpa.mjs')],
      cwd: ROOT,
      logFile: 'douyin-rpa-serve.log',
      healthUrl: `http://127.0.0.1:${DOUYIN_RPA_PORT}/health`,
      timeoutMs: 60_000,
      env: {
        ALLBOT_NEWS_DIR: ALLBOT_DIR,
        CONSOLE_QUOTE_JOBS_DIR: DOUYIN_QUOTE_JOBS_DIR,
        DOUYIN_RPA_PORT: String(DOUYIN_RPA_PORT),
        DOUYIN_RPA_BROWSER: process.env.DOUYIN_RPA_BROWSER || 'auto',
      },
      precheck: () => {
        const entry = path.join(ROOT, 'scripts', 'douyin-edge-rpa.mjs');
        return existsSync(entry) ? null : `未找到抖音 RPA 入口：${entry}`;
      },
    },
    {
      name: 'skybot',
      command: KIT_SERVER_PYTHON,
      args: [
        '-u',
        '-m',
        'skybot_kit.cli',
        'serve',
        '--offline',
        '--no-ui',
        '--port',
        String(SKYBOT_PORT),
        // skybot 默认绑 0.0.0.0 且 API 无鉴权：必须显式只绑回环。
        '--host',
        '127.0.0.1',
        '--runtime-root',
        path.join(RUNTIME_DIR, 'skybot'),
      ],
      cwd: KIT_DIR,
      logFile: 'skybot-kit.log',
      healthUrl: `http://127.0.0.1:${SKYBOT_PORT}/healthz`,
      // 本机冷启动实测可能超过 150s（模型管理器重导入在负载高时可达 ~180s）。
      // 超时只影响启动脚本的等待上限，不会终止进程；给出 300s 留足余量。
      timeoutMs: 300_000,
      precheck: () => (existsSync(KIT_SERVER_PYTHON) ? null : `未找到 SkyBot kit 虚拟环境 Python：${KIT_SERVER_PYTHON}`),
    },
    {
      name: 'adapter',
      command: node,
      args: [path.join(ROOT, 'adapter', 'src', 'server.mjs')],
      cwd: ROOT,
      logFile: 'adapter.log',
      healthUrl: `http://127.0.0.1:${ADAPTER_PORT}/api/healthz`,
      timeoutMs: 30_000,
      env: {
        // adapter 的渠道环境接口按 CONSOLE_ALLBOT_ROOT 定位 AllBot 源码，默认是
        // 本项目的上一级目录；这里显式继承本次启动解析出的根目录。
        CONSOLE_ALLBOT_ROOT: ALLBOT_DIR,
        ALLBOT_NEWS_DIR: ALLBOT_DIR,
        CONSOLE_QUOTE_JOBS_DIR: DOUYIN_QUOTE_JOBS_DIR,
      },
      precheck: () => {
        const entry = path.join(ROOT, 'adapter', 'src', 'server.mjs');
        return existsSync(entry) ? null : `未找到 adapter 入口：${entry}`;
      },
    },
    uiMode === 'dev'
      ? {
          name: 'ui',
          command: node,
          args: [
            'node_modules/vite/bin/vite.js',
            '--config',
            'vite.standalone.config.ts',
            '--host',
            '127.0.0.1',
          ],
          cwd: path.join(ROOT, 'ui'),
          logFile: 'ui-vite.log',
          healthUrl: `http://127.0.0.1:${UI_PORT}/`,
          timeoutMs: 60_000,
          precheck: () => {
            const viteBin = path.join(ROOT, 'ui', 'node_modules', 'vite', 'bin', 'vite.js');
            if (!existsSync(viteBin)) return 'ui/node_modules 未就绪（foundation-ui 正在处理），跳过 UI';
            return null;
          },
        }
      : {
          name: 'ui',
          command: node,
          args: [path.join(ROOT, 'scripts', 'ui-static-server.mjs')],
          cwd: ROOT,
          env: {
            UI_STATIC_PORT: String(UI_PORT),
            ADAPTER_ORIGIN: `http://127.0.0.1:${ADAPTER_PORT}`,
          },
          logFile: 'ui-static.log',
          healthUrl: `http://127.0.0.1:${UI_PORT}/`,
          timeoutMs: 30_000,
          precheck: () => {
            const index = path.join(UI_DIST_DIR, 'index.html');
            if (!existsSync(index)) return `缺少 UI 构建产物：${path.relative(ROOT, index)}（先跑 node scripts/build-ui.mjs）`;
            return null;
          },
        },
  ];
}

// 本机 SkyBot kit 从零建库时，SQLite 在 0010 迁移的 DROP TABLE 阶段会报
// `unable to open database file`（环境相关）。仓库内附一份已迁移的空库
// `seed/skybot/`，首次启动时复制到 runtime，规避该环境问题。
// seed 同时内置了知识库引擎 LangRAG 0.2.5 与 Agent Runner LocalAgent 0.2.20：
// 包含 plugin_settings、binary_storages 里的插件包与 plugin-runtime 的
// artifacts/environments 缓存，新运行时无需联网或从市场下载。
function ensureSkybotSeed() {
  const seed = path.join(ROOT, 'seed', 'skybot');
  const target = path.join(RUNTIME_DIR, 'skybot');
  const seedDb = path.join(seed, 'data', 'skybot.db');
  const targetDb = path.join(target, 'data', 'skybot.db');
  if (existsSync(targetDb) || !existsSync(seedDb)) return;
  cpSync(seed, target, { recursive: true, force: false, errorOnExist: false });
  log(`[INIT] SkyBot 预迁移种子库（含内置插件 LangRAG/LocalAgent）→ ${path.relative(ROOT, target)}`);
}

/** 目录下最新的文件 mtime（跳过 node_modules 与构建产物）。 */
function newestMtime(dir) {
  let newest = 0;
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist-standalone') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        const { mtimeMs } = statSync(full);
        if (mtimeMs > newest) newest = mtimeMs;
      } catch {
        // 忽略并发删除等瞬时错误。
      }
    }
  };
  walk(dir);
  return newest;
}

/**
 * 静态托管模式下保证构建产物存在且不比源码旧；过期就先构建。
 * 构建失败则退回 Vite dev 模式，避免整个 UI 起不来。
 */
function ensureUiBuild() {
  if (uiMode !== 'static' || skipUi) return;

  const index = path.join(UI_DIST_DIR, 'index.html');
  let distMtime = 0;
  try {
    distMtime = statSync(index).mtimeMs;
  } catch {
    distMtime = 0;
  }

  let sourceMtime = 0;
  for (const target of [
    path.join(ROOT, 'ui', 'app'),
    path.join(ROOT, 'ui', 'standalone'),
    path.join(ROOT, 'ui', 'public'),
    path.join(ROOT, 'ui', 'vite.standalone.config.ts'),
    path.join(ROOT, 'ui', 'vite.shared.ts'),
  ]) {
    try {
      const st = statSync(target);
      const mtime = st.isDirectory() ? newestMtime(target) : st.mtimeMs;
      if (mtime > sourceMtime) sourceMtime = mtime;
    } catch {
      // 可选目录不存在时跳过。
    }
  }

  if (distMtime && distMtime >= sourceMtime) return;

  log(`[BUILD] UI 产物${distMtime ? '已过期' : '缺失'}，正在构建（约 40–70s）…`);
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-ui.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.status !== 0) {
    log('[WARN] UI 构建失败，退回 Vite dev 模式（首屏会明显更慢）');
    uiMode = 'dev';
  }
}

async function main() {
  ensureDirs();
  ensureUvConfig();
  ensureSkybotSeed();
  ensureUiBuild();
  const allbotConfigPath = ensureAllbotConfig();
  // 渠道外部环境（NapCat / bili-cli / catbus / douyin bridge …）从仓库内清单自动准备；
  // 人工依赖或安装失败只记日志，不阻塞其它服务启动。
  try {
    const channelEnv = await ensureChannelEnvsForStartup({
      rootDir: ROOT,
      runtimeDir: RUNTIME_DIR,
      allbotRoot: ALLBOT_DIR,
      autoInstall: true,
      log: message => log(`[ENV] ${message}`),
    });
    const extraDirs = (channelEnv.extraDirs || []).filter(Boolean);
    if (extraDirs.length) {
      const currentPath = String(process.env.PATH ?? '');
      process.env.PATH = [...extraDirs, currentPath].filter(Boolean).join(path.delimiter);
      log(`[ENV] 已将工具目录加入子进程 PATH：${extraDirs.join(';')}`);
    }
  } catch (error) {
    log(`[WARN] 渠道环境自动准备失败（不阻塞启动）：${error?.message ?? error}`);
  }
  // Local deployments use the SQLite vector backend by default and never start
  // PostgreSQL. Embedded pgvector bootstrap only runs when the selected backend
  // is pgvector (`CONSOLE_VDB_BACKEND=pgvector` or `vdb.use: pgvector`).
  const kbConfigPath = path.join(RUNTIME_DIR, 'skybot', 'data', 'config.yaml');
  const vdbMode = resolveVdbMode({
    requested: process.env.CONSOLE_VDB_BACKEND,
    configPath: kbConfigPath,
  });
  const vdbBackend = vdbMode.backend;
  let kb = { ok: false, skipped: true };
  if (vdbMode.startEmbeddedPg) {
    kb = await ensurePgvector();
    if (kb.ok) {
      const applied = enforcePgvectorConfig(kbConfigPath, { log });
      if (!applied.changed && applied.reason) log(`[SKIP] ${applied.reason}`);
    } else {
      log(`[WARN] 知识库需要 pgvector（Docker/embedded）：${kb.reason}`);
      log('[WARN] 未启动 pgvector；知识库建库/入库/检索不可用（其他服务不受影响）');
    }
  } else if (vdbBackend === 'pgvector') {
    log('[INIT] 向量库 pgvector 使用外部/托管 PostgreSQL，跳过嵌入式 PG 启动');
  } else {
    log(`[INIT] 向量库后端 ${vdbBackend}（本地默认 SQLite），不启动 PostgreSQL`);
  }
  // wxipad 网关不在 AllBot 的统一启动路径里（只在登录流程里按需拉起），
  // 网关停了 wechat-ipad 出站就变成 outbox unknown。这里在启动所有服务前
  // 幂等补上：已监听跳过；启动失败只记日志，不阻塞其他服务。
  const gateway = await ensureWxipadGateway({
    runtimeDir: RUNTIME_DIR,
    logsDir: LOGS_DIR,
    newsDir: ALLBOT_DIR,
    log,
  });
  if (!gateway.ok) log('[WARN] wxipad 网关未就绪，wechat-ipad 渠道可能无法发送（其他服务继续）');
  log(`unified-console 启动（root=${ROOT}）`);
  log(`AllBot 根目录：${ALLBOT_DIR}`);
  log(`日志目录：${LOGS_DIR}`);

  const started = [];
  const skipped = [];

  for (const service of serviceDefinitions(allbotConfigPath)) {
    if (service.name === 'ui') {
      if (skipUi) {
        log('[SKIP] ui（--no-ui）');
        skipped.push({ name: 'ui', reason: '--no-ui' });
        continue;
      }
      const reason = service.precheck?.();
      if (reason) {
        log(`[SKIP] ui：${reason}`);
        skipped.push({ name: 'ui', reason });
        continue;
      }
    } else {
      const reason = service.precheck?.();
      if (reason) {
        log(`[FAIL] ${service.name}：${reason}`);
        started.push({
          ...service,
          pid: null,
          child: null,
          precheckError: reason,
        });
        continue;
      }
    }
    const pidRecord = readPidRecord(service.name);
    if (!pidRecord && (await alreadyHealthy(service))) {
      log(`[SKIP] ${service.name} 已有服务在 ${service.healthUrl} 响应（未由本脚本启动）`);
      started.push({ ...service, pid: null, external: true });
      continue;
    }
    started.push(startService(service));
  }

  if (started.length === 0) {
    log('没有可启动的服务。');
    process.exitCode = 1;
    return;
  }

  log('\n等待就绪（并行探测）…');
  const results = await Promise.all(
    started.map(async (service) => {
      if (!service.pid) {
        if (service.external) {
          const result = await waitForService(service);
          log(`[${result.ok ? 'OK  ' : 'FAIL'}] ${result.name} ${result.ms}ms ${result.ok ? 'external' : result.error}`);
          return result;
        }
        return {
          name: service.name,
          ok: false,
          ms: 0,
          error: service.precheckError ?? service.error ?? 'not started',
          url: service.healthUrl,
        };
      }
      const result = await waitForService(service);
      // Vite's esbuild child process cannot start under restricted sandboxes
      // (spawn EPERM). Treat that environment limitation as SKIP, not a
      // product failure, but say so loudly.
      const environmentBlocked = /spawn EPERM|EPERM/.test(String(result.error))
        || (service.logPath && logContains(service.logPath, 'spawn EPERM'));
      if (!result.ok && service.name === 'ui' && environmentBlocked) {
        log(`[SKIP] ui ${result.ms}ms：Vite/esbuild 无法在当前沙箱创建子进程（spawn EPERM），见 ${path.relative(ROOT, service.logPath)}`);
        skipped.push({ name: 'ui', reason: 'spawn EPERM（沙箱限制）' });
        return { ...result, skipped: true };
      }
      const marker = result.ok ? 'OK  ' : 'FAIL';
      const detail = result.ok
        ? `HTTP ${result.status}`
        : result.error ?? `HTTP ${result.status ?? 'n/a'}`;
      log(`[${marker}] ${result.name} ${result.ms}ms ${detail}`);
      return result;
    }),
  );

  // First run with an explicit pgvector backend: the kit creates
  // data/config.yaml from the template (whose default is sqlite) after this
  // script's pre-start switch. Apply pgvector now and restart the kit once.
  if (kb.ok && vdbBackend === 'pgvector' && !managedPgvector) {
    const late = enforcePgvectorConfig(kbConfigPath, { log });
    if (late.changed) {
      const kitIndex = results.findIndex((result) => result.name === 'skybot');
      const kitStarted = started.find((service) => service.name === 'skybot');
      if (kitIndex !== -1 && kitStarted?.pid) {
        log('[INIT] kit 首次生成的 config 已切换为 pgvector，重启 skybot 生效…');
        await stopService('skybot');
        const kitDefinition = serviceDefinitions(allbotConfigPath).find((service) => service.name === 'skybot');
        const restarted = startService(kitDefinition);
        const result = await waitForService(restarted);
        results[kitIndex] = result;
        log(
          `[${result.ok ? 'OK  ' : 'FAIL'}] skybot ${result.ms}ms `
          + `${result.ok ? `HTTP ${result.status}` : (result.error ?? `HTTP ${result.status ?? 'n/a'}`)}`,
        );
      } else {
        log('[WARN] config 已切换为 pgvector；skybot 由外部进程启动，请手动重启 kit');
      }
    }
  }

  const failures = results.filter((result) => !result.ok && !result.skipped);
  const okCount = results.filter((result) => result.ok && !result.skipped).length;

  log('');
  log(
    `启动完成：${okCount} OK，${failures.length} FAIL` +
      (skipped.length ? `，${skipped.length} SKIP` : ''),
  );
  if (skipped.length) {
    for (const item of skipped) log(`  SKIP ${item.name}：${item.reason}`);
  }
  if (failures.length) {
    for (const failure of failures) {
      log(`  FAIL ${failure.name}：${failure.error ?? 'unknown'}`);
      if (failure.url) log(`       ${failure.url}`);
    }
    log(`\n进程保持运行。查看日志：${LOGS_DIR}`);
    log('停止：node scripts/stop-all.mjs');
    process.exitCode = 1;
    return;
  }
  log(`\n全部就绪。UI：http://127.0.0.1:${UI_PORT}  适配层：http://127.0.0.1:${ADAPTER_PORT}`);
  log('停止：node scripts/stop-all.mjs');
}

main().catch((error) => {
  console.error(`start-all failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
