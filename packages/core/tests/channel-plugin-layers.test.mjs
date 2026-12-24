// 统一控制台渠道插件化验收测试（a–g）。
// 覆盖：真实 provider 工厂经插件 access 声明接入 Hub；同类型插件共享适配器实例；
// 插件只依赖公共契约、可替换适配器实现；RPA 跳过适配器仍进日志与 normalizeInbound；
// 普通路径与 RPA 路径均写入 SQLite/memory 日志；normalizeInbound 与 AMS 黄金样本兼容。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AMS_VERSION,
  createHub,
  defineProvider,
  normalizeInbound,
  STATUS,
  WAY,
} from '../index.js';
import {
  createAccessAdapterRegistry,
  createDefaultAccessRegistry,
} from '../../access/index.js';
import { normalizeAccessDeclaration } from '../../contracts/index.js';
import { createMessageLog } from '../../message-log/index.js';
import { createHttpProviders } from '../../provider-http/index.js';
import { createWecomProviders } from '../../provider-wecom/index.js';
import { createOnebotProviders } from '../../provider-onebot/index.js';
import { FakeWebSocket } from '../../provider-onebot/tests/fake-websocket.mjs';
import { createTaobaoMerchantProviders } from '../../provider-taobao-merchant/index.js';
import { createWeiboWebProviders } from '../../provider-weibo-web/index.js';
import { createWechatSelkiesProviders } from '../../provider-wechat-selkies/index.js';

const FIXED_NOW = Date.parse('2026-12-16T08:00:00.000Z');
const TEMP_ROOT = fileURLToPath(new URL('../../../temp/', import.meta.url));

// 验收测试不允许访问真实网络：真实 provider 工厂只做构造与进程内入站。
const NO_FETCH = async () => {
  throw new Error('验收测试不应访问网络');
};

