// 报表聚合测试：覆盖 Chatwoot v2 报表契约（时间序列 / 区间汇总 / 汇总表 / 实时分组）。
//
// 背景：报告页此前一直停在「正在载入图表数据…」，根因是适配层对
// `/api/v2/accounts/:id/reports*` 返回空壳。本测试同时锁住纯函数口径与路由形状：
//   1. 时间桶按 timezone_offset 对齐本地日历；
//   2. 计数指标补零桶，平均指标带 count；
//   3. summary 带上一周期，summary_reports 按收件箱/客服出行；
//   4. grouped_conversation_metrics 只统计 open 会话；
//   5. CSV 下载返回 text/csv。
//
// 用进程内 bare router + fake AllBot + 临时 runtime，不依赖运行中的 6180/8787。

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { createRouter } from '../adapter/src/router.mjs';
import { openStore } from '../adapter/src/store.mjs';
import { register as registerChatwoot } from '../adapter/src/chatwoot/routes.mjs';
import {
  bucketStart,
  buildBuckets,
  deriveRecord,
  normalizeMessages,
  normalizeRange,
  summarize,
  timeseries,
  toCsv,
} from '../adapter/src/chatwoot/reports.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOGS_DIR = path.join(ROOT, 'logs');
const EVIDENCE_PATH = path.join(LOGS_DIR, 'reports-test.log');
const TEST_ROOT = path.join(ROOT, 'runtime', 'test', `reports-${Date.now()}-${process.pid}`);

const DAY = 86400;
const X_LOCAL = { channel: 'x-local', account: 'local' };
const WECHAT = { channel: 'wechat_ipad', account: 'wechat-ipad-main' };

const UPSTREAM_CHANNELS = [
  { id: X_LOCAL.channel, status: 'implemented' },
  { id: WECHAT.channel, status: 'implemented' },
];

const UPSTREAM_ACCOUNTS = [
  {
    id: X_LOCAL.channel,
    label: '本地 HTTP 测试',
    canAdd: true,
    canLogin: false,
    canLogout: false,
    canLaunch: false,
    statusSupported: true,
    accounts: [{ id: X_LOCAL.account, label: '本地 HTTP 测试', status: { state: 'online' } }],
  },
  {
    id: WECHAT.channel,
    label: '微信 iPad 主号',
    canAdd: true,
    canLogin: true,
    canLogout: true,
    canLaunch: false,
    statusSupported: true,
    accounts: [{ id: WECHAT.account, label: '微信 iPad 主号', status: { state: 'online' } }],
  },
];

function summary({
  id,
  channel = X_LOCAL.channel,
  account = X_LOCAL.account,
  createdAt,
  lastMessageAt = createdAt,
  unreadCount = 0,
}) {
  return {
    id,
    providerId: channel,
    accountId: account,
    kind: 'dm',
    peerId: `${id}-peer`,
    peerName: `测试用户-${id}`,
    createdAt,
    lastMessageAt,
    unreadCount,
  };
}

function message(direction, at) {
  return { messageId: `${direction}-${at}`, direction, occurredAt: at, text: '联调消息' };
}

const SUMMARIES = [
  summary({ id: 'conv-a', createdAt: '2026-12-12T01:00:00.000Z', lastMessageAt: '2026-12-12T01:05:00.000Z' }),
  summary({
    id: 'conv-b',
    channel: WECHAT.channel,
    account: WECHAT.account,
    createdAt: '2026-12-13T02:00:00.000Z',
    lastMessageAt: '2026-12-13T02:10:00.000Z',
  }),
];

const MESSAGES = {
  'conv-a': [
    message('inbound', '2026-12-12T01:00:10.000Z'),
    message('outbound', '2026-12-12T01:00:50.000Z'),
  ],
  'conv-b': [
    message('inbound', '2026-12-13T02:00:05.000Z'),
    message('system', '2026-12-13T02:00:30.000Z'),
    message('outbound', '2026-12-13T02:01:05.000Z'),
  ],
};

function recordFor({ id, createdAt, resolvedAt = null, status = 'open' }) {
  return deriveRecord({
    uuid: id,
    inboxId: id === 'conv-b' ? 2002 : 1001,
    status,
    createdAt,
    resolvedAt,
    messages: normalizeMessages(MESSAGES[id]),
  });
}

