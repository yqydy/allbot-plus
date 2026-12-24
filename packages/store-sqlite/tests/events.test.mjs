import test from 'node:test';
import assert from 'node:assert/strict';

import { openStore } from '../index.js';
import { WAY, RISK, defineProvider, createHub } from '../../core/index.js';

function makeProvider() {
  return defineProvider({
    id: 'demo',
    label: '演示渠道',
    platform: '演示平台',
    way: WAY.official,
    risk: RISK.none,
    login: { kind: 'credentials', hint: '测试' },
    capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['acc1'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
    source: '测试',
  });
}

function eventInput(overrides = {}) {
  return {
    tenantId: 'default',
    userId: 'default',
    providerId: 'demo',
    accountId: 'acc1',
    eventId: 'evt-1',
    eventType: 'message.deleted',
    data: { nativeId: 'm1' },
    occurredAt: '2026-12-10T00:00:00.000Z',
    receivedAt: Date.parse('2026-12-10T00:00:01.000Z'),
    ...overrides,
  };
}

test('recordEvent：写入 event_log 并自动建立连接', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const result = store.recordEvent(eventInput());

    assert.equal(result.ok, true);
    assert.equal(typeof result.eventCursor, 'number');
    const stats = store.stats();
    assert.equal(stats.events, 1);
    assert.equal(stats.connections, 1);
    assert.equal(stats.messages, 0);
    assert.equal(stats.conversations, 0);

    const events = store.listEvents({ tenantId: 'default', limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, 'message.deleted');
    assert.equal(events[0].payload.data.nativeId, 'm1');
  } finally {
    store.close();
  }
});

test('recordEvent：重复 event_id 去重', () => {
  const store = openStore({ path: ':memory:' });
  try {
    assert.equal(store.recordEvent(eventInput()).ok, true);
    const duplicate = store.recordEvent(eventInput());

    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal(store.stats().events, 1);
  } finally {
    store.close();
  }
});

test('recordEvent：已有会话时关联 conversation_id', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const connection = store.ensureConnection({
      tenantId: 'default',
      userId: 'default',
      providerId: 'demo',
      accountId: 'acc1',
    });
    const conversation = store.ensureConversation({
      tenantId: 'default',
      connectionId: connection.id,
      kind: 'dm',
      nativeId: 'u1',
    });

    const result = store.recordEvent(eventInput({
      conversation: { kind: 'dm', nativeId: 'u1' },
    }));

    assert.equal(result.ok, true);
    assert.equal(result.conversationId, conversation.id);
    const events = store.listEvents({ tenantId: 'default', limit: 10 });
    assert.equal(events[0].conversationId, conversation.id);
  } finally {
    store.close();
  }
});

test('pruneEvents：只清理早于阈值且非保留类型的事件', () => {
  const store = openStore({ path: ':memory:' });
  try {
    store.recordEvent(eventInput({
      eventId: 'old-event',
      eventType: 'reaction.created',
      receivedAt: Date.parse('2026-12-01T00:00:00.000Z'),
    }));
    store.recordEvent(eventInput({
      eventId: 'new-event',
      eventType: 'reaction.created',
      receivedAt: Date.parse('2026-12-10T00:00:00.000Z'),
    }));

    const pruned = store.pruneEvents({
      tenantId: 'default',
      before: Date.parse('2026-12-05T00:00:00.000Z'),
    });

    assert.equal(pruned.ok, true);
    assert.equal(pruned.deleted, 1);
    const events = store.listEvents({ tenantId: 'default', limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.eventId, 'new-event');
  } finally {
    store.close();
  }
});

test('core + store：事件写入 event_log，不生成消息或会话', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const hub = createHub({ store });
    const provider = makeProvider();
    hub.register(provider);
    const events = [];
    hub.onEvent((event) => events.push(event));

    const result = hub.ingestEvent(provider, 'acc1', {
      eventId: 'evt-core-1',
      eventType: 'message.deleted',
      occurredAt: '2026-12-10T00:00:00.000Z',
      data: { nativeId: 'm1' },
    });

    assert.equal(result.ok, true);
    assert.equal(events.length, 1);
    const stored = store.listEvents({ tenantId: 'default', limit: 10 });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].eventType, 'message.deleted');
    assert.equal(store.stats().messages, 0);
    assert.equal(store.stats().conversations, 0);
  } finally {
    store.close();
  }
});

