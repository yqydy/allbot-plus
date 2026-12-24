// core 入站 pipeline 集成测试：普通路径、RPA 跳过、默认内存日志、strictLog、真实 provider 与出站日志。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub, defineProvider, normalizeInbound, STATUS, WAY } from '../index.js';
import { createDefaultAccessRegistry } from '../../access/index.js';
import { normalizeAccessDeclaration } from '../../contracts/index.js';
import { createMessageLog } from '../../message-log/index.js';
import { createHttpProviders } from '../../provider-http/index.js';

const FIXED_NOW = Date.parse('2026-12-16T08:00:00.000Z');

function providerSpec(overrides = {}) {
  return {
    id: 'demo',
    label: '演示渠道',
    platform: '演示平台',
    way: WAY.official,
    status: STATUS.implemented,
    login: { kind: 'credentials' },
    capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['acc1'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
    ...overrides,
  };
}

function makeProvider(overrides = {}) {
  return defineProvider(providerSpec(overrides));
}

function makeDraft(overrides = {}) {
  return {
    messageId: 'm1',
    messageType: 'dm',
    sessionId: 'u1',
    sender: { id: 'u1', name: 'user_a' },
    messageStr: 'hello',
    timestamp: '2026-12-16T00:00:00.000Z',
    raw: { source: 'test', token: 'should-not-be-logged' },
    ...overrides,
  };
}

test('defineProvider：access 归一化、冻结并保留 resolve；缺省为 custom', () => {
  const webhook = makeProvider({ access: { type: 'webhook', capabilities: ['webhook'], note: '回调' } });
  assert.equal(webhook.access.type, 'webhook');
  assert.deepEqual([...webhook.access.capabilities], ['webhook']);
  assert.equal(webhook.access.note, '回调');
  assert.ok(Object.isFrozen(webhook.access));
  assert.ok(Object.isFrozen(webhook.access.capabilities));

  // 未声明 access 的旧插件归一化为 custom，保证既有测试与 planned 登记兼容。
  const fallback = makeProvider();
  assert.equal(fallback.access.type, 'custom');
  assert.deepEqual([...fallback.access.capabilities], ['custom']);

  const resolved = makeProvider({
    access: {
      type: 'http',
      capabilities: ['http', 'rpa'],
      resolve: ({ accountId }) => (accountId === 'ui' ? 'rpa' : 'http'),
    },
  });
  assert.equal(typeof resolved.access.resolve, 'function');
  assert.equal(resolved.access.resolve({ accountId: 'ui' }), 'rpa');
  assert.equal(resolved.access.resolve({ accountId: 'acc1' }), 'http');

  // 字符串形态也被归一化为对象。
  const bare = makeProvider({ access: 'cli' });
  assert.equal(bare.access.type, 'cli');
  assert.deepEqual([...bare.access.capabilities], ['cli']);

  assert.throws(() => makeProvider({ access: { type: 'Bad Type' } }), /access\.type/);
  assert.throws(() => makeProvider({ access: { type: 'http', capabilities: ['rpa'] } }), /必须包含默认类型/);
});

test('普通路径：webhook 适配器 → 日志 → normalizeInbound/emit（同步）', async () => {
  const messageLog = createMessageLog({ backend: 'memory' });
  await messageLog.init();
  const accessRegistry = createDefaultAccessRegistry();
  const hub = createHub({
    messageLog,
    accessRegistry,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const provider = makeProvider({
    id: 'webhook_demo',
    access: { type: 'webhook', capabilities: ['webhook'] },
  });
  const unregister = hub.register(provider);
  assert.deepEqual(accessRegistry.boundPlugins('webhook'), [provider]);
  assert.equal(accessRegistry.get('webhook').attachedCount, 1);
  assert.equal(accessRegistry.get('webhook').calls, 0);

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const result = hub.ingest(provider, 'acc1', makeDraft());

  // ingest 必须保持同步。
  assert.equal(typeof result.then, 'undefined');
  assert.equal(result.ok, true);
  assert.equal(result.message.channel, 'webhook_demo');
  assert.equal(result.message.messageId, 'm1');
  assert.equal(result.message.sessionKey, 'webhook_demo:dm:u1');
  assert.equal(result.message.sender.id, 'u1');
  assert.equal(result.message.messageStr, 'hello');
  assert.equal(result.message.direction, 'inbound');
  // 与修改前 normalizeInbound 输出保持一致。
  assert.deepEqual(
    result.message,
    normalizeInbound(provider, 'acc1', makeDraft(), { now: () => FIXED_NOW }),
  );
  assert.deepEqual(emitted, [result.message]);
  assert.equal(accessRegistry.get('webhook').calls, 1);

  const entries = await messageLog.query({});
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.direction, 'inbound');
  assert.equal(entry.stage, 'ingress');
  assert.equal(entry.status, 'received');
  assert.equal(entry.channelId, 'webhook_demo');
  assert.equal(entry.accountId, 'acc1');
  assert.equal(entry.accessType, 'webhook');
  assert.equal(entry.viaAdapter, true);
  assert.equal(entry.adapterType, 'webhook');
  assert.equal(entry.messageId, 'm1');
  assert.equal(entry.sessionId, 'u1');
  assert.equal(entry.messageType, 'dm');
  assert.equal(entry.senderId, 'u1');
  assert.equal(entry.senderName, 'user_a');
  assert.deepEqual(entry.segmentTypes, []);
  assert.equal(entry.content, 'hello');
  assert.equal(entry.contentLength, 5);
  // raw 与敏感字段不落库。
  assert.ok(!JSON.stringify(entry).includes('should-not-be-logged'));

  const stats = hub.stats();
  assert.equal(stats.inbound, 1);
  assert.equal(stats.rejected, 0);
  assert.equal(stats.ingress, 1);
  assert.equal(stats.adapterCalls, 1);
  assert.equal(stats.rpaBypass, 0);
  assert.equal(stats.logCalls, 1);
  assert.equal(stats.logged, 1);
  assert.equal(stats.logFailures, 0);
  assert.equal(stats.byAccessType.webhook, 1);

  const channel = hub.channels().find((item) => item.id === 'webhook_demo');
  assert.equal(channel.access.type, 'webhook');
  assert.deepEqual([...channel.access.capabilities], ['webhook']);
  assert.doesNotThrow(() => JSON.stringify(channel));

  // unregister 时解除适配器绑定。
  unregister();
  assert.deepEqual(accessRegistry.boundPlugins('webhook'), []);
  assert.equal(accessRegistry.get('webhook').attachedCount, 0);
});

test('RPA 路径：跳过适配器、记录日志并正常 normalizeInbound/emit', async () => {
  const messageLog = createMessageLog({ backend: 'memory' });
  const accessRegistry = createDefaultAccessRegistry();
  const hub = createHub({
    messageLog,
    accessRegistry,
    now: () => FIXED_NOW,
    logger: { error() {} },
  });
  const rpa = makeProvider({ id: 'rpa_demo', access: { type: 'rpa' } });
  hub.register(rpa);
  assert.equal(accessRegistry.has('rpa'), false);
  assert.equal(accessRegistry.bindPlugin(rpa), null);
  assert.deepEqual(accessRegistry.boundPlugins('rpa'), []);

  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const result = hub.ingest(rpa, 'acc1', makeDraft({ messageId: 'rpa-m1' }));

  assert.equal(result.ok, true);
  assert.equal(result.message.channel, 'rpa_demo');
  assert.equal(result.message.messageId, 'rpa-m1');
  assert.equal(emitted.length, 1);

  const entries = await messageLog.query({ accessType: 'rpa' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].accessType, 'rpa');
  assert.equal(entries[0].viaAdapter, false);
  assert.equal(entries[0].adapterType, null);
  assert.equal(entries[0].messageId, 'rpa-m1');
  assert.equal(entries[0].status, 'received');

  const stats = hub.stats();
  assert.equal(stats.adapterCalls, 0);
  assert.equal(stats.rpaBypass, 1);
  assert.equal(stats.logCalls, 1);
  assert.equal(stats.logged, 1);
  assert.equal(stats.byAccessType.rpa, 1);
  for (const [, adapter] of accessRegistry.entries()) {
    assert.equal(adapter.calls, 0);
  }

  // 动态 resolve：按账号在 rpa/http 间切换，普通账号仍经过适配器。
  const hybrid = makeProvider({
    id: 'hybrid_demo',
    access: {
      type: 'http',
      capabilities: ['http', 'rpa'],
      resolve: ({ accountId }) => (accountId === 'ui' ? 'rpa' : 'http'),
    },
  });
  hub.register(hybrid);
  assert.equal(accessRegistry.get('http').calls, 0);
  const uiResult = hub.ingest(hybrid, 'ui', makeDraft({ messageId: 'hybrid-ui' }));
  assert.equal(uiResult.ok, true);
  assert.equal(accessRegistry.get('http').calls, 0);
  const httpResult = hub.ingest(hybrid, 'acc1', makeDraft({ messageId: 'hybrid-http' }));
  assert.equal(httpResult.ok, true);
  assert.equal(accessRegistry.get('http').calls, 1);

  const hybridEntries = await messageLog.query({ channelId: 'hybrid_demo' });
  const uiEntry = hybridEntries.find((entry) => entry.messageId === 'hybrid-ui');
  const httpEntry = hybridEntries.find((entry) => entry.messageId === 'hybrid-http');
  assert.equal(uiEntry.accessType, 'rpa');
  assert.equal(uiEntry.viaAdapter, false);
  assert.equal(uiEntry.adapterType, null);
  assert.equal(httpEntry.accessType, 'http');
  assert.equal(httpEntry.viaAdapter, true);
  assert.equal(httpEntry.adapterType, 'http');
  assert.equal(hub.stats().rpaBypass, 2);
  assert.equal(hub.stats().adapterCalls, 1);
});

test('真实 provider：createHttpProviders 声明未变且可经 Hub.ingest 处理', async () => {
  const messageLog = createMessageLog({ backend: 'memory' });
  const accessRegistry = createDefaultAccessRegistry();
  const hub = createHub({ messageLog, accessRegistry, now: () => FIXED_NOW, logger: { error() {} } });
  const [provider] = createHttpProviders({
    accounts: [{ id: 'local', port: 0, path: '/inbound', token: '', replyUrl: '' }],
  });
  assert.ok(provider);
  assert.equal(provider.access.type, 'webhook');
  assert.deepEqual([...provider.access.capabilities], ['webhook']);
  assert.deepEqual([...normalizeAccessDeclaration(provider.access).capabilities], ['webhook']);

  hub.register(provider);
  assert.deepEqual(accessRegistry.boundPlugins('webhook'), [provider]);
  const emitted = [];
  hub.onMessage((message) => emitted.push(message));
  const result = hub.ingest(provider, 'local', {
    id: 'http-m1',
    conversationId: 'conv-1',
    text: 'hi from http',
    senderId: 'user_a',
  });

  assert.equal(typeof result.then, 'undefined');
  assert.equal(result.ok, true);
  assert.equal(result.message.channel, 'http');
  assert.equal(result.message.platform, '任意系统');
  assert.equal(result.message.sessionKey, 'http:dm:conv-1');
  assert.equal(result.message.messageStr, 'hi from http');
  assert.equal(result.message.sender.id, 'user_a');
  assert.equal(emitted.length, 1);

  const [entry] = await messageLog.query({ channelId: 'http' });
  assert.equal(entry.accessType, 'webhook');
  assert.equal(entry.viaAdapter, true);
  assert.equal(entry.adapterType, 'webhook');
  assert.equal(entry.messageId, 'http-m1');
});

test('默认日志可用；strictLog 日志失败时拒收，非严格模式放行', async () => {
  const provider = makeProvider({ id: 'default_demo', access: { type: 'webhook' } });

  // 未传 messageLog / accessRegistry 时使用内存日志与默认适配器，不抛错。
  const defaultHub = createHub({ now: () => FIXED_NOW });
  defaultHub.register(provider);
  assert.equal(defaultHub.channels()[0].access.type, 'webhook');
  const defaultResult = defaultHub.ingest(provider, 'acc1', makeDraft());
  assert.equal(defaultResult.ok, true);
  assert.equal(defaultHub.stats().logged, 1);
  assert.equal(defaultHub.stats().logFailures, 0);

  // 注入失败的日志实现：strictLog 时拒收且不 emit。
  const calls = [];
  const failingLog = {
    record(entry) {
      calls.push(entry);
      return { ok: false, error: 'LOG_WRITE_FAILED' };
    },
  };
  const errors = [];
  const strictHub = createHub({
    messageLog: failingLog,
    strictLog: true,
    logger: { error: (...args) => errors.push(args) },
  });
  strictHub.register(provider);
  const strictEmitted = [];
  strictHub.onMessage((message) => strictEmitted.push(message));
  const strictResult = strictHub.ingest(provider, 'acc1', makeDraft());
  assert.deepEqual(strictResult, { ok: false, problem: 'LOG_ERROR' });
  assert.equal(strictHub.stats().rejected, 1);
  assert.equal(strictHub.stats().inbound, 0);
  assert.equal(strictHub.stats().logCalls, 1);
  assert.equal(strictHub.stats().logFailures, 1);
  assert.equal(strictEmitted.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].accessType, 'webhook');
  assert.ok(errors.length > 0);

  // 默认 fail-open：日志失败不阻塞主链路，但可观测。
  const lenientHub = createHub({
    messageLog: failingLog,
    logger: { error() {} },
  });
  lenientHub.register(provider);
  const lenientEmitted = [];
  lenientHub.onMessage((message) => lenientEmitted.push(message));
  const lenientResult = lenientHub.ingest(provider, 'acc1', makeDraft());
  assert.equal(lenientResult.ok, true);
  assert.equal(lenientResult.message.messageId, 'm1');
  assert.equal(lenientHub.stats().logFailures, 1);
  assert.equal(lenientHub.stats().inbound, 1);
  assert.equal(lenientEmitted.length, 1);
  assert.equal(calls.length, 2);
});

test('register：拒绝无适配器类型；replace/unregister 正确解绑；resolve 异常拒收', async () => {
  const accessRegistry = createDefaultAccessRegistry();
  const messageLog = createMessageLog({ backend: 'memory' });
  const hub = createHub({ accessRegistry, messageLog, logger: { error() {} } });

  const unknown = makeProvider({ id: 'mqtt_demo', access: { type: 'mqtt' } });
  assert.throws(() => hub.register(unknown), /NO_ACCESS_ADAPTER/);
  assert.equal(hub.channels().length, 0);

  const mixed = makeProvider({
    id: 'mixed_demo',
    access: { type: 'http', capabilities: ['http', 'mqtt'] },
  });
  assert.throws(() => hub.register(mixed), /NO_ACCESS_ADAPTER/);
  assert.equal(hub.channels().length, 0);

  // 非法 access 声明直接抛错，不进入注册表。
  const invalid = { ...makeProvider({ id: 'invalid_demo' }), access: { type: 'Bad Type' } };
  assert.throws(() => hub.register(invalid), /access\.type/);
  assert.equal(hub.channels().length, 0);

  const first = makeProvider({ id: 'replace_demo', access: { type: 'http' } });
  hub.register(first);
  assert.deepEqual(accessRegistry.boundPlugins('http'), [first]);
  assert.equal(accessRegistry.get('http').attachedCount, 1);
  const second = makeProvider({
    id: 'replace_demo',
    access: { type: 'http' },
    accounts: {
      listAccountIds: () => ['acc1', 'acc2'],
      resolveAccount: (id) => ({ id }),
    },
  });
  hub.register(second, { replace: true });
  assert.deepEqual(accessRegistry.boundPlugins('http'), [second]);
  assert.equal(accessRegistry.get('http').attachedCount, 1);
  assert.equal(hub.channels().length, 1);
  assert.throws(() => hub.register(makeProvider({ id: 'replace_demo' })), /重复/);
  hub.unregister('replace_demo');
  assert.deepEqual(accessRegistry.boundPlugins('http'), []);
  assert.equal(hub.channels().length, 0);

  // resolve 抛错或返回非法值：ingest 不抛异常，返回 ACCESS_ERROR 并计入 rejected。
  const brokenResolve = makeProvider({
    id: 'broken_resolve',
    access: { type: 'http', resolve() { throw new Error('boom'); } },
  });
  hub.register(brokenResolve);
  const rejected = hub.ingest(brokenResolve, 'acc1', makeDraft());
  assert.deepEqual(rejected, { ok: false, problem: 'ACCESS_ERROR' });
  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 0);
  // resolve 失败发生在日志层之前，不产生日志。
  assert.equal(hub.stats().logCalls, 0);
  const entries = await messageLog.query({});
  assert.equal(entries.length, 0);

  const outOfRange = makeProvider({
    id: 'out_of_range',
    access: { type: 'http', capabilities: ['http'], resolve: () => 'rpa' },
  });
  hub.register(outOfRange);
  assert.deepEqual(hub.ingest(outOfRange, 'acc1', makeDraft()), { ok: false, problem: 'ACCESS_ERROR' });
});

