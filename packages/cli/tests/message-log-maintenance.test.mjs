// 消息日志保留清理调度：启动即清理、周期触发、停止后不再触发、清理失败不致命。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createMessageLogRetention } from '../index.js';
import { createMessageLog } from '../../message-log/index.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) return false;
    await sleep(5);
  }
  return true;
}

test('message-log-retention：start 立即清理一次，按 interval 周期触发，stop 后不再触发', async () => {
  const calls = [];
  const retention = createMessageLogRetention({
    messageLog: {
      prune(...args) {
        calls.push(args);
        return Promise.resolve({ deleted: 0 });
      },
    },
    intervalMs: 20,
  });
  assert.equal(retention.enabled, true);
  await retention.start();
  assert.equal(calls.length, 1, '启动时应立即清理一次');
  assert.deepEqual(calls[0], [], '不传参时使用日志对象自身的 retentionDays');

  assert.ok(await waitUntil(() => calls.length >= 2), '定时器应周期触发清理');
  retention.stop();
  const afterStop = calls.length;
  await sleep(80);
  assert.equal(calls.length, afterStop, 'stop 后不应再触发清理');
  assert.ok(afterStop >= 2);
});

test('message-log-retention：prune 抛错只记日志，不阻断 start 且定时器继续运行', async () => {
  const errors = [];
  let runs = 0;
  const retention = createMessageLogRetention({
    messageLog: {
      async prune() {
        runs += 1;
        throw new Error('db busy');
      },
    },
    intervalMs: 20,
    logger: { error: (message, error) => errors.push([message, error?.message]) },
  });

  await retention.start(); // 清理失败时 start 不应 reject
  assert.equal(runs, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], '消息日志清理失败');
  assert.equal(errors[0][1], 'db busy');

  assert.ok(await waitUntil(() => runs >= 2), '清理失败后定时器仍应继续');
  assert.ok(errors.length >= 2, '每次失败都应记日志');
  retention.stop();
});

test('message-log-retention：logger 自身抛错也不影响启动与清理结果', async () => {
  const retention = createMessageLogRetention({
    messageLog: {
      prune() {
        throw new Error('db busy');
      },
    },
    logger: {
      error() {
        throw new Error('logger broken');
      },
    },
  });
  await retention.start();
  const result = await retention.run();
  assert.equal(result.ok, false);
  assert.equal(result.error.message, 'db busy');
  retention.stop();
});

test('message-log-retention：没有 prune 方法时不启用且不抛错', async () => {
  const retention = createMessageLogRetention({ messageLog: {} });
  assert.equal(retention.enabled, false);
  await retention.start();
  const result = await retention.run();
  assert.deepEqual(result, { ok: false, skipped: true });
  retention.stop();
});

test('message-log-retention：真实 memory 日志按 retentionDays 清理过期记录', async () => {
  let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
  const log = createMessageLog({
    backend: 'memory',
    retentionDays: 30,
    now: () => nowMs,
  });
  await log.init();
  log.record({
    direction: 'inbound',
    channelId: 'demo',
    accountId: 'acc1',
    accessType: 'custom',
    createdAt: new Date(nowMs).toISOString(),
    occurredAt: new Date(nowMs).toISOString(),
  });
  nowMs += 31 * 24 * 60 * 60 * 1000;
  const retention = createMessageLogRetention({ messageLog: log });
  await retention.start();
  assert.equal(await log.count(), 0, '超过保留期的记录应在启动清理时删除');
  retention.stop();
  await log.close();
});
