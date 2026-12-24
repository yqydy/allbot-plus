// adapter-core 测试支撑：按需拉起 AllBot（子进程）与适配层（进程内 bare router）。
//
// 端口约定（任务板 §0.4）：AllBot 8788、适配层 6180、http 渠道入站 8790、测试对端 8791。
// 8788/6180 已有实例时优先复用；否则自行启动，只停自己启动的进程。
//
// 说明：这里只挂载 adapter-core 自己的两个路由模块（chatwoot / events）与基础
// router/http 工具，避免并行其它 agent 中途写坏模块时误伤本层测试；全栈加载由
// e2e-verifier 负责。

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
export const NEWS_ROOT = process.env.ALLBOT_SOURCE_DIR ?? path.resolve(WORKTREE_ROOT, '..');
export const LOGS_DIR = path.join(WORKTREE_ROOT, 'logs');
export const TEST_ROOT = path.join(WORKTREE_ROOT, 'runtime', 'test');
export const ALLBOT_DEFAULT_PORT = 8788;
export const ADAPTER_DEFAULT_PORT = 6180;
// 入站首选 8790（任务书/正式栈约定），被占用时退到 889x，保证并行跑也不冲突。
export const HTTP_INBOUND_PORT = Number(process.env.TEST_HTTP_INBOUND_PORT ?? 8790);
// 出站对端不用 8791（e2e 保留），从 8792 起随机挑空闲端口。
export const PEER_PORT_RANGE = [8792, 8810];
// 本地测试通道（AllBot 要求 http.channels 的 id 以 x- 开头）。
export const LOCAL_HTTP_CHANNEL_ID = 'x-local';
export const LOCAL_HTTP_ACCOUNT_ID = 'local';

/** 生成一次性入站 token（每个测试实例独立，绝不写进仓库）。 */
export function createInboundToken() {
  return randomBytes(16).toString('hex');
}

export const logLines = [];

export function log(message) {
  logLines.push(message);
  console.log(message);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function isReachable(url, timeoutMs = 1200) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    await response.text().catch(() => '');
    return response.status >= 200 && response.status < 500;
  } catch {
    return false;
  }
}

