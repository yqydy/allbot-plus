import test from 'node:test';
import assert from 'node:assert/strict';

import { createDingtalkProviders } from '../index.js';

function account(overrides = {}) {
  return {
    id: 'ding-main',
    clientId: 'ding-client',
    clientSecret: 'ding-secret',
    robotCode: 'ding-robot',
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function providerWith(fetchImpl, options = {}) {
  return createDingtalkProviders(
    { accounts: [account(options.account)] },
    { fetchImpl, probeTimeoutMs: options.probeTimeoutMs ?? 50 },
  )[0];
}

function tokenOk(calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes('/v1.0/oauth2/accessToken')) {
      return jsonResponse({ accessToken: 'token-1', expireIn: 7200 });
    }
    return jsonResponse({ errcode: 0 });
  };
}

function tokenFail(code = 'invalidClientIdOrSecret', status = 401) {
  return async (url) => (url.includes('/v1.0/oauth2/accessToken')
    ? jsonResponse({ code }, status)
    : jsonResponse({ errcode: 0 }));
}

test('dingtalk 账号：describe 不返回 clientSecret', () => {
  const provider = providerWith(tokenOk());
  const described = provider.accounts.describe('ding-main');

  assert.equal(described.id, 'ding-main');
  assert.equal(described.label, 'ding-main');
  assert.match(described.detail, /RobotCode/);
  assert.equal(JSON.stringify(described).includes('ding-secret'), false);
});

test('dingtalk 账号：configPath 指向 dingtalk.accounts', () => {
  const provider = providerWith(tokenOk());
  assert.deepEqual(provider.accounts.configPath('ding-main'), ['dingtalk', 'accounts']);
});

test('dingtalk 账号：access_token 成功判定 online', async () => {
  const calls = [];
  const provider = providerWith(tokenOk(calls));

  const status = await provider.accounts.status('ding-main');

  assert.equal(status.state, 'online');
  assert.ok(calls.some((call) => call.url.includes('/v1.0/oauth2/accessToken')));
  assert.deepEqual(JSON.parse(calls.find((call) => call.url.includes('/v1.0/oauth2/accessToken')).init.body), {
    appKey: 'ding-client',
    appSecret: 'ding-secret',
  });
});

test('dingtalk 账号：缺少 robotCode 时提示只能被动回复', async () => {
  const provider = providerWith(tokenOk(), { account: { robotCode: '' } });
  const status = await provider.accounts.status('ding-main');

  assert.equal(status.state, 'online');
  assert.match(status.detail, /缺少 robotCode/);
});

test('dingtalk 账号：凭据失效判定 expired', async () => {
  const provider = providerWith(tokenFail());
  const status = await provider.accounts.status('ding-main');

  assert.equal(status.state, 'expired');
  assert.match(status.detail, /invalidClientIdOrSecret/);
});

test('dingtalk 账号：探测超时判定 unknown', async () => {
  const provider = providerWith(() => new Promise(() => {}), { probeTimeoutMs: 20 });
  const status = await provider.accounts.status('ding-main');

  assert.equal(status.state, 'unknown');
  assert.match(status.detail, /超时/);
});

test('dingtalk 账号：平台 5xx 判定 unknown', async () => {
  const provider = providerWith(tokenFail('InternalError', 500));
  const status = await provider.accounts.status('ding-main');

  assert.equal(status.state, 'unknown');
});

test('dingtalk 账号：登录表单字段与类型', () => {
  const provider = providerWith(tokenOk());
  const flow = provider.accounts.login.start({ accountId: null });

  assert.equal(flow.kind, 'form');
  assert.equal(flow.state, 'pending');
  const byName = Object.fromEntries(flow.fields.map((field) => [field.name, field]));
  assert.equal(byName.clientId.type, 'text');
  assert.equal(byName.clientSecret.type, 'password');
  assert.equal(byName.clientSecret.required, true);
  assert.equal(byName.robotCode.required, false);
});

test('dingtalk 账号：登录成功返回写回配置的账号', async () => {
  const calls = [];
  const provider = providerWith(tokenOk(calls));
  const flow = provider.accounts.login.start({ accountId: null });

  const result = await provider.accounts.login.submit(flow.flowId, {
    clientId: 'client-abcdefgh',
    clientSecret: 'secret-new',
    robotCode: 'robot-new',
  });

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['dingtalk', 'accounts']);
  const saved = result.result.config.account;
  assert.equal(saved.id, 'dingtalk-abcdefgh');
  assert.equal(saved.clientId, 'client-abcdefgh');
  assert.equal(saved.clientSecret, 'secret-new');
  assert.equal(saved.robotCode, 'robot-new');
  assert.equal(saved.apiBase, '');
  assert.equal(JSON.stringify(result).includes('clientSecret'), true);

  const probe = calls.find((call) => call.url.includes('/v1.0/oauth2/accessToken'));
  assert.deepEqual(JSON.parse(probe.init.body), {
    appKey: 'client-abcdefgh',
    appSecret: 'secret-new',
  });
});

