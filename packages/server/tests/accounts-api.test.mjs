// 渠道账号接入：列表、扫码轮询、表单提交、写回配置与解绑。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAccountManager } from '../index.js';
import { fakeProvider, signIn, startApp } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function csrf(client) {
  return { 'x-csrf-token': client.csrf() };
}

function loginProvider({ kind = 'qr', status = async () => ({ state: 'online', detail: 'Cookie 有效' }) } = {}) {
  const flows = new Map();
  let counter = 0;

  function success(flowId, values = {}) {
    const flow = flows.get(flowId);
    return {
      state: 'success',
      result: {
        config: {
          path: ['weibo', 'web', 'accounts'],
          account: {
            id: flow.accountId ?? 'weibo-friends',
            cookie: values.cookie ?? 'NEW-COOKIE',
            uid: '42',
          },
        },
      },
    };
  }

  const provider = fakeProvider({ id: 'weibo_web', accounts: ['weibo-friends'] });
  provider.label = '微博好友私信';
  provider.risk = 'high';
  provider.accounts = {
    listAccountIds: () => ['weibo-friends'],
    resolveAccount: (id) => ({ id }),
    describe: (id) => ({ id, label: '好友私信', detail: 'uid 42' }),
    status,
    configPath: () => ['weibo', 'web', 'accounts'],
    logout: async () => {},
    login: {
      async start({ accountId = null } = {}) {
        const flowId = `flow-${++counter}`;
        flows.set(flowId, { accountId, polls: 0 });
        if (kind === 'form') {
          return {
            flowId,
            kind: 'form',
            title: '填写 Cookie',
            fields: [{ name: 'cookie', label: 'Cookie', type: 'password', required: true }],
          };
        }
        return {
          flowId,
          kind: 'qr',
          title: '扫码登录',
          qr: { image: 'data:image/png;base64,AAAA' },
          pollMs: 1000,
        };
      },
      async poll(flowId) {
        const flow = flows.get(flowId);
        flow.polls += 1;
        if (flow.polls < 2) return { state: 'scanned', message: '已扫码，等待确认' };
        return success(flowId);
      },
      async submit(flowId, values) {
        return success(flowId, values);
      },
      async cancel() {},
    },
  };
  return provider;
}

async function setup(t, provider = loginProvider(), { hub = null } = {}) {
  const dir = mkdtempSync(join(ROOT, 'temp', 'accounts-test-'));
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, `${JSON.stringify({
    weibo: { web: { accounts: [{ id: 'weibo-friends', cookie: 'OLD-COOKIE' }] } },
  }, null, 2)}\n`);

  const reloads = [];
  const accounts = createAccountManager({
    configPath,
    getProviders: () => [provider],
    reload: async (config) => reloads.push(config),
    backupDir: join(dir, 'backup'),
    ...(hub ? { hub } : {}),
  });
  const ctx = await startApp({ providers: [provider], accounts });
  t.after(async () => {
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  await signIn(ctx);
  return { ctx, dir, configPath, reloads };
}

function readAccount(configPath) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  return config.weibo.web.accounts.find((item) => item.id === 'weibo-friends');
}