function createFakeAllbot() {
  return {
    async inbox() {
      return { conversations: SUMMARIES };
    },
    async conversation(uuid) {
      return { conversation: { id: uuid }, messages: MESSAGES[uuid] ?? [] };
    },
    async accounts() {
      return { channels: UPSTREAM_ACCOUNTS };
    },
    async channels() {
      return { channels: UPSTREAM_CHANNELS };
    },
    async get() {
      throw new Error('fake AllBot: 未预期的 get');
    },
    async post() {
      throw new Error('fake AllBot: 未预期的 post');
    },
  };
}

function silentLog() {
  return { info() {}, warn() {}, error() {} };
}

function record(step, data = {}) {
  mkdirSync(LOGS_DIR, { recursive: true });
  try {
    appendFileSync(EVIDENCE_PATH, `${new Date().toISOString()} ${step} ${JSON.stringify(data)}\n`, 'utf8');
  } catch {
    // 证据写不进去不影响测试结论。
  }
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => resolve());
    server.listen(0, '127.0.0.1');
  });
  return server.address().port;
}

async function request(url, { raw = false } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const text = await response.text();
  if (raw) return { status: response.status, headers: response.headers, text };
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

let stack = null;

before(async () => {
  mkdirSync(TEST_ROOT, { recursive: true });
  const store = openStore(TEST_ROOT);
  store.setConversationState('conv-b', { status: 'resolved' });

  const router = createRouter();
  const ctx = {
    route: router.route,
    config: {},
    store,
    allbot: createFakeAllbot(),
    skybot: null,
    log: silentLog(),
  };
  registerChatwoot(ctx);

  const server = http.createServer((req, res) => {
    router.handle(req, res, ctx).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error?.message ?? '测试服务内部错误' }));
        return;
      }
      if (!res.writableEnded) res.destroy();
    });
  });
  const port = await listen(server);
  stack = { url: `http://127.0.0.1:${port}`, server, store };
});

after(async () => {
  if (!stack) return;
  await new Promise((resolve) => {
    stack.server.closeAllConnections?.();
    stack.server.close(resolve);
  });
  try {
    stack.store.close();
  } catch {
    // 已关闭。
  }
  try {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放有延迟；runtime/test 本身可丢。
  }
});

test('1. 时间桶按 timezone_offset 对齐本地日历', () => {
  const timestamp = Date.UTC(2026, 11, 12, 3, 20, 0) / 1000;
  assert.equal(bucketStart(timestamp, 'day', 0), Date.UTC(2026, 11, 12) / 1000);
  assert.equal(bucketStart(timestamp, 'day', 8), Date.UTC(2026, 11, 11, 16) / 1000);
  assert.equal(bucketStart(timestamp, 'month', 0), Date.UTC(2026, 11, 1) / 1000);
  assert.equal(bucketStart(timestamp, 'year', 0), Date.UTC(2026, 0, 1) / 1000);

  const since = Date.UTC(2026, 11, 11) / 1000;
  const until = Date.UTC(2026, 11, 14, 23, 59, 59) / 1000;
  const buckets = buildBuckets(since, until, 'day', 0);
  assert.deepEqual(buckets, [11, 12, 13, 14].map((day) => Date.UTC(2026, 11, day) / 1000));
  record('buckets', { buckets: buckets.length });
});

test('2. 消息归一化跳过系统事件并按时间升序', () => {
  const normalized = normalizeMessages(MESSAGES['conv-b']);
  assert.deepEqual(normalized.map((item) => item.direction), ['inbound', 'outbound']);
  assert.ok(normalized[0].at < normalized[1].at);
});

test('3. 单会话派生：首响、解决时长、客户等待', () => {
  const recordA = recordFor({ id: 'conv-a', createdAt: Date.UTC(2026, 11, 12, 1, 0, 0) / 1000 });
  assert.equal(recordA.firstResponse.seconds, 50);
  assert.deepEqual(recordA.waits.map((wait) => wait.seconds), [40]);

  const recordB = recordFor({
    id: 'conv-b',
    createdAt: Date.UTC(2026, 11, 13, 2, 0, 0) / 1000,
    resolvedAt: Date.UTC(2026, 11, 13, 3, 0, 0) / 1000,
    status: 'resolved',
  });
  assert.equal(recordB.firstResponse.seconds, 65);
  assert.equal(recordB.resolutionSeconds, 3600);
  assert.deepEqual(recordB.waits.map((wait) => wait.seconds), [60]);
});

