import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCatbusProviders } from '../index.js';
import { createTaobaoAccounts } from '../src/taobao-accounts.js';

function account(id = 'taobao-main', name = 'online') {
  return { id, platform: 'taobao', account: name, binPath: process.execPath, script: 'fake-catbus.mjs' };
}

function fakeSpawn(respond) {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.killed = false;
    child.kill = () => { child.killed = true; };
    const name = args[args.length - 1];
    const action = args.includes('logout') ? 'logout' : 'status';
    queueMicrotask(() => {
      const envelope = respond({ name, action, callCount: calls.length });
      if (envelope === 'timeout') return;
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

function setup({ respond, wake = { connected: false, registered: false }, stopWake = () => {}, loginSpawnImpl } = {}) {
  const accounts = [account()];
  const fake = fakeSpawn(respond ?? (() => ({ ok: true, data: { logged_in: true, user: { name: 'tb-test' } } })));
  const access = createTaobaoAccounts({
    accounts,
    binPath: 'catbus',
    spawnImpl: fake.spawnImpl,
    ...(loginSpawnImpl ? { loginSpawnImpl } : {}),
    wakeState: () => wake,
    stopWake,
    probeTimeoutMs: 50,
  });
  return { accounts, access, ...fake };
}

test('taobao accounts：describe 只展示账号名，不含凭据', () => {
  const { access } = setup();
  const described = access.describe('taobao-main');
  assert.equal(described.id, 'taobao-main');
  assert.equal(described.label, 'online');
  assert.equal(JSON.stringify(described).includes('cookie'), false);
  assert.equal(JSON.stringify(described).includes('token'), false);
});

test('taobao accounts：登录态有效且唤醒已连接 → online', async () => {
  const { access } = setup({ wake: { connected: true, registered: true } });
  assert.deepEqual(await access.status('taobao-main'), { state: 'online', detail: 'IMPaaS 唤醒已连接' });
});

test('taobao accounts：登录态有效但唤醒未连接 → offline', async () => {
  const { access } = setup({ wake: { connected: false, registered: true } });
  assert.deepEqual(await access.status('taobao-main'), { state: 'offline', detail: '登录态有效，IMPaaS 未连接' });
});

test('taobao accounts：logged_in=false 与 SESSION_EXPIRED 都映射 expired', async () => {
  const loggedOut = setup({ respond: () => ({ ok: true, data: { logged_in: false } }) });
  assert.equal((await loggedOut.access.status('taobao-main')).state, 'expired');

  const expired = setup({ respond: () => ({ ok: false, error: { code: 'AUTH_EXPIRED', message: 'FAIL_SYS_SESSION_EXPIRED::Session过期' } }) });
  assert.equal((await expired.access.status('taobao-main')).state, 'expired');
});

test('taobao accounts：检测超时 → unknown', async () => {
  const { access } = setup({ respond: () => 'timeout' });
  assert.deepEqual(await access.status('taobao-main'), { state: 'unknown', detail: '检测超时' });
});

function fakeLoginSpawn() {
  const calls = [];
  let child = null;
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.killed = false;
    child.kill = () => { child.killed = true; };
    return child;
  };
  const finish = (envelope, code = envelope?.ok ? 0 : 1) => {
    child.stdout.emit('data', `${JSON.stringify(envelope)}
`);
    child.emit('close', code);
  };
  return { calls, spawnImpl, finish, child: () => child };
}

test('taobao accounts：浏览器登录成功后返回配置路径', async () => {
  const login = fakeLoginSpawn();
  const { access } = setup({
    respond: () => ({ ok: true, data: { logged_in: true, user: { name: 'tb-test' } } }),
    loginSpawnImpl: login.spawnImpl,
  });

  const flow = access.login.start({ accountId: null });
  assert.equal(flow.kind, 'browser');
  assert.equal(flow.state, 'pending');
  assert.match(flow.instructions, /自动抓取 Cookie/);
  assert.equal(flow.url, 'https://www.taobao.com/');
  assert.equal((await access.login.poll(flow.flowId)).state, 'pending');

  login.finish({ ok: true, account: 'default', user: { name: 'tb-test' } });
  const success = await access.login.poll(flow.flowId);
  assert.equal(success.state, 'success');
  assert.deepEqual(success.result.config.path, ['catbus', 'accounts']);
  assert.equal(success.result.config.account.platform, 'taobao');
  assert.equal(success.result.config.account.account, 'online');
  assert.equal(success.result.config.account.label, 'tb-test');
});

test('taobao accounts：浏览器登录失败返回 failed', async () => {
  const login = fakeLoginSpawn();
  const { access } = setup({
    respond: () => ({ ok: true, data: { logged_in: false } }),
    loginSpawnImpl: login.spawnImpl,
  });
  const flow = access.login.start({ accountId: 'taobao-main' });
  login.finish({ ok: false, error: '找不到 Chrome/Edge' });
  const failed = await access.login.poll(flow.flowId);
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /Chrome\/Edge/);
});

test('taobao accounts：取消浏览器登录后流程变 expired', async () => {
  const login = fakeLoginSpawn();
  const { access } = setup({
    respond: () => ({ ok: true, data: { logged_in: false } }),
    loginSpawnImpl: login.spawnImpl,
  });
  const flow = access.login.start({ accountId: 'taobao-main' });
  access.login.cancel(flow.flowId);
  assert.equal(login.child().killed, true);
  assert.equal((await access.login.poll(flow.flowId)).state, 'expired');
});

test('taobao accounts：解绑停止唤醒并调用 catbus 注销', async () => {
  const stopped = [];
  const { access, calls } = setup({ stopWake: (name) => stopped.push(name) });
  await access.logout('taobao-main');
  assert.deepEqual(stopped, ['online']);
  assert.ok(calls.some((call) => call.args.includes('logout')));
  assert.deepEqual(access.configPath(), ['catbus', 'accounts']);
});

test('taobao accounts：浏览器登录成功后状态延迟仍会 success', async () => {
  let statusCalls = 0;
  const login = fakeLoginSpawn();
  const { access } = setup({
    respond: () => {
      statusCalls += 1;
      return { ok: true, data: { logged_in: statusCalls >= 2, user: { name: 'tb-delay' } } };
    },
    loginSpawnImpl: login.spawnImpl,
  });

  const flow = access.login.start({ accountId: 'taobao-main' });
  assert.equal(flow.kind, 'browser');
  login.finish({ ok: true, account: 'online', user: { name: 'tb-delay' } });

  const first = await access.login.poll(flow.flowId);
  assert.equal(first.state, 'pending');
  const second = await access.login.poll(flow.flowId);
  assert.equal(second.state, 'success');
  assert.equal(second.result.config.account.id, 'taobao-main');
});

test('taobao accounts：与 xhs 各自挂载账号能力，互不覆盖', () => {
  const providers = createCatbusProviders({
    binPath: 'catbus',
    accounts: [
      account('taobao-main'),
      { id: 'xhs-acc', platform: 'xhs', account: 'default' },
    ],
  });
  const taobao = providers.find((provider) => provider.id === 'taobao');
  const xhs = providers.find((provider) => provider.id === 'xhs');
  assert.equal(typeof taobao.accounts.status, 'function');
  assert.equal(typeof taobao.accounts.login?.start, 'function');
  assert.deepEqual(taobao.accounts.configPath(), ['catbus', 'accounts']);
  assert.equal(typeof xhs.accounts.status, 'function');
  assert.equal(typeof xhs.accounts.login?.start, 'function');
});

const SHIM = [
  '@ECHO off',
  'SET dp0=%~dp0',
  '"%_prog%"  "%dp0%\\node_modules\\catbus-cli\\dist\\cli\\main.js" %*',
].join('\r\n');

test('taobao accounts：Windows .cmd shim 解析为 node + JS 入口', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catbus-taobao-shim-'));
  try {
    const shim = join(dir, 'catbus.cmd');
    writeFileSync(shim, SHIM);
    const fake = fakeSpawn(() => ({ ok: true, data: { logged_in: true, user: { name: 'tb' } } }));
    const access = createTaobaoAccounts({
      accounts: [{ id: 'taobao-main', account: 'rpa', binPath: shim }],
      spawnImpl: fake.spawnImpl,
      probeTimeoutMs: 500,
    });

    const status = await access.status('taobao-main');
    assert.equal(status.state, 'online');
    assert.equal(fake.calls[0].command, process.execPath);
    assert.ok(fake.calls[0].args[0].endsWith(join('catbus-cli', 'dist', 'cli', 'main.js')));
    assert.equal(fake.calls[0].args[1], 'taobao');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
