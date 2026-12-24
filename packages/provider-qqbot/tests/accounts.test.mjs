import test from 'node:test';
import assert from 'node:assert/strict';

import { createQqbotProviders } from '../index.js';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const SANDBOX = 'https://sandbox.api.sgroup.qq.com';

function makeAccount(overrides = {}) {
  return {
    id: 'qqbot-main',
    appId: 'app-1',
    appSecret: 'secret-1',
    botSecret: 'bot-1',
    sandbox: true,
    transport: 'websocket',
    intents: 33554432,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function setup({ account = makeAccount(), fetchImpl } = {}) {
  const calls = [];
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (fetchImpl) return fetchImpl(url, options);
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url === `${SANDBOX}/users/@me`) {
      return jsonResponse({ id: 'bot-1', username: '可爱布布' });
    }
    return jsonResponse({ message: 'not found' }, 404);
  };
  const provider = createQqbotProviders(
    { accounts: [account] },
    { fetchImpl: fakeFetch },
  )[0];
  return { provider, calls };
}

test('accounts：describe 只返回可展示字段，不含 Secret', () => {
  const { provider } = setup();

  const described = provider.accounts.describe('qqbot-main');

  assert.equal(described.id, 'qqbot-main');
  assert.match(described.detail, /AppID app-1/);
  assert.match(described.detail, /沙箱/);
  assert.match(described.detail, /WebSocket/);
  assert.equal(JSON.stringify(described).includes('secret-1'), false);
  assert.equal(JSON.stringify(described).includes('bot-1'), false);
});

test('accounts：status 在线时返回 online 且不泄漏 Secret', async () => {
  const { provider } = setup();

  const status = await provider.accounts.status('qqbot-main');

  assert.equal(status.state, 'online');
  assert.match(status.detail, /可爱布布/);
  assert.equal(JSON.stringify(status).includes('secret-1'), false);
});

test('accounts：在线时提示只能被动回复（未开启 allowActive）', async () => {
  const { provider } = setup();

  const status = await provider.accounts.status('qqbot-main');

  assert.equal(status.state, 'online');
  assert.match(status.detail, /仅能被动回复/);
});

test('accounts：allowActive 开启后不再提示被动限制', async () => {
  const { provider } = setup({ account: makeAccount({ allowActive: true }) });

  const status = await provider.accounts.status('qqbot-main');

  assert.equal(status.state, 'online');
  assert.doesNotMatch(status.detail, /仅能被动回复/);
});

test('accounts：凭据 401 映射为 expired', async () => {
  const { provider } = setup({
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ code: 11244, message: 'invalid' }, 401);
      return jsonResponse({}, 401);
    },
  });

  const status = await provider.accounts.status('qqbot-main');

  assert.equal(status.state, 'expired');
  assert.match(status.detail, /无效|重置/);
});

test('accounts：未配置 AppID/AppSecret 映射为 offline', async () => {
  const { provider, calls } = setup({
    account: makeAccount({ appId: '', appSecret: '' }),
  });

  const status = await provider.accounts.status('qqbot-main');

  assert.equal(status.state, 'offline');
  assert.equal(calls.length, 0);
});

test('accounts：网络异常映射为 unknown', async () => {
  const { provider } = setup({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });

  const status = await provider.accounts.status('qqbot-main');

  assert.equal(status.state, 'unknown');
  assert.match(status.detail, /network down/);
});

test('accounts.resolvePeerName：DM 用官方用户信息接口返回昵称', async () => {
  const { provider, calls } = setup({
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url === `${SANDBOX}/v2/users/USER_OPENID_1/info`) {
        return jsonResponse({ user_openid: 'USER_OPENID_1', username: '小明' });
      }
      return jsonResponse({ message: 'not found' }, 404);
    },
  });

  const name = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'dm',
    nativeId: 'USER_OPENID_1',
  });

  assert.equal(name, '小明');
  assert.ok(calls.some((call) => call.url === `${SANDBOX}/v2/users/USER_OPENID_1/info`));
});

test('accounts.resolvePeerName：群聊用官方群信息接口返回群名', async () => {
  const { provider, calls } = setup({
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url === `${SANDBOX}/v2/groups/GROUP_OPENID_1/info`) {
        return jsonResponse({ group_openid: 'GROUP_OPENID_1', group_name: '测试群' });
      }
      return jsonResponse({ message: 'not found' }, 404);
    },
  });

  const name = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'group',
    nativeId: 'GROUP_OPENID_1',
  });

  assert.equal(name, '测试群');
  assert.ok(calls.some((call) => call.url === `${SANDBOX}/v2/groups/GROUP_OPENID_1/info`));
});

test('accounts.resolvePeerName：无权限/接口失败返回 null', async () => {
  const { provider } = setup({
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url.includes('/v2/users/')) return jsonResponse({ code: 40184001, message: '无好友关系' }, 403);
      if (url.includes('/v2/groups/')) return jsonResponse({ code: 11253, message: 'no permission' }, 403);
      return jsonResponse({ message: 'not found' }, 404);
    },
  });

  const dm = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'dm',
    nativeId: 'USER_OPENID_1',
  });
  const group = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'group',
    nativeId: 'GROUP_OPENID_1',
  });

  assert.equal(dm, null);
  assert.equal(group, null);
});

