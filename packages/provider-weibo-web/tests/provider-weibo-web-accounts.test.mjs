import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createWeiboWebProviders } from '../index.js';
import { startWeiboWebTestServer } from './fake-weibo-web-server.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeProvider(server, {
  account = {},
  deps = {},
} = {}) {
  return createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: 'SUB=ok',
      uid: '42',
      apiOrigin: server.apiOrigin,
      ...account,
    }],
  }, {
    fetchImpl: globalThis.fetch,
    loginMode: 'form',
    apiOrigin: server.apiOrigin,
    ...deps,
  })[0];
}

function fakeSpawn({
  writeCookie = true,
  cookie = 'SUB=ok',
  uid = '42',
  exitCode = 0,
  stderrText = '',
} = {}) {
  const children = [];
  const spawnImpl = (command, args) => {
    const configIndex = args.indexOf('--config');
    const profileIndex = args.indexOf('--profile');
    const configPath = configIndex >= 0 ? args[configIndex + 1] : null;
    const profileDir = profileIndex >= 0 ? args[profileIndex + 1] : null;
    const child = new EventEmitter();
    child.pid = 1000 + children.length;
    child.exitCode = null;
    child.killed = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      if (child.exitCode === null) {
        child.killed = true;
        child.exitCode = 0;
        child.emit('exit', 0);
      }
    };
    children.push(child);
    setTimeout(() => {
      if (child.exitCode !== null) return;
      if (writeCookie && configPath) {
        mkdirSync(dirname(configPath), { recursive: true });
        writeFileSync(configPath, JSON.stringify({
          weibo: {
            web: {
              accounts: [{
                id: 'weibo-friends',
                cookie,
                uid,
                pollSeconds: 20,
              }],
            },
          },
        }));
      }
      if (stderrText) child.stderr.emit('data', stderrText);
      child.exitCode = exitCode;
      child.emit('exit', exitCode);
    }, 10);
    return child;
  };
  return { spawnImpl, children };
}

test('weibo_web accounts：在线状态与安全描述', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server);

  const status = await provider.accounts.status('weibo-friends');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /我/);
  assert.match(status.detail, /uid 42/);

  const described = provider.accounts.describe('weibo-friends');
  assert.equal(described.id, 'weibo-friends');
  assert.equal(described.label, '我');
  assert.equal(described.detail, 'uid 42');
  assert.equal(JSON.stringify(described).includes('SUB='), false);
});

test('weibo_web accounts：21301 映射为 expired，空 Cookie 映射为 offline', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());

  const expired = makeProvider(server, { account: { cookie: 'SUB=bad' } });
  assert.equal((await expired.accounts.status('weibo-friends')).state, 'expired');

  const offline = makeProvider(server, { account: { cookie: '' } });
  assert.equal((await offline.accounts.status('weibo-friends')).state, 'offline');
});

test('weibo_web accounts：检测超时/网络错误映射为 unknown', async () => {
  const provider = createWeiboWebProviders({
    accounts: [{ id: 'weibo-friends', cookie: 'SUB=ok', apiOrigin: 'http://127.0.0.1:9' }],
  }, {
    fetchImpl: async () => {
      const error = new Error('timeout');
      error.name = 'TimeoutError';
      throw error;
    },
    loginMode: 'form',
  })[0];

  const status = await provider.accounts.status('weibo-friends');
  assert.equal(status.state, 'unknown');
  assert.match(status.detail, /超时|失败/);
});

test('weibo_web accounts：configPath 与 logout', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server);

  assert.deepEqual(provider.accounts.configPath('weibo-friends'), ['weibo', 'web', 'accounts']);
  await provider.accounts.logout('weibo-friends');
});

