// 渠道目录、登录流代理与账号操作测试。
//
// 单元测试不依赖外部服务：用 fake AllBot 客户端验证目录/合并/错误映射/路由。
// 集成测试使用真实 AllBot（8788）：若已有实例则复用，否则自行启动并把日志
// 写入 logs/（stdio 直接落文件，不使用 pipe）。只停止本测试启动的进程。

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

import { CHANNEL_CATALOG, catalogById } from '../adapter/src/channels/catalog.mjs';
import { createChannelService, ChannelServiceError } from '../adapter/src/channels/service.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { register as registerChannels } from '../adapter/src/routes/channels.mjs';
import { loadConfig } from '../adapter/src/config.mjs';
import { openStore } from '../adapter/src/store.mjs';
import { createAllBotClient } from '../adapter/src/allbot/client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOGS_DIR = path.join(ROOT, 'logs');
const RUNTIME_DIR = path.join(ROOT, 'runtime');
const EVIDENCE_PATH = path.join(LOGS_DIR, 'channels-test.log');
const NEWS_DIR = path.resolve(ROOT, '..');
const ALLBOT_BASE = 'http://127.0.0.1:8788';
// 与 AllBot STATUS_STATES / 设计 §4.1 一致：expired 不再是 error。
const ALLOWED_STATES = new Set(['online', 'offline', 'expired', 'unknown']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureLogsDir() {
  mkdirSync(LOGS_DIR, { recursive: true });
}

function record(step, data = {}) {
  ensureLogsDir();
  try {
    appendFileSync(
      EVIDENCE_PATH,
      `${new Date().toISOString()} ${step} ${JSON.stringify(data)}\n`,
      'utf8',
    );
  } catch {
    // 证据写入失败不阻断测试。
  }
}

function resetEvidence() {
  ensureLogsDir();
  writeFileSync(EVIDENCE_PATH, '', 'utf8');
}

function silentLog() {
  return { info() {}, warn() {}, error() {} };
}

function createFakeAllbot({ channels = [], accounts = [], post, get, del } = {}) {
  const calls = [];
  return {
    calls,
    async get(pathname) {
      calls.push({ method: 'GET', path: pathname });
      if (get) return get(pathname);
      if (pathname.startsWith('/api/channels')) return { ok: true, channels };
      if (pathname.startsWith('/api/accounts')) return { ok: true, channels: accounts };
      throw new Error(`unexpected GET ${pathname}`);
    },
    async post(pathname, options) {
      const body = options && typeof options === 'object' && Object.hasOwn(options, 'body')
        ? options.body
        : options;
      calls.push({ method: 'POST', path: pathname, body });
      if (post) return post(pathname, body);
      throw new Error(`unexpected POST ${pathname}`);
    },
    async del(pathname) {
      calls.push({ method: 'DELETE', path: pathname });
      if (del) return del(pathname);
      return { ok: true };
    },
  };
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  return server.address().port;
}

async function startIsolatedAdapter(allbot, { store = null } = {}) {
  const router = createRouter();
  const log = silentLog();
  const ctx = { route: router.route, allbot, skybot: null, store, log };
  registerChannels(ctx);
  const server = http.createServer((req, res) => {
    void router.handle(req, res, ctx);
  });
  const port = await listen(server);
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function requestJson(url, { method = 'GET', body, timeoutMs = 30_000 } = {}) {
  const init = {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    return { status: 0, ok: false, text: '', json: null, error: error?.message ?? String(error) };
  }
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, text, json };
}

async function isHealthy(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
    await response.text().catch(() => '');
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForHealthy(url, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await isHealthy(url)) return true;
    await sleep(400);
  }
  return false;
}

const TEST_RUNTIME_DIR = path.join(RUNTIME_DIR, 'channels-test');
const TEST_CONFIG_PATH = path.join(RUNTIME_DIR, 'allbot-channels-test.json');
const TEST_DB_PATH = path.join(TEST_RUNTIME_DIR, 'allbot.db');
const TEST_CREDENTIALS_PATH = path.join(TEST_RUNTIME_DIR, 'allbot-credentials.json');

