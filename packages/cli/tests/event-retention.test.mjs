import test from 'node:test';
import assert from 'node:assert/strict';

import { createEventRetention } from '../src/event-retention.js';

const DAY = 24 * 60 * 60 * 1000;

test('event-retention：按保留天数计算阈值并回调结果', () => {
  const calls = [];
  const pruned = [];
  const retention = createEventRetention({
    store: {
      pruneEvents(args) {
        calls.push(args);
        return { ok: true, deleted: 3 };
      },
    },
    retentionDays: 30,
    now: () => Date.parse('2026-12-10T00:00:00.000Z'),
    onPrune: (result) => pruned.push(result),
  });

  const result = retention.run();
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 3);
  assert.equal(calls[0].before, Date.parse('2026-11-10T00:00:00.000Z'));
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0].retentionDays, 30);
});

test('event-retention：retentionDays=0 时关闭', () => {
  const retention = createEventRetention({
    store: { pruneEvents: () => ({ ok: true, deleted: 1 }) },
    retentionDays: 0,
  });
  assert.equal(retention.enabled, false);
  assert.deepEqual(retention.run(), { ok: false, skipped: true });
});

test('event-retention：start 立即执行一次，stop 后不再执行', async () => {
  let runs = 0;
  const retention = createEventRetention({
    store: {
      pruneEvents() {
        runs += 1;
        return { ok: true, deleted: 0 };
      },
    },
    retentionDays: 30,
    intervalMs: 8000,
  });
  retention.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(runs >= 1);
  const afterStart = runs;
  retention.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, afterStart);
});

test('event-retention：prune 抛错只记日志，不中断调度', () => {
  const errors = [];
  const retention = createEventRetention({
    store: {
      pruneEvents() {
        throw new Error('db busy');
      },
    },
    retentionDays: 30,
    logger: { error: (message, error) => errors.push([message, error.message]) },
  });
  const result = retention.run();
  assert.equal(result.ok, false);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], '事件清理失败');
});
