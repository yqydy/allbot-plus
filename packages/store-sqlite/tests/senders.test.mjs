import test from 'node:test';
import assert from 'node:assert/strict';

import { openStore } from '../index.js';

function inbound(store, overrides = {}) {
  return store.recordInbound({
    tenantId: 'default',
    userId: 'default',
    providerId: 'demo',
    accountId: 'acc1',
    conversation: { kind: 'group', nativeId: 'g1' },
    message: {
      nativeId: 'm1',
      direction: 'inbound',
      senderId: 'u1',
      senderName: '张三',
      text: 'hi',
      receivedAt: 1,
      ...overrides.message,
    },
    ...overrides,
  });
}

test('updateSenderName：补全同会话同发送者的旧消息昵称', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const first = inbound(store, {
      message: { nativeId: 'm1', senderId: 'u1', senderName: 'u1', text: 'hi', receivedAt: 1 },
    });
    inbound(store, {
      message: { nativeId: 'm2', senderId: 'u1', senderName: '张三', text: 'again', receivedAt: 2 },
    });

    const updated = store.updateSenderName({
      tenantId: 'default',
      conversationId: first.conversationId,
      senderId: 'u1',
      name: '张三',
    });

    assert.equal(updated, 1);
    const messages = store.listMessages({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    assert.equal(messages.find((message) => message.nativeId === 'm1').senderName, '张三');
  } finally {
    store.close();
  }
});

test('listConversationSenders：按会话返回最近发言的入站发送者', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const first = inbound(store);
    inbound(store, { message: { nativeId: 'm2', senderId: 'u2', senderName: '李四', text: 'hey', receivedAt: 2 } });
    inbound(store, { message: { nativeId: 'm3', senderId: 'u1', senderName: '张三', text: 'again', receivedAt: 3 } });

    const senders = store.listConversationSenders({
      tenantId: 'default',
      conversationId: first.conversationId,
    });

    assert.deepEqual(senders, [
      { senderId: 'u1', name: '张三' },
      { senderId: 'u2', name: '李四' },
    ]);
  } finally {
    store.close();
  }
});