function makeProvider(overrides = {}) {
  return defineProvider({
    id: 'acceptance_demo',
    label: '验收入口',
    platform: 'acceptance_platform',
    way: WAY.protocol,
    status: STATUS.implemented,
    login: { kind: 'credentials' },
    capabilities: { chatTypes: ['dm', 'group'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['account_a'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
    ...overrides,
  });
}

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('验收测试等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// ---------------------------------------------------------------------------
// a) 现有渠道迁移为插件后可正常处理消息
// ---------------------------------------------------------------------------

test('验收 a：真实 http provider（webhook）注册为插件，实际 HTTP emit 经 normalizeInbound → store/emit', async () => {
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const recordInboundCalls = [];
  const store = {
    recordInbound(payload) {
      recordInboundCalls.push(payload);
      return { ok: true, conversationId: 'conv-a1' };
    },
  };
  const hub = createHub({ messageLog, store, now: () => FIXED_NOW, logger: { error() {} } });
  const [provider] = createHttpProviders({
    accounts: [{ id: 'local', port: 0, path: '/inbound', token: '', replyUrl: '' }],
  });
  assert.ok(provider, '应创建 http provider');
  // 归一化 access 声明：冻结对象、默认类型与能力集合明确。
  assert.equal(provider.access.type, 'webhook');
  assert.deepEqual([...provider.access.capabilities], ['webhook']);
  assert.ok(Object.isFrozen(provider.access));
  assert.ok(Object.isFrozen(provider.access.capabilities));
  assert.deepEqual(normalizeAccessDeclaration(provider.access), provider.access);

  hub.register(provider);
  assert.equal(hub.channels().find((item) => item.id === 'http').access.type, 'webhook');

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const started = hub.startChannel('http', 'local');
  assert.equal(started.ok, true);
  try {
    await waitFor(() => Boolean(provider.inbound.address('local')?.port));
    const { port } = provider.inbound.address('local');
    const response = await fetch(`http://127.0.0.1:${port}/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'http-a1',
        conversationId: 'conv-a1',
        text: 'hello from http',
        sender: { id: 'user_a', name: 'user_a' },
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });

    // 进入现有 normalizeInbound 与 emit/store。
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].platform, provider.platform);
    assert.equal(emitted[0].channel, 'http');
    assert.equal(emitted[0].messageId, 'http-a1');
    assert.equal(emitted[0].messageType, 'dm');
    assert.equal(emitted[0].sessionKey, 'http:dm:conv-a1');
    assert.equal(emitted[0].messageStr, 'hello from http');
    assert.equal(emitted[0].sender.id, 'user_a');
    assert.equal(emitted[0].direction, 'inbound');
    assert.equal(recordInboundCalls.length, 1);
    assert.equal(recordInboundCalls[0].providerId, 'http');
    assert.equal(recordInboundCalls[0].accountId, 'local');
    assert.equal(recordInboundCalls[0].message.nativeId, 'http-a1');

    const entries = await messageLog.query({ channelId: 'http' });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].accessType, 'webhook');
    assert.equal(entries[0].viaAdapter, true);
    assert.equal(entries[0].adapterType, 'webhook');
    assert.equal(entries[0].accountId, 'local');
    assert.equal(entries[0].messageId, 'http-a1');
  } finally {
    hub.stopChannel('http', 'local');
    await started.promise;
    await messageLog.close();
  }
});

test('验收 a：真实 onebot provider（websocket）经实际 emit 路径处理入站消息', async () => {
  FakeWebSocket.instances = [];
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({ messageLog, now: () => FIXED_NOW, logger: { error() {} } });
  const [provider] = createOnebotProviders(
    {
      accounts: [{
        id: 'qq-main',
        wsUrl: 'ws://127.0.0.1:3001',
        httpUrl: 'http://127.0.0.1:3000',
        accessToken: 'test-token-example',
      }],
    },
    { WebSocketImpl: FakeWebSocket, fetchImpl: NO_FETCH },
  );
  assert.equal(provider.access.type, 'websocket');
  assert.deepEqual([...provider.access.capabilities], ['websocket']);
  assert.ok(Object.isFrozen(provider.access));

  hub.register(provider);
  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const started = hub.startChannel('onebot', 'qq-main');
  assert.equal(started.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  const socket = FakeWebSocket.instances[0];
  assert.ok(socket, 'onebot 应建立 WebSocket 连接');
  try {
    socket.emit({
      post_type: 'message',
      message_type: 'private',
      message_id: 101,
      user_id: 42,
      sender: { user_id: 42, nickname: 'user_a' },
      message: [{ type: 'text', data: { text: 'hello from onebot' } }],
      time: 1762900000,
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].platform, provider.platform);
    assert.equal(emitted[0].channel, 'onebot');
    assert.equal(emitted[0].messageId, '101');
    assert.equal(emitted[0].messageType, 'dm');
    assert.equal(emitted[0].sessionKey, 'onebot:dm:42');
    assert.equal(emitted[0].messageStr, 'hello from onebot');
    assert.equal(emitted[0].sender.name, 'user_a');
    assert.equal(emitted[0].direction, 'inbound');

    const entries = await messageLog.query({ channelId: 'onebot' });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].accessType, 'websocket');
    assert.equal(entries[0].viaAdapter, true);
    assert.equal(entries[0].adapterType, 'websocket');
    assert.equal(entries[0].accountId, 'qq-main');
    assert.equal(entries[0].messageId, '101');
    assert.equal(hub.stats().adapterCalls, 1);
  } finally {
    hub.stopChannel('onebot', 'qq-main');
    await started.promise;
    await messageLog.close();
  }
});

// ---------------------------------------------------------------------------
// b) 多个同类型插件共享同一个适配器实例
// ---------------------------------------------------------------------------

test('验收 b：taobao_merchant 与 weibo_web 两个真实 http 插件共享同一适配器', async () => {
  const accessRegistry = createDefaultAccessRegistry();
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({
    accessRegistry,
    messageLog,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const [taobao] = createTaobaoMerchantProviders({
    accounts: [{
      id: 'taobao-merchant-main',
      appKey: 'app-key-example',
      appSecret: 'app-secret-example',
      sessionKey: 'session-key-example',
      sellerNick: 'example-shop',
      gateway: 'https://eco.taobao.com/router/rest',
    }],
  }, { fetchImpl: NO_FETCH, now: () => FIXED_NOW });
  const [weibo] = createWeiboWebProviders({
    accounts: [{ id: 'weibo-friends', cookie: 'SUB=example' }],
  }, { fetchImpl: NO_FETCH, logger: { error() {} } });
  assert.equal(taobao.access.type, 'http');
  assert.equal(weibo.access.type, 'http');

  hub.register(taobao);
  hub.register(weibo);

  const adapter = accessRegistry.get('http');
  assert.ok(adapter, '默认注册表应含 http 适配器');
  assert.equal(accessRegistry.get('http'), adapter, '同类型 get 必须返回同一引用');
  const bound = accessRegistry.boundPlugins('http');
  assert.equal(bound.length, 2);
  assert.ok(bound.includes(taobao));
  assert.ok(bound.includes(weibo));
  assert.equal(adapter.attachedCount, 2);
  assert.equal(adapter.calls, 0);

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const first = hub.ingest(taobao, 'taobao-merchant-main', {
    messageId: 'taobao-b1',
    sessionId: 'sess-taobao',
    sender: { id: 'user_a' },
    messageStr: 'order event',
  });
  assert.equal(first.ok, true);
  assert.equal(adapter.calls, 1);
  const second = hub.ingest(weibo, 'weibo-friends', {
    messageId: 'weibo-b1',
    sessionId: 'sess-weibo',
    sender: { id: 'user_b' },
    messageStr: 'weibo dm',
  });
  assert.equal(second.ok, true);
  assert.equal(adapter.calls, 2);
  assert.equal(emitted.length, 2);
  assert.equal(hub.stats().adapterCalls, 2);

  const entries = await messageLog.query({ accessType: 'http' });
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(entry.viaAdapter, true);
    assert.equal(entry.adapterType, 'http');
  }
  assert.deepEqual(
    entries.map((entry) => entry.channelId).sort(),
    ['taobao_merchant', 'weibo_web'],
  );
});

test('验收 b：http 与 wecom 两个真实 webhook 插件共享同一适配器', async () => {
  const accessRegistry = createDefaultAccessRegistry();
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({
    accessRegistry,
    messageLog,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const [httpProvider] = createHttpProviders({
    accounts: [{ id: 'local', port: 0, path: '/inbound', token: '', replyUrl: '' }],
  });
  const [wecom] = createWecomProviders({
    accounts: [{
      id: 'wecom-main',
      corpId: 'ww-example-corp',
      corpSecret: 'corp-secret-example',
      agentId: '1000002',
      token: 'callback-token-example',
      encodingAesKey: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      port: 0,
      path: '/wecom',
    }],
  }, { fetchImpl: NO_FETCH });
  assert.equal(httpProvider.access.type, 'webhook');
  assert.equal(wecom.access.type, 'webhook');

  hub.register(httpProvider);
  hub.register(wecom);

  const adapter = accessRegistry.get('webhook');
  assert.ok(adapter, '默认注册表应含 webhook 适配器');
  assert.equal(accessRegistry.get('webhook'), adapter, '同类型 get 必须返回同一引用');
  const bound = accessRegistry.boundPlugins('webhook');
  assert.equal(bound.length, 2);
  assert.ok(bound.includes(httpProvider));
  assert.ok(bound.includes(wecom));
  assert.equal(adapter.attachedCount, 2);
  assert.equal(adapter.calls, 0);

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const first = hub.ingest(httpProvider, 'local', {
    messageId: 'webhook-http-b2',
    sessionId: 'conv-b2',
    sender: { id: 'user_a' },
    messageStr: 'hello webhook',
  });
  assert.equal(first.ok, true);
  assert.equal(adapter.calls, 1);
  const second = hub.ingest(wecom, 'wecom-main', {
    messageId: 'webhook-wecom-b2',
    sessionId: 'wecom-sess',
    sender: { id: 'user_b' },
    messageStr: 'hello wecom',
  });
  assert.equal(second.ok, true);
  assert.equal(adapter.calls, 2);
  assert.equal(emitted.length, 2);
  assert.equal(hub.stats().adapterCalls, 2);

  const entries = await messageLog.query({ accessType: 'webhook' });
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    assert.equal(entry.viaAdapter, true);
    assert.equal(entry.adapterType, 'webhook');
  }
  assert.deepEqual(
    entries.map((entry) => entry.channelId).sort(),
    ['http', 'wecom'],
  );
});

// ---------------------------------------------------------------------------
// c) 插件通过公共接口/协议接入，不依赖具体适配器
// ---------------------------------------------------------------------------

test('验收 c：所有 provider-* 与 fixture 插件源码不 import 具体适配器实现，且均显式声明 access', () => {
  const packagesDir = fileURLToPath(new URL('../../', import.meta.url));
  const providerDirs = readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('provider-'))
    .map((entry) => entry.name)
    .sort();
  assert.ok(providerDirs.length >= 18, `应扫描到全部 provider 包，实际 ${providerDirs.length}`);

  const fixturePath = join(packagesDir, 'access', 'tests', 'fixtures', 'fake-plugins.mjs');
  const files = [
    ...providerDirs.map((name) => ({
      name: `${name}/index.js`,
      path: join(packagesDir, name, 'index.js'),
      isProvider: true,
    })),
    { name: 'access/tests/fixtures/fake-plugins.mjs', path: fixturePath, isProvider: false },
  ];

  // 禁止 import packages/access、src/adapters 或任何适配器文件。
  const forbidden = /(^|\/)access(\/|$)|(^|\/)adapters(\/|$)|src\/adapters/;
  for (const file of files) {
    const source = readFileSync(file.path, 'utf8');
    const specifiers = [];
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      specifiers.push(match[1]);
    }
    for (const specifier of specifiers) {
      assert.ok(!forbidden.test(specifier), `${file.name} 不应依赖具体适配器：${specifier}`);
    }
  }

  // 迁移完成度：每个 provider 包入口都应显式声明 access（不是行为测试的替代）。
  for (const file of files.filter((item) => item.isProvider)) {
    const source = readFileSync(file.path, 'utf8');
    assert.match(source, /\baccess\s*:/, `${file.name} 应显式声明 access`);
  }

  // fixture 插件模块只依赖公共契约。
  const fixtureSource = readFileSync(fixturePath, 'utf8');
  assert.match(fixtureSource, /from ['"]\.\.\/\.\.\/\.\.\/contracts\/index\.js['"]/);
});

test('验收 c：注入替换实现的 http 适配器后，声明 http 的真实插件仍能正常路由', async () => {
  let adaptCalls = 0;
  const replacement = {
    type: 'http',
    apiVersion: '1.0',
    adaptInbound(input) {
      adaptCalls += 1;
      return { ok: true, draft: input.draft };
    },
  };
  const accessRegistry = createAccessAdapterRegistry({ adapters: [replacement] });
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({
    accessRegistry,
    messageLog,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const [provider] = createWeiboWebProviders({
    accounts: [{ id: 'weibo-friends', cookie: 'SUB=example' }],
  }, { fetchImpl: NO_FETCH, logger: { error() {} } });
  assert.equal(provider.access.type, 'http');

  hub.register(provider);
  assert.equal(accessRegistry.get('http'), replacement);
  assert.deepEqual(accessRegistry.boundPlugins('http'), [provider]);

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const result = hub.ingest(provider, 'weibo-friends', {
    messageId: 'replacement-m1',
    sessionId: 'sess-replacement',
    sender: { id: 'user_a' },
    messageStr: 'routed by replacement',
  });
  assert.equal(result.ok, true);
  assert.equal(adaptCalls, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].messageId, 'replacement-m1');
  assert.equal(emitted[0].channel, 'weibo_web');

  const entries = await messageLog.query({ accessType: 'http' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].viaAdapter, true);
  assert.equal(entries[0].adapterType, 'http');
  assert.equal(entries[0].messageId, 'replacement-m1');
});

// ---------------------------------------------------------------------------
// d) RPA 插件跳过第②层，直接进日志与 normalizeInbound
// ---------------------------------------------------------------------------

test('验收 d：fake RPA 插件跳过适配器（adapterCalls=0），日志 1 条并进入 normalizeInbound/onMessage', async () => {
  const adapterCalls = { http: 0, webhook: 0 };
  const accessRegistry = createAccessAdapterRegistry({
    adapters: [
      {
        type: 'http',
        adaptInbound({ draft }) {
          adapterCalls.http += 1;
          return { ok: true, draft };
        },
      },
      {
        type: 'webhook',
        adaptInbound({ draft }) {
          adapterCalls.webhook += 1;
          return { ok: true, draft };
        },
      },
    ],
  });
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({
    accessRegistry,
    messageLog,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const rpa = makeProvider({ id: 'rpa_demo', access: { type: 'rpa' } });
  hub.register(rpa);
  assert.equal(accessRegistry.has('rpa'), false);
  assert.deepEqual(accessRegistry.boundPlugins('rpa'), []);

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const result = hub.ingest(rpa, 'account_a', {
    messageId: 'rpa-m1',
    messageType: 'dm',
    sessionId: 'rpa-session',
    sender: { id: 'user_a', name: 'user_a' },
    messageStr: 'rpa inbound',
    timestamp: '2026-12-16T08:00:00.000Z',
    raw: { source: 'acceptance' },
  });

  // ingest 保持同步；RPA 跳过适配器；进入 normalizeInbound 与 onMessage。
  assert.equal(typeof result.then, 'undefined');
  assert.equal(result.ok, true);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].channel, 'rpa_demo');
  assert.equal(emitted[0].messageId, 'rpa-m1');
  assert.equal(emitted[0].messageType, 'dm');
  assert.equal(emitted[0].sessionKey, 'rpa_demo:dm:rpa-session');
  assert.equal(emitted[0].messageStr, 'rpa inbound');
  assert.equal(adapterCalls.http, 0);
  assert.equal(adapterCalls.webhook, 0);
  assert.equal(hub.stats().adapterCalls, 0);
  assert.equal(hub.stats().rpaBypass, 1);
  assert.equal(hub.stats().logCalls, 1);
  assert.equal(hub.stats().logFailures, 0);

  const entries = await messageLog.query({});
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.direction, 'inbound');
  assert.equal(entry.stage, 'ingress');
  assert.equal(entry.status, 'received');
  assert.equal(entry.channelId, 'rpa_demo');
  assert.equal(entry.accountId, 'account_a');
  assert.equal(entry.accessType, 'rpa');
  assert.equal(entry.viaAdapter, false);
  assert.equal(entry.adapterType, null);
  assert.equal(entry.messageId, 'rpa-m1');
  assert.equal(entry.sessionId, 'rpa-session');
  assert.equal(entry.messageType, 'dm');
  assert.equal(entry.senderId, 'user_a');
  assert.equal(entry.content, 'rpa inbound');

  // 动态 resolve 为 rpa 的插件同样跳过适配器；非 rpa 账号才走适配器。
  const hybrid = makeProvider({
    id: 'hybrid_demo',
    access: {
      type: 'http',
      capabilities: ['http', 'rpa'],
      resolve: ({ accountId }) => (accountId === 'ui' ? 'rpa' : 'http'),
    },
  });
  hub.register(hybrid);
  const uiResult = hub.ingest(hybrid, 'ui', {
    messageId: 'hybrid-ui-m1',
    sessionId: 'hybrid-ui-session',
    sender: { id: 'user_a' },
    messageStr: 'ui rpa',
  });
  assert.equal(uiResult.ok, true);
  assert.equal(adapterCalls.http, 0);
  const normalResult = hub.ingest(hybrid, 'normal', {
    messageId: 'hybrid-http-m1',
    sessionId: 'hybrid-http-session',
    sender: { id: 'user_a' },
    messageStr: 'normal http',
  });
  assert.equal(normalResult.ok, true);
  assert.equal(adapterCalls.http, 1);
  const hybridEntries = await messageLog.query({ channelId: 'hybrid_demo' });
  assert.equal(hybridEntries.length, 2);
  const hybridUiEntry = hybridEntries.find((item) => item.messageId === 'hybrid-ui-m1');
  const hybridHttpEntry = hybridEntries.find((item) => item.messageId === 'hybrid-http-m1');
  assert.equal(hybridUiEntry.accessType, 'rpa');
  assert.equal(hybridUiEntry.viaAdapter, false);
  assert.equal(hybridHttpEntry.accessType, 'http');
  assert.equal(hybridHttpEntry.viaAdapter, true);
  assert.equal(hub.stats().adapterCalls, 1);
  assert.equal(hub.stats().rpaBypass, 2);
});

test('验收 d：真实 wechat_selkies 的 access.resolve 区分 ui→rpa 与默认 export→http', async () => {
  const accessRegistry = createDefaultAccessRegistry();
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({
    accessRegistry,
    messageLog,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const [provider] = createWechatSelkiesProviders({
    accounts: [
      { id: 'selkies-export' },
      { id: 'selkies-ui', inboundMode: 'ui' },
    ],
  }, { fetchImpl: NO_FETCH, logger: { warn() {}, error() {} } });

  assert.equal(provider.access.type, 'http');
  assert.deepEqual([...provider.access.capabilities], ['http', 'rpa']);
  assert.equal(provider.access.resolve({ accountId: 'selkies-export' }), 'http');
  assert.equal(provider.access.resolve({ accountId: 'selkies-ui' }), 'rpa');
  // 无法读取账号配置时按默认 export 语义回退为 http。
  assert.equal(provider.access.resolve({ accountId: 'unknown-account' }), 'http');

  hub.register(provider);
  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const uiResult = hub.ingest(provider, 'selkies-ui', {
    messageId: 'selkies-rpa-m1',
    sessionId: 'wx-session-ui',
    sender: { id: 'user_a' },
    messageStr: 'rpa message',
  });
  assert.equal(uiResult.ok, true);
  assert.equal(accessRegistry.get('http').calls, 0);
  const exportResult = hub.ingest(provider, 'selkies-export', {
    messageId: 'selkies-http-m1',
    sessionId: 'wx-session-export',
    sender: { id: 'user_b' },
    messageStr: 'scan message',
  });
  assert.equal(exportResult.ok, true);
  assert.equal(accessRegistry.get('http').calls, 1);
  assert.equal(emitted.length, 2);

  const entries = await messageLog.query({ channelId: 'wechat_selkies' });
  assert.equal(entries.length, 2);
  const uiEntry = entries.find((item) => item.messageId === 'selkies-rpa-m1');
  const httpEntry = entries.find((item) => item.messageId === 'selkies-http-m1');
  assert.equal(uiEntry.accountId, 'selkies-ui');
  assert.equal(uiEntry.accessType, 'rpa');
  assert.equal(uiEntry.viaAdapter, false);
  assert.equal(uiEntry.adapterType, null);
  assert.equal(httpEntry.accountId, 'selkies-export');
  assert.equal(httpEntry.accessType, 'http');
  assert.equal(httpEntry.viaAdapter, true);
  assert.equal(httpEntry.adapterType, 'http');
  assert.equal(hub.stats().adapterCalls, 1);
  assert.equal(hub.stats().rpaBypass, 1);
});

// ---------------------------------------------------------------------------
// e) 普通路径与 RPA 路径消息都写入日志
// ---------------------------------------------------------------------------

test('验收 e：SQLite 日志后端记录普通 webhook 与 RPA 两条消息，字段与过滤正确', async () => {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TEMP_ROOT, 'acceptance-log-'));
  const dbPath = join(dir, 'message-logs.db');
  const messageLog = createMessageLog({ backend: 'sqlite', path: dbPath });
  await messageLog.init();
  try {
    const hub = createHub({ messageLog, now: () => FIXED_NOW, logger: { error() {} } });
    const [httpProvider] = createHttpProviders({
      accounts: [{ id: 'local', port: 0, path: '/inbound', token: '', replyUrl: '' }],
    });
    const [selkies] = createWechatSelkiesProviders({
      accounts: [{ id: 'selkies-ui', inboundMode: 'ui' }],
    }, { fetchImpl: NO_FETCH, logger: { warn() {}, error() {} } });
    hub.register(httpProvider);
    hub.register(selkies);

    const emitted = [];
    hub.onMessage((message) => emitted.push(message));
    const normal = hub.ingest(httpProvider, 'local', {
      messageId: 'sqlite-webhook-m1',
      messageType: 'dm',
      sessionId: 'sqlite-conv-1',
      sender: { id: 'user_a', name: 'user_a' },
      messageStr: 'normal path',
      timestamp: '2026-12-16T08:00:00.000Z',
      raw: { source: 'acceptance', token: 'must-not-be-logged' },
    });
    assert.equal(normal.ok, true);
    const rpa = hub.ingest(selkies, 'selkies-ui', {
      messageId: 'sqlite-rpa-m1',
      messageType: 'dm',
      sessionId: 'sqlite-conv-2',
      sender: { id: 'user_b', name: 'user_b' },
      messageStr: 'rpa path',
      timestamp: '2026-12-16T08:00:01.000Z',
    });
    assert.equal(rpa.ok, true);
    assert.equal(emitted.length, 2);

    await messageLog.flush();
    const entries = await messageLog.query({});
    assert.equal(entries.length, 2, '普通路径与 RPA 路径都应写入 SQLite 日志');
    assert.equal(messageLog.backend, 'sqlite');

    const normalEntry = entries.find((entry) => entry.messageId === 'sqlite-webhook-m1');
    const rpaEntry = entries.find((entry) => entry.messageId === 'sqlite-rpa-m1');
    assert.ok(normalEntry, '应查到普通路径日志');
    assert.ok(rpaEntry, '应查到 RPA 路径日志');

    assert.equal(normalEntry.channelId, 'http');
    assert.equal(normalEntry.accountId, 'local');
    assert.equal(normalEntry.accessType, 'webhook');
    assert.equal(normalEntry.viaAdapter, true);
    assert.equal(normalEntry.adapterType, 'webhook');
    assert.equal(normalEntry.direction, 'inbound');
    assert.equal(normalEntry.stage, 'ingress');
    assert.equal(normalEntry.status, 'received');
    assert.equal(normalEntry.sessionId, 'sqlite-conv-1');
    assert.equal(normalEntry.messageType, 'dm');
    assert.equal(normalEntry.senderId, 'user_a');
    assert.equal(normalEntry.content, 'normal path');

    assert.equal(rpaEntry.channelId, 'wechat_selkies');
    assert.equal(rpaEntry.accountId, 'selkies-ui');
    assert.equal(rpaEntry.accessType, 'rpa');
    assert.equal(rpaEntry.viaAdapter, false);
    assert.equal(rpaEntry.adapterType, null);
    assert.equal(rpaEntry.direction, 'inbound');
    assert.equal(rpaEntry.stage, 'ingress');
    assert.equal(rpaEntry.status, 'received');
    assert.equal(rpaEntry.sessionId, 'sqlite-conv-2');
    assert.equal(rpaEntry.messageType, 'dm');
    assert.equal(rpaEntry.senderId, 'user_b');
    assert.equal(rpaEntry.content, 'rpa path');

    // 敏感 raw 不落库。
    assert.ok(!JSON.stringify(entries).includes('must-not-be-logged'));

    const onlyAdapter = await messageLog.query({ viaAdapter: true });
    assert.equal(onlyAdapter.length, 1);
    assert.equal(onlyAdapter[0].messageId, 'sqlite-webhook-m1');
    const onlyRpa = await messageLog.query({ accessType: 'rpa' });
    assert.equal(onlyRpa.length, 1);
    assert.equal(onlyRpa[0].messageId, 'sqlite-rpa-m1');
    const sqliteRows = await messageLog.count({});
    assert.equal(sqliteRows, 2);
    assert.equal(hub.stats().logCalls, 2);
    assert.equal(hub.stats().logFailures, 0);
    assert.equal(messageLog.stats().failed, 0);
  } finally {
    await messageLog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('验收 e：memory 日志后端同样记录普通与 RPA 两条入站消息', async () => {
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const hub = createHub({ messageLog, now: () => FIXED_NOW, logger: { error() {} } });
  const [httpProvider] = createHttpProviders({
    accounts: [{ id: 'local', port: 0, path: '/inbound', token: '', replyUrl: '' }],
  });
  const rpaProvider = makeProvider({ id: 'rpa_memory_demo', access: { type: 'rpa' } });
  hub.register(httpProvider);
  hub.register(rpaProvider);
  const emitted = [];
  hub.onMessage((message) => emitted.push(message));

  const normal = hub.ingest(httpProvider, 'local', {
    messageId: 'memory-webhook-m1',
    sessionId: 'memory-conv-1',
    sender: { id: 'user_a' },
    messageStr: 'normal memory',
  });
  assert.equal(normal.ok, true);
  const rpa = hub.ingest(rpaProvider, 'account_a', {
    messageId: 'memory-rpa-m1',
    sessionId: 'memory-conv-2',
    sender: { id: 'user_b' },
    messageStr: 'rpa memory',
  });
  assert.equal(rpa.ok, true);
  assert.equal(emitted.length, 2);
  await messageLog.flush();

  const entries = await messageLog.query({});
  assert.equal(entries.length, 2);
  const normalEntry = entries.find((entry) => entry.messageId === 'memory-webhook-m1');
  const rpaEntry = entries.find((entry) => entry.messageId === 'memory-rpa-m1');
  assert.equal(normalEntry.accessType, 'webhook');
  assert.equal(normalEntry.viaAdapter, true);
  assert.equal(normalEntry.adapterType, 'webhook');
  assert.equal(normalEntry.channelId, 'http');
  assert.equal(normalEntry.accountId, 'local');
  assert.equal(rpaEntry.accessType, 'rpa');
  assert.equal(rpaEntry.viaAdapter, false);
  assert.equal(rpaEntry.adapterType, null);
  assert.equal(rpaEntry.channelId, 'rpa_memory_demo');
  assert.equal(rpaEntry.accountId, 'account_a');
});

// ---------------------------------------------------------------------------
// g) 现有消息类型适配层回归与对外消息协议兼容
// ---------------------------------------------------------------------------

test('验收 g：normalizeInbound 固定样本输出字段集合/类型与消息模型关键字段未变', () => {
  const provider = makeProvider();
  const draft = {
    messageId: 'msg-fixed-01',
    messageType: 'dm',
    sessionId: 'session-01',
    sender: { id: 'user_a', name: 'user_a' },
    messageStr: 'hello acceptance',
    segments: [{ type: 'text', text: 'hello acceptance' }],
    media: [{ kind: 'url', url: 'https://example.invalid/image.png' }],
    direction: 'inbound',
    isSelf: false,
    threadId: 'thread-01',
    timestamp: '2026-12-16T00:00:00.000Z',
    raw: { source: 'acceptance-fixed' },
  };
  const message = normalizeInbound(provider, 'account_a', draft, { now: () => FIXED_NOW });

  // 固定样本硬编码期望：不复制实现、不依赖实现内部辅助函数。
  assert.deepEqual(message, {
    platform: 'acceptance_platform',
    channel: 'acceptance_demo',
    way: 'protocol',
    accountId: 'account_a',
    messageType: 'dm',
    sessionId: 'session-01',
    sessionKey: 'acceptance_demo:dm:session-01',
    messageId: 'msg-fixed-01',
    sender: { id: 'user_a', name: 'user_a' },
    messageStr: 'hello acceptance',
    segments: [{ type: 'text', text: 'hello acceptance' }],
    media: [{ kind: 'url', url: 'https://example.invalid/image.png' }],
    direction: 'inbound',
    isSelf: false,
    threadId: 'thread-01',
    timestamp: '2026-12-16T00:00:00.000Z',
    raw: { source: 'acceptance-fixed' },
  });

  // 字段集合与消息模型关键字段保持不变（无多余/缺失字段）。
  assert.deepEqual(Object.keys(message), [
    'platform',
    'channel',
    'way',
    'accountId',
    'messageType',
    'sessionId',
    'sessionKey',
    'messageId',
    'sender',
    'messageStr',
    'segments',
    'media',
    'direction',
    'isSelf',
    'threadId',
    'timestamp',
    'raw',
  ]);
  assert.equal(typeof message.platform, 'string');
  assert.equal(typeof message.channel, 'string');
  assert.equal(typeof message.way, 'string');
  assert.equal(typeof message.accountId, 'string');
  assert.equal(typeof message.messageType, 'string');
  assert.equal(typeof message.sessionId, 'string');
  assert.equal(typeof message.sessionKey, 'string');
  assert.equal(typeof message.messageId, 'string');
  assert.equal(typeof message.sender, 'object');
  assert.equal(typeof message.sender.id, 'string');
  assert.equal(typeof message.messageStr, 'string');
  assert.ok(Array.isArray(message.segments));
  assert.ok(Array.isArray(message.media));
  assert.equal(typeof message.direction, 'string');
  assert.equal(typeof message.isSelf, 'boolean');
  assert.equal(typeof message.threadId, 'string');
  assert.equal(typeof message.timestamp, 'string');
  assert.equal(typeof message.raw, 'object');
});

test('验收 g：AMS 协议版本与 docs/ams-v1/examples 黄金样本经 normalizeInbound 保持兼容', () => {
  assert.equal(AMS_VERSION, '1.0');
  const provider = makeProvider();
  const examplesDir = new URL('../../../docs/ams-v1/examples/', import.meta.url);
  const sampleNames = readdirSync(examplesDir)
    .filter((name) => /^message-.*\.json$/.test(name))
    .sort();
  assert.ok(sampleNames.length >= 5, `应包含全部 AMS message 黄金样本，实际 ${sampleNames.length}`);

  for (const name of sampleNames) {
    const sample = JSON.parse(readFileSync(new URL(name, examplesDir), 'utf8'));
    assert.equal(sample.protocolVersion, '1.0', `${name} protocolVersion`);
    const draft = {
      messageId: sample.messageId,
      sessionId: sample.conversation.conversationId,
      messageType: sample.conversation.kind,
      sender: { id: sample.sender.nativeId, name: sample.sender.name },
      messageStr: sample.text,
      segments: sample.segments,
      segmentsFormat: 'ams',
      direction: sample.direction,
      isSelf: sample.sender.isSelf,
      threadId: sample.conversation.threadId,
      replyTo: sample.replyTo,
      extensions: sample.extensions,
      timestamp: sample.occurredAt,
      raw: {
        protocolVersion: sample.protocolVersion,
        connectionId: sample.connectionId,
        nativeId: sample.nativeId,
      },
    };
    const message = normalizeInbound(provider, 'account_a', draft, { now: () => FIXED_NOW });
    assert.equal(message.messageId, sample.messageId, `${name} messageId`);
    assert.equal(message.sessionId, sample.conversation.conversationId, `${name} sessionId`);
    assert.equal(
      message.sessionKey,
      `acceptance_demo:${sample.conversation.kind}:${sample.conversation.conversationId}`,
      `${name} sessionKey`,
    );
    assert.equal(message.messageType, sample.conversation.kind, `${name} messageType`);
    assert.equal(message.timestamp, sample.occurredAt, `${name} timestamp`);
    // AMS 文本由段确定性推导，必须与黄金样本 text 一致。
    assert.equal(message.messageStr, sample.text, `${name} messageStr`);
    assert.deepEqual(
      message.segments.map((segment) => segment.type),
      sample.segments.map((segment) => segment.type),
      `${name} segmentTypes`,
    );
    assert.equal(message.platform, 'acceptance_platform', `${name} platform`);
    assert.equal(message.channel, 'acceptance_demo', `${name} channel`);
    assert.equal(message.way, 'protocol', `${name} way`);
    assert.equal(message.accountId, 'account_a', `${name} accountId`);
    assert.equal(message.direction, sample.direction, `${name} direction`);
    assert.equal(message.raw.connectionId, sample.connectionId, `${name} raw.connectionId`);
    if (sample.replyTo) {
      assert.deepEqual(message.replyTo, sample.replyTo, `${name} replyTo`);
    }
  }
});
