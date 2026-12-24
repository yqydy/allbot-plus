import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus-xianyu-accounts.mjs', import.meta.url));

function makeProvider(accountName = 'default', extra = {}) {
  const account = {
    id: 'xianyu-main',
    platform: 'xianyu',
    account: accountName,
    binPath: process.execPath,
    script: FAKE,
    credentialPath: join(tmpdir(), 'allbot-test-no-xianyu-credential.json'),
    ...extra,
  };
  return createCatbusProviders({ binPath: 'catbus', accounts: [account] })
    .find((item) => item.id === 'xianyu');
}

test('xianyu accounts：在线状态探测返回 online，describe 只给昵称与账号', async () => {
  const provider = makeProvider('default');
  assert.deepEqual(provider.accounts.configPath('xianyu-main'), ['catbus', 'accounts']);
  const status = await provider.accounts.status('xianyu-main');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /闲鱼测试号/);
  const described = provider.accounts.describe('xianyu-main');
  assert.equal(described.id, 'xianyu-main');
  assert.equal(described.label, '闲鱼测试号');
  assert.doesNotMatch(JSON.stringify(described), /cookie|token|secret/i);
});

test('xianyu accounts：有固定会话时用历史探测，不依赖 user get', async () => {
  const provider = makeProvider('default', { watchConversations: ['68900000001'] });
  const status = await provider.accounts.status('xianyu-main');
  assert.equal(status.state, 'online');
});

test('xianyu accounts：登录态失效映射为 expired', async () => {
  const provider = makeProvider('expired');
  const status = await provider.accounts.status('xianyu-main');
  assert.equal(status.state, 'expired');
  assert.match(status.detail, /登录|失效|未登录/);
});

test('xianyu accounts：风控映射为 expired 并带滑块提示', async () => {
  const provider = makeProvider('risk');
  const status = await provider.accounts.status('xianyu-main');
  assert.equal(status.state, 'expired');
  assert.match(status.detail, /风控|滑块/);
});

test('xianyu accounts：网络错误映射为 offline', async () => {
  const provider = makeProvider('offline');
  const status = await provider.accounts.status('xianyu-main');
  assert.equal(status.state, 'offline');
});

test('xianyu accounts：检测超时映射为 unknown', async () => {
  const provider = makeProvider('slow');
  const status = await provider.accounts.status('xianyu-main');
  assert.equal(status.state, 'unknown');
  assert.match(status.detail, /超时/);
});

test('xianyu accounts：扫码登录返回 qr.image，成功后写回完整账号配置', async () => {
  const provider = makeProvider('default', {
    watchConversations: ['68900000001'],
    lookbackMs: 3_600_000,
  });
  const flow = await provider.accounts.login.start({ accountId: 'xianyu-main' });
  assert.equal(flow.kind, 'qr');
  assert.match(flow.qr.image, /^data:image\/png;base64,/);
  assert.equal(flow.state, 'pending');

  const polled = await provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'success');
  assert.deepEqual(polled.result.config.path, ['catbus', 'accounts']);
  const account = polled.result.config.account;
  assert.equal(account.id, 'xianyu-main');
  assert.equal(account.platform, 'xianyu');
  assert.equal(account.account, 'default');
  assert.equal(account.label, '闲鱼测试号');
  assert.deepEqual(account.watchConversations, ['68900000001']);
  assert.equal(account.lookbackMs, 3_600_000);
});

test('xianyu accounts：扫码后登录态暂未生效时保持 pending', async () => {
  const provider = makeProvider('expired');
  const flow = await provider.accounts.login.start({ accountId: 'xianyu-main' });
  assert.equal(flow.kind, 'qr');
  const polled = await provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'pending');
});

test('xianyu accounts：拿不到二维码时回退 external', async () => {
  const provider = makeProvider('noqr');
  const flow = await provider.accounts.login.start({ accountId: 'xianyu-main' });
  assert.equal(flow.kind, 'external');
  assert.match(flow.instructions, /auth login/);
});

test('xianyu accounts：取消扫码流程不抛错，后续 poll 返回 failed', async () => {
  const provider = makeProvider('default');
  const flow = await provider.accounts.login.start({ accountId: 'xianyu-main' });
  provider.accounts.login.cancel(flow.flowId);
  const polled = await provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'failed');
});

test('xianyu accounts：logout 调用 catbus 注销且不抛错', async () => {
  const provider = makeProvider('default');
  await assert.doesNotReject(provider.accounts.logout('xianyu-main'));
});