test('出站日志：send 成功/失败均尽力记录，不影响返回值', async () => {
  const messageLog = createMessageLog({ backend: 'memory' });
  let fail = false;
  const provider = makeProvider({
    id: 'send_demo',
    access: { type: 'webhook' },
    outbound: {
      async sendText() {
        return fail
          ? { ok: false, error: 'boom', code: 'SEND_FAILED', retryable: false }
          : { ok: true, platformMessageId: 'platform-1' };
      },
    },
  });
  const hub = createHub({ messageLog, logger: { error() {} } });
  hub.register(provider);

  const ok = await hub.send('send_demo', 'acc1', { messageType: 'dm', id: 'peer_a' }, { text: 'reply text' });
  assert.equal(ok.ok, true);
  assert.equal(ok.platformMessageId, 'platform-1');
  fail = true;
  const failed = await hub.send('send_demo', 'acc1', { messageType: 'dm', id: 'peer_a' }, { text: 'reply text' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'boom');
  assert.equal(hub.stats().outbound, 1);
  assert.equal(hub.stats().failed, 1);
  await messageLog.flush();

  const entries = await messageLog.query({ direction: 'outbound' });
  assert.equal(entries.length, 2);
  const sent = entries.find((entry) => entry.status === 'sent');
  const failedEntry = entries.find((entry) => entry.status === 'failed');
  assert.ok(sent);
  assert.ok(failedEntry);
  for (const entry of [sent, failedEntry]) {
    assert.equal(entry.direction, 'outbound');
    assert.equal(entry.stage, 'outbound');
    assert.equal(entry.channelId, 'send_demo');
    assert.equal(entry.accountId, 'acc1');
    assert.equal(entry.accessType, 'webhook');
    assert.equal(entry.viaAdapter, true);
    assert.equal(entry.adapterType, 'webhook');
    assert.equal(entry.sessionId, 'peer_a');
    assert.equal(entry.messageType, 'dm');
    assert.equal(entry.content, 'reply text');
    assert.equal(entry.contentLength, 'reply text'.length);
  }
  assert.equal(sent.messageId, 'platform-1');
  assert.equal(sent.errorCode, null);
  assert.equal(failedEntry.errorCode, 'SEND_FAILED');

  // 出站日志记录抛错也不能影响 send 的返回值。
  let recordCalls = 0;
  const brokenLog = {
    record() {
      recordCalls += 1;
      throw new Error('LOG_BROKEN');
    },
  };
  const hubWithBrokenLog = createHub({ messageLog: brokenLog, logger: { error() {} } });
  const okProvider = makeProvider({
    id: 'ok_demo',
    access: { type: 'webhook' },
    outbound: { async sendText() { return { ok: true, platformMessageId: 'platform-2' }; } },
  });
  hubWithBrokenLog.register(okProvider);
  const sentAgain = await hubWithBrokenLog.send(
    'ok_demo',
    'acc1',
    { messageType: 'dm', id: 'peer_a' },
    { text: 'still ok' },
  );
  assert.equal(sentAgain.ok, true);
  assert.equal(sentAgain.platformMessageId, 'platform-2');
  assert.equal(recordCalls, 1);
});
