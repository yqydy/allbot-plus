import test from 'node:test';
import assert from 'node:assert/strict';

import { openStore } from '../../store-sqlite/index.js';
import { createOutboxWorker } from '../outbox-worker.js';

function setup(providerMap = new Map()) {
  let nowMs = 1_000_000;
  const store = openStore({ path: ':memory:', now: () => nowMs });
  const worker = createOutboxWorker({
    store,
    providers: providerMap,
    tenantId: 'default',
    now: () => nowMs,
    leaseMs: 60_000,
  });
  return {
    store,
    worker,
    now: () => nowMs,
    advance(ms) { nowMs += ms; },
    cleanup() { store.close(); },
  };
}

function prepare(store, { kind = 'dm', nativeId = 'peer-1', text = 'hi', key = 'k-1' } = {}) {
  const connection = store.ensureConnection({
    tenantId: 'default',
    userId: 'default',
    providerId: 'demo',
    accountId: 'acc1',
  });
  const conversation = store.ensureConversation({
    tenantId: 'default',
    connectionId: connection.id,
    kind,
    nativeId,
  });
  const command = store.enqueueCommand({
    tenantId: 'default',
    botAppId: 'cli',
    idempotencyKey: key,
    target: { connectionId: connection.id, conversationId: conversation.id },
    payload: { segments: [{ type: 'text', text }] },
  });
  return { connection, conversation, command };
}

function providerWith(sendText) {
  return new Map([['demo', { id: 'demo', outbound: { sendText } }]]);
}

test('outbox worker：领取命令、调用 provider 并标记 submitted', async () => {
  const calls = [];
  const ctx = setup(providerWith(async (...args) => {
    calls.push(args);
    return { ok: true, platformMessageId: 'p-1' };
  }));
  try {
    const { command } = prepare(ctx.store);
    const results = await ctx.worker.tick();

    assert.equal(results.length, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'acc1');
    assert.deepEqual(calls[0][1], { messageType: 'dm', id: 'peer-1' });
    assert.deepEqual(calls[0][2], { text: 'hi' });
    assert.equal(ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status, 'submitted');
  } finally {
    ctx.cleanup();
  }
});

test('outbox worker：群聊 conversation 传给 provider 的是 group', async () => {
  const calls = [];
  const ctx = setup(providerWith(async (...args) => {
    calls.push(args);
    return { ok: true };
  }));
  try {
    prepare(ctx.store, { kind: 'group', nativeId: 'group-1' });
    await ctx.worker.tick();

    assert.deepEqual(calls[0][1], { messageType: 'group', id: 'group-1' });
  } finally {
    ctx.cleanup();
  }
});

test('outbox worker：可重试错误进入 retry_wait，到时间后再次发送', async () => {
  let attempt = 0;
  const ctx = setup(providerWith(async () => {
    attempt += 1;
    return attempt === 1
      ? { ok: false, error: 'rate limited', retryable: true, outcomeKnown: true, retryAfterMs: 1000 }
      : { ok: true, platformMessageId: 'p-2' };
  }));
  try {
    const { command } = prepare(ctx.store);
    await ctx.worker.tick();
    assert.equal(ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status, 'retry_wait');

    assert.equal((await ctx.worker.tick()).length, 0);
    ctx.advance(1000);
    await ctx.worker.tick();

    assert.equal(attempt, 2);
    assert.equal(ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status, 'submitted');
  } finally {
    ctx.cleanup();
  }
});

test('outbox worker：provider 抛错进入 unknown，不自动重发', async () => {
  const ctx = setup(providerWith(async () => {
    throw new Error('network reset');
  }));
  try {
    const { command } = prepare(ctx.store);
    await ctx.worker.tick();

    const detail = ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId });
    assert.equal(detail.command.status, 'unknown');
    assert.equal((await ctx.worker.tick()).length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('outbox worker：connection 不存在时 failed', async () => {
  let called = false;
  const ctx = setup(providerWith(async () => {
    called = true;
    return { ok: true };
  }));
  try {
    const command = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'cli',
      idempotencyKey: 'missing-conn',
      target: { connectionId: 'missing-conn', conversationId: 'missing-conv' },
      payload: { segments: [{ type: 'text', text: 'hi' }] },
    });

    await ctx.worker.tick();

    assert.equal(called, false);
    assert.equal(ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status, 'failed');
  } finally {
    ctx.cleanup();
  }
});