test('4. 时间序列：计数补零桶、平均带 count', () => {
  const records = [
    recordFor({ id: 'conv-a', createdAt: Date.UTC(2026, 11, 12, 1, 0, 0) / 1000 }),
    recordFor({ id: 'conv-b', createdAt: Date.UTC(2026, 11, 13, 2, 0, 0) / 1000 }),
  ];
  const range = { since: Date.UTC(2026, 11, 11) / 1000, until: Date.UTC(2026, 11, 14, 23, 59, 59) / 1000 };

  const conversations = timeseries(records, {
    metric: 'conversations_count',
    range,
    groupBy: 'day',
    timezoneOffset: 0,
  });
  assert.equal(conversations.length, 4, '四天应有四个桶');
  assert.deepEqual(conversations.map((point) => point.value), [0, 1, 1, 0]);

  const incoming = timeseries(records, {
    metric: 'incoming_messages_count',
    range,
    groupBy: 'day',
    timezoneOffset: 0,
  });
  assert.equal(incoming.reduce((sum, point) => sum + point.value, 0), 2);

  const response = timeseries(records, {
    metric: 'avg_first_response_time',
    range,
    groupBy: 'day',
    timezoneOffset: 0,
  });
  assert.equal(response.length, 2, '只有有样本的两天出点');
  assert.deepEqual(response.map((point) => point.count), [1, 1]);
  assert.ok(response.every((point) => point.value > 0));
  record('timeseries', { conversations: conversations.map((p) => p.value) });
});

test('5. 区间汇总与上一周期', () => {
  const records = [
    recordFor({ id: 'conv-a', createdAt: Date.UTC(2026, 11, 12, 1, 0, 0) / 1000 }),
    recordFor({
      id: 'conv-b',
      createdAt: Date.UTC(2026, 11, 13, 2, 0, 0) / 1000,
      resolvedAt: Date.UTC(2026, 11, 13, 3, 0, 0) / 1000,
      status: 'resolved',
    }),
  ];
  const range = { since: Date.UTC(2026, 11, 11) / 1000, until: Date.UTC(2026, 11, 14) / 1000 };
  const current = summarize(records, range);
  assert.equal(current.conversations_count, 2);
  assert.equal(current.incoming_messages_count, 2);
  assert.equal(current.outgoing_messages_count, 2);
  assert.equal(current.avg_first_response_time, 58, '(50+65)/2 四舍五入');
  assert.equal(current.reply_time, 50, '(40+60)/2');
  assert.equal(current.resolutions_count, 1);
  assert.equal(current.avg_resolution_time, 3600);

  const previous = summarize(records, { since: range.since - DAY * 3, until: range.since });
  assert.equal(previous.conversations_count, 0);
  record('summary', current);
});

test('6. 报告时间序列路由返回裸数组（不是 {data:[]}）', async () => {
  // 从 fixtures 的固定日期开始、覆盖到当前时间：既包含 2026-12-12/13 的会话，
  // 也包含测试里写入的“已解决”状态时间，避免依赖系统日期。
  const since = Date.UTC(2026, 11, 11) / 1000;
  const until = Math.floor(Date.now() / 1000) + 60;
  const result = await request(
    `${stack.url}/api/v2/accounts/1/reports?metric=conversations_count&since=${since}&until=${until}&group_by=day&type=account`,
  );
  assert.equal(result.status, 200, result.text);
  assert.ok(Array.isArray(result.json), `应是数组，实际 ${result.text.slice(0, 120)}`);
  assert.ok(result.json.length >= 7, '7 天应有至少 7 个桶');
  assert.equal(result.json.reduce((sum, point) => sum + point.value, 0), 2, '两条会话各计一次');
  record('route-timeseries', { points: result.json.length });
});

