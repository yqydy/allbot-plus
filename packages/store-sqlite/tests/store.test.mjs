import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStore } from '../index.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function makeDir() {
  return mkdtempSync(join(ROOT, 'temp', 'store-test-'));
}

function setup({ file = false } = {}) {
  const dir = makeDir();
  const path = file ? join(dir, 'allbot.db') : ':memory:';
  let nowMs = 1_000_000;
  const store = openStore({ path, now: () => nowMs });
  return {
    store,
    path,
    dir,
    advance(ms) { nowMs += ms; },
    now() { return nowMs; },
    cleanup() {
      try { store.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function inbound(overrides = {}) {
  return {
    tenantId: 't1',
    userId: 'u1',
    providerId: 'onebot',
    accountId: 'qq-main',
    connectionId: 'conn-1',
    eventId: 'e1',
    eventType: 'message.created',
    conversation: { kind: 'dm', nativeId: 'c1', threadId: null },
    message: {
      nativeId: 'm1',
      direction: 'inbound',
      senderId: 'u1',
      senderName: '张三',
      text: '你好',
      segments: [{ type: 'text', text: '你好' }],
      media: [],
      occurredAt: '2026-11-13T00:00:00.000Z',
    },
    ...overrides,
  };
}

function command(overrides = {}) {
  return {
    tenantId: 't1',
    botAppId: 'cli',
    idempotencyKey: 'key-1',
    action: 'message.send',
    target: { connectionId: 'conn-1', conversationId: 'conv-1' },
    payload: { segments: [{ type: 'text', text: '回复' }] },
    ...overrides,
  };
}

test('store：打开时创建默认 tenant / user', () => {
  const ctx = setup();
  try {
    assert.ok(ctx.store.getTenant('default'));
    assert.ok(ctx.store.getUser('default'));
  } finally {
    ctx.cleanup();
  }
});

test('store：recordInbound 写入会话、消息与事件', () => {
  const ctx = setup();
  try {
    const result = ctx.store.recordInbound(inbound());

    assert.equal(result.ok, true);
    assert.equal(typeof result.messageId, 'string');
    assert.equal(typeof result.conversationId, 'string');
    assert.equal(typeof result.eventCursor, 'number');
    assert.equal(ctx.store.listMessages({ tenantId: 't1', conversationId: result.conversationId }).length, 1);
    assert.equal(ctx.store.listEvents({ tenantId: 't1' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：同一 event 重复投递只保留一条', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.recordInbound(inbound()).ok, true);
    const second = ctx.store.recordInbound(inbound());

    assert.equal(second.ok, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.reason, 'duplicate_event');
    assert.equal(ctx.store.listMessages({ tenantId: 't1' }).length, 1);
    assert.equal(ctx.store.listEvents({ tenantId: 't1' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：同一消息不同 event 不重复写消息或事件', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.recordInbound(inbound()).ok, true);
    const second = ctx.store.recordInbound(inbound({ eventId: 'e2' }));

    assert.equal(second.ok, false);
    assert.equal(second.reason, 'duplicate_message');
    assert.equal(ctx.store.listMessages({ tenantId: 't1' }).length, 1);
    assert.equal(ctx.store.listEvents({ tenantId: 't1' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：不同 tenant 相同原生会话 ID 不串', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.recordInbound(inbound({ tenantId: 't1', userId: 'u1', connectionId: 'conn-1' })).ok, true);
    assert.equal(ctx.store.recordInbound(inbound({ tenantId: 't2', userId: 'u2', connectionId: 'conn-2' })).ok, true);

    assert.equal(ctx.store.listMessages({ tenantId: 't1' }).length, 1);
    assert.equal(ctx.store.listMessages({ tenantId: 't2' }).length, 1);
    assert.equal(ctx.store.listEvents({ tenantId: 't1' }).length, 1);
    assert.equal(ctx.store.listEvents({ tenantId: 't2' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：不同 connection 相同原生会话 ID 不串', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.recordInbound(inbound({ connectionId: 'conn-a', accountId: 'acct-a' })).ok, true);
    assert.equal(ctx.store.recordInbound(inbound({ connectionId: 'conn-b', accountId: 'acct-b' })).ok, true);

    assert.equal(ctx.store.listConversations({ tenantId: 't1' }).length, 2);
  } finally {
    ctx.cleanup();
  }
});

test('store：dm 与 group 相同原生 ID 不串', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.recordInbound(inbound({ conversation: { kind: 'dm', nativeId: 'x' } })).ok, true);
    assert.equal(ctx.store.recordInbound(inbound({ eventId: 'e2', message: { ...inbound().message, nativeId: 'm2' }, conversation: { kind: 'group', nativeId: 'x' } })).ok, true);

    assert.equal(ctx.store.listConversations({ tenantId: 't1' }).length, 2);
  } finally {
    ctx.cleanup();
  }
});

test('store：listConversations / listMessages 返回真实数据', () => {
  const ctx = setup();
  try {
    const first = ctx.store.recordInbound(inbound());
    ctx.advance(10);
    ctx.store.recordInbound(inbound({
      eventId: 'e2',
      message: { ...inbound().message, nativeId: 'm2', text: '第二条' },
    }));

    const conversations = ctx.store.listConversations({ tenantId: 't1' });
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0].id, first.conversationId);
    assert.equal(ctx.store.listMessages({ tenantId: 't1', conversationId: first.conversationId }).length, 2);
  } finally {
    ctx.cleanup();
  }
});

test('store：listEvents 按 cursor 增量读取', () => {
  const ctx = setup();
  try {
    const first = ctx.store.recordInbound(inbound());
    const second = ctx.store.recordInbound(inbound({
      eventId: 'e2',
      message: { ...inbound().message, nativeId: 'm2' },
    }));

    const events = ctx.store.listEvents({ tenantId: 't1', afterCursor: first.eventCursor });
    assert.equal(events.length, 1);
    assert.equal(events[0].eventId, 'e2');
    assert.equal(events[0].cursor, second.eventCursor);
  } finally {
    ctx.cleanup();
  }
});

test('store：文件数据库重开后仍能去重', () => {
  const ctx = setup({ file: true });
  try {
    assert.equal(ctx.store.recordInbound(inbound()).ok, true);
    ctx.store.close();

    const reopened = openStore({ path: ctx.path });
    try {
      assert.equal(reopened.listMessages({ tenantId: 't1' }).length, 1);
      const duplicate = reopened.recordInbound(inbound());
      assert.equal(duplicate.duplicate, true);
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('store：sync cursor 按 tenant/connection 持久化', () => {
  const ctx = setup({ file: true });
  try {
    ctx.store.saveCursor({ tenantId: 't1', connectionId: 'conn-1', cursor: 'cursor-9' });
    assert.equal(ctx.store.getCursor({ tenantId: 't1', connectionId: 'conn-1' }), 'cursor-9');
    assert.equal(ctx.store.getCursor({ tenantId: 't2', connectionId: 'conn-1' }), null);

    ctx.store.close();
    const reopened = openStore({ path: ctx.path });
    try {
      assert.equal(reopened.getCursor({ tenantId: 't1', connectionId: 'conn-1' }), 'cursor-9');
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('store：enqueueCommand 同时写 command 与 outbox', () => {
  const ctx = setup();
  try {
    const result = ctx.store.enqueueCommand(command());

    assert.equal(result.ok, true);
    assert.equal(result.replay, false);
    assert.equal(result.status, 'accepted');
    const detail = ctx.store.getCommand({ tenantId: 't1', commandId: result.commandId });
    assert.equal(detail.command.status, 'accepted');
    assert.equal(detail.outbox.status, 'queued');
  } finally {
    ctx.cleanup();
  }
});

test('store：同幂等键同 payload 返回原 command', () => {
  const ctx = setup();
  try {
    const first = ctx.store.enqueueCommand(command());
    const second = ctx.store.enqueueCommand(command());

    assert.equal(second.ok, true);
    assert.equal(second.replay, true);
    assert.equal(second.commandId, first.commandId);
    assert.equal(ctx.store.listOutbox({ tenantId: 't1' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：同幂等键不同 payload 返回冲突', () => {
  const ctx = setup();
  try {
    ctx.store.enqueueCommand(command());
    const conflict = ctx.store.enqueueCommand(command({ payload: { segments: [{ type: 'text', text: '不同' }] } }));

    assert.equal(conflict.ok, false);
    assert.equal(conflict.problem, 'IDEMPOTENCY_CONFLICT');
  } finally {
    ctx.cleanup();
  }
});

test('store：claimOutbox 标记 sending 并写入 attempt', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    const claimed = ctx.store.claimOutbox({ tenantId: 't1' });

    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].commandId, commandId);
    assert.equal(claimed[0].attemptNo, 1);
    assert.equal(ctx.store.getCommand({ tenantId: 't1', commandId }).outbox.status, 'sending');
    assert.equal(ctx.store.getCommand({ tenantId: 't1', commandId }).attempts.length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：retry_wait 未到时间不会被再次领取', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    ctx.store.claimOutbox({ tenantId: 't1' });
    ctx.store.completeAttempt({
      commandId,
      ok: false,
      error: 'rate limited',
      retryable: true,
      outcomeKnown: true,
      retryAfterMs: 5000,
    });

    assert.equal(ctx.store.claimOutbox({ tenantId: 't1' }).length, 0);
    ctx.advance(5000);
    assert.equal(ctx.store.claimOutbox({ tenantId: 't1' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：发送成功进入 submitted', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    ctx.store.claimOutbox({ tenantId: 't1' });
    const result = ctx.store.completeAttempt({ commandId, ok: true, platformMessageId: 'p1' });

    assert.equal(result.status, 'submitted');
    assert.equal(ctx.store.getCommand({ tenantId: 't1', commandId }).command.status, 'submitted');
  } finally {
    ctx.cleanup();
  }
});

test('store：发出去但结果未知进入 unknown，不自动重试', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    ctx.store.claimOutbox({ tenantId: 't1' });
    const result = ctx.store.completeAttempt({
      commandId,
      ok: false,
      error: 'response lost',
      retryable: true,
      outcomeKnown: false,
    });

    assert.equal(result.status, 'unknown');
    assert.equal(ctx.store.claimOutbox({ tenantId: 't1' }).length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('store：不可重试错误进入 failed', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    ctx.store.claimOutbox({ tenantId: 't1' });
    const result = ctx.store.completeAttempt({
      commandId,
      ok: false,
      error: 'invalid user',
      retryable: false,
      outcomeKnown: true,
    });

    assert.equal(result.status, 'failed');
  } finally {
    ctx.cleanup();
  }
});

test('store：outbox 按 tenant 隔离', () => {
  const ctx = setup();
  try {
    ctx.store.enqueueCommand(command({ tenantId: 't1' }));
    ctx.store.enqueueCommand(command({ tenantId: 't2' }));

    assert.equal(ctx.store.claimOutbox({ tenantId: 't1' }).length, 1);
    assert.equal(ctx.store.claimOutbox({ tenantId: 't2' }).length, 1);
    assert.equal(ctx.store.listOutbox({ tenantId: 't1' }).length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('store：重开后 outbox 状态与 attempt 仍存在', () => {
  const ctx = setup({ file: true });
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    ctx.store.claimOutbox({ tenantId: 't1' });
    ctx.store.completeAttempt({
      commandId,
      ok: false,
      error: 'rate limited',
      retryable: true,
      outcomeKnown: true,
      retryAfterMs: 5000,
    });
    ctx.store.close();

    const reopened = openStore({ path: ctx.path });
    try {
      const detail = reopened.getCommand({ tenantId: 't1', commandId });
      assert.equal(detail.command.status, 'retry_wait');
      assert.equal(detail.attempts.length, 1);
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('store：过期命令在 claim 时标记 expired，不调用平台', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command({ expiresAt: ctx.now() - 1 }));
    const claimed = ctx.store.claimOutbox({ tenantId: 't1' });

    assert.equal(claimed.length, 0);
    assert.equal(ctx.store.getCommand({ tenantId: 't1', commandId }).command.status, 'expired');
  } finally {
    ctx.cleanup();
  }
});

test('store：同一原生消息 ID 在不同会话不被事件键误去重', () => {
  const ctx = setup();
  try {
    const first = ctx.store.recordInbound(inbound({
      eventId: undefined,
      conversation: { kind: 'dm', nativeId: 'same-chat' },
      message: { ...inbound().message, nativeId: 'same-message' },
    }));
    const second = ctx.store.recordInbound(inbound({
      eventId: undefined,
      conversation: { kind: 'group', nativeId: 'same-chat' },
      message: { ...inbound().message, nativeId: 'same-message' },
    }));

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(ctx.store.listConversations({ tenantId: 't1' }).length, 2);
    assert.equal(ctx.store.listMessages({ tenantId: 't1' }).length, 2);
  } finally {
    ctx.cleanup();
  }
});

test('store：发送中租约过期后进入未知，迟到的尝试不能写回', () => {
  const ctx = setup();
  try {
    const { commandId } = ctx.store.enqueueCommand(command());
    const [first] = ctx.store.claimOutbox({ tenantId: 't1', leaseMs: 1000 });
    assert.equal(first.attemptNo, 1);
    assert.equal(ctx.store.claimOutbox({ tenantId: 't1', now: ctx.now() + 500 }).length, 0);

    const recovered = ctx.store.claimOutbox({ tenantId: 't1', now: ctx.now() + 1001 });
    assert.equal(recovered.length, 0);
    const late = ctx.store.completeAttempt({ commandId, attemptNo: first.attemptNo, ok: true });
    assert.equal(late.error, 'STALE_ATTEMPT');
    const stored = ctx.store.getCommand({ tenantId: 't1', commandId });
    assert.equal(stored.command.status, 'unknown');
    assert.equal(stored.outbox.status, 'unknown');
    assert.equal(stored.attempts.length, 1);
    assert.equal(stored.attempts[0].result.error, 'LEASE_EXPIRED');
  } finally {
    ctx.cleanup();
  }
});