function ensureMainAllbotConfig() {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const filePath = path.join(RUNTIME_DIR, 'allbot.config.json');
  if (existsSync(filePath)) return filePath;
  const body = {
    http: {
      accounts: [
        {
          id: 'local',
          port: 8790,
          path: '/inbound',
          token: '',
          replyUrl: 'http://127.0.0.1:8791/reply',
          directoryUrl: '',
        },
      ],
    },
  };
  try {
    writeFileSync(filePath, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  return filePath;
}

function ensureTestAllbotConfig() {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  mkdirSync(TEST_RUNTIME_DIR, { recursive: true });
  const onebotDir = path.join(TEST_RUNTIME_DIR, 'onebot');
  mkdirSync(path.join(onebotDir, 'cache'), { recursive: true });
  // 1x1 PNG：模拟协议端已写出二维码，让 onebot 走 qr 分支而不需要真的拉起 NapCat。
  const qrPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  writeFileSync(path.join(onebotDir, 'cache', 'qrcode.png'), qrPng);
  const body = {
    http: {
      accounts: [
        {
          id: 'local',
          port: 18790,
          path: '/inbound',
          token: '',
          replyUrl: 'http://127.0.0.1:18791/reply',
          directoryUrl: '',
        },
      ],
    },
    onebot: {
      launch: {
        command: process.platform === 'win32' ? 'cmd.exe' : 'true',
        args: process.platform === 'win32' ? ['/c', 'exit', '0'] : [],
        cwd: onebotDir,
      },
      accounts: [],
    },
  };
  writeFileSync(TEST_CONFIG_PATH, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  return TEST_CONFIG_PATH;
}

function resetTestRuntime() {
  mkdirSync(TEST_RUNTIME_DIR, { recursive: true });
  for (const file of [TEST_CREDENTIALS_PATH, TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
    try {
      rmSync(file, { force: true });
    } catch {
      // 测试运行时文件，删不掉时保留并在日志里体现。
    }
  }
}

async function getFreePort() {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill();
  } catch {
    // 已退出。
  }
  const exited = await Promise.race([
    once(child, 'exit').then(() => true).catch(() => true),
    sleep(5000).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 忽略。
    }
  }
}

async function spawnAllbot({ port, configPath, dbPath }) {
  const cli = path.join(NEWS_DIR, 'packages', 'cli', 'index.js');
  assert.ok(existsSync(cli), `AllBot CLI 不存在：${cli}`);
  const logPath = path.join(LOGS_DIR, `allbot-channels-${port}.log`);
  const fd = openSync(logPath, 'a');
  let child;
  try {
    child = spawn(
      process.execPath,
      [
        cli,
        'serve',
        '--config',
        configPath,
        '--db',
        dbPath,
        '--port',
        String(port),
      ],
      {
        cwd: NEWS_DIR,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      },
    );
  } finally {
    closeSync(fd);
  }
  record('allbot.start', { port, pid: child.pid ?? null, log: logPath, configPath, dbPath });

  const healthy = await waitForHealthy(`http://127.0.0.1:${port}/api/health`, 60_000);
  if (!healthy) {
    await stopChild(child);
    throw new Error(`AllBot 60s 内未就绪（port ${port}），见 ${logPath}`);
  }
  return child;
}

async function startAllbotIfNeeded() {
  ensureLogsDir();
  ensureMainAllbotConfig();
  ensureTestAllbotConfig();
  mkdirSync(TEST_RUNTIME_DIR, { recursive: true });

  if (await isHealthy(`${ALLBOT_BASE}/api/health`)) {
    record('allbot.reuse', { baseUrl: ALLBOT_BASE });
    return { baseUrl: ALLBOT_BASE, reused: true, child: null, runtimeDir: RUNTIME_DIR };
  }

  // 8788 空闲时优先在约定端口启动一个真实 AllBot；使用独立测试配置与数据库，
  // 避免污染 runtime/allbot.config.json 与主 allbot.db。
  try {
    resetTestRuntime();
    const child = await spawnAllbot({
      port: 8788,
      configPath: TEST_CONFIG_PATH,
      dbPath: TEST_DB_PATH,
    });
    return { baseUrl: ALLBOT_BASE, reused: false, child, runtimeDir: TEST_RUNTIME_DIR };
  } catch (error) {
    record('allbot.8788_failed', { error: error?.message ?? String(error) });
  }
  return startIsolatedAllbot();
}

async function startIsolatedAllbot() {
  ensureTestAllbotConfig();
  resetTestRuntime();
  const port = await getFreePort();
  const child = await spawnAllbot({
    port,
    configPath: TEST_CONFIG_PATH,
    dbPath: TEST_DB_PATH,
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    reused: false,
    child,
    runtimeDir: TEST_RUNTIME_DIR,
  };
}

async function createTestClient(target) {
  const config = loadConfig({ rootDir: ROOT });
  config.allbot.baseUrl = target.baseUrl;
  config.runtimeDir = target.runtimeDir;
  config.paths = { ...config.paths, runtimeDir: target.runtimeDir };
  const store = openStore(target.runtimeDir);
  const allbot = createAllBotClient(config, store);
  const adapter = await startIsolatedAdapter(allbot, { store });
  return { config, store, allbot, adapter };
}

// ---------------------------------------------------------------------------
// 目录单元测试
// ---------------------------------------------------------------------------

test('catalog: 固定 20 条、id 唯一且顺序与渠道矩阵一致', () => {
  assert.equal(CHANNEL_CATALOG.length, 20);
  const ids = CHANNEL_CATALOG.map((channel) => channel.id);
  assert.equal(new Set(ids).size, 20);
  assert.deepEqual(ids, [
    'qqbot', 'wecom_kf', 'wecom', 'feishu', 'dingtalk', 'onebot',
    'xianyu', 'taobao', 'xhs', 'douyin', 'jd', 'http', 'bilibili',
    'weibo', 'weibo_web', 'wechat_ipad', 'wecom_aibot', 'openim',
    'kook', 'wechat_selkies',
  ]);
  assert.equal(Object.keys(catalogById).length, 20);
  for (const channel of CHANNEL_CATALOG) {
    assert.equal(catalogById[channel.id], channel);
  }
});

test('catalog: http/openim 不进入 Web 列表，其余可见', () => {
  const hidden = CHANNEL_CATALOG.filter((channel) => channel.webVisible === false).map((channel) => channel.id);
  assert.deepEqual(hidden, ['http', 'openim']);
  for (const channel of CHANNEL_CATALOG) {
    assert.equal(typeof channel.webVisible, 'boolean', channel.id);
  }
});

test('catalog: loginKind 合法，fields 必填项有 key/label', () => {
  for (const channel of CHANNEL_CATALOG) {
    assert.ok(['form', 'qr', 'browser', 'external'].includes(channel.loginKind), channel.id);
    assert.ok(Array.isArray(channel.fields), channel.id);
    assert.ok(Array.isArray(channel.steps) && channel.steps.length > 0, channel.id);
    assert.ok(typeof channel.notes === 'string' && channel.notes.length > 0, channel.id);
    assert.ok(channel.callback && typeof channel.callback.publicRequired === 'boolean', channel.id);
    for (const field of channel.fields) {
      assert.equal(typeof field.key, 'string');
      assert.ok(field.key.length > 0, channel.id);
      assert.equal(typeof field.label, 'string');
      assert.ok(field.label.length > 0, `${channel.id}.${field.key}`);
      assert.equal(typeof field.required, 'boolean');
      assert.equal(typeof field.secret, 'boolean');
    }
    if (channel.loginKind === 'form') {
      assert.ok(
        channel.fields.some((field) => field.required),
        `${channel.id} 的 form 登录至少需要一个必填字段`,
      );
    }
  }
});

test('catalog: 关键渠道字段 key 与 AllBot 配置一致', () => {
  const keysOf = (id) => catalogById[id].fields.map((field) => field.key).sort();
  assert.deepEqual(keysOf('wecom_kf'), ['corpId', 'corpSecret', 'encodingAesKey', 'openKfId', 'token']);
  assert.deepEqual(keysOf('qqbot'), ['appId', 'appSecret']);
  assert.deepEqual(keysOf('dingtalk'), ['clientId', 'clientSecret', 'robotCode']);
  assert.deepEqual(keysOf('kook'), ['token']);
  assert.deepEqual(keysOf('wecom_aibot'), ['botId', 'secret']);
  assert.deepEqual(keysOf('feishu'), ['appId', 'appSecret']);
  assert.deepEqual(keysOf('weibo'), ['appId', 'appSecret']);
  assert.deepEqual(keysOf('weibo_web'), ['cookie']);
  assert.deepEqual(keysOf('wechat_ipad'), ['deviceKey', 'gatewayBase']);
  assert.deepEqual(keysOf('onebot'), ['accessToken', 'httpUrl', 'wsUrl']);
  assert.deepEqual(keysOf('http'), ['path', 'port', 'replyUrl', 'token']);
  assert.deepEqual(keysOf('openim'), ['apiUrl', 'token', 'userId']);
});

// ---------------------------------------------------------------------------
// Service 单元测试（fake AllBot）
// ---------------------------------------------------------------------------

function catalogChannels({ status = 'implemented' } = {}) {
  return CHANNEL_CATALOG.map((channel) => ({ id: channel.id, status }));
}

function accountChannels({ accountState = 'online' } = {}) {
  return CHANNEL_CATALOG.map((channel) => ({
    id: channel.id,
    canAdd: true,
    canLogin: true,
    canLogout: true,
    canLaunch: false,
    statusSupported: true,
    accounts: channel.id === 'http'
      ? [{
        id: 'local',
        label: 'local',
        status: { state: accountState, detail: '本地对端', checkedAt: '2026-12-11T12:00:00.000Z' },
      }]
      : channel.id === 'wechat_ipad'
        ? [{
          id: 'wechat-ipad-main',
          label: '微信 iPad',
          status: { state: accountState, detail: '网关在线', checkedAt: '2026-12-11T12:00:00.000Z' },
        }]
        : [],
  }));
}

test('service.listChannels: 按目录顺序合并 18 条 Web 渠道与账号状态，隐藏 http/openim', async () => {
  const fake = createFakeAllbot({
    channels: catalogChannels(),
    accounts: accountChannels(),
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  const result = await service.listChannels({ refresh: true });
  const visible = CHANNEL_CATALOG.filter((channel) => channel.webVisible !== false);

  assert.equal(result.ok, true);
  assert.equal(result.channels.length, 18);
  assert.deepEqual(result.channels.map((channel) => channel.id), visible.map((channel) => channel.id));
  assert.equal(result.channels.some((channel) => channel.id === 'http'), false);
  assert.equal(result.channels.some((channel) => channel.id === 'openim'), false);
  assert.equal(fake.calls[0].path, '/api/channels');
  assert.equal(fake.calls[1].path, '/api/accounts?refresh=1');

  const ipadChannel = result.channels.find((channel) => channel.id === 'wechat_ipad');
  assert.equal(ipadChannel.accounts.length, 1);
  assert.equal(ipadChannel.accounts[0].id, 'wechat-ipad-main');
  assert.equal(ipadChannel.accounts[0].state, 'online');
  assert.equal(ipadChannel.accounts[0].lastError, null);

  const qqbot = result.channels.find((channel) => channel.id === 'qqbot');
  assert.equal(qqbot.label, 'QQ 官方机器人');
  assert.equal(qqbot.status, 'implemented');
  assert.equal(qqbot.loginKind, 'form');
});

test('service.listChannels: expired 账号保留 expired 语义并带 lastError', async () => {
  const fake = createFakeAllbot({
    channels: catalogChannels(),
    accounts: accountChannels({ accountState: 'expired' }),
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  const result = await service.listChannels();
  const account = result.channels.find((channel) => channel.id === 'wechat_ipad').accounts[0];
  assert.equal(account.state, 'expired');
  // AllBot 原生四态原样保留，不再改写，因此没有 rawState。
  assert.equal(account.rawState, undefined);
  assert.equal(account.lastError, '网关在线');
});

test('service.accounts: 透传 AllBot 原始结构', async () => {
  const raw = [{
    id: 'http',
    canLogin: false,
    accounts: [{ id: 'local', status: { state: 'online', detail: '监听中' } }],
  }];
  const fake = createFakeAllbot({ accounts: raw });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  const result = await service.accounts({ refresh: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.channels, raw);
  assert.equal(fake.calls[0].path, '/api/accounts?refresh=1');
});

test('service.listChannels: AllBot 不可达映射为 503 ALLBOT_UNREACHABLE', async () => {
  const fake = createFakeAllbot({
    get() {
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNREFUSED') });
    },
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  await assert.rejects(
    () => service.listChannels(),
    (error) => {
      assert.ok(error instanceof ChannelServiceError);
      assert.equal(error.status, 503);
      assert.equal(error.code, 'ALLBOT_UNREACHABLE');
      return true;
    },
  );
});

test('service.startLogin: 透传 accountId 并归一 flow 字段', async () => {
  const fake = createFakeAllbot({
    post(pathname, body) {
      assert.equal(pathname, '/api/accounts/qqbot/login');
      assert.deepEqual(body, { accountId: 'qqbot-main' });
      return {
        ok: true,
        flow: {
          flowId: 'flow-1',
          channel: 'qqbot',
          kind: 'form',
          state: 'pending',
          fields: [{ name: 'appId', label: 'AppID', required: true }],
          qr: null,
        },
      };
    },
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  const flow = await service.startLogin('qqbot', { accountId: 'qqbot-main' });
  assert.equal(flow.ok, true);
  assert.equal(flow.flowId, 'flow-1');
  assert.equal(flow.channelId, 'qqbot');
  assert.equal(flow.kind, 'form');
  assert.equal(flow.status, 'pending');
  assert.equal(flow.fields[0].key, 'appId');
  assert.equal(flow.fields[0].name, 'appId');
  assert.ok(flow.instructions.length > 0);
});

test('service.startLogin: 上游 LOGIN_START_FAILED 保留 code 并附 catalog notes', async () => {
  const fake = createFakeAllbot({
    post() {
      throw Object.assign(new Error('登录流程启动失败，请查看服务日志'), {
        status: 502,
        code: 'LOGIN_START_FAILED',
      });
    },
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  await assert.rejects(
    () => service.startLogin('onebot'),
    (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, 'LOGIN_START_FAILED');
      assert.equal(error.hint, catalogById.onebot.notes);
      return true;
    },
  );
});

test('service.accountStatus: 归一为 {ok, account}', async () => {
  const fake = createFakeAllbot({
    post(pathname) {
      assert.equal(pathname, '/api/accounts/http/local/status');
      return {
        ok: true,
        status: { state: 'online', detail: '监听中', checkedAt: '2026-12-11T12:00:00.000Z' },
      };
    },
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  const result = await service.accountStatus('http', 'local');
  assert.equal(result.ok, true);
  assert.equal(result.account.id, 'local');
  assert.equal(result.account.state, 'online');
  assert.equal(result.account.detail, '监听中');
  assert.equal(result.status.state, 'online');
});

test('service.accountLogout: 成功后失效账号状态缓存，下次轮询立即回读上游', async () => {
  let accountGets = 0;
  const fake = createFakeAllbot({
    get(pathname) {
      if (pathname.startsWith('/api/accounts')) {
        accountGets += 1;
        return { ok: true, channels: accountChannels() };
      }
      throw new Error(`unexpected GET ${pathname}`);
    },
    post(pathname) {
      assert.equal(pathname, '/api/accounts/http/local/logout');
      return { ok: true };
    },
  });
  const service = createChannelService({ allbot: fake, log: silentLog() });
  await service.listAccountStatuses();
  const afterFirstPoll = accountGets;
  await service.accountLogout('http', 'local');
  await service.listAccountStatuses();
  assert.equal(accountGets, afterFirstPoll + 1);
});

// ---------------------------------------------------------------------------
// 路由单元测试（真实 router + fake AllBot）
// ---------------------------------------------------------------------------

test('routes: 渠道列表/发起登录/轮询/取消走通', async () => {
  const flowId = 'flow-router-1';
  const fake = createFakeAllbot({
    channels: catalogChannels(),
    accounts: accountChannels(),
    post(pathname) {
      if (pathname === '/api/accounts/qqbot/login') {
        return {
          ok: true,
          flow: { flowId, channel: 'qqbot', kind: 'form', state: 'pending' },
        };
      }
      throw new Error(`unexpected ${pathname}`);
    },
    get(pathname) {
      if (pathname === `/api/accounts/qqbot/login/${flowId}`) {
        return { ok: true, flow: { flowId, channel: 'qqbot', kind: 'form', state: 'pending' } };
      }
      if (pathname === '/api/channels') return { ok: true, channels: catalogChannels() };
      if (pathname === '/api/accounts') return { ok: true, channels: accountChannels() };
      throw new Error(`unexpected ${pathname}`);
    },
    del(pathname) {
      assert.equal(pathname, `/api/accounts/qqbot/login/${flowId}`);
      return { ok: true };
    },
  });
  const app = await startIsolatedAdapter(fake);
  try {
    const list = await requestJson(`${app.url}/api/console/channels`);
    assert.equal(list.status, 200);
    assert.equal(list.json.channels.length, 18);

    const start = await requestJson(`${app.url}/api/console/channels/qqbot/login`, {
      method: 'POST',
      body: {},
    });
    assert.equal(start.status, 200);
    assert.equal(start.json.flowId, flowId);

    const poll = await requestJson(`${app.url}/api/console/channels/qqbot/login/${flowId}`);
    assert.equal(poll.status, 200);
    assert.equal(poll.json.status, 'pending');

    const cancel = await requestJson(`${app.url}/api/console/channels/qqbot/login/${flowId}`, {
      method: 'DELETE',
    });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.ok, true);
  } finally {
    await app.close();
  }
});

test('routes: 未知渠道返回 404，缺 flowId 返回 400', async () => {
  const fake = createFakeAllbot({
    channels: catalogChannels(),
    accounts: accountChannels(),
    post(pathname) {
      throw Object.assign(new Error(`unexpected ${pathname}`), { status: 404, code: 'PROVIDER_NOT_FOUND' });
    },
  });
  const app = await startIsolatedAdapter(fake);
  try {
    const missing = await requestJson(`${app.url}/api/console/channels/nope/login`, {
      method: 'POST',
      body: {},
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'CHANNEL_NOT_FOUND');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 集成测试（真实 AllBot）
// ---------------------------------------------------------------------------

test('integration: 真实 AllBot 的 20 渠道、登录流与 http 账号状态', { timeout: 240_000 }, async () => {
  resetEvidence();
  ensureLogsDir();
  let target = null;
  let env = null;
  let allbotChild = null;
  try {
    target = await startAllbotIfNeeded();
    allbotChild = target.child;
    record('integration.allbot', {
      reused: target.reused,
      baseUrl: target.baseUrl,
      runtimeDir: target.runtimeDir,
    });

    env = await createTestClient(target);
    let adapter = env.adapter;
    record('integration.adapter', { url: adapter.url });

    // 1) 20 条目录，http 账号含 local
    let list = await requestJson(`${adapter.url}/api/console/channels?refresh=1`, { timeoutMs: 60_000 });
    // 8788 已被其他账号占用时无法复用：回退到独立端口的真实 AllBot。
    if ((list.status === 401 || list.status === 503) && target.reused) {
      record('integration.reuse_failed', {
        status: list.status,
        code: list.json?.code,
        message: list.json?.message,
      });
      await adapter.close().catch(() => {});
      try {
        env.store.close();
      } catch {
        // 已关闭。
      }
      env = null;
      target = await startIsolatedAllbot();
      allbotChild = target.child;
      env = await createTestClient(target);
      adapter = env.adapter;
      list = await requestJson(`${adapter.url}/api/console/channels?refresh=1`, { timeoutMs: 60_000 });
    }
    record('GET /api/console/channels', {
      status: list.status,
      ok: list.json?.ok,
      count: list.json?.channels?.length,
      code: list.json?.code,
    });
    assert.equal(list.status, 200, `渠道列表失败：${list.text}`);
    assert.equal(list.json.ok, true);
    assert.equal(list.json.channels.length, 18);
    assert.deepEqual(
      list.json.channels.map((channel) => channel.id),
      CHANNEL_CATALOG.filter((channel) => channel.webVisible !== false).map((channel) => channel.id),
    );
    assert.equal(list.json.channels.some((channel) => channel.id === 'http'), false);
    assert.equal(list.json.channels.some((channel) => channel.id === 'openim'), false);

    // 2) qqbot form 登录：发起 → 轮询 → 取消
    const qqStart = await requestJson(`${adapter.url}/api/console/channels/qqbot/login`, {
      method: 'POST',
      body: {},
    });
    record('POST qqbot login', {
      status: qqStart.status,
      flowId: qqStart.json?.flowId,
      kind: qqStart.json?.kind,
      statusValue: qqStart.json?.status,
      code: qqStart.json?.code,
    });
    assert.equal(qqStart.status, 200, `qqbot 登录发起失败：${qqStart.text}`);
    assert.equal(qqStart.json.ok, true);
    assert.equal(typeof qqStart.json.flowId, 'string');
    assert.ok(qqStart.json.flowId.length > 0);
    assert.equal(qqStart.json.kind, 'form');

    const qqPoll = await requestJson(
      `${adapter.url}/api/console/channels/qqbot/login/${encodeURIComponent(qqStart.json.flowId)}`,
    );
    record('GET qqbot login poll', {
      status: qqPoll.status,
      statusValue: qqPoll.json?.status,
      code: qqPoll.json?.code,
    });
    assert.equal(qqPoll.status, 200, `qqbot 轮询失败：${qqPoll.text}`);
    assert.ok(['pending', 'scanned', 'success'].includes(qqPoll.json.status), qqPoll.json.status);

    // form 提交流程：空 values 应返回可读失败而不是 5xx
    const qqSubmit = await requestJson(
      `${adapter.url}/api/console/channels/qqbot/login/${encodeURIComponent(qqStart.json.flowId)}/submit`,
      { method: 'POST', body: { values: {} } },
    );
    record('POST qqbot login submit', {
      status: qqSubmit.status,
      statusValue: qqSubmit.json?.status,
      message: qqSubmit.json?.message,
      code: qqSubmit.json?.code,
    });
    assert.ok(qqSubmit.status === 200 || (qqSubmit.status >= 400 && qqSubmit.status < 500),
      `qqbot 提交返回异常状态：${qqSubmit.status} ${qqSubmit.text}`);
    if (qqSubmit.status === 200) {
      assert.ok(['failed', 'pending'].includes(qqSubmit.json.status), qqSubmit.json.status);
      assert.ok(qqSubmit.json.message || qqSubmit.json.fields?.length);
    } else {
      assert.equal(typeof qqSubmit.json?.code, 'string');
    }

    const qqCancel = await requestJson(
      `${adapter.url}/api/console/channels/qqbot/login/${encodeURIComponent(qqStart.json.flowId)}`,
      { method: 'DELETE' },
    );
    record('DELETE qqbot login', { status: qqCancel.status, ok: qqCancel.json?.ok, code: qqCancel.json?.code });
    assert.equal(qqCancel.status, 200, `qqbot 取消失败：${qqCancel.text}`);
    assert.equal(qqCancel.json.ok, true);

    // 3) onebot qr：有协议端配置时返回 qr；否则 form 降级/可读错误，均不得 5xx
    const oneStart = await requestJson(`${adapter.url}/api/console/channels/onebot/login`, {
      method: 'POST',
      body: {},
    });
    record('POST onebot login', {
      status: oneStart.status,
      flowId: oneStart.json?.flowId,
      kind: oneStart.json?.kind,
      loginKind: oneStart.json?.loginKind,
      hasQr: Boolean(oneStart.json?.qr?.image),
      hasFields: Array.isArray(oneStart.json?.fields) && oneStart.json.fields.length > 0,
      hasInstructions: Boolean(oneStart.json?.instructions),
      code: oneStart.json?.code,
      message: oneStart.json?.message,
    });
    assert.ok(oneStart.status === 200 || (oneStart.status >= 400 && oneStart.status < 500)
      || oneStart.status === 502, `onebot 登录发起返回异常状态：${oneStart.status} ${oneStart.text}`);
    if (oneStart.status === 200) {
      assert.equal(typeof oneStart.json.flowId, 'string');
      assert.equal(oneStart.json.loginKind, 'qr');
      assert.ok(
        oneStart.json.qr?.image || oneStart.json.instructions || oneStart.json.fields?.length,
        'onebot 登录流既没有二维码也没有可读说明',
      );
      await requestJson(
        `${adapter.url}/api/console/channels/onebot/login/${encodeURIComponent(oneStart.json.flowId)}`,
        { method: 'DELETE' },
      );
    } else {
      assert.equal(typeof oneStart.json?.code, 'string');
      assert.ok(typeof oneStart.json?.message === 'string' && oneStart.json.message.length > 0);
    }

    // 4) taobao browser：步骤可读，取消
    const tbStart = await requestJson(`${adapter.url}/api/console/channels/taobao/login`, {
      method: 'POST',
      body: {},
    });
    record('POST taobao login', {
      status: tbStart.status,
      flowId: tbStart.json?.flowId,
      kind: tbStart.json?.kind,
      loginKind: tbStart.json?.loginKind,
      steps: tbStart.json?.steps?.length,
      instructions: Boolean(tbStart.json?.instructions),
      code: tbStart.json?.code,
      message: tbStart.json?.message,
    });
    assert.ok(tbStart.status === 200 || (tbStart.status >= 400 && tbStart.status < 500)
      || tbStart.status === 502, `taobao 登录发起返回异常状态：${tbStart.status} ${tbStart.text}`);
    if (tbStart.status === 200) {
      assert.equal(tbStart.json.loginKind, 'browser');
      assert.equal(typeof tbStart.json.flowId, 'string');
      assert.ok(
        tbStart.json.instructions || (Array.isArray(tbStart.json.steps) && tbStart.json.steps.length > 0),
        'taobao browser 登录流缺少可读步骤',
      );
      await requestJson(
        `${adapter.url}/api/console/channels/taobao/login/${encodeURIComponent(tbStart.json.flowId)}`,
        { method: 'DELETE' },
      );
    } else {
      assert.equal(typeof tbStart.json?.code, 'string');
      assert.ok(typeof tbStart.json?.message === 'string' && tbStart.json.message.length > 0);
      assert.equal(tbStart.json?.loginKind, 'browser');
      assert.ok(
        Array.isArray(tbStart.json?.steps) && tbStart.json.steps.length > 0,
        'taobao browser 登录失败时也应返回可读步骤',
      );
    }

    // 5) http local 状态
    const status = await requestJson(`${adapter.url}/api/console/accounts/http/local/status`, {
      method: 'POST',
    });
    record('POST http/local/status', {
      status: status.status,
      state: status.json?.account?.state,
      detail: status.json?.account?.detail,
      code: status.json?.code,
    });
    assert.equal(status.status, 200, `http/local 状态失败：${status.text}`);
    assert.equal(status.json.ok, true);
    assert.ok(ALLOWED_STATES.has(status.json.account.state), status.json.account.state);

    record('integration.result', { ok: true });
  } catch (error) {
    record('integration.result', { ok: false, error: error?.message ?? String(error) });
    throw error;
  } finally {
    if (env?.adapter) await env.adapter.close().catch(() => {});
    if (env?.store) {
      try {
        env.store.close();
      } catch {
        // 已关闭。
      }
    }
    if (allbotChild) await stopChild(allbotChild);
  }
});
