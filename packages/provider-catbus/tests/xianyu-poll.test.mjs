import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createXianyuPoller } from '../src/xianyu-poll.js';

function makeCredential(dir) {
  const path = join(dir, 'default.json');
  writeFileSync(path, JSON.stringify({
    user: { id: 'self-1' },
    scopes: {
      main: {
        cookies: [
          { name: '_m_h5_tk', value: 'token_123' },
          { name: 'unb', value: '1000000002' },
        ],
      },
    },
  }));
  return path;
}

function jsonResponse(body) {
  return {
    status: 200,
    async text() {
      return JSON.stringify(body);
    },
  };
}

test('xianyu 轮询：session.sync 发现新会话后拉历史并输出新消息', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xianyu-poll-'));
  const controller = new AbortController();
  try {
    const credentialPath = makeCredential(dir);
    const started = Date.now();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      const latest = calls === 1 ? started - 1000 : started + 1000;
      return jsonResponse({
        ret: ['SUCCESS::接口调用成功'],
        data: {
          sessions: [{
            session: { sessionId: 's1', sessionType: 1 },
            message: { summary: { ts: latest, unread: 1 } },
          }],
        },
      });
    };
    const historyCalls = [];
    const client = {
      async history(cid, options) {
        historyCalls.push({ cid, ...options });
        return {
          ok: true,
          messages: [
            {
              id: 'm1',
              conversation_id: 's1',
              from: { id: 'buyer-1', name: '买家' },
              type: 'text',
              text: '测试消息',
              media: [],
              created_at: new Date(started + 1000).toISOString(),
            },
            {
              id: 'm2',
              conversation_id: 's1',
              from: { id: 'self-1', name: '本账号' },
              type: 'text',
              text: '自己发的',
              media: [],
              created_at: new Date(started + 1001).toISOString(),
            },
          ],
        };
      },
    };
    const drafts = [];
    const poller = createXianyuPoller({
      client,
      account: { id: 'xianyu-main', account: 'default', credentialPath },
      fetchImpl,
      intervalMs: 5,
      onDraft: (message) => drafts.push(message),
      signal: controller.signal,
      logger: { warn() {} },
    });
    assert.ok(poller);

    const running = poller.start();
    const deadline = Date.now() + 1000;
    while (drafts.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    await running;

    assert.equal(drafts.length, 2);
    assert.equal(drafts[0].text, '测试消息');
    assert.equal(drafts[0].is_self, undefined);
    assert.equal(drafts[1].text, '自己发的');
    assert.equal(drafts[1].is_self, true);
    assert.equal(historyCalls[0].cid, 's1');
    assert.ok(calls >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('xianyu 轮询：没有登录态时不启动', () => {
  const client = { history: async () => ({ ok: true, messages: [] }) };
  const poller = createXianyuPoller({
    client,
    account: { id: 'xianyu-main', account: 'missing', credentialPath: join(tmpdir(), 'does-not-exist-xianyu.json') },
    fetchImpl: async () => jsonResponse({ ret: ['SUCCESS'], data: { sessions: [] } }),
    onDraft() {},
  });
  assert.equal(poller, null);
});
