import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus-xhs-auth.mjs', import.meta.url));
const FUTURE = '2099-01-01T00:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';

async function pollUntil(accounts, flowId, wanted, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await accounts.login.poll(flowId);
    if (wanted.includes(last.state)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return last;
}

function setup(state = {}, deps = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'xhs-auth-'));
  const script = join(dir, 'fake-catbus-auth.mjs');
  copyFileSync(FAKE, script);
  const statePath = join(dir, 'auth-state.json');
  writeFileSync(statePath, JSON.stringify({ logged_in: false, ...state }));

  const account = {
    id: 'xhs-main',
    platform: 'xhs',
    account: 'default',
    selfId: 'self-1',
    label: '旧标签',
    binPath: process.execPath,
    script,
  };
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [account] },
    { xhsQrWaitMs: 300, xhsStatusTimeoutMs: 600, xhsLoginTimeoutMs: 5000, ...deps },
  ).find((item) => item.id === 'xhs');

  return {
    provider,
    accounts: provider.accounts,
    account,
    dir,
    statePath,
    setState(next) {
      writeFileSync(statePath, JSON.stringify(next));
    },
    getState() {
      return JSON.parse(readFileSync(statePath, 'utf8'));
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('xhs accounts：status 映射在线 / 离线 / 过期', async (t) => {
  const ctx = setup({ logged_in: true, user: { id: 'u1', name: '测试号' }, expires_at: FUTURE });
  t.after(() => ctx.cleanup());

  const online = await ctx.accounts.status('xhs-main');
  assert.equal(online.state, 'online');
  assert.match(online.detail, /测试号/);

  ctx.setState({ logged_in: false });
  assert.equal((await ctx.accounts.status('xhs-main')).state, 'offline');

  ctx.setState({ logged_in: true, user: { id: 'u1', name: '测试号' }, expires_at: PAST });
  assert.equal((await ctx.accounts.status('xhs-main')).state, 'expired');
});

test('xhs accounts：status 超时返回 unknown', async (t) => {
  const ctx = setup({ status_delay_ms: 2000 }, { xhsStatusTimeoutMs: 120 });
  t.after(() => ctx.cleanup());

  const result = await ctx.accounts.status('xhs-main');
  assert.equal(result.state, 'unknown');
  assert.match(result.detail, /超时/);
});

test('xhs accounts：describe 只展示账号与 selfId，configPath 指向 catbus.accounts', (t) => {
  const ctx = setup();
  t.after(() => ctx.cleanup());

  const described = ctx.accounts.describe('xhs-main');
  assert.equal(described.id, 'xhs-main');
  assert.equal(described.label, '旧标签');
  assert.match(described.detail, /catbus 账号 default/);
  assert.match(described.detail, /self-1/);
  assert.ok(!/cookie|token|secret/i.test(JSON.stringify(described)));
  assert.deepEqual(ctx.accounts.configPath('xhs-main'), ['catbus', 'accounts']);
});

test('xhs accounts：logout 调用 catbus 注销', async (t) => {
  const ctx = setup({ logged_in: true, user: { id: 'u1', name: '测试号' }, expires_at: FUTURE });
  t.after(() => ctx.cleanup());

  await ctx.accounts.logout('xhs-main');
  assert.equal(ctx.getState().logged_in, false);
});

test('xhs accounts：扫码成功更新现有账号并保留原有字段', async (t) => {
  const ctx = setup({ logged_in: false });
  t.after(() => ctx.cleanup());

  const flow = await ctx.accounts.login.start({ accountId: 'xhs-main' });
  assert.equal(flow.kind, 'qr');
  assert.match(flow.qr.image, /^data:image\/png;base64,/);

  ctx.setState({ logged_in: true, user: { id: 'u1', name: '测试号' }, expires_at: FUTURE });
  const polled = await ctx.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'success');
  assert.deepEqual(polled.result.config.path, ['catbus', 'accounts']);

  const account = polled.result.config.account;
  assert.equal(account.id, 'xhs-main');
  assert.equal(account.platform, 'xhs');
  assert.equal(account.account, 'default');
  assert.equal(account.selfId, 'u1');
  assert.equal(account.label, '旧标签');
  assert.equal(account.script, ctx.account.script);
});

test('xhs accounts：绑定新账号生成新 id 并复制 catbus 启动参数', async (t) => {
  const ctx = setup({ logged_in: false });
  t.after(() => ctx.cleanup());

  const flow = await ctx.accounts.login.start({ accountId: null });
  assert.equal(flow.kind, 'qr');

  ctx.setState({ logged_in: true, user: { id: 'u2', name: '新号' }, expires_at: FUTURE });
  const polled = await ctx.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'success');

  const account = polled.result.config.account;
  assert.match(account.id, /^xhs-/);
  assert.notEqual(account.id, 'xhs-main');
  assert.equal(account.platform, 'xhs');
  assert.equal(account.account, 'default');
  assert.equal(account.selfId, 'u2');
  assert.equal(account.label, '新号');
  assert.equal(account.script, ctx.account.script);
  assert.equal(account.binPath, ctx.account.binPath);
});

test('xhs accounts：登录失败返回 failed 与 catbus 错误信息', async (t) => {
  const ctx = setup({
    logged_in: false,
    login_result: 'failed',
    login_error: '账号名 default 下已经保存了另一个用户',
  });
  t.after(() => ctx.cleanup());

  const flow = await ctx.accounts.login.start({ accountId: 'xhs-main' });
  const polled = await pollUntil(ctx.accounts, flow.flowId, ['failed', 'expired']);
  assert.equal(polled.state, 'failed');
  assert.match(polled.message, /已经保存了另一个用户/);
});

test('xhs accounts：二维码过期返回 expired', async (t) => {
  const ctx = setup({ logged_in: false, login_result: 'expired' });
  t.after(() => ctx.cleanup());

  const flow = await ctx.accounts.login.start({ accountId: 'xhs-main' });
  const polled = await pollUntil(ctx.accounts, flow.flowId, ['failed', 'expired']);
  assert.equal(polled.state, 'expired');
});

test('xhs accounts：取消登录后流程不可再轮询', async (t) => {
  const ctx = setup({ logged_in: false });
  t.after(() => ctx.cleanup());

  const flow = await ctx.accounts.login.start({ accountId: 'xhs-main' });
  ctx.accounts.login.cancel(flow.flowId);
  const polled = await ctx.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'expired');
});

test('xhs accounts：拿不到二维码图时回退 external，检测成功后仍可写回配置', async (t) => {
  const ctx = setup({ logged_in: false, qr: 'none' }, { xhsQrWaitMs: 150 });
  t.after(() => ctx.cleanup());

  const flow = await ctx.accounts.login.start({ accountId: 'xhs-main' });
  assert.equal(flow.kind, 'external');
  assert.match(flow.instructions, /catbus xhs auth login/);

  ctx.setState({ logged_in: true, user: { id: 'u1', name: '测试号' }, expires_at: FUTURE });
  const polled = await ctx.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'success');
  assert.equal(polled.result.config.account.id, 'xhs-main');
});
