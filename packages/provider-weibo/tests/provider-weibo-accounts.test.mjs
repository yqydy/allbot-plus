import test from 'node:test';
import assert from 'node:assert/strict';

import { createWeiboProviders } from '../index.js';
import { FakeWebSocket } from './fake-weibo-ws.mjs';

const ACCOUNT = Object.freeze({
  id: 'weibo-main',
  appId: 'app-123456',
  appSecret: 'secret-abcdef',
  tokenUrl: 'https://open-im.api.weibo.com/open/auth/ws_token',
  wsUrl: 'wss://open-im.api.weibo.com/ws/stream',
});

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function waitFor(check, timeoutMs = 1500) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - startedAt > timeoutMs) return reject(new Error('等待超时'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function setup({ account = ACCOUNT, fetchImpl, deps = {} } = {}) {
  FakeWebSocket.reset();
  const calls = [];
  const fetchImpl2 = fetchImpl ?? (async (url, options = {}) => {
    calls.push({ url, options });
    return jsonResponse({ code: 0, data: { uid: 42, token: 'tok-1', expire_in: 3600 } });
  });
  const [provider] = createWeiboProviders(
    { accounts: [account] },
    {
      fetchImpl: fetchImpl2,
      WebSocketImpl: FakeWebSocket,
      logger: { error() {} },
      statusTimeoutMs: 50,
      loginTimeoutMs: 50,
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      pingIntervalMs: 20,
      pongTimeoutMs: 200,
      ...deps,
    },
  );
  return { provider, calls, fetchImpl: fetchImpl2 };
}

async function startInbound(provider) {
  const controller = new AbortController();
  const running = provider.inbound.start('weibo-main', () => {}, controller.signal);
  await waitFor(() => FakeWebSocket.instances.length === 1);
  return { controller, running, socket: FakeWebSocket.instances[0] };
}

test('weibo accounts：describe 只暴露脱敏 appId 和龙虾助手', () => {
  const { provider } = setup();
  const described = provider.accounts.describe('weibo-main');

  assert.equal(described.id, 'weibo-main');
  assert.match(described.detail, /AppID/);
  assert.match(described.detail, /@微博龙虾助手/);
  const text = JSON.stringify(described);
  assert.equal(text.includes(ACCOUNT.appSecret), false);
  assert.equal(text.includes(ACCOUNT.appId), false);
});

test('weibo accounts：configPath 指向 weibo.accounts', () => {
  const { provider } = setup();
  assert.deepEqual(provider.accounts.configPath('weibo-main'), ['weibo', 'accounts']);
});

test('weibo accounts：已连接 WebSocket 时 status 为 online', async () => {
  const { provider } = setup();
  const { controller, running, socket } = await startInbound(provider);
  await waitFor(() => socket.readyState === 1);

  const status = await provider.accounts.status('weibo-main');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /WebSocket/);

  controller.abort();
  await running;
});

test('weibo accounts：没有活动连接但 token 有效时为 online', async () => {
  const { provider, calls } = setup();
  const status = await provider.accounts.status('weibo-main');

  assert.equal(status.state, 'online');
  assert.match(status.detail, /token/);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    app_id: ACCOUNT.appId,
    app_secret: ACCOUNT.appSecret,
  });
});

test('weibo accounts：token 401 时 status 为 expired', async () => {
  const { provider } = setup({
    fetchImpl: async () => jsonResponse({ error: 'bad credentials' }, 401),
  });
  const status = await provider.accounts.status('weibo-main');
  assert.equal(status.state, 'expired');
});

test('weibo accounts：token 请求超时 status 为 unknown', async () => {
  const { provider } = setup({
    fetchImpl: () => new Promise(() => {}),
    deps: { statusTimeoutMs: 20 },
  });
  const status = await provider.accounts.status('weibo-main');
  assert.equal(status.state, 'unknown');
});

test('weibo accounts：logout 关闭连接并清空 token 缓存', async () => {
  const { provider, calls } = setup();
  const { controller, running, socket } = await startInbound(provider);
  await waitFor(() => socket.readyState === 1);

  await provider.accounts.logout('weibo-main');
  await waitFor(() => socket.closed === true);
  controller.abort();
  await running;

  const before = calls.length;
  const status = await provider.accounts.status('weibo-main');
  assert.equal(status.state, 'online');
  assert.equal(calls.length, before + 1);
});

