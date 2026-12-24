import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWeiboWebProviders } from '../index.js';
import { startWeiboWebTestServer } from './fake-weibo-web-server.mjs';

function waitFor(check, timeoutMs = 2000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - startedAt > timeoutMs) return reject(new Error('等待超时'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function contactsRequests(server) {
  return server.requests.filter((item) => item.path.endsWith('/contacts.json')).length;
}

function makeProvider(server, { contacts = [], deps = {} } = {}) {
  server.setContacts(contacts);
  return createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: 'SUB=ok',
      uid: '42',
      apiOrigin: server.apiOrigin,
    }],
  }, {
    logger: { error() {} },
    loginMode: 'form',
    pollIntervalMs: 20,
    retryDelayMs: 20,
    ...deps,
  })[0];
}

async function start(hub) {
  const started = hub.startChannel('weibo_web', 'weibo-friends');
  return { started };
}

async function stop(hub, started) {
  hub.stopChannel('weibo_web', 'weibo-friends');
  await started.promise;
}

test('resolvePeerName：已加载的 contacts 命中 remark，且不重复刷新', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, {
    contacts: [{
      unread_count: 0,
      message: { text: '' },
      user: { id: 7001, remark: '备注名', screen_name: '微博昵称', name: '名字' },
    }],
  });
  const hub = createHub({ logger: { error() {} } });
  hub.register(provider);
  const { started } = await start(hub);
  // 至少完成一轮 contacts 拉取，确保 7001 已进入缓存。
  await waitFor(() => contactsRequests(server) >= 2);
  await stop(hub, started);

  const before = contactsRequests(server);
  const name = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'dm',
    nativeId: '7001',
  });
  assert.equal(name, '备注名');
  assert.equal(contactsRequests(server), before);
});

test('resolvePeerName：缓存未命中时刷新一次 contacts，并使用 screen_name/name', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, { contacts: [] });
  const hub = createHub({ logger: { error() {} } });
  hub.register(provider);
  const { started } = await start(hub);
  await waitFor(() => contactsRequests(server) > 0);
  await stop(hub, started);

  server.setContacts([
    { unread_count: 0, message: { text: '' }, user: { id: 7002, screen_name: '刷新昵称' } },
    { unread_count: 0, message: { text: '' }, user: { id: 7003, name: '名字昵称' } },
  ]);
  const before = contactsRequests(server);
  const refreshed = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'dm',
    nativeId: '7002',
  });
  assert.equal(refreshed, '刷新昵称');
  assert.equal(contactsRequests(server), before + 1);

  const byName = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'dm',
    nativeId: '7003',
  });
  assert.equal(byName, '名字昵称');
});

test('resolvePeerName：查不到或没有真实昵称返回 null，不伪造 uid', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, {
    contacts: [{ unread_count: 0, message: { text: '' }, user: { id: 7004 } }],
  });

  const missing = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'dm',
    nativeId: '9999',
  });
  assert.equal(missing, null);

  const noName = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'dm',
    nativeId: '7004',
  });
  assert.equal(noName, null);
});

test('resolvePeerName：group 直接返回 null，不请求 contacts', async (t) => {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const provider = makeProvider(server, {
    contacts: [{ unread_count: 0, message: { text: '' }, user: { id: 7001, screen_name: '好友' } }],
  });

  const before = contactsRequests(server);
  const name = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'group',
    nativeId: '7001',
  });
  assert.equal(name, null);
  assert.equal(contactsRequests(server), before);
});

test('resolvePeerName：超时/失败返回 null，不抛错', async () => {
  const provider = createWeiboWebProviders({
    accounts: [{ id: 'weibo-friends', cookie: 'SUB=ok', uid: '42' }],
  }, {
    loginMode: 'form',
    peerNameTimeoutMs: 100,
    fetchImpl: (url, options) => new Promise((resolve, reject) => {
      // 保留一个真实 timer，避免测试事件循环先于 100ms 超时结束。
      const timer = setTimeout(() => reject(new Error('timeout')), 1000);
      options?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      }, { once: true });
    }),
  })[0];

  const startedAt = Date.now();
  const name = await provider.accounts.resolvePeerName('weibo-friends', {
    kind: 'dm',
    nativeId: '7001',
  });
  assert.equal(name, null);
  assert.ok(Date.now() - startedAt < 2000);
});