test('recordEvent：data 合并解析出的 messageId 与 occurredAt', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const inbound = store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'demo',
      accountId: 'acc1',
      conversation: { kind: 'dm', nativeId: 'u1' },
      message: {
        nativeId: 'm1',
        direction: 'inbound',
        senderId: 'u1',
        text: '你好',
        receivedAt: Date.parse('2026-12-09T23:59:00.000Z'),
      },
    });
    assert.equal(inbound.ok, true);

    const result = store.recordEvent(eventInput({
      eventId: 'deleted-1',
      conversation: { kind: 'dm', nativeId: 'u1' },
      messageRef: { nativeId: 'm1' },
      occurredAt: '2026-12-10T00:00:00.000Z',
      data: { nativeId: 'm1' },
    }));

    assert.equal(result.ok, true);
    const stored = store.listEvents({ tenantId: 'default', limit: 10 })
      .find((event) => event.payload.eventId === 'deleted-1');
    assert.equal(stored.payload.data.messageId, inbound.messageId);
    assert.equal(stored.payload.data.occurredAt, '2026-12-10T00:00:00.000Z');
  } finally {
    store.close();
  }
});

test('recordEvent：缺少 tenantId/userId 直接抛错', () => {
  const store = openStore({ path: ':memory:' });
  try {
    assert.throws(() => store.recordEvent({
      providerId: 'demo',
      accountId: 'acc1',
      eventId: 'e1',
      eventType: 'message.deleted',
      data: {},
    }), /tenantId/);
    assert.throws(() => store.recordEvent({
      tenantId: 'default',
      providerId: 'demo',
      accountId: 'acc1',
      eventId: 'e1',
      eventType: 'message.deleted',
      data: {},
    }), /userId/);
  } finally {
    store.close();
  }
});

test('pruneEvents：保留 message.created 与 command.status', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const old = Date.parse('2026-12-01T00:00:00.000Z');
    store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'demo',
      accountId: 'acc1',
      eventId: 'msg-created-old',
      conversation: { kind: 'dm', nativeId: 'u1' },
      message: { nativeId: 'm1', direction: 'inbound', senderId: 'u1', text: 'hi', receivedAt: old },
    });
    store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'demo',
      accountId: 'acc1',
      eventId: 'cmd-status-old',
      eventType: 'command.status',
      conversation: { kind: 'dm', nativeId: 'u1' },
      message: { nativeId: 'm2', direction: 'outbound', senderId: 'self', text: 'ok', receivedAt: old },
    });
    store.recordEvent(eventInput({
      eventId: 'reaction-old',
      eventType: 'reaction.created',
      receivedAt: old,
    }));

    const pruned = store.pruneEvents({
      tenantId: 'default',
      before: Date.parse('2026-12-05T00:00:00.000Z'),
    });

    assert.equal(pruned.ok, true);
    assert.equal(pruned.deleted, 1);
    const types = store.listEvents({ tenantId: 'default', limit: 20 }).map((event) => event.eventType);
    assert.ok(types.includes('message.created'));
    assert.ok(types.includes('command.status'));
    assert.ok(!types.includes('reaction.created'));
  } finally {
    store.close();
  }
});

test('core + store：重复事件去重并计数', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const hub = createHub({ store });
    const provider = makeProvider();
    hub.register(provider);
    const events = [];
    hub.onEvent((event) => events.push(event));

    assert.equal(hub.ingestEvent(provider, 'acc1', {
      eventId: 'dup-1',
      eventType: 'message.deleted',
      data: { nativeId: 'm1' },
    }).ok, true);
    const duplicate = hub.ingestEvent(provider, 'acc1', {
      eventId: 'dup-1',
      eventType: 'message.deleted',
      data: { nativeId: 'm1' },
    });

    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.problem, 'duplicate');
    assert.equal(events.length, 1);
    assert.equal(hub.stats().eventsDeduped, 1);
  } finally {
    store.close();
  }
});