export async function waitFor(check, { timeoutMs = 30000, intervalMs = 250, label = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label} 在 ${timeoutMs}ms 内未满足${lastError ? `：${lastError.message}` : ''}`);
}

/**
 * 双栈端口探测：AllBot 的 http provider 可能只绑 IPv4、只绑 IPv6 或双栈。
 * 只探 `127.0.0.1` 曾把「IPv6-only 的 8790」误判为空闲，测试于是绑不上自己的
 * 入站端口，POST 打到正式栈的监听器（假失败/假通过）。这里 IPv4 + IPv6 都探。
 *
 * 本机没有 IPv6 时 `listen` 会报 EADDRNOTAVAIL/EAFNOSUPPORT，按“空闲”处理。
 */
function probePort(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (error) => resolve({ free: false, code: error?.code ?? 'UNKNOWN' }));
    server.once('listening', () => server.close(() => resolve({ free: true, code: null })));
    try {
      server.listen(port, host);
    } catch (error) {
      resolve({ free: false, code: error?.code ?? 'UNKNOWN' });
    }
  });
}

const NO_IPV6_CODES = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTO', 'EINVAL']);

export async function isPortFree(port) {
  const [ipv4, ipv6] = await Promise.all([
    probePort(port, '127.0.0.1'),
    probePort(port, '::1'),
  ]);
  if (!ipv4.free) return false;
  if (ipv6.free) return true;
  return NO_IPV6_CODES.has(ipv6.code);
}

export async function firstFreePort(candidates) {
  for (const port of candidates) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`没有空闲端口（候选：${candidates.join(', ')}）`);
}

// `node --test --test-isolation=none` 让多个测试文件共用同一个进程，文件之间是
// 并发调度的：两个文件同时探测 8811/8890 会都判为“空闲”，于是第二个 AllBot
// 绑不上端口，入站 POST 却打到了第一个实例（401/收不到事件）。
//
// 两道闸：① 整个启动流程串行化；② 已分配端口登记，后续调用直接跳过。
const reservedPorts = new Set();
let startLock = Promise.resolve();

function withStartLock(fn) {
  const next = startLock.then(fn, fn);
  startLock = next.then(() => {}, () => {});
  return next;
}

/** 本进程内不经复用的空闲端口（已分配的跳过）。 */
async function firstUnreservedPort(candidates) {
  for (const port of candidates) {
    if (reservedPorts.has(port)) continue;
    if (await isPortFree(port)) {
      reservedPorts.add(port);
      return port;
    }
  }
  throw new Error(`没有空闲端口（候选：${candidates.join(', ')}）`);
}

/** 出站对端端口：8792 起随机试，避开 e2e 保留的 8791。 */
export async function pickPeerPort() {
  const [start, end] = PEER_PORT_RANGE;
  const span = end - start + 1;
  const offset = Math.floor(Math.random() * span);
  const candidates = Array.from({ length: span }, (_, index) => start + ((offset + index) % span));
  return firstUnreservedPort(candidates);
}

/** 入站端口：首选 8790，被占用时退到 8890-8899。 */
export async function pickInboundPort() {
  return firstUnreservedPort([
    HTTP_INBOUND_PORT,
    ...Array.from({ length: 10 }, (_, index) => 8890 + index),
  ]);
}

const INBOUND_DEFAULTS = {
  channelId: 'http',
  accountId: LOCAL_HTTP_ACCOUNT_ID,
  host: '127.0.0.1',
  port: HTTP_INBOUND_PORT,
  path: '/inbound',
  token: '',
};

/**
 * 读本仓 `runtime/allbot.config.json` 的 http 入站参数（正式栈 8787 用）。
 * 同时兼容新式 `http.channels`（x- 前缀 + token）与 legacy `http.accounts`。
 * 注意：token 只在本进程内用，不打印、不落证据文件。
 */
export function readWorktreeInboundConfig(filePath = path.join(WORKTREE_ROOT, 'runtime', 'allbot.config.json')) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  const httpConfig = parsed?.http;
  if (!httpConfig || typeof httpConfig !== 'object') return null;

  const channels = Array.isArray(httpConfig.channels) ? httpConfig.channels : [];
  for (const channel of channels) {
    const account = Array.isArray(channel?.accounts) ? channel.accounts[0] : null;
    if (!account) continue;
    return {
      channelId: String(channel.id ?? INBOUND_DEFAULTS.channelId),
      accountId: String(account.id ?? INBOUND_DEFAULTS.accountId),
      host: String(account.host ?? INBOUND_DEFAULTS.host),
      port: Number(account.port ?? HTTP_INBOUND_PORT),
      path: String(account.path ?? INBOUND_DEFAULTS.path),
      token: typeof account.token === 'string' ? account.token : '',
    };
  }

  const legacy = Array.isArray(httpConfig.accounts) ? httpConfig.accounts[0] : null;
  if (legacy) {
    return {
      channelId: 'http',
      accountId: String(legacy.id ?? INBOUND_DEFAULTS.accountId),
      host: String(legacy.host ?? INBOUND_DEFAULTS.host),
      port: Number(legacy.port ?? HTTP_INBOUND_PORT),
      path: String(legacy.path ?? INBOUND_DEFAULTS.path),
      token: typeof legacy.token === 'string' ? legacy.token : '',
    };
  }
  return null;
}

/** POST 一条入站消息到本测试栈的 http 渠道（自动带 x-allbot-token）。 */
export async function postInbound(stack, body, { headers, timeoutMs = 15000 } = {}) {
  const port = stack?.httpInboundPort ?? HTTP_INBOUND_PORT;
  const inboundPath = stack?.inboundPath ?? INBOUND_DEFAULTS.path;
  const token = stack?.inboundToken ?? '';
  return jsonFetch(`http://127.0.0.1:${port}${inboundPath}`, {
    method: 'POST',
    body,
    timeoutMs,
    headers: {
      ...(token ? { 'x-allbot-token': token } : {}),
      ...(headers ?? {}),
    },
  });
}

function ensureLogsDir() {
  mkdirSync(LOGS_DIR, { recursive: true });
}

function appendLog(line) {
  ensureLogsDir();
  try {
    writeFileSync(path.join(LOGS_DIR, 'adapter-core-test.log'), `${line}\n`, { flag: 'a' });
  } catch {
    // 日志文件被外部进程占用（例如 PowerShell Out-File 正在写）时不能影响测试。
  }
}

export function recordEvidence(line) {
  appendLog(`[${new Date().toISOString()}] ${line}`);
}