test('outbox worker：provider 未注册时 failed', async () => {
  const ctx = setup(new Map());
  try {
    const { command } = prepare(ctx.store);
    await ctx.worker.tick();

    assert.equal(ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status, 'failed');
  } finally {
    ctx.cleanup();
  }
});

test('outbox worker：outbound.send 收到幂等键与会话 threadId', async () => {
  const calls = [];
  const providers = new Map([['demo', {
    id: 'demo',
    outbound: {
      async send(...args) {
        calls.push(args);
        return { ok: true };
      },
      async sendText() {
        return { ok: true };
      },
    },
  }]]);
  const ctx = setup(providers);
  try {
    const connection = ctx.store.ensureConnection({
      tenantId: 'default',
      userId: 'default',
      providerId: 'demo',
      accountId: 'acc1',
    });
    const conversation = ctx.store.ensureConversation({
      tenantId: 'default',
      connectionId: connection.id,
      kind: 'dm',
      nativeId: 'peer-1',
      threadId: 'wk-1',
    });
    ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'cli',
      idempotencyKey: 'idem-1',
      target: { connectionId: connection.id, conversationId: conversation.id },
      payload: { segments: [{ type: 'text', text: 'hi' }] },
    });

    await ctx.worker.tick();

    assert.deepEqual(calls[0][1], { messageType: 'dm', id: 'peer-1', threadId: 'wk-1' });
    assert.equal(calls[0][2].idempotencyKey, 'idem-1');
  } finally {
    ctx.cleanup();
  }
});

function mockStore(completed) {
  let claimed = false;
  return {
    claimOutbox() {
      if (claimed) return [];
      claimed = true;
      return [{
        commandId: 'cmd-quote-1',
        attemptNo: 1,
        connectionId: 'conn-1',
        conversationId: 'conv-1',
        idempotencyKey: 'idem-quote-1',
        payload: { segments: [{ type: 'text', text: 'hi' }] },
      }];
    },
    getConnection() { return { providerId: 'demo' }; },
    getConversationById() { return { kind: 'dm', nativeId: 'peer-1' }; },
    completeAttempt(input) {
      completed.push(input);
      return { ok: true, status: input.ok ? 'submitted' : 'failed' };
    },
  };
}

test('outbox worker：成功结果透传 note/nativeQuote 到 completeAttempt', async () => {
  const completed = [];
  const worker = createOutboxWorker({
    store: mockStore(completed),
    providers: providerWith(async () => ({
      ok: true,
      platformMessageId: 'p-quote-1',
      note: 'rpa_native_quote',
      nativeQuote: true,
    })),
    now: () => 1000,
  });

  await worker.tick();

  assert.equal(completed.length, 1);
  assert.equal(completed[0].ok, true);
  assert.equal(completed[0].outcomeKnown, true);
  assert.equal(completed[0].platformMessageId, 'p-quote-1');
  assert.equal(completed[0].note, 'rpa_native_quote');
  assert.equal(completed[0].nativeQuote, true);
});

test('outbox worker：成功结果没有 note/nativeQuote 时传 null', async () => {
  const completed = [];
  const worker = createOutboxWorker({
    store: mockStore(completed),
    providers: providerWith(async () => ({ ok: true, platformMessageId: 'p-plain-1' })),
    now: () => 1000,
  });

  await worker.tick();

  assert.equal(completed.length, 1);
  assert.equal(completed[0].note, null);
  assert.equal(completed[0].nativeQuote, null);
});

test('outbox worker：失败结果有 note/nativeQuote 时仍保持失败语义并透传', async () => {
  const completed = [];
  const worker = createOutboxWorker({
    store: mockStore(completed),
    providers: providerWith(async () => ({
      ok: false,
      error: 'RPA_QUOTE_FAILED',
      retryable: false,
      outcomeKnown: true,
      note: 'rpa_native_quote',
      nativeQuote: false,
    })),
    now: () => 1000,
  });

  await worker.tick();

  assert.equal(completed.length, 1);
  assert.equal(completed[0].ok, false);
  assert.equal(completed[0].error, 'RPA_QUOTE_FAILED');
  assert.equal(completed[0].retryable, false);
  assert.equal(completed[0].outcomeKnown, true);
  assert.equal(completed[0].note, 'rpa_native_quote');
  assert.equal(completed[0].nativeQuote, false);
});
