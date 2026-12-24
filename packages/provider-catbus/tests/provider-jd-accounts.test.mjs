import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus-jd-auth.mjs', import.meta.url));

function makeProvider({ state = 'expired', login = 'success', adapter = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-jd-account-'));
  const stateFile = join(dir, 'state.txt');
  const qrPath = join(dir, 'qrcode.png');
  const logFile = join(dir, 'calls.log');
  writeFileSync(stateFile, `${state}\n`);
  const env = {
    FAKE_JD_STATE_FILE: stateFile,
    FAKE_JD_QR_PATH: qrPath,
    FAKE_JD_LOG: logFile,
    FAKE_JD_LOGIN: login,
  };
  const spawnImpl = (command, args, options = {}) => spawn(command, args, {
    ...options,
    env: { ...process.env, ...env },
  });
  const provider = createCatbusProviders({
    binPath: 'catbus',
    accounts: [{
      id: 'jd-acc',
      platform: 'jd',
      account: 'default',
      binPath: process.execPath,
      script: FAKE,
    }],
  }, {
    spawnImpl,
    // 并行跑整套测试时子进程写 PNG 可能慢于 150ms；留足余量避免误判为无二维码。
    jdQrWaitMs: 2000,
    jdStatusTimeoutMs: 500,
    jdPollStatusTimeoutMs: 500,
    ...adapter,
  }).find((item) => item.id === 'jd');

  return {
    provider,
    dir,
    stateFile,
    qrPath,
    setState: (value) => writeFileSync(stateFile, `${value}\n`),
    readLog: () => {
      try {
        return readFileSync(logFile, 'utf8');
      } catch {
        return '';
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function pollUntil(provider, flowId, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await provider.accounts.login.poll(flowId);
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return last;
}

test('jd accounts：在线/失效/离线/超时映射，describe 不泄露凭据', async (t) => {
  const online = makeProvider({ state: 'online' });
  t.after(online.cleanup);
  const status = await online.provider.accounts.status('jd-acc');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /京东测试/);
  assert.ok(!JSON.stringify(status).includes('cookie'));
  assert.ok(!JSON.stringify(status).includes('token'));
  assert.equal(online.provider.accounts.describe('jd-acc').label, '京东测试');

  const expired = makeProvider({ state: 'expired' });
  t.after(expired.cleanup);
  assert.equal((await expired.provider.accounts.status('jd-acc')).state, 'expired');

  const offline = makeProvider({ state: 'network' });
  t.after(offline.cleanup);
  assert.equal((await offline.provider.accounts.status('jd-acc')).state, 'offline');

  const timeout = makeProvider({ state: 'hang', adapter: { jdStatusTimeoutMs: 120 } });
  t.after(timeout.cleanup);
  const unknown = await timeout.provider.accounts.status('jd-acc');
  assert.equal(unknown.state, 'unknown');
  assert.match(unknown.detail, /超时/);
});

test('jd accounts：configPath 与 logout 调用 catbus 清理', async (t) => {
  const h = makeProvider({ state: 'online' });
  t.after(h.cleanup);
  assert.deepEqual(h.provider.accounts.configPath('jd-acc'), ['catbus', 'accounts']);
  await h.provider.accounts.logout('jd-acc');
  assert.match(h.readLog(), /logout/);
});

test('jd accounts：扫码成功返回二维码并写回 catbus.accounts 结构', async (t) => {
  const h = makeProvider({ state: 'expired', login: 'success' });
  t.after(h.cleanup);

  const flow = await h.provider.accounts.login.start({ accountId: 'jd-acc' });
  assert.equal(flow.kind, 'qr');
  assert.equal(flow.state, 'pending');
  assert.match(flow.qr.image, /^data:image\/png;base64,/);

  const done = await pollUntil(h.provider, flow.flowId, (item) => item.state === 'success' || item.state === 'failed');
  assert.equal(done.state, 'success');
  assert.deepEqual(done.result.config.path, ['catbus', 'accounts']);
  assert.equal(done.result.config.account.id, 'jd-acc');
  assert.equal(done.result.config.account.platform, 'jd');
  assert.equal(done.result.config.account.account, 'default');
  assert.equal(done.result.config.account.selfId, 'jd-test');
  assert.ok(!JSON.stringify(done).includes('cookie'));
});

test('jd accounts：未指定 accountId 时复用当前账号（catbus 只有一个 default 登录态）', async (t) => {
  const h = makeProvider({ state: 'expired', login: 'success' });
  t.after(h.cleanup);

  const flow = await h.provider.accounts.login.start({ accountId: null });
  const done = await pollUntil(h.provider, flow.flowId, (item) => item.state === 'success');
  assert.equal(done.state, 'success');
  assert.equal(done.result.config.account.id, 'jd-acc');
});

test('jd accounts：扫码失败返回 failed 与脱敏错误', async (t) => {
  const h = makeProvider({ state: 'expired', login: 'fail' });
  t.after(h.cleanup);

  const flow = await h.provider.accounts.login.start({ accountId: 'jd-acc' });
  const done = await pollUntil(h.provider, flow.flowId, (item) => item.state === 'failed');
  assert.equal(done.state, 'failed');
  assert.match(done.message, /扫码失败/);
  assert.ok(!JSON.stringify(done).includes('cookie'));
});

test('jd accounts：取消流程后 poll 不再等待', async (t) => {
  const h = makeProvider({ state: 'expired', login: 'hang' });
  t.after(h.cleanup);

  const flow = await h.provider.accounts.login.start({ accountId: 'jd-acc' });
  assert.equal(flow.kind, 'qr');
  await h.provider.accounts.login.cancel(flow.flowId);
  const after = await h.provider.accounts.login.poll(flow.flowId);
  assert.equal(after.state, 'failed');
});

test('jd accounts：拿不到二维码图片时退回 external，检测到在线后成功', async (t) => {
  const h = makeProvider({ state: 'expired', login: 'noqr' });
  t.after(h.cleanup);

  const flow = await h.provider.accounts.login.start({ accountId: 'jd-acc' });
  assert.equal(flow.kind, 'external');
  assert.equal(flow.qr, undefined);
  h.setState('online');
  const done = await pollUntil(h.provider, flow.flowId, (item) => item.state === 'success');
  assert.equal(done.state, 'success');
  assert.equal(done.result.config.account.id, 'jd-acc');
});