// 每次运行用独立目录：Windows 上 SQLite 句柄释放有延迟，复用同名目录会 EPERM。
export function freshDir(parent, prefix) {
  mkdirSync(parent, { recursive: true });
  const dir = path.join(parent, `${prefix}-${Date.now()}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 尽力清理两小时前的测试残留（失败忽略，runtime/ 本身可丢）。 */
export function pruneStale(parent, maxAgeMs = 2 * 60 * 60 * 1000) {
  try {
    const entries = readdirSync(parent, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const target = path.join(parent, entry.name);
      try {
        if (Date.now() - statSync(target).mtimeMs < maxAgeMs) continue;
        rmSync(target, { recursive: true, force: true });
      } catch {
        // 被占用就留到下次
      }
    }
  } catch {
    // 目录不存在
  }
}

// 复用别的实例前先确认能登录：AllBot 单账号实例被占后无法自助注册。
async function canLoginWithStoredCredentials(baseUrl) {
  const runtimeDir = path.join(WORKTREE_ROOT, 'runtime');
  if (!existsSync(path.join(runtimeDir, 'allbot-credentials.json'))) return false;
  try {
    const clientUrl = pathToFileURL(path.join(WORKTREE_ROOT, 'adapter', 'src', 'allbot', 'client.mjs')).href;
    const { createAllBotClient } = await import(clientUrl);
    const probe = createAllBotClient({ allbot: { baseUrl }, runtimeDir }, null);
    await probe.ensureSession();
    const info = await probe.info();
    probe.close?.();
    return info.authenticated === true;
  } catch {
    return false;
  }
}

/**
 * 确保有一个可登录的 AllBot。
 * 复用条件（任一）：显式 ALLBOT_BASE_URL；实例未被 claimed（可自行注册）；
 * 本仓 runtime/ 里已有可用凭据且能登录成功。否则自行启动测试专用实例。
 *
 * 端口：入站首选 8790（被占用则退 889x），出站对端从 8792 起随机（不用 e2e 的 8791）。
 * 同一进程内的并发调用（`--test-isolation=none`）由 withStartLock 串行化，端口串行分配。
 */
export async function ensureAllBot({ preferPort = ALLBOT_DEFAULT_PORT } = {}) {
  return withStartLock(() => startOrReuseAllBot({ preferPort }));
}

async function startOrReuseAllBot({ preferPort = ALLBOT_DEFAULT_PORT } = {}) {
  ensureLogsDir();
  const explicit = process.env.ALLBOT_BASE_URL;
  const candidates = explicit ? [explicit] : [`http://127.0.0.1:${preferPort}`];

  for (const baseUrl of candidates) {
    if (!(await isReachable(`${baseUrl}/api/health`))) continue;
    // 复用外部/正式栈时必须拿到它的真实入站端口与 token（新式 http.channels）。
    const inbound = readWorktreeInboundConfig() ?? INBOUND_DEFAULTS;
    if (explicit) {
      log(`[stack] 复用 ALLBOT_BASE_URL 指定的 AllBot：${baseUrl}`);
      return {
        baseUrl,
        reused: true,
        httpInboundPort: inbound.port,
        inboundPath: inbound.path,
        inboundToken: inbound.token,
        inboundChannelId: inbound.channelId,
        inboundAccountId: inbound.accountId,
        peerPort: await pickPeerPort(),
        // 外部实例的 replyUrl 不受我们控制，出站投递断言会降级。
        controlsReplyUrl: false,
        async stop() {},
      };
    }
    const instance = await jsonFetch(`${baseUrl}/api/auth/instance`).catch(() => null);
    const claimed = instance?.json?.claimed === true;
    const reusable = !claimed || await canLoginWithStoredCredentials(baseUrl);
    if (reusable) {
      log(
        `[stack] 复用已运行的 AllBot：${baseUrl}（claimed=${claimed}，可登录；`
        + `入站 ${inbound.channelId}/${inbound.accountId}@${inbound.host}:${inbound.port}，`
        + `token=${inbound.token ? '已配置' : '无'}）`,
      );
      return {
        baseUrl,
        reused: true,
        httpInboundPort: inbound.port,
        inboundPath: inbound.path,
        inboundToken: inbound.token,
        inboundChannelId: inbound.channelId,
        inboundAccountId: inbound.accountId,
        peerPort: await pickPeerPort(),
        controlsReplyUrl: false,
        async stop() {},
      };
    }
    log(`[stack] ${baseUrl} 已被其他账号占用且没有可用凭据，改为启动测试专用实例`);
  }

  const port = await firstUnreservedPort([preferPort, 8811, 8812, 8813, 8814]);
  const httpInboundPort = await pickInboundPort();
  const peerPort = await pickPeerPort();
  pruneStale(path.join(TEST_ROOT, 'allbot'));
  const root = freshDir(path.join(TEST_ROOT, 'allbot'), 'run');

  const configPath = path.join(root, 'allbot.config.json');
  const dbPath = path.join(root, 'allbot.db');
  const inboundToken = createInboundToken();
  writeFileSync(configPath, `${JSON.stringify({
    server: { host: '127.0.0.1', port },
    http: {
      channels: [{
        id: LOCAL_HTTP_CHANNEL_ID,
        label: '本地 HTTP 测试',
        platform: 'http',
        accounts: [{
          id: LOCAL_HTTP_ACCOUNT_ID,
          host: '127.0.0.1',
          port: httpInboundPort,
          path: '/inbound',
          token: inboundToken,
          replyUrl: `http://127.0.0.1:${peerPort}/reply`,
        }],
      }],
    },
  }, null, 2)}\n`, 'utf8');

  const logPath = path.join(LOGS_DIR, 'allbot-test.log');
  const fd = openSync(logPath, 'a');
  appendLog(`spawn AllBot: port=${port} db=${dbPath} config=${configPath} log=${logPath}`);

  const child = spawn(process.execPath, [
    path.join(NEWS_ROOT, 'packages', 'cli', 'index.js'),
    'serve',
    '--config', configPath,
    '--db', dbPath,
    '--port', String(port),
    '--host', '127.0.0.1',
  ], {
    cwd: root,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });

  let exited = false;
  child.once('exit', () => {
    exited = true;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor(() => isReachable(`${baseUrl}/api/health`), {
      timeoutMs: 45000,
      label: 'AllBot 健康检查',
    });
  } catch (error) {
    try {
      child.kill();
    } catch {
      // 已退出
    }
    throw new Error(`${error.message}（日志：${logPath}）`);
  }
  log(`[stack] AllBot 已启动：${baseUrl}（日志 ${logPath}）`);

  // /api/health 就绪 ≠ http 入站端口已绑定。等它可连（GET /inbound → 405），
  // 否则后续并发探测会把这个端口当空闲再分配一次。
  await waitFor(
    () => isReachable(`http://127.0.0.1:${httpInboundPort}/inbound`, 800),
    { timeoutMs: 15000, intervalMs: 200, label: 'AllBot http 入站监听' },
  ).catch(() => {});

  return {
    baseUrl,
    reused: false,
    port,
    httpInboundPort,
    inboundPath: '/inbound',
    inboundToken,
    inboundChannelId: LOCAL_HTTP_CHANNEL_ID,
    inboundAccountId: LOCAL_HTTP_ACCOUNT_ID,
    peerPort,
    controlsReplyUrl: true,
    child,
    logPath,
    async stop() {
      if (exited) {
        closeSync(fd);
        return;
      }
      try {
        child.kill();
      } catch {
        // 已退出
      }
      try {
        await waitFor(() => exited, { timeoutMs: 8000, intervalMs: 100, label: 'AllBot 退出' });
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已退出
        }
      }
      closeSync(fd);
      log('[stack] 已停止本测试启动的 AllBot');
    },
  };
}

