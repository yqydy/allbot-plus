// outbox worker 出站日志：成功/失败尽力记录，日志故障不影响发送结果与 outbox 状态。
import test from 'node:test';
import assert from 'node:assert/strict';

import { openStore } from '../../store-sqlite/index.js';
import { createMessageLog } from '../../message-log/index.js';
import { createOutboxWorker } from '../outbox-worker.js';

const NOW = Date.parse('2026-12-16T08:00:00.000Z');

function setup(providerMap, { messageLog = null, logger = null } = {}) {
  const store = openStore({ path: ':memory:', now: () => NOW });
  const worker = createOutboxWorker({
    store,
    providers: providerMap,
    now: () => NOW,
    ...(messageLog ? { messageLog } : {}),
    ...(logger ? { logger } : {}),
  });
  return {
    store,
    worker,
    cleanup() { store.close(); },
  };
}

function prepare(store, {
  providerId = 'demo',
  accountId = 'acc1',
  kind = 'dm',
  nativeId = 'peer-1',
  text = 'hi',
  key = 'k-1',
} = {}) {
  const connection = store.ensureConnection({
    tenantId: 'default',
    userId: 'default',
    providerId,
    accountId,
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
    action: 'message.send',
    target: { connectionId: connection.id, conversationId: conversation.id },
    payload: { segments: [{ type: 'text', text }] },
  });
  return { connection, conversation, command };
}

test('outbox log：成功发送记录 outbound/sent 且字段齐全', async () => {
  const log = createMessageLog({ backend: 'memory', now: () => NOW });
  await log.init();
  const ctx = setup(new Map([['demo', {
    id: 'demo',
    access: { type: 'webhook', capabilities: ['webhook'] },
    outbound: {
      async sendText() {
        return { ok: true, platformMessageId: 'platform-1' };
      },
    },
  }]]), { messageLog: log });
  try {
    const { command } = prepare(ctx.store);
    const results = await ctx.worker.tick();
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'submitted');
    assert.equal(
      ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status,
      'submitted',
    );

    // 使用真实 message-log 校验必填字段/脱敏链路可接受该记录。
    const entries = await log.query({ direction: 'outbound' });
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.direction, 'outbound');
    assert.equal(entry.stage, 'outbound');
    assert.equal(entry.status, 'sent');
    assert.equal(entry.channelId, 'demo');
    assert.equal(entry.accountId, 'acc1');
    assert.equal(entry.accessType, 'webhook');
    assert.equal(entry.viaAdapter, true);
    assert.equal(entry.adapterType, 'webhook');
    assert.equal(entry.messageId, 'platform-1');
    assert.equal(entry.sessionId, 'peer-1');
    assert.equal(entry.messageType, 'dm');
    assert.equal(entry.senderId, 'owner');
    assert.deepEqual(entry.segmentTypes, ['text']);
    assert.equal(entry.content, 'hi');
    assert.equal(entry.contentLength, 2);
    assert.deepEqual(entry.metadata, {});
    assert.equal(entry.errorCode, null);
    assert.equal(entry.createdAt, new Date(NOW).toISOString());
    assert.equal(entry.occurredAt, new Date(NOW).toISOString());
  } finally {
    ctx.cleanup();
    await log.close();
  }
});

test('outbox log：发送失败记录 failed，accessType 按插件声明解析（rpa 无适配器）', async () => {
  const entries = [];
  const messageLog = {
    record(entry) {
      entries.push(entry);
      return { ok: true, id: entry.id };
    },
  };
  const ctx = setup(new Map([['demo', {
    id: 'demo',
    access: {
      type: 'http',
      capabilities: ['http', 'rpa'],
      resolve: () => 'rpa',
    },
    outbound: {
      async send() {
        return { ok: false, error: 'RPA_BLOCKED', retryable: false, outcomeKnown: true };
      },
    },
  }]]), { messageLog });
  try {
    const { command } = prepare(ctx.store);
    const results = await ctx.worker.tick();
    assert.equal(results[0].status, 'failed');
    assert.equal(
      ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status,
      'failed',
    );
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.direction, 'outbound');
    assert.equal(entry.stage, 'outbound');
    assert.equal(entry.status, 'failed');
    assert.equal(entry.accessType, 'rpa');
    assert.equal(entry.viaAdapter, false);
    assert.equal(entry.adapterType, null);
    assert.equal(entry.channelId, 'demo');
    assert.equal(entry.accountId, 'acc1');
    assert.equal(entry.messageId, command.commandId);
    assert.equal(entry.sessionId, 'peer-1');
    assert.equal(entry.messageType, 'dm');
    assert.equal(entry.senderId, 'owner');
    assert.deepEqual(entry.segmentTypes, ['text']);
    assert.equal(entry.content, 'hi');
    assert.equal(entry.contentLength, 2);
    assert.equal(entry.errorCode, 'RPA_BLOCKED');
    assert.deepEqual(entry.metadata, {});
  } finally {
    ctx.cleanup();
  }
});

test('outbox log：provider 不可用时尽力记录 failed（无 provider 按 custom）', async () => {
  const entries = [];
  const messageLog = {
    record(entry) {
      entries.push(entry);
      return { ok: true };
    },
  };
  const ctx = setup(new Map(), { messageLog });
  try {
    const { command } = prepare(ctx.store);
    const results = await ctx.worker.tick();
    assert.equal(results[0].status, 'failed');
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.status, 'failed');
    assert.equal(entry.channelId, 'demo');
    assert.equal(entry.accountId, 'acc1');
    assert.equal(entry.accessType, 'custom');
    assert.equal(entry.viaAdapter, true);
    assert.equal(entry.adapterType, 'custom');
    assert.equal(entry.messageId, command.commandId);
    assert.equal(entry.sessionId, null);
    assert.equal(entry.messageType, null);
    assert.equal(entry.errorCode, 'PROVIDER_NOT_FOUND');
    assert.equal(entry.content, 'hi');
    assert.deepEqual(entry.segmentTypes, ['text']);
  } finally {
    ctx.cleanup();
  }
});