test('accounts.resolvePeerName：网络异常/空昵称/未知类型返回 null 且不抛', async () => {
  const { provider } = setup({
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url.includes('/v2/users/')) return jsonResponse({ username: '   ' });
      throw new Error('network down');
    },
  });

  const emptyName = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'dm',
    nativeId: 'USER_OPENID_1',
  });
  const networkError = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'group',
    nativeId: 'GROUP_OPENID_1',
  });
  const unknownKind = await provider.accounts.resolvePeerName('qqbot-main', {
    kind: 'channel',
    nativeId: 'X',
  });
  const missingId = await provider.accounts.resolvePeerName('qqbot-main', { kind: 'dm', nativeId: '' });

  assert.equal(emptyName, null);
  assert.equal(networkError, null);
  assert.equal(unknownKind, null);
  assert.equal(missingId, null);
});

test('accounts：configPath 返回 qqbot.accounts', () => {
  const { provider } = setup();

  assert.deepEqual(provider.accounts.configPath('qqbot-main'), ['qqbot', 'accounts']);
});

test('accounts：logout 清理客户端缓存，下次状态会重新取 token', async () => {
  const { provider, calls } = setup();
  await provider.accounts.status('qqbot-main');
  const before = calls.filter((call) => call.url === TOKEN_URL).length;

  await provider.accounts.logout('qqbot-main');
  await provider.accounts.status('qqbot-main');
  const after = calls.filter((call) => call.url === TOKEN_URL).length;

  assert.ok(after > before);
});

test('accounts.login：新账号返回 form 字段，密钥字段为 password', async () => {
  const { provider } = setup();

  const flow = await provider.accounts.login.start({ accountId: null });

  assert.equal(flow.kind, 'form');
  assert.equal(flow.state, 'pending');
  assert.deepEqual(flow.fields.map((field) => field.name), ['appId', 'appSecret', 'botSecret']);
  assert.equal(flow.fields.find((field) => field.name === 'appSecret').type, 'password');
  assert.equal(flow.fields.find((field) => field.name === 'botSecret').type, 'password');
  assert.equal(JSON.stringify(flow).includes('secret-1'), false);
});

test('accounts.login：提交成功后返回可写回的账号对象', async () => {
  const { provider } = setup();

  const flow = await provider.accounts.login.start({ accountId: null });
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'app-2',
    appSecret: 'secret-2',
    botSecret: '',
  });

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['qqbot', 'accounts']);
  const account = result.result.config.account;
  assert.equal(account.id, 'qqbot-app-2');
  assert.equal(account.appId, 'app-2');
  assert.equal(account.appSecret, 'secret-2');
  assert.equal(account.sandbox, true);
  assert.equal(account.transport, 'websocket');
  assert.equal(account.allowActive, false);
  assert.equal(account.intents, 33554432);
  assert.equal(account.port, 0);
  assert.equal(account.path, '/qqbot');
});

test('accounts.login：重新登录保持原账号 id 与现有默认字段', async () => {
  const { provider } = setup({
    account: makeAccount({
      sandbox: false,
      transport: 'webhook',
      allowActive: true,
      intents: 123,
      port: 8794,
      path: '/custom-qqbot',
      botSecret: 'existing-bot-secret',
    }),
  });

  const flow = await provider.accounts.login.start({ accountId: 'qqbot-main' });
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'app-9',
    appSecret: 'secret-9',
    botSecret: '',
  });

  assert.equal(result.state, 'success');
  const account = result.result.config.account;
  assert.equal(account.id, 'qqbot-main');
  assert.equal(account.appId, 'app-9');
  assert.equal(account.appSecret, 'secret-9');
  assert.equal(account.botSecret, 'existing-bot-secret');
  assert.equal(account.sandbox, false);
  assert.equal(account.transport, 'webhook');
  assert.equal(account.allowActive, true);
  assert.equal(account.intents, 123);
  assert.equal(account.port, 8794);
  assert.equal(account.path, '/custom-qqbot');
});

test('accounts.login：重新登录可留空 AppID 沿用原值', async () => {
  const { provider } = setup();

  const flow = await provider.accounts.login.start({ accountId: 'qqbot-main' });
  assert.equal(flow.fields.find((field) => field.name === 'appId').required, false);

  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: '',
    appSecret: 'secret-new',
    botSecret: '',
  });

  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.appId, 'app-1');
  assert.equal(result.result.config.account.appSecret, 'secret-new');
});

test('accounts.login：重新登录可留空密钥沿用已保存值', async () => {
  const { provider } = setup();

  const flow = await provider.accounts.login.start({ accountId: 'qqbot-main' });
  const appSecretField = flow.fields.find((field) => field.name === 'appSecret');
  assert.equal(appSecretField.required, false);
  assert.match(appSecretField.help, /留空沿用/);

  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: '',
    appSecret: '',
    botSecret: '',
  });

  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.appId, 'app-1');
  assert.equal(result.result.config.account.appSecret, 'secret-1');
});

test('accounts.login：凭据无效时返回 failed 且不产生配置', async () => {
  const { provider } = setup({
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) return jsonResponse({ code: 11244, message: 'invalid' }, 401);
      return jsonResponse({}, 401);
    },
  });

  const flow = await provider.accounts.login.start({ accountId: null });
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'bad-app',
    appSecret: 'bad-secret',
    botSecret: '',
  });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /无效/);
  assert.equal(result.result, undefined);
});

test('accounts.login：取消后提交返回 failed', async () => {
  const { provider } = setup();

  const flow = await provider.accounts.login.start({ accountId: null });
  provider.accounts.login.cancel(flow.flowId);
  const result = await provider.accounts.login.submit(flow.flowId, {
    appId: 'app-2',
    appSecret: 'secret-2',
  });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /不存在|过期/);
});
