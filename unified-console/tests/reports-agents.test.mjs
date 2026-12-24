// 报告页的智能体口径：
// - /agents 返回 SkyBot 智能体（pipeline），不再返回本地管理员；
// - 未分配 = 没有绑定智能体的打开会话；
// - 按智能体划分配置只统计各智能体名下会话；
// - summary_reports/agent 按智能体返回汇总行。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const routesUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;

const { register: registerChatwoot } = await import(routesUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);

const silentLog = { info() {}, warn() {}, error() {} };
const PIPELINE_A = '11111111-1111-4111-8111-111111111111';
const PIPELINE_B = '22222222-2222-4222-8222-222222222222';
const PIPELINE_UNUSED = '33333333-3333-4333-8333-333333333333';
const NOW = new Date().toISOString();
const NOW_SEC = Math.floor(Date.now() / 1000);

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'console-report-agents-'));
  store = openStore(dir);
  // wechat_ipad 通配账号绑定 智能体A；x-local 本地账号绑定但无 pipeline（不分配智能体）。
  store.upsertBinding({ channelId: 'wechat_ipad', accountId: null, pipelineId: PIPELINE_A });
  store.upsertBinding({ channelId: 'x-local', accountId: 'local', pipelineId: null });
  store.setConversationState('conv-3', { status: 'open' });
  store.setConversationState('conv-4', { status: 'resolved' });
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const SUMMARIES = [
  {
    id: 'conv-1', providerId: 'wechat_ipad', accountId: 'acct-a', peerId: 'peer-1', peerName: '示例用户1',
    createdAt: NOW, lastMessageAt: NOW, unreadCount: 1,
    lastMessage: { direction: 'inbound', text: '你好', occurredAt: NOW },
  },
  {
    id: 'conv-2', providerId: 'wechat_ipad', accountId: 'acct-b', peerId: 'peer-2', peerName: '示例用户2',
    createdAt: NOW, lastMessageAt: NOW, unreadCount: 0,
    lastMessage: { direction: 'inbound', text: '你好', occurredAt: NOW },
  },
  {
    id: 'conv-3', providerId: 'x-local', accountId: 'local', peerId: 'peer-3', peerName: '示例用户3',
    createdAt: NOW, lastMessageAt: NOW, unreadCount: 0,
    lastMessage: { direction: 'inbound', text: '你好', occurredAt: NOW },
  },
  {
    id: 'conv-4', providerId: 'x-local', accountId: 'local', peerId: 'peer-4', peerName: '示例用户4',
    createdAt: NOW, lastMessageAt: NOW, unreadCount: 0,
    lastMessage: { direction: 'inbound', text: '你好', occurredAt: NOW },
  },
];

const allbot = {
  async inbox() {
    return { ok: true, conversations: SUMMARIES };
  },
  async conversation() {
    return { ok: true, messages: [] };
  },
  async accounts() {
    return { ok: true, channels: [] };
  },
  async channels() {
    return { ok: true, channels: [] };
  },
  async get() {
    throw new Error('unexpected allbot.get');
  },
};

const skybot = {
  async call(method, apiPath) {
    assert.equal(method, 'GET');
    if (apiPath === '/api/v1/pipelines') {
      return {
        ok: true,
        code: 0,
        data: {
          pipelines: [
            { uuid: PIPELINE_A, name: '智能体A', description: 'A 助手' },
            { uuid: PIPELINE_B, name: '智能体B', description: 'B 助手' },
            { uuid: PIPELINE_UNUSED, name: '未绑定智能体' },
          ],
        },
      };
    }
    throw new Error(`unexpected skybot path ${apiPath}`);
  },
};

async function startHarness() {
  const router = createRouter();
  registerChatwoot({ route: router.route, config: {}, store, allbot, skybot, log: silentLog });
  const server = http.createServer((req, res) => {
    router.handle(req, res, { config: {}, store, allbot, skybot, log: silentLog }).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error?.message ?? error) }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        async stop() {
          await new Promise(done => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

async function requestJson(baseUrl, suffix) {
  const response = await fetch(`${baseUrl}${suffix}`);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

test('报告页使用智能体口径：列表、未分配、分组与汇总', async () => {
  const harness = await startHarness();
  try {
    const agentsRes = await requestJson(harness.baseUrl, '/api/v1/accounts/1/agents');
    assert.equal(agentsRes.status, 200, agentsRes.text);
    assert.ok(Array.isArray(agentsRes.json), agentsRes.text);
    assert.equal(agentsRes.json.length, 3);
    assert.deepEqual(
      agentsRes.json.map(agent => agent.name),
      ['智能体A', '智能体B', '未绑定智能体']
    );
    assert.ok(agentsRes.json.every(agent => agent.availability_status === 'online'));
    assert.ok(agentsRes.json.every(agent => Number.isInteger(agent.id)));
    const agentA = agentsRes.json.find(agent => agent.name === '智能体A');
    const agentB = agentsRes.json.find(agent => agent.name === '智能体B');

    const metricsRes = await requestJson(harness.baseUrl, '/api/v2/accounts/1/live_reports/conversation_metrics');
    assert.equal(metricsRes.status, 200, metricsRes.text);
    assert.equal(metricsRes.json.open, 3, 'conv-4 已解决，不应计入打开');
    assert.equal(metricsRes.json.unassigned, 1, '只有未绑定智能体的 conv-3 算未分配');
    assert.equal(metricsRes.json.pending, 0);

    const groupedRes = await requestJson(
      harness.baseUrl,
      '/api/v2/accounts/1/live_reports/grouped_conversation_metrics?group_by=assignee_id'
    );
    assert.equal(groupedRes.status, 200, groupedRes.text);
    assert.ok(Array.isArray(groupedRes.json), groupedRes.text);
    const rowA = groupedRes.json.find(row => row.assignee_id === agentA.id);
    const rowB = groupedRes.json.find(row => row.assignee_id === agentB.id);
    assert.ok(rowA, '智能体A 应有分组行（两条通配绑定会话）');
    assert.equal(rowA.open, 2);
    assert.equal(rowB, undefined, '没有会话的智能体不应出现 0 行（表格显示 0）');
    assert.equal(groupedRes.json.some(row => row.assignee_id === 1), false, '不应再出现本地管理员 id=1');

    const summaryRes = await requestJson(
      harness.baseUrl,
      `/api/v2/accounts/1/summary_reports/agent?since=${NOW_SEC - 3600}&until=${NOW_SEC + 3600}`
    );
    assert.equal(summaryRes.status, 200, summaryRes.text);
    assert.equal(summaryRes.json.length, 3, '每个智能体都应有一行汇总');
    const summaryA = summaryRes.json.find(row => row.id === agentA.id);
    assert.equal(summaryA.conversations_count, 2);
    const summaryB = summaryRes.json.find(row => row.id === agentB.id);
    assert.equal(summaryB.conversations_count, 0);
  } finally {
    await harness.stop();
  }
});