test('weibo_web accounts：form 登录成功返回完整账号对象', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, { deps: { loginMode: 'form' } });

  const flow = await provider.accounts.login.start({ accountId: 'weibo-friends' });
  assert.equal(flow.kind, 'form');
  assert.equal(flow.fields[0].name, 'cookie');
  assert.equal(flow.fields[0].type, 'password');

  const result = await provider.accounts.login.submit(flow.flowId, { cookie: 'SUB=ok' });
  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['weibo', 'web', 'accounts']);
  assert.deepEqual(result.result.config.account, {
    id: 'weibo-friends',
    label: '我',
    cookie: 'SUB=ok',
    uid: '42',
    pollSeconds: 20,
    includeSelf: false,
    source: '209678993',
  });
});

test('weibo_web accounts：新绑定使用不冲突的 account id', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, { deps: { loginMode: 'form' } });

  const flow = await provider.accounts.login.start({ accountId: null });
  const result = await provider.accounts.login.submit(flow.flowId, { cookie: 'SUB=ok' });
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'weibo-friends-42');
});

test('weibo_web accounts：form 登录失败与取消', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, { deps: { loginMode: 'form' } });

  const failedFlow = await provider.accounts.login.start({ accountId: 'weibo-friends' });
  const failed = await provider.accounts.login.submit(failedFlow.flowId, { cookie: 'SUB=bad' });
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /无效|过期/);
  assert.equal((await provider.accounts.login.poll(failedFlow.flowId)).state, 'expired');

  const cancelledFlow = await provider.accounts.login.start({ accountId: 'weibo-friends' });
  await provider.accounts.login.cancel(cancelledFlow.flowId);
  assert.equal((await provider.accounts.login.poll(cancelledFlow.flowId)).state, 'expired');
});

test('weibo_web accounts：browser 流程启动与取消', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const tempDir = mkdtempSync(join(tmpdir(), 'weibo-web-accounts-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const fake = fakeSpawn({ writeCookie: false });
  const provider = makeProvider(server, {
    deps: {
      loginMode: 'browser',
      hasBrowser: () => true,
      spawnImpl: fake.spawnImpl,
      tempDir,
      logDir: tempDir,
      killChild: (child) => child.kill?.(),
    },
  });

  const flow = await provider.accounts.login.start({ accountId: 'weibo-friends' });
  assert.equal(flow.kind, 'browser');
  assert.equal(flow.url, 'https://weibo.com');
  assert.equal(flow.pollMs, 2000);
  assert.equal(fake.children.length, 1);

  await provider.accounts.login.cancel(flow.flowId);
  assert.equal(fake.children[0].killed, true);
  assert.equal((await provider.accounts.login.poll(flow.flowId)).state, 'expired');
});

test('weibo_web accounts：browser 登录成功读取临时配置并返回账号', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const tempDir = mkdtempSync(join(tmpdir(), 'weibo-web-accounts-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const provider = makeProvider(server, {
    deps: {
      loginMode: 'browser',
      hasBrowser: () => true,
      spawnImpl: fake.spawnImpl,
      tempDir,
      logDir: tempDir,
      killChild: () => {},
    },
  });

  const flow = await provider.accounts.login.start({ accountId: 'weibo-friends' });
  await sleep(30);
  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'weibo-friends');
  assert.equal(result.result.config.account.cookie, 'SUB=ok');
  assert.equal(result.result.config.account.uid, '42');
});

test('weibo_web accounts：browser 登录失败', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const tempDir = mkdtempSync(join(tmpdir(), 'weibo-web-accounts-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const fake = fakeSpawn({
    writeCookie: false,
    exitCode: 1,
    stderrText: '登录失败：等待登录超时\n',
  });
  const provider = makeProvider(server, {
    deps: {
      loginMode: 'browser',
      hasBrowser: () => true,
      spawnImpl: fake.spawnImpl,
      tempDir,
      logDir: tempDir,
      killChild: () => {},
    },
  });

  const flow = await provider.accounts.login.start({ accountId: 'weibo-friends' });
  await sleep(30);
  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'failed');
  assert.match(result.message, /等待登录超时/);
  assert.equal(existsSync(join(tempDir, `weibo-web-login-${flow.flowId}.log`)), true);
});
