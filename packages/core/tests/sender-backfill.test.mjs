import test from 'node:test';
import assert from 'node:assert/strict';

import { WAY, RISK, defineProvider, createHub } from '../index.js';
import { openStore } from '../../store-sqlite/index.js';

function makeProvider() {
  return defineProvider({
    id: 'demo',
    label: '演示渠道',
    platform: '演示平台',
    way: WAY.official,
    risk: RISK.none,
    login: { kind: 'credentials', hint: '测试' },
    capabilities: { chatTypes: ['dm', 'group'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['acc1'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
    source: '测试',
  });
}

function draft(overrides = {}) {
  return {
    messageId: 'm1',
    messageType: 'group',
    sessionId: 'g1',
    sender: { id: 'u1', name: 'u1' },
    messageStr: '你好',
    segments: [{ type: 'text', text: '你好' }],
    timestamp: '2026-12-10T00:00:00.000Z',
    raw: {},
    ...overrides,
  };
}

test('core + store：后续消息的昵称回填同一发送者的旧消息', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const hub = createHub({ store });
    const provider = makeProvider();
    hub.register(provider);

    hub.ingest(provider, 'acc1', draft({ messageId: 'm1', sender: { id: 'u1', name: 'u1' } }));
    hub.ingest(provider, 'acc1', draft({ messageId: 'm2', sender: { id: 'u1', name: '张三' } }));

    const conversation = store.listConversations({ tenantId: 'default' })[0];
    const messages = store.listMessages({
      tenantId: 'default',
      conversationId: conversation.id,
    });
    const first = messages.find((message) => message.nativeId === 'm1');
    assert.equal(first.senderName, '张三');
  } finally {
    store.close();
  }
});