test('weibo accounts：login.start 返回表单并说明凭证来源', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });

  assert.equal(flow.kind, 'form');
  assert.match(flow.title, /微博个人机器人/);
  assert.match(flow.instructions, /@微博龙虾助手/);
  assert.deepEqual(flow.fields.map((field) => field.name), ['appId', 'appSecret']);
  assert.equal(flow.fields[0].required, true);
  assert.equal(flow.fields[1].required, true);
  assert.equal(flow.fields[1].type, 'password');
});

test('weibo accounts：重新登录免手填，留空沿用已保存凭证', async () => {
  const { provider, calls } = setup();
  const flow = await provider.accounts.login.start({ accountId: 'weibo-main' });

  assert.equal(flow.fields[0].required, false);
  assert.equal(flow.fields[1].required, false);
  assert.equal(flow.fields[0].placeholder, ACCOUNT.appId);
  assert.match(flow.fields[1].placeholder, /已保存/);
  assert.match(flow.fields[0].help, /留空沿用/);
  assert.match(flow.fields[1].help, /留空沿用/);

  const result = await provider.accounts.login.submit(flow.flowId, { appId: '', appSecret: '' });
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.appId, ACCOUNT.appId);
  assert.equal(result.result.config.account.appSecret, ACCOUNT.appSecret);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    app_id: ACCOUNT.appId,
    app_secret: ACCOUNT.appSecret,
  });
});

test('weibo accounts：重新登录只改一个字段时另一个沿用已保存值', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: 'weibo-main' });
  const result = await provider.accounts.login.submit(flow.flowId, { appId: 'rotated-app' });

  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.appId, 'rotated-app');
  assert.equal(result.result.config.account.appSecret, ACCOUNT.appSecret);
});

test('weibo accounts：首次绑定仍要求 AppID/AppSecret', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });
  const result = await provider.accounts.login.submit(flow.flowId, { appId: '', appSecret: '' });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /请填写/);
});

test('weibo accounts：login.submit 验证成功后返回写回配置', async () => {
  const { provider, calls } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'new-app',
    appSecret: 'new-secret',
  });

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['weibo', 'accounts']);
  assert.equal(result.result.config.account.id, 'weibo-new-app');
  assert.equal(result.result.config.account.appId, 'new-app');
  assert.equal(result.result.config.account.appSecret, 'new-secret');
  assert.equal(result.result.config.account.tokenUrl, ACCOUNT.tokenUrl);
  assert.equal(result.result.config.account.wsUrl, ACCOUNT.wsUrl);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    app_id: 'new-app',
    app_secret: 'new-secret',
  });
});

test('weibo accounts：重新登录按 accountId upsert 并保留自定义端点', async () => {
  const account = {
    ...ACCOUNT,
    tokenUrl: 'https://proxy.example/token',
    wsUrl: 'wss://proxy.example/ws',
  };
  const { provider } = setup({ account });
  const flow = await provider.accounts.login.start({ accountId: 'weibo-main' });
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'rotated-app',
    appSecret: 'rotated-secret',
  });

  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'weibo-main');
  assert.equal(result.result.config.account.tokenUrl, account.tokenUrl);
  assert.equal(result.result.config.account.wsUrl, account.wsUrl);
});

test('weibo accounts：login.submit 验证失败返回 failed 且不写回', async () => {
  const { provider } = setup({
    fetchImpl: async () => jsonResponse({ error: 'bad credentials' }, 401),
  });
  const flow = await provider.accounts.login.start({ accountId: null });
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'bad-app',
    appSecret: 'bad-secret',
  });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /验证失败/);
  assert.equal(result.result, undefined);
});

test('weibo accounts：login.cancel 后流程失效', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });
  await provider.accounts.login.cancel(flow.flowId);

  const polled = await provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'expired');
});

test('weibo 补名：官方通道固定返回微博龙虾助手', async () => {
  const { provider } = setup();
  assert.equal(await provider.accounts.resolvePeerName('weibo-main', { kind: 'dm', nativeId: '1000000007' }), '微博龙虾助手');
  assert.equal(await provider.accounts.resolvePeerName('weibo-main', { kind: 'group', nativeId: 'x' }), null);
  assert.equal(await provider.accounts.resolvePeerName('nope', { kind: 'dm', nativeId: '1' }), null);
});
