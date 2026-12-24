import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WAY,
  STATUS,
  RISK,
  defineProvider,
  createHub,
} from '../index.js';

function makeProvider(overrides = {}) {
  return defineProvider({
    id: 'demo',
    label: '演示渠道',
    platform: '演示平台',
    way: WAY.official,
    status: STATUS.implemented,
    risk: RISK.none,
    login: { kind: 'credentials', hint: '测试用' },
    capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['acc1'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
    source: '测试',
    ...overrides,
  });
}

function makeEvent(overrides = {}) {
  return {
    eventId: 'evt-1',
    eventType: 'message.deleted',
    conversation: { kind: 'dm', nativeId: 'u1' },
    messageRef: { nativeId: 'm1' },
    occurredAt: '2026-12-10T00:00:00.000Z',
    data: { nativeId: 'm1' },
    ...overrides,
  };
}

test('ingestEvent：有效事件递增统计并通知 onEvent', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);
  const events = [];
  hub.onEvent((event) => events.push(event));

  const result = hub.ingestEvent(provider, 'acc1', makeEvent());

  assert.equal(result.ok, true);
  assert.equal(hub.stats().events, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].source.channelId, 'demo');
  assert.equal(events[0].data.nativeId, 'm1');
});

test('ingestEvent：缺 eventId 直接拒收并计数', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);

  const result = hub.ingestEvent(provider, 'acc1', makeEvent({ eventId: '' }));

  assert.equal(result.ok, false);
  assert.equal(result.problem, 'MISSING_EVENT_ID');
  assert.equal(hub.stats().eventsRejected, 1);
});

test('ingestEvent：重复 eventId 去重', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);
  const events = [];
  hub.onEvent((event) => events.push(event));

  assert.equal(hub.ingestEvent(provider, 'acc1', makeEvent()).ok, true);
  const duplicate = hub.ingestEvent(provider, 'acc1', makeEvent());

  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.problem, 'duplicate');
  assert.equal(events.length, 1);
  assert.equal(hub.stats().eventsDeduped, 1);
});

test('ingestEvent：非法 eventType 拒收', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);

  const result = hub.ingestEvent(provider, 'acc1', makeEvent({ eventType: 'NotAnEvent' }));

  assert.equal(result.ok, false);
  assert.equal(result.problem, 'INVALID_EVENT_TYPE');
  assert.equal(hub.stats().eventsRejected, 1);
});

test('ingestEvent：禁止用事件通道发送 message.created', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);

  const result = hub.ingestEvent(provider, 'acc1', makeEvent({ eventType: 'message.created' }));

  assert.equal(result.ok, false);
  assert.equal(result.problem, 'INVALID_EVENT_TYPE');
});

test('事件不会触发消息监听器，消息也不会触发事件监听器', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);
  const messages = [];
  const events = [];
  hub.onMessage((message) => messages.push(message));
  hub.onEvent((event) => events.push(event));

  hub.ingest(provider, 'acc1', {
    messageId: 'm1',
    messageType: 'dm',
    sessionId: 'u1',
    sender: { id: 'u1' },
    messageStr: '你好',
  });
  hub.ingestEvent(provider, 'acc1', makeEvent());

  assert.equal(messages.length, 1);
  assert.equal(events.length, 1);
});

test('startChannel：provider 可以通过 emit.event 上报事件', async () => {
  const hub = createHub();
  const provider = makeProvider({
    inbound: {
      async start(accountId, emit) {
        emit.event(makeEvent({ eventId: `evt-${accountId}` }));
      },
    },
  });
  hub.register(provider);
  const events = [];
  hub.onEvent((event) => events.push(event));

  const started = hub.startChannel('demo', 'acc1');
  assert.equal(started.ok, true);
  await started.promise;

  assert.equal(events.length, 1);
  assert.equal(events[0].eventId, 'evt-acc1');
});

test('defineProvider：capabilities.events 原样保留', () => {
  const provider = makeProvider({
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: [], outbound: [] },
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
    },
  });

  assert.deepEqual(provider.capabilities.events.receive, ['message.created', 'message.deleted']);
});

test('ingestEvent：无 store 时 source.connectionId 也有稳定值', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);
  const events = [];
  hub.onEvent((event) => events.push(event));

  hub.ingestEvent(provider, 'acc1', makeEvent());

  assert.equal(events[0].source.connectionId, 'demo:acc1');
});

test('ingestEvent：data 超过 32 KiB 拒收', () => {
  const hub = createHub();
  const provider = makeProvider();
  hub.register(provider);

  const result = hub.ingestEvent(provider, 'acc1', makeEvent({
    data: { blob: 'x'.repeat(33 * 1024) },
  }));

  assert.equal(result.ok, false);
  assert.equal(result.problem, 'EVENT_DATA_TOO_LARGE');
  assert.equal(hub.stats().eventsRejected, 1);
});

test('defineProvider：events.receive 必须是数组', () => {
  assert.throws(() => makeProvider({
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: [], outbound: [] },
      events: { receive: 'message.deleted' },
    },
  }), /events/);
});

test('defineProvider：events.interactions 非法值直接抛错', () => {
  assert.throws(() => makeProvider({
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: [], outbound: [] },
      events: { receive: [], interactions: ['poke'] },
    },
  }), /events/);
});
