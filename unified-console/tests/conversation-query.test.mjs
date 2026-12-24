// 会话查询与计数：assignee 过滤、status/inbox 过滤、真实归属统计。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { applyConversationQuery } = await import(
  pathToFileURL(path.join(ROOT, 'adapter/src/chatwoot/query.mjs')).href
);
const { conversationMetrics } = await import(
  pathToFileURL(path.join(ROOT, 'adapter/src/chatwoot/map.mjs')).href
);

const mine = {
  id: 1,
  status: 'open',
  inbox_id: 10,
  last_activity_at: 300,
  meta: { assignee: { id: 1 } },
};
const other = {
  id: 2,
  status: 'resolved',
  inbox_id: 10,
  last_activity_at: 200,
  meta: { assignee: { id: 2 } },
};
const nobody = {
  id: 3,
  status: 'open',
  inbox_id: 20,
  last_activity_at: 100,
  meta: { assignee: null },
};
const items = [mine, other, nobody];
const ids = (list) => list.map((item) => item.id);
const q = (query) => applyConversationQuery(items, query, { localUserId: 1 });

test('assignee_type=me 只留指派给自己的', () => {
  assert.deepEqual(ids(q({ assignee_type: 'me' })), [1]);
});

test('assignee_type=unassigned 只留无负责人', () => {
  assert.deepEqual(ids(q({ assignee_type: 'unassigned' })), [3]);
});

test('assignee_type=assigned 只留有负责人', () => {
  assert.deepEqual(ids(q({ assignee_type: 'assigned' })), [1, 2]);
});

test('assignee_type 缺省或 all 不过滤', () => {
  assert.equal(q({}).length, 3);
  assert.equal(q({ assignee_type: 'all' }).length, 3);
});

test('assignee_type 非法值按 all 处理', () => {
  assert.equal(q({ assignee_type: 'bogus' }).length, 3);
});

test('status 与 inbox_id 过滤仍然生效', () => {
  assert.deepEqual(ids(q({ status: 'open' })), [1, 3]);
  assert.deepEqual(ids(q({ inbox_id: 10 })), [1, 2]);
});

test('默认按 last_activity_at 倒序', () => {
  assert.deepEqual(ids(q({})), [1, 2, 3]);
});

test('计数按真实归属统计', () => {
  const metrics = conversationMetrics(items, { localUserId: 1 });
  assert.equal(metrics.all_count, 3);
  assert.equal(metrics.mine_count, 1);
  assert.equal(metrics.assigned_count, 2);
  assert.equal(metrics.unassigned_count, 1);
  assert.equal(metrics.unassigned, 1);
  assert.equal(metrics.open, 2);
  assert.equal(metrics.pending, 0);
});
