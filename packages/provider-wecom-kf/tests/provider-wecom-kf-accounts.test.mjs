// 微信客服页面内账号绑定/重新登录 + 在线状态测试。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWecomKfProviders } from '../index.js';

const ACCOUNT = {
  id: 'kf-main',
  corpId: 'ww-test-corp',
  corpSecret: 'corp-secret',
  token: 'callback-token',
  encodingAesKey: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
  openKfId: 'wk-test',
  port: 8790,
  path: '/wecom-kf',
};

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function setup(fetchImpl, accounts = [ACCOUNT]) {
  return createWecomKfProviders({ accounts }, { fetchImpl })[0];
}

function tokenFetch(body, { onCall } = {}) {
  let calls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      calls += 1;
      onCall?.(calls);
      return jsonResponse(body);
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      return jsonResponse({ errcode: 0, msgid: 'sent-1' });
    }
    return jsonResponse({ errcode: 0 });
  };
  return { fetchImpl, calls: () => calls };
}

test('wecom_kf accounts：gettoken 成功映射 online', async () => {
  const { fetchImpl } = tokenFetch({ errcode: 0, access_token: 'token-1', expires_in: 7200 });
  const provider = setup(fetchImpl);

  const status = await provider.accounts.status('kf-main');

  assert.equal(status.state, 'online');
  assert.match(status.detail, /access_token/);
});

test('wecom_kf accounts：42001 / 40001 映射 expired', async () => {
  for (const errcode of [42001, 40001]) {
    const { fetchImpl } = tokenFetch({ errcode, errmsg: `errcode ${errcode}` });
    const provider = setup(fetchImpl);
    const status = await provider.accounts.status('kf-main');
    assert.equal(status.state, 'expired');
  }
});

test('wecom_kf accounts：网络异常映射 unknown', async () => {
  const provider = setup(async () => {
    throw new Error('network down');
  });

  const status = await provider.accounts.status('kf-main');

  assert.equal(status.state, 'unknown');
  assert.match(status.detail, /network down/);
});

test('wecom_kf accounts：describe 只暴露 corpId 与 openKfId，不泄露密钥', () => {
  const provider = setup(async () => jsonResponse({ errcode: 0, access_token: 't' }));
  const described = provider.accounts.describe('kf-main');
  const text = JSON.stringify(described);

  assert.equal(described.id, 'kf-main');
  assert.match(described.detail, /ww-test-corp/);
  assert.match(described.detail, /wk-test/);
  assert.equal(text.includes('corp-secret'), false);
  assert.equal(text.includes('callback-token'), false);
  assert.equal(text.includes('abcdefghijklmnopqrstuvwxyz'), false);
});

test('wecom_kf accounts：configPath 指向 wecomKf.accounts', () => {
  const provider = setup(async () => jsonResponse({ errcode: 0 }));
  assert.deepEqual(provider.accounts.configPath('kf-main'), ['wecomKf', 'accounts']);
});

test('wecom_kf accounts：logout 清理 token 缓存', async () => {
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      tokenCalls += 1;
      return jsonResponse({ errcode: 0, access_token: `token-${tokenCalls}`, expires_in: 7200 });
    }
    return jsonResponse({ errcode: 0, msgid: 'sent' });
  };
  const provider = setup(fetchImpl);

  await provider.outbound.sendText('kf-main', { id: 'customer-1' }, { text: 'a' });
  await provider.outbound.sendText('kf-main', { id: 'customer-1' }, { text: 'b' });
  assert.equal(tokenCalls, 1);

  provider.accounts.logout('kf-main');
  await provider.outbound.sendText('kf-main', { id: 'customer-1' }, { text: 'c' });
  assert.equal(tokenCalls, 2);
});

test('wecom_kf accounts：form 登录返回字段且不含密钥值', () => {
  const provider = setup(async () => jsonResponse({ errcode: 0 }));
  const flow = provider.accounts.login.start({ accountId: null });

  assert.equal(flow.kind, 'form');
  assert.equal(flow.state, 'pending');
  assert.ok(Array.isArray(flow.fields));
  const names = flow.fields.map((field) => field.name);
  assert.deepEqual(names, ['corpId', 'corpSecret', 'openKfId', 'token', 'encodingAesKey', 'port', 'path']);
  assert.equal(flow.fields.find((field) => field.name === 'corpSecret').type, 'password');
  assert.equal(JSON.stringify(flow).includes('corp-secret'), false);
});

test('wecom_kf accounts：表单提交成功后返回完整账号写回结果', async () => {
  const { fetchImpl } = tokenFetch({ errcode: 0, access_token: 'new-token', expires_in: 7200 });
  const provider = setup(fetchImpl);
  const flow = provider.accounts.login.start({ accountId: null });

  const result = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-new',
    corpSecret: 'new-secret',
    openKfId: 'wk-new',
    token: 'new-callback-token',
    encodingAesKey: 'a'.repeat(43),
    port: '8791',
    path: 'kf-new',
  });

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['wecomKf', 'accounts']);
  assert.deepEqual(result.result.config.account, {
    id: 'wecom-kf-wk-new',
    corpId: 'ww-new',
    corpSecret: 'new-secret',
    openKfId: 'wk-new',
    token: 'new-callback-token',
    encodingAesKey: 'a'.repeat(43),
    port: 8791,
    path: '/kf-new',
  });
});