test('状态探测并发时合并为一次 provider 调用', async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'accounts-status-'));
  let probes = 0;
  const provider = loginProvider({
    status: async () => {
      probes += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { state: 'online', detail: 'Cookie 有效' };
    },
  });
  const manager = createAccountManager({
    configPath: join(dir, 'config.json'),
    getProviders: () => [provider],
    reload: async () => {},
    logger: { error() {} },
  });
  try {
    const [first, second, third] = await Promise.all([
      manager.list({ refresh: true }),
      manager.list({ refresh: true }),
      manager.status('weibo_web', 'weibo-friends', { refresh: true }),
    ]);
    assert.equal(probes, 1);
    assert.equal(first[0].accounts[0].status.state, 'online');
    assert.equal(second[0].accounts[0].status.state, 'online');
    assert.equal(third.status.state, 'online');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('凭据有效但渠道监听未启动时，状态显示为离线并说明原因', async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'accounts-listener-'));
  const provider = loginProvider();
  // loginProvider 的 fakeProvider 没有 inbound.start；这里补一个，模拟真实渠道。
  provider.inbound = { start: async () => {} };
  const manager = createAccountManager({
    configPath: join(dir, 'config.json'),
    getProviders: () => [provider],
    reload: async () => {},
    logger: { error() {} },
    hub: { isChannelRunning: () => false },
  });
  try {
    const [channel] = await manager.list({ refresh: true });
    assert.equal(channel.accounts[0].status.state, 'offline');
    assert.match(channel.accounts[0].status.detail, /监听未启动/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('updateAccount：provider 学到的字段写回配置且不触发热加载', async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'accounts-update-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    dingtalk: {
      accounts: [{ id: 'ding-main', clientId: 'client', clientSecret: 'secret', robotCode: '' }],
    },
  }));
  const account = { id: 'ding-main', clientId: 'client', clientSecret: 'secret', robotCode: '' };
  const provider = fakeProvider({ id: 'dingtalk', accounts: ['ding-main'] });
  provider.accounts = {
    listAccountIds: () => ['ding-main'],
    resolveAccount: () => account,
    configPath: () => ['dingtalk', 'accounts'],
  };
  let reloads = 0;
  const manager = createAccountManager({
    configPath,
    backupDir: dir,
    getProviders: () => [provider],
    reload: async () => { reloads += 1; },
    logger: { error() {} },
  });
  try {
    const result = await manager.updateAccount({
      channelId: 'dingtalk',
      accountId: 'ding-main',
      patch: { robotCode: 'learned-robot' },
    });
    assert.equal(result.ok, true);
    const saved = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(saved.dingtalk.accounts[0].robotCode, 'learned-robot');
    assert.equal(saved.dingtalk.accounts[0].clientSecret, 'secret');
    assert.equal(account.robotCode, 'learned-robot');
    assert.equal(reloads, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('两个渠道同时完成登录时配置写回不互相覆盖', async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'accounts-write-'));
  const configPath = join(dir, 'config.json');
  function channelProvider(id, path, accountId) {
    const provider = fakeProvider({ id, accounts: [accountId] });
    provider.accounts = {
      listAccountIds: () => [accountId],
      resolveAccount: (value) => ({ id: value }),
      describe: (value) => ({ id: value, label: value }),
      configPath: () => path,
      logout: async () => {},
      login: {
        async start() { return { flowId: `flow-${id}`, kind: 'external' }; },
        async poll() {
          return {
            state: 'success',
            result: { config: { path, account: { id: accountId, secret: `${id}-secret` } } },
          };
        },
        async submit() {},
        async cancel() {},
      },
    };
    return provider;
  }
  const first = channelProvider('weibo_web', ['weibo', 'web', 'accounts'], 'acct-a');
  const second = channelProvider('bilibili', ['bilibili', 'accounts'], 'acct-b');
  const manager = createAccountManager({
    configPath,
    getProviders: () => [first, second],
    reload: async () => {},
    logger: { error() {} },
  });
  try {
    const flowA = await manager.startLogin('weibo_web');
    const flowB = await manager.startLogin('bilibili');
    assert.equal(flowA.ok, true);
    assert.equal(flowB.ok, true);
    const [doneA, doneB] = await Promise.all([
      manager.pollLogin('weibo_web', flowA.flow.flowId),
      manager.pollLogin('bilibili', flowB.flow.flowId),
    ]);
    assert.equal(doneA.flow.state, 'success');
    assert.equal(doneB.flow.state, 'success');

    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(config.weibo.web.accounts[0].id, 'acct-a');
    assert.equal(config.bilibili.accounts[0].id, 'acct-b');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('账号接入接口需要登录', async (t) => {
  const ctx = await startApp({
    accounts: createAccountManager({ getProviders: () => [] }),
  });
  t.after(() => ctx.cleanup());

  const response = await ctx.client.request('GET', '/api/accounts');
  assert.equal(response.status, 401);
});

test('账号列表返回状态与接入能力', async (t) => {
  const { ctx } = await setup(t);

  const response = await ctx.client.request('GET', '/api/accounts');
  assert.equal(response.status, 200, response.text);
  const [channel] = response.json.channels;
  assert.equal(channel.id, 'weibo_web');
  assert.equal(channel.canAdd, true);
  assert.equal(channel.canLogout, true);
  assert.equal(channel.accounts[0].id, 'weibo-friends');
  assert.equal(channel.accounts[0].label, '好友私信');
  assert.equal(channel.accounts[0].status.state, 'online');
});

test('账号列表包含零账号渠道，便于新用户绑定第一个账号', async (t) => {
  const provider = loginProvider();
  provider.accounts.listAccountIds = () => [];
  const { ctx } = await setup(t, provider);

  const response = await ctx.client.request('GET', '/api/accounts');
  assert.equal(response.status, 200, response.text);
  const [channel] = response.json.channels;
  assert.equal(channel.id, 'weibo_web');
  assert.deepEqual(channel.accounts, []);
  assert.equal(channel.canAdd, true);
});

test('扫码登录：轮询成功后写回配置并触发热加载', async (t) => {
  const { ctx, configPath, reloads } = await setup(t);

  const started = await ctx.client.request('POST', '/api/accounts/weibo_web/login', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(started.status, 201, started.text);
  assert.equal(started.json.flow.kind, 'qr');
  assert.match(started.json.flow.qr.image, /^data:image\/png/);

  const first = await ctx.client.request('GET', `/api/accounts/weibo_web/login/${started.json.flow.flowId}`);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.flow.state, 'scanned');
  assert.equal(first.json.flow.message, '已扫码，等待确认');

  const second = await ctx.client.request('GET', `/api/accounts/weibo_web/login/${started.json.flow.flowId}`);
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.flow.state, 'success');
  assert.equal(second.json.flow.accountId, 'weibo-friends');

  assert.equal(readAccount(configPath).cookie, 'NEW-COOKIE');
  assert.equal(reloads.length, 1);
  assert.equal(reloads[0].weibo.web.accounts[0].cookie, 'NEW-COOKIE');
});

test('表单登录：提交后写回配置', async (t) => {
  const { ctx, configPath } = await setup(t, loginProvider({ kind: 'form' }));

  const started = await ctx.client.request('POST', '/api/accounts/weibo_web/login', {
    body: { accountId: 'weibo-friends' },
    headers: csrf(ctx.client),
  });
  assert.equal(started.status, 201, started.text);
  assert.equal(started.json.flow.kind, 'form');
  assert.equal(started.json.flow.fields[0].name, 'cookie');

  const submitted = await ctx.client.request(
    'POST',
    `/api/accounts/weibo_web/login/${started.json.flow.flowId}/submit`,
    { body: { values: { cookie: 'FORM-COOKIE' } }, headers: csrf(ctx.client) },
  );
  assert.equal(submitted.status, 200, submitted.text);
  assert.equal(submitted.json.flow.state, 'success');
  assert.equal(readAccount(configPath).cookie, 'FORM-COOKIE');
});

test('解绑删除配置条目并触发热加载', async (t) => {
  const { ctx, configPath, reloads } = await setup(t);

  const response = await ctx.client.request('POST', '/api/accounts/weibo_web/weibo-friends/logout', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(response.status, 200, response.text);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(config.weibo.web.accounts, []);
  assert.equal(reloads.length, 1);
});

test('解绑立刻停止该账号的运行服务，再清理登录态与配置', async (t) => {
  const events = [];
  const provider = loginProvider();
  const originalLogout = provider.accounts.logout;
  provider.accounts.logout = async (accountId) => {
    events.push(`provider-logout:${accountId}`);
    await originalLogout(accountId);
  };
  let releaseStop;
  const stopPromise = new Promise((resolve) => {
    releaseStop = resolve;
  });
  const hub = {
    stopChannel(channelId, accountId) {
      events.push(`stop:${channelId}:${accountId}`);
      return {
        ok: true,
        stopped: true,
        promise: stopPromise.then(() => {
          events.push('stop-settled');
        }),
      };
    },
  };
  const { ctx, configPath, reloads } = await setup(t, provider, { hub });

  const pending = ctx.client.request('POST', '/api/accounts/weibo_web/weibo-friends/logout', {
    body: {},
    headers: csrf(ctx.client),
  });
  for (let i = 0; i < 100 && !events.some((item) => item.startsWith('stop:')); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(events, ['stop:weibo_web:weibo-friends']);
  releaseStop();

  const response = await pending;
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(events, [
    'stop:weibo_web:weibo-friends',
    'stop-settled',
    'provider-logout:weibo-friends',
  ]);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(config.weibo.web.accounts, []);
  assert.equal(reloads.length, 1);
});

test('重复解绑同一账号幂等成功，不返回 ACCOUNT_NOT_FOUND', async (t) => {
  const { ctx, configPath, reloads } = await setup(t);
  const first = await ctx.client.request('POST', '/api/accounts/weibo_web/weibo-friends/logout', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(first.status, 200, first.text);
  assert.equal(reloads.length, 1);

  const second = await ctx.client.request('POST', '/api/accounts/weibo_web/weibo-friends/logout', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.ok, true);
  assert.equal(second.json.alreadyUnbound, true);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(config.weibo.web.accounts, []);
});

test('状态检测刷新单账号状态', async (t) => {
  let state = 'offline';
  const provider = loginProvider({ status: async () => ({ state }) });
  const { ctx } = await setup(t, provider);

  const before = await ctx.client.request('GET', '/api/accounts');
  assert.equal(before.json.channels[0].accounts[0].status.state, 'offline');

  state = 'online';
  const response = await ctx.client.request('POST', '/api/accounts/weibo_web/weibo-friends/status', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.status.state, 'online');
});

test('启动协议端调用 provider.launch 并在之后刷新状态', async (t) => {
  let launched = null;
  let state = 'offline';
  const provider = loginProvider();
  provider.accounts.status = async () => ({ state });
  provider.accounts.launch = async (accountId) => {
    launched = accountId;
    state = 'online';
    return { ok: true, pid: 1234, message: '已启动协议端' };
  };
  const { ctx } = await setup(t, provider);

  const listed = await ctx.client.request('GET', '/api/accounts');
  assert.equal(listed.json.channels[0].canLaunch, true);

  const response = await ctx.client.request('POST', '/api/accounts/weibo_web/weibo-friends/launch', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(response.status, 200, response.text);
  assert.equal(response.json.launch.pid, 1234);
  assert.equal(response.json.launch.message, '已启动协议端');
  assert.equal(launched, 'weibo-friends');

  const after = await ctx.client.request('GET', '/api/accounts');
  assert.equal(after.json.channels[0].accounts[0].status.state, 'online');
});

test('未登录渠道的登录流程返回 404', async (t) => {
  const { ctx } = await setup(t);
  const response = await ctx.client.request('POST', '/api/accounts/nope/login', {
    body: {},
    headers: csrf(ctx.client),
  });
  assert.equal(response.status, 404);
  assert.equal(response.json.code, 'PROVIDER_NOT_FOUND');
});