/** 测试对端：接收 http 渠道 outbound POST（replyUrl）。port 由 ensureAllBot 决定。 */
export async function startPeer({ port }) {
  if (!Number.isInteger(port)) throw new Error('startPeer({port}) 需要显式端口');
  if (!(await isPortFree(port))) {
    throw new Error(`测试对端端口 ${port} 已被占用`);
  }
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, messageId: `peer-${requests.length}` }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  log(`[stack] 测试对端已监听 ${port}`);
  return {
    requests,
    port,
    clear() {
      requests.length = 0;
    },
    async stop() {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      log('[stack] 已停止测试对端');
    },
  };
}

/**
 * 启动适配层（进程内 bare router + 本层路由模块）。
 * 只有在已有实例确实接的是同一个 AllBot 时才复用（否则测试数据对不上）。
 */
export async function ensureAdapter({ allbotBaseUrl, port = ADAPTER_DEFAULT_PORT } = {}) {
  const normalize = (value) => String(value ?? '').replace(/\/+$/, '');
  const sameUpstream = async (base) => {
    const status = await jsonFetch(`${base}/api/console/status`).catch(() => null);
    return normalize(status?.json?.allbot?.baseUrl) === normalize(allbotBaseUrl);
  };

  const external = process.env.ADAPTER_BASE_URL;
  if (external) {
    if (await isReachable(`${external}/auth/validate_token`)) {
      log(`[stack] 复用 ADAPTER_BASE_URL 指定的适配层：${external}`);
      return { baseUrl: external, reused: true, async stop() {} };
    }
  } else if (await isReachable(`http://127.0.0.1:${port}/auth/validate_token`)) {
    const base = `http://127.0.0.1:${port}`;
    if (await sameUpstream(base)) {
      log(`[stack] 复用已运行的适配层：${base}（上游同为 ${allbotBaseUrl}）`);
      return { baseUrl: base, reused: true, async stop() {} };
    }
    log(`[stack] 6180 上的适配层接的不是 ${allbotBaseUrl}，改用进程内实例`);
  }

  const adapterRoot = path.resolve(WORKTREE_ROOT, 'adapter');
  const serverUrl = pathToFileURL(path.join(adapterRoot, 'src', 'server.mjs')).href;
  const configUrl = pathToFileURL(path.join(adapterRoot, 'src', 'config.mjs')).href;
  const routerUrl = pathToFileURL(path.join(adapterRoot, 'src', 'router.mjs')).href;
  const storeUrl = pathToFileURL(path.join(adapterRoot, 'src', 'store.mjs')).href;
  const clientUrl = pathToFileURL(path.join(adapterRoot, 'src', 'allbot', 'client.mjs')).href;
  const chatwootUrl = pathToFileURL(path.join(adapterRoot, 'src', 'chatwoot', 'routes.mjs')).href;
  const eventsUrl = pathToFileURL(path.join(adapterRoot, 'src', 'routes', 'events.mjs')).href;

  const { loadConfig } = await import(configUrl);
  const { createRouter } = await import(routerUrl);
  const { openStore } = await import(storeUrl);
  const { createAllBotClient } = await import(clientUrl);
  const { register: registerChatwoot } = await import(chatwootUrl);
  const { register: registerEvents } = await import(eventsUrl);
  void serverUrl;

  pruneStale(path.join(TEST_ROOT, 'adapter'));
  const root = freshDir(path.join(TEST_ROOT, 'adapter'), 'run');
  mkdirSync(root, { recursive: true });

  const baseConfig = loadConfig({ rootDir: WORKTREE_ROOT });
  const config = {
    ...baseConfig,
    allbot: { ...baseConfig.allbot, baseUrl: allbotBaseUrl },
    runtimeDir: path.join(root, 'runtime'),
    paths: { ...baseConfig.paths, runtimeDir: path.join(root, 'runtime'), logsDir: path.join(root, 'logs') },
  };
  mkdirSync(config.runtimeDir, { recursive: true });
  mkdirSync(config.paths.logsDir, { recursive: true });

  const store = openStore(config.runtimeDir);
  const allbot = createAllBotClient(config, store);
  const router = createRouter();
  const logObj = {
    info: (message) => appendLog(`[adapter] ${message}`),
    warn: (message) => appendLog(`[adapter:warn] ${message}`),
    error: (message) => appendLog(`[adapter:error] ${message}`),
    log: (message) => appendLog(`[adapter] ${message}`),
  };
  const ctx = { route: router.route, config, store, allbot, skybot: null, log: logObj };

  await registerChatwoot(ctx);
  const hub = await registerEvents(ctx);

  const server = http.createServer((req, res) => {
    router.handle(req, res, ctx).catch((error) => {
      appendLog(`[adapter:error] ${error?.stack ?? error}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'INTERNAL', message: '服务器内部错误' }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  log(`[stack] 适配层（进程内）已启动：${baseUrl}`);

  return {
    baseUrl,
    reused: false,
    config,
    store,
    allbot,
    hub,
    async stop() {
      hub?.stop?.();
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      try {
        store.close();
      } catch {
        // 已关闭
      }
      log('[stack] 已停止进程内适配层');
    },
  };
}

export async function jsonFetch(url, { method = 'GET', body, headers, timeoutMs = 15000 } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(headers ?? {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}