test('7. reports/summary 返回指标对象 + previous', async () => {
  const since = Date.UTC(2026, 11, 11) / 1000;
  const until = Math.floor(Date.now() / 1000) + 60;
  const result = await request(
    `${stack.url}/api/v2/accounts/1/reports/summary?since=${since}&until=${until}&type=account&group_by=day`,
  );
  assert.equal(result.status, 200, result.text);
  assert.ok(result.json && typeof result.json === 'object', result.text);
  assert.equal(result.json.conversations_count, 2);
  assert.equal(result.json.avg_first_response_time, 58);
  assert.equal(result.json.resolutions_count, 1);
  assert.ok(result.json.previous && typeof result.json.previous === 'object', '必须有 previous');
  assert.equal(result.json.previous.conversations_count, 0);
  record('route-summary', {
    conversations: result.json.conversations_count,
    firstResponse: result.json.avg_first_response_time,
    previous: result.json.previous.conversations_count,
  });
});

test('8. summary_reports：收件箱两行、客服一行、团队为空', async () => {
  const inbox = await request(`${stack.url}/api/v2/accounts/1/summary_reports/inbox?since=0&until=0`);
  assert.equal(inbox.status, 200, inbox.text);
  assert.ok(Array.isArray(inbox.json), inbox.text);
  assert.equal(inbox.json.length, 2, '两个 inbox 都应有一行');
  for (const row of inbox.json) {
    assert.ok(Number.isInteger(row.id));
    assert.ok('conversations_count' in row);
    assert.ok('resolved_conversations_count' in row);
  }

  const agent = await request(`${stack.url}/api/v2/accounts/1/summary_reports/agent`);
  assert.equal(agent.status, 200, agent.text);
  assert.equal(agent.json.length, 1);
  assert.equal(agent.json[0].id, 1);

  const team = await request(`${stack.url}/api/v2/accounts/1/summary_reports/team`);
  assert.equal(team.status, 200, team.text);
  assert.deepEqual(team.json, [], '没有团队时应为空数组，前端显示空态');
  record('route-summary-reports', {
    inboxes: inbox.json.map((row) => row.id),
    agents: agent.json.length,
    teams: team.json.length,
  });
});

test('9. grouped_conversation_metrics 只统计 open 会话', async () => {
  const result = await request(
    `${stack.url}/api/v2/accounts/1/live_reports/grouped_conversation_metrics?group_by=assignee_id`,
  );
  assert.equal(result.status, 200, result.text);
  assert.ok(Array.isArray(result.json), result.text);
  assert.equal(result.json.length, 1);
  const metric = result.json[0];
  assert.equal(metric.assignee_id, 1);
  assert.equal(metric.open, 1, 'conv-b 已 resolved，只应统计 conv-a');
  assert.equal(metric.unattended, 0);
  assert.equal(metric.unassigned, 0);

  const team = await request(
    `${stack.url}/api/v2/accounts/1/live_reports/grouped_conversation_metrics?group_by=team_id`,
  );
  assert.deepEqual(team.json, []);

  const invalid = await request(
    `${stack.url}/api/v2/accounts/1/live_reports/grouped_conversation_metrics?group_by=foo`,
  );
  assert.deepEqual(invalid.json, [], '非法 group_by 返回空数组，不伪造分组');
  record('route-grouped', metric);
});

test('10. CSV 下载返回 text/csv 与表头', async () => {
  const result = await request(
    `${stack.url}/api/v2/accounts/1/reports/inboxes?since=0&until=0`,
    { raw: true },
  );
  assert.equal(result.status, 200);
  assert.match(String(result.headers.get('content-type')), /text\/csv/);
  // fetch 的 response.text() 会按规范吃掉 BOM，所以这里校验表头而不是前导字节。
  assert.ok(result.text.startsWith('名称'), `CSV 应以表头开头：${result.text.slice(0, 40)}`);
  assert.match(result.text, /会话数/);
  assert.match(result.text, /本地 HTTP 测试/);
  record('route-csv', { bytes: result.text.length });
});

test('11. 非法 / 缺省的区间参数退化为最近 7 天', () => {
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const empty = normalizeRange({}, now);
  assert.equal(empty.until, Math.floor(now / 1000));
  assert.equal(empty.until - empty.since, 6 * DAY);

  const reversed = normalizeRange({ since: '2026-01-01', until: 'garbage' }, now);
  assert.equal(reversed.until - reversed.since, 6 * DAY);
  record('range-normalize', empty);
});

test('12. CSV 单元格转义（逗号与引号）', () => {
  const csv = toCsv(['名称', '会话数'], [['a,b', 1], ['say "hi"', 2]]);
  assert.match(csv, /"a,b",1/);
  assert.match(csv, /"say ""hi""",2/);
});