test('dingtalk 账号：重新登录按原 id upsert 并保留现有字段', async () => {
  const provider = providerWith(tokenOk(), {
    account: { label: '主账号', apiBase: 'https://api.example.test' },
  });
  const flow = provider.accounts.login.start({ accountId: 'ding-main' });

  const result = await provider.accounts.login.submit(flow.flowId, {
    clientId: 'client-new',
    clientSecret: 'secret-new',
    robotCode: '',
  });

  assert.equal(result.state, 'success');
  const saved = result.result.config.account;
  assert.equal(saved.id, 'ding-main');
  assert.equal(saved.label, '主账号');
  assert.equal(saved.apiBase, 'https://api.example.test');
  assert.equal(saved.clientId, 'client-new');
  assert.equal(saved.robotCode, 'ding-robot');
});

test('dingtalk 账号：重新登录留空沿用已保存的 Client ID / Secret', async () => {
  const calls = [];
  const provider = providerWith(tokenOk(calls), {
    account: { label: '主账号', apiBase: 'https://api.example.test' },
  });
  const flow = provider.accounts.login.start({ accountId: 'ding-main' });

  const result = await provider.accounts.login.submit(flow.flowId, {
    clientId: '',
    clientSecret: '',
    robotCode: '',
  });

  assert.equal(result.state, 'success');
  const saved = result.result.config.account;
  assert.equal(saved.id, 'ding-main');
  assert.equal(saved.clientId, 'ding-client');
  assert.equal(saved.clientSecret, 'ding-secret');
  assert.equal(saved.robotCode, 'ding-robot');
  assert.equal(saved.apiBase, 'https://api.example.test');
  assert.equal(saved.label, '主账号');

  const probe = calls.find((call) => call.url.includes('/v1.0/oauth2/accessToken'));
  assert.deepEqual(JSON.parse(probe.init.body), {
    appKey: 'ding-client',
    appSecret: 'ding-secret',
  });
});

test('dingtalk 账号：重新登录只换 Secret 时沿用已保存 Client ID', async () => {
  const provider = providerWith(tokenOk());
  const flow = provider.accounts.login.start({ accountId: 'ding-main' });

  const result = await provider.accounts.login.submit(flow.flowId, {
    clientId: '',
    clientSecret: 'secret-rotated',
    robotCode: '',
  });

  assert.equal(result.state, 'success');
  const saved = result.result.config.account;
  assert.equal(saved.id, 'ding-main');
  assert.equal(saved.clientId, 'ding-client');
  assert.equal(saved.clientSecret, 'secret-rotated');
  assert.equal(saved.robotCode, 'ding-robot');
});

test('dingtalk 账号：已有账号的表单字段不再必填，并给出沿用提示', () => {
  const provider = providerWith(tokenOk());
  const flow = provider.accounts.login.start({ accountId: 'ding-main' });
  const byName = Object.fromEntries(flow.fields.map((field) => [field.name, field]));

  assert.equal(byName.clientId.required, false);
  assert.equal(byName.clientId.placeholder, 'ding-client');
  assert.equal(byName.clientSecret.required, false);
  assert.equal(byName.clientSecret.placeholder, '已保存，留空沿用');
  assert.match(byName.clientSecret.help, /留空沿用/);
});

test('dingtalk 账号：首次绑定的两个凭据字段仍必填', () => {
  const provider = providerWith(tokenOk());
  const flow = provider.accounts.login.start({ accountId: null });
  const byName = Object.fromEntries(flow.fields.map((field) => [field.name, field]));

  assert.equal(byName.clientId.required, true);
  assert.equal(byName.clientSecret.required, true);
});

test('dingtalk 账号：凭据无效时登录失败且不返回配置', async () => {
  const provider = providerWith(tokenFail());
  const flow = provider.accounts.login.start({ accountId: null });

  const result = await provider.accounts.login.submit(flow.flowId, {
    clientId: 'bad',
    clientSecret: 'bad',
  });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /Client ID 或 Client Secret 无效/);
  assert.equal(result.result, undefined);
});

test('dingtalk 账号：缺少必填字段时登录失败', async () => {
  const provider = providerWith(tokenOk());
  const flow = provider.accounts.login.start({ accountId: null });

  const result = await provider.accounts.login.submit(flow.flowId, {
    clientId: 'only-id',
    clientSecret: '',
  });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /首次绑定必须填写/);
});

test('dingtalk 账号：取消后轮询显示 expired', async () => {
  const provider = providerWith(tokenOk());
  const flow = provider.accounts.login.start({ accountId: null });

  provider.accounts.login.cancel(flow.flowId);
  const polled = provider.accounts.login.poll(flow.flowId);

  assert.equal(polled.state, 'expired');
});

test('dingtalk 账号：logout 清理本地状态且不抛错', async () => {
  const provider = providerWith(tokenOk());
  await provider.accounts.logout('ding-main');
  await provider.accounts.logout('not-exist');
});
