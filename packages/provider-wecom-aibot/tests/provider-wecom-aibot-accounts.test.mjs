import test from 'node:test';
import assert from 'node:assert/strict';

import { createWecomAibotAccounts } from '../src/accounts.js';

const BOT_ID = 'aibuxnh73VqwIf1hmxDUEO0bofHanWCXUSy';
const SECRET = 'secret-value';

class FakeClient {
  constructor({ auth = true, delay = 0 } = {}) {
    this.auth = auth;
    this.delay = delay;
    this.authed = false;
    this.resolve = null;
  }

  isAuthenticated() {
    return this.authed;
  }

  connect({ onAuthenticated } = {}) {
    return new Promise((resolve) => {
      this.resolve = resolve;
      setTimeout(() => {
        if (this.auth) {
          this.authed = true;
          onAuthenticated?.();
          return;
        }
        resolve({
          opened: true,
          authenticated: false,
          authFailed: true,
          error: new Error('invalid bot_id or secret'),
        });
      }, this.delay);
    });
  }

  close() {
    this.authed = false;
    this.resolve?.({ opened: true, authenticated: true });
  }
}

function makeAccount(overrides = {}) {
  return {
    id: 'aibot-main',
    botId: BOT_ID,
    secret: SECRET,
    wsUrl: 'wss://openws.work.weixin.qq.com',
    ...overrides,
  };
}

function setup({ accounts = [makeAccount()], auth = true, delay = 0 } = {}) {
  const clients = new Map();
  const forgotten = [];
  const api = createWecomAibotAccounts({
    accounts,
    clientFor: (accountId) => clients.get(accountId) ?? { isAuthenticated: () => false },
    createClient: () => new FakeClient({ auth, delay }),
    forgetClient: (accountId) => {
      forgotten.push(accountId);
      clients.delete(accountId);
    },
    now: () => 1_700_000_000_000,
    probeTimeoutMs: 200,
  });
  return { api, clients, forgotten };
}

test('wecom_aibot accounts：describe 不泄露 Bot ID 与 Secret', () => {
  const { api } = setup();
  const described = api.describe('aibot-main');

  assert.equal(described.label, '企业微信智能机器人');
  assert.ok(described.detail.includes('aibuxn'));
  assert.ok(!described.detail.includes(BOT_ID));
  assert.ok(!described.detail.includes(SECRET));
});

test('wecom_aibot accounts：configPath 指向 wecomAibot.accounts', () => {
  const { api } = setup();
  assert.deepEqual(api.configPath(), ['wecomAibot', 'accounts']);
});

test('wecom_aibot accounts：首次绑定表单要求 Bot ID 与 Secret', () => {
  const { api } = setup();
  const flow = api.login.start({});

  assert.equal(flow.kind, 'form');
  assert.equal(flow.state, 'pending');
  const fields = new Map(flow.fields.map((field) => [field.name, field]));
  assert.deepEqual([...fields.keys()], ['botId', 'secret', 'wsUrl']);
  assert.equal(fields.get('botId').required, true);
  assert.equal(fields.get('secret').required, true);
  assert.equal(fields.get('wsUrl').required, false);
  assert.match(flow.instructions, /长连接/);
  assert.match(flow.instructions, /多人使用/);
  assert.match(flow.instructions, /个人授权/);
});

test('wecom_aibot accounts：重新登录时凭据字段可留空沿用', () => {
  const { api } = setup();
  const flow = api.login.start({ accountId: 'aibot-main' });
  const fields = new Map(flow.fields.map((field) => [field.name, field]));

  assert.equal(fields.get('botId').required, false);
  assert.equal(fields.get('secret').required, false);
  assert.match(fields.get('secret').placeholder, /留空/);
});

test('wecom_aibot accounts：缺少凭据时提交失败', async () => {
  const { api } = setup({ accounts: [] });
  const flow = api.login.start({});
  const result = await api.login.submit(flow.flowId, {});

  assert.equal(result.state, 'failed');
  assert.match(result.message, /Bot ID|Secret/);
});

test('wecom_aibot accounts：鉴权成功时返回可写入配置的账号', async () => {
  const { api } = setup({ auth: true, delay: 5 });
  const flow = api.login.start({});
  const result = await api.login.submit(flow.flowId, {
    botId: BOT_ID,
    secret: SECRET,
    wsUrl: 'wss://openws.work.weixin.qq.com',
  });

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['wecomAibot', 'accounts']);
  assert.equal(result.result.config.account.botId, BOT_ID);
  assert.equal(result.result.config.account.secret, SECRET);
  assert.equal(result.result.config.account.wsUrl, 'wss://openws.work.weixin.qq.com');
  assert.match(result.result.config.account.id, /^wecom-aibot-/);
});

test('wecom_aibot accounts：鉴权失败时表单给出明确提示', async () => {
  const { api } = setup({ auth: false, delay: 5 });
  const flow = api.login.start({});
  const result = await api.login.submit(flow.flowId, {
    botId: BOT_ID,
    secret: 'wrong-secret',
  });

  assert.equal(result.state, 'failed');
  assert.match(result.message, /Bot ID|Secret|鉴权/);
});

test('wecom_aibot accounts：状态按凭据与当前连接判断', async () => {
  const { api, clients } = setup();
  assert.equal((await api.status('aibot-main')).state, 'unknown');

  clients.set('aibot-main', { isAuthenticated: () => true });
  assert.equal((await api.status('aibot-main')).state, 'online');

  const expired = setup({ accounts: [makeAccount({ secret: '' })] });
  assert.equal((await expired.api.status('aibot-main')).state, 'expired');
});

test('wecom_aibot accounts：logout 清理本地客户端', async () => {
  const { api, forgotten } = setup();
  await api.logout('aibot-main');

  assert.deepEqual(forgotten, ['aibot-main']);
});
