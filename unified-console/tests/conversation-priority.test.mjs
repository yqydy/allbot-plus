// 会话优先级持久化：toggle_priority 写入 conversation_state.priority，
// 刷新/重启（新 layer 复用同一 store）后仍能读到。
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
const CONV_UUID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_ID = 'x-test';
const ACCOUNT_ID = 'local';

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'console-priority-'));
  store = openStore(dir);
  store.idMap('conversation', CONV_UUID);
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function summaryFixture() {
  return {
    id: CONV_UUID,
    providerId: CHANNEL_ID,
    accountId: ACCOUNT_ID,
    peerId: 'peer-1',
    peerName: '测试对端',
    createdAt: '2026-12-22T01:00:00.000Z',
    lastMessageAt: '2026-12-22T01:00:00.000Z',
    lastMessage: {
      messageId: 'msg-1',
      text: '你好',
      direction: 'inbound',
      occurredAt: '2026-12-22T01:00:00.000Z',
      segments: [{ type: 'text', text: '你好' }],
    },
  };
}

function createStubAllBot() {
  return {
    get: async () => ({ ok: true, channels: [] }),
    inbox: async () => ({ ok: true, conversations: [summaryFixture()] }),
    accounts: async () => ({ ok: true, channels: [] }),
    conversation: async () => ({ ok: true, messages: [] }),
    channels: async () => ({ ok: true, channels: [] }),
  };
}

async function startHarness() {
  const allbot = createStubAllBot();
  const router = createRouter();
  registerChatwoot({ route: router.route, config: {}, store, allbot, log: silentLog });
  const server = http.createServer((req, res) => {
    router.handle(req, res, { config: {}, store, allbot, log: silentLog }).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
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
          await new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

async function requestJson(baseUrl, suffix, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${suffix}`, {
    method,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

test('toggle_priority 持久化优先级，非法值忽略，null 可清除', async () => {
  const cid = store.idMap('conversation', CONV_UUID);
  const actionUrl = `/api/v1/accounts/1/conversations/${cid}/toggle_priority`;
  const listUrl = '/api/v1/accounts/1/conversations?status=all';
  const harness = await startHarness();
  try {
    const setUrgent = await requestJson(harness.baseUrl, actionUrl, {
      method: 'POST',
      body: { priority: 'urgent' },
    });
    assert.equal(setUrgent.status, 200, setUrgent.text);
    assert.equal(setUrgent.json.priority, 'urgent');

    const listed = await requestJson(harness.baseUrl, listUrl);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(
      listed.json.data.payload.find((item) => item.uuid === CONV_UUID).priority,
      'urgent',
      '列表接口应返回已保存的优先级',
    );

    // 新 layer 复用同一个 store，模拟刷新/重启后的读取。
    const second = await startHarness();
    try {
      const afterRestart = await requestJson(second.baseUrl, listUrl);
      assert.equal(
        afterRestart.json.data.payload.find((item) => item.uuid === CONV_UUID).priority,
        'urgent',
      );
      const invalid = await requestJson(second.baseUrl, actionUrl, {
        method: 'POST',
        body: { priority: 'not-a-priority' },
      });
      assert.equal(invalid.status, 200, invalid.text);
      assert.equal(invalid.json.priority, 'urgent', '非法优先级不应覆盖已有值');

      const cleared = await requestJson(second.baseUrl, actionUrl, {
        method: 'POST',
        body: { priority: null },
      });
      assert.equal(cleared.status, 200, cleared.text);
      assert.equal(cleared.json.priority, null);
    } finally {
      await second.stop();
    }
  } finally {
    await harness.stop();
  }
});
