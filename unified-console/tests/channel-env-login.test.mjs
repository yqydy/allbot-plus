// 渠道登录前的环境自动准备：缺失时 409 CHANNEL_ENV_MISSING 且不调用 AllBot；
// 环境就绪后正常发起登录；环境接口可用。
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { createChannelService } from '../adapter/src/channels/service.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { register as registerChannels } from '../adapter/src/routes/channels.mjs';

const silentLog = { info() {}, warn() {}, error() {} };

// 用 node:http 发请求，避免触碰其它测试（如账号状态共享轮询）对 globalThis.fetch 的桩。
function requestJson(url, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: payload === null
          ? {}
          : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function createFakeAllbot({ loginFlow } = {}) {
  const calls = [];
  return {
    calls,
    async get(pathname) {
      calls.push({ method: 'GET', path: pathname });
      if (pathname.startsWith('/api/channels')) return { ok: true, channels: [] };
      if (pathname.startsWith('/api/accounts/')) return { ok: true, channels: [] };
      return { ok: true };
    },
    async post(pathname, options) {
      const body = options && typeof options === 'object' && Object.hasOwn(options, 'body')
        ? options.body
        : options;
      calls.push({ method: 'POST', path: pathname, body });
      if (pathname.endsWith('/login')) {
        return {
          ok: true,
          flow: loginFlow ?? {
            flowId: 'flow-1',
            channel: 'onebot',
            kind: 'qr',
            state: 'pending',
            qr: { image: 'data:image/png;base64,AAAA' },
          },
        };
      }
      return { ok: true };
    },
    async del(pathname) {
      calls.push({ method: 'DELETE', path: pathname });
      return { ok: true };
    },
  };
}

function missingReport() {
  return {
    channelId: 'onebot',
    known: true,
    ok: false,
    login: 'qr',
    summary: '演示',
    notQrReason: '',
    requirements: [],
    missing: [
      {
        id: 'napcat',
        label: 'NapCat Shell v4.18.42',
        reason: '缺少 NapCat Shell v4.18.42',
        installable: false,
        needs: ['qq'],
      },
      {
        id: 'qq',
        label: '腾讯 QQ 客户端',
        reason: '需要安装腾讯官方 QQ 客户端',
        url: 'https://im.qq.com/pcqq/index.shtml',
        installable: false,
        needs: [],
      },
    ],
    autoPreparable: false,
  };
}

function createFakeEnvironments(ensureResult) {
  const calls = [];
  const report = ensureResult.inspection;
  return {
    calls,
    entries: () => [report.channelId],
    async inspect(channelId) {
      return { ...report, channelId };
    },
    async list() {
      return [report];
    },
    async ensure(channelId, options) {
      calls.push({ channelId, ...options });
      return ensureResult;
    },
    async extraPathDirs() {
      return [];
    },
  };
}

test('startLogin: 环境缺失时抛 409 CHANNEL_ENV_MISSING，不调用 AllBot 登录', async () => {
  const allbot = createFakeAllbot();
  const report = missingReport();
  const environments = createFakeEnvironments({
    ok: false,
    skipped: false,
    inspection: report,
    steps: [{ id: 'napcat', label: 'NapCat Shell v4.18.42', ok: false, message: '下载失败：网络不可达' }],
    restartRequired: false,
    restarted: false,
    changed: false,
  });
  const service = createChannelService({ allbot, environments, log: silentLog });
  await assert.rejects(
    () => service.startLogin('onebot'),
    error => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'CHANNEL_ENV_MISSING');
      assert.match(error.message, /环境未就绪/);
      assert.match(error.message, /NapCat Shell v4\.18\.42/);
      assert.match(error.hint, /需要安装腾讯官方 QQ 客户端/);
      assert.equal(error.loginKind, 'qr');
      assert.equal(error.channelLabel, 'QQ 真实号');
      assert.deepEqual(error.missing, report.missing);
      assert.ok(Array.isArray(error.steps) && error.steps.length > 0);
      assert.ok(error.steps.some(line => line.includes('NapCat Shell v4.18.42')));
      return true;
    }
  );
  assert.equal(allbot.calls.some(call => call.method === 'POST' && call.path.includes('/login')), false);
  assert.equal(environments.calls.length, 1);
  assert.equal(environments.calls[0].channelId, 'onebot');
  assert.equal(environments.calls[0].autoInstall, true);
  assert.equal(environments.calls[0].restartAfterChanges, true);
});

test('startLogin: 环境自动准备成功后正常请求 AllBot 登录', async () => {
  const allbot = createFakeAllbot();
  const environments = createFakeEnvironments({
    ok: true,
    skipped: false,
    inspection: { ...missingReport(), ok: true, missing: [] },
    steps: [{ id: 'napcat', label: 'NapCat Shell v4.18.42', ok: true, message: '已自动安装' }],
    restartRequired: true,
    restarted: true,
    changed: true,
  });
  const service = createChannelService({ allbot, environments, log: silentLog });
  const flow = await service.startLogin('onebot');
  assert.equal(flow.ok, true);
  assert.equal(flow.kind, 'qr');
  assert.ok(flow.qr.image.startsWith('data:image/png'));
  const loginCall = allbot.calls.find(call => call.method === 'POST' && call.path === '/api/accounts/onebot/login');
  assert.ok(loginCall);
  assert.deepEqual(loginCall.body, { accountId: null });
});

test('routes: 环境接口与前置信封 409 透传 missing', async () => {
  const allbot = createFakeAllbot();
  const report = missingReport();
  const environments = createFakeEnvironments({
    ok: false,
    skipped: false,
    inspection: report,
    steps: [{ id: 'qq', label: '腾讯 QQ 客户端', ok: false, message: '需要人工安装' }],
    restartRequired: false,
    restarted: false,
    changed: false,
  });
  const router = createRouter();
  const ctx = { route: router.route, allbot, skybot: null, store: null, log: silentLog, environments };
  registerChannels(ctx);
  const server = http.createServer((req, res) => {
    void router.handle(req, res, ctx);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const envList = await requestJson(`${base}/api/console/channels/environments`);
    assert.equal(envList.status, 200);
    const envListJson = envList.json;
    assert.equal(envListJson.ok, true);
    assert.equal(envListJson.channels[0].channelId, 'onebot');

    const one = await requestJson(`${base}/api/console/channels/onebot/environment`);
    assert.equal(one.status, 200);
    const oneJson = one.json;
    assert.equal(oneJson.ok, true);
    assert.equal(oneJson.environment.channelId, 'onebot');
    assert.equal(oneJson.environment.missing.length, 2);

    const prepare = await requestJson(`${base}/api/console/channels/onebot/environment/prepare`, {
      method: 'POST',
      body: {},
    });
    assert.equal(prepare.status, 200);
    const prepareJson = prepare.json;
    assert.equal(prepareJson.ok, true);
    assert.equal(prepareJson.result.ok, false);
    const ensureCall = environments.calls.find(call => call.channelId === 'onebot');
    assert.ok(ensureCall);
    assert.equal(ensureCall.restartAfterChanges, true);

    const login = await requestJson(`${base}/api/console/channels/onebot/login`, {
      method: 'POST',
      body: {},
    });
    assert.equal(login.status, 409);
    const loginJson = login.json;
    assert.equal(loginJson.code, 'CHANNEL_ENV_MISSING');
    assert.equal(loginJson.missing.length, 2);
    assert.ok(Array.isArray(loginJson.steps) && loginJson.steps.length > 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});