test('wecom_kf accounts：重新登录已有账号按原 id upsert 并保留端口/路径', async () => {
  const { fetchImpl } = tokenFetch({ errcode: 0, access_token: 'new-token', expires_in: 7200 });
  const provider = setup(fetchImpl);
  const flow = provider.accounts.login.start({ accountId: 'kf-main' });

  const result = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-test-corp',
    corpSecret: 'rotated-secret',
    openKfId: 'wk-test',
    token: 'rotated-token',
    encodingAesKey: 'b'.repeat(43),
  });

  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'kf-main');
  assert.equal(result.result.config.account.port, 8790);
  assert.equal(result.result.config.account.path, '/wecom-kf');
});

test('wecom_kf accounts：Secret 验证失败不返回写回结果', async () => {
  const { fetchImpl } = tokenFetch({ errcode: 40001, errmsg: 'invalid credential' });
  const provider = setup(fetchImpl);
  const flow = provider.accounts.login.start({ accountId: null });

  const result = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-new',
    corpSecret: 'bad-secret',
    openKfId: 'wk-new',
    token: 't',
    encodingAesKey: 'a'.repeat(43),
  });

  assert.equal(result.state, 'failed');
  assert.equal(result.result, undefined);
  assert.match(result.message, /invalid credential/);
});

test('wecom_kf accounts：缺字段失败，取消后流程过期', async () => {
  const provider = setup(async () => jsonResponse({ errcode: 0 }));
  const flow = provider.accounts.login.start({ accountId: null });

  const missing = await provider.accounts.login.submit(flow.flowId, { corpId: 'ww-only' });
  assert.equal(missing.state, 'failed');
  assert.match(missing.message, /缺少字段/);

  provider.accounts.login.cancel(flow.flowId);
  const polled = provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'expired');
});

test('wecom_kf accounts：resolvePeerName 对 dm 返回昵称并缓存', async () => {
  let batchCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/customer/batchget')) {
      batchCalls += 1;
      return jsonResponse({
        errcode: 0,
        customer_list: [{ external_userid: 'customer-1', nickname: '小明' }],
      });
    }
    return jsonResponse({ errcode: 0 });
  };
  const provider = setup(fetchImpl);

  assert.equal(
    await provider.accounts.resolvePeerName('kf-main', { kind: 'dm', nativeId: 'customer-1' }),
    '小明',
  );
  assert.equal(
    await provider.accounts.resolvePeerName('kf-main', { kind: 'dm', nativeId: 'customer-1' }),
    '小明',
  );
  assert.equal(batchCalls, 1);
});

test('wecom_kf accounts：resolvePeerName 空结果返回 null', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/customer/batchget')) {
      return jsonResponse({ errcode: 0, customer_list: [] });
    }
    return jsonResponse({ errcode: 0 });
  };
  const provider = setup(fetchImpl);

  assert.equal(
    await provider.accounts.resolvePeerName('kf-main', { kind: 'dm', nativeId: 'customer-1' }),
    null,
  );
});

test('wecom_kf accounts：resolvePeerName 接口失败返回 null 且不抛', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/customer/batchget')) {
      return jsonResponse({ errcode: 40001, errmsg: 'invalid credential' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const provider = setup(fetchImpl);

  assert.equal(
    await provider.accounts.resolvePeerName('kf-main', { kind: 'dm', nativeId: 'customer-1' }),
    null,
  );
});

test('wecom_kf accounts：resolvePeerName 非 dm 直接 null 且不请求平台', async () => {
  let called = false;
  const provider = setup(async () => {
    called = true;
    return jsonResponse({ errcode: 0 });
  });

  assert.equal(
    await provider.accounts.resolvePeerName('kf-main', { kind: 'group', nativeId: 'customer-1' }),
    null,
  );
  assert.equal(called, false);
});

test('wecom_kf accounts：重新登录五项可留空，并提示沿用已保存值', () => {
  const provider = setup(async () => jsonResponse({ errcode: 0 }));
  const flow = provider.accounts.login.start({ accountId: 'kf-main' });
  const credentials = ['corpId', 'corpSecret', 'openKfId', 'token', 'encodingAesKey'];

  for (const name of credentials) {
    const field = flow.fields.find((item) => item.name === name);
    assert.equal(field.required, false, name);
    assert.equal(field.placeholder, '已保存，留空沿用', name);
    assert.match(field.help, /留空沿用已保存/, name);
  }

  const newFlow = provider.accounts.login.start({ accountId: null });
  for (const name of credentials) {
    assert.equal(newFlow.fields.find((item) => item.name === name).required, true, name);
  }
});

test('wecom_kf accounts：重新登录全留空可直接沿用已保存配置', async () => {
  const { fetchImpl } = tokenFetch({ errcode: 0, access_token: 'token', expires_in: 7200 });
  const provider = setup(fetchImpl);
  const flow = provider.accounts.login.start({ accountId: 'kf-main' });

  const result = await provider.accounts.login.submit(flow.flowId, {});

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.account, ACCOUNT);
});

test('wecom_kf accounts：重新登录只改一个字段，其余沿用已保存值', async () => {
  const { fetchImpl } = tokenFetch({ errcode: 0, access_token: 'token', expires_in: 7200 });
  const provider = setup(fetchImpl);
  const flow = provider.accounts.login.start({ accountId: 'kf-main' });

  const result = await provider.accounts.login.submit(flow.flowId, {
    corpSecret: 'rotated-secret',
  });

  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.account, {
    ...ACCOUNT,
    corpSecret: 'rotated-secret',
  });
});