test('outbox log：发送抛错进入 unknown，日志 status=unknown 并记录错误文本', async () => {
  const entries = [];
  const messageLog = {
    record(entry) {
      entries.push(entry);
      return { ok: true };
    },
  };
  const ctx = setup(new Map([['demo', {
    id: 'demo',
    outbound: {
      async sendText() {
        throw new Error('network reset');
      },
    },
  }]]), { messageLog });
  try {
    const { command } = prepare(ctx.store);
    const results = await ctx.worker.tick();
    assert.equal(results[0].status, 'unknown');
    assert.equal(
      ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status,
      'unknown',
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'unknown');
    assert.equal(entries[0].errorCode, 'network reset');
    assert.equal(entries[0].messageId, command.commandId);
  } finally {
    ctx.cleanup();
  }
});

test('outbox log：provider 返回带敏感片段/超长错误时 errorCode 经日志层脱敏截断', async () => {
  const log = createMessageLog({ backend: 'memory', now: () => NOW });
  await log.init();
  const ctx = setup(new Map([['demo', {
    id: 'demo',
    outbound: {
      async sendText(accountId, peer, payload) {
        if (payload.text === 'sensitive') {
          return {
            ok: false,
            error: 'upstream rejected Bearer test-token-example token=secret-example-123',
            retryable: false,
            outcomeKnown: true,
          };
        }
        return {
          ok: false,
          error: `LONG_ERROR ${'E'.repeat(400)}`,
          retryable: false,
          outcomeKnown: true,
        };
      },
    },
  }]]), { messageLog: log });
  try {
    const sensitive = prepare(ctx.store, { text: 'sensitive', key: 'k-sensitive' });
    const long = prepare(ctx.store, { text: 'long', key: 'k-long' });
    const results = await ctx.worker.tick();
    assert.equal(results.length, 2);
    assert.deepEqual(results.map((item) => item.status), ['failed', 'failed']);

    const entries = await log.query({ direction: 'outbound' });
    assert.equal(entries.length, 2);
    const sensitiveEntry = entries.find((entry) => entry.messageId === sensitive.command.commandId);
    assert.ok(sensitiveEntry, '应能按 messageId 找到敏感错误对应的出站日志');
    assert.equal(sensitiveEntry.status, 'failed');
    assert.equal(sensitiveEntry.errorCode, 'upstream rejected Bearer [REDACTED] token=[REDACTED]');
    for (const fragment of ['test-token-example', 'secret-example-123']) {
      assert.ok(!JSON.stringify(sensitiveEntry).includes(fragment), `${fragment} 不应落库`);
    }

    const longEntry = entries.find((entry) => entry.messageId === long.command.commandId);
    assert.ok(longEntry, '应能按 messageId 找到超长错误对应的出站日志');
    assert.equal(longEntry.status, 'failed');
    assert.equal(longEntry.errorCode.length, 256);
    assert.ok(longEntry.errorCode.startsWith('LONG_ERROR E'));
    assert.ok(longEntry.errorCode.endsWith('…'));
  } finally {
    ctx.cleanup();
    await log.close();
  }
});

test('outbox log：record 抛错或返回失败不影响发送结果与 outbox 状态', async () => {
  const scenarios = [
    {
      name: '成功路径 record 抛错',
      providerResult: { ok: true, platformMessageId: 'p-1' },
      expected: 'submitted',
      record: () => { throw new Error('log down'); },
    },
    {
      name: '成功路径 record 返回失败',
      providerResult: { ok: true, platformMessageId: 'p-2' },
      expected: 'submitted',
      record: () => ({ ok: false, error: 'LOG_WRITE_FAILED' }),
    },
    {
      name: '失败路径 record 抛错',
      providerResult: { ok: false, error: 'REJECTED', retryable: false, outcomeKnown: true },
      expected: 'failed',
      record: () => { throw new Error('log down'); },
    },
  ];
  for (const scenario of scenarios) {
    const warnings = [];
    const ctx = setup(new Map([['demo', {
      id: 'demo',
      outbound: { async sendText() { return scenario.providerResult; } },
    }]]), {
      messageLog: { record: scenario.record },
      logger: { warn: (...args) => warnings.push(args) },
    });
    try {
      const { command } = prepare(ctx.store);
      const results = await ctx.worker.tick();
      assert.equal(results.length, 1, scenario.name);
      assert.equal(results[0].status, scenario.expected, scenario.name);
      assert.equal(
        ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status,
        scenario.expected,
        scenario.name,
      );
      assert.equal(warnings.length, 1, `${scenario.name}：日志失败只记 warn`);
    } finally {
      ctx.cleanup();
    }
  }
});

test('outbox log：未传 messageLog 时保持既有行为', async () => {
  const ctx = setup(new Map([['demo', {
    id: 'demo',
    outbound: {
      async sendText() {
        return { ok: true, platformMessageId: 'p-1' };
      },
    },
  }]]));
  try {
    const { command } = prepare(ctx.store);
    const results = await ctx.worker.tick();
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'submitted');
    assert.equal(
      ctx.store.getCommand({ tenantId: 'default', commandId: command.commandId }).command.status,
      'submitted',
    );
  } finally {
    ctx.cleanup();
  }
});
