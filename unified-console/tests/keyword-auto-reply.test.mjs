// 关键词自动回复规则：存储/路由、匹配优先级与引擎发送回归。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createAiEngine } from '../adapter/src/ai/engine.mjs';
import {
  matchAutoReplyRule,
  normalizeAutoReplyCreate,
} from '../adapter/src/auto-replies.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { register as registerAutoReplyRoutes } from '../adapter/src/routes/auto-replies.mjs';
import { register as registerAiRoutes } from '../adapter/src/routes/ai.mjs';
import { openStore } from '../adapter/src/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isoNow() {
  return new Date().toISOString();
}

function makeMessage({ messageId, conversationId, direction = 'inbound', text }) {
  return {
    messageId,
    direction,
    conversation: { conversationId, kind: 'dm' },
    sender: {
      senderId: direction === 'outbound' ? 'self' : 'user_a',
      isSelf: direction === 'outbound',
      type: 'user',
    },
    segments: [{ type: 'text', text }],
    text,
    occurredAt: isoNow(),
    receivedAt: isoNow(),
  };
}

function createFakeAllbot() {
  const handlers = new Set();
  const posts = [];
  const conversations = new Map();
  const connection = { providerId: 'http', accountId: 'local' };
  let outboundCounter = 0;

  function conversationResult(conversationId, limit = 50) {
    return {
      ok: true,
      conversation: { conversationId, kind: 'dm', nativeId: 'peer-1' },
      connection: { ...connection, connectionId: 'conn-http' },
      messages: (conversations.get(conversationId) ?? []).slice(-limit),
    };
  }

  return {
    posts,
    conversations,
    subscribe(handler) {
      handlers.add(handler);
      return { stop() { handlers.delete(handler); } };
    },
    async conversation(conversationId, { limit = 50 } = {}) {
      return conversationResult(conversationId, limit);
    },
    async get(pathname) {
      const match = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
      if (match) {
        return conversationResult(decodeURIComponent(match[1]));
      }
      if (pathname === '/api/accounts' || pathname.startsWith('/api/accounts?')) {
        return {
          ok: true,
          channels: [{
            id: connection.providerId,
            statusSupported: true,
            accounts: [{
              id: connection.accountId,
              status: { state: 'online', checkedAt: isoNow() },
            }],
          }],
        };
      }
      if (pathname === '/api/inboxes') return { ok: true, inboxes: [] };
      throw new Error(`unexpected GET ${pathname}`);
    },
    async sendMessage(body) {
      posts.push({ path: '/api/messages', body });
      outboundCounter += 1;
      const message = makeMessage({
        messageId: `out-${outboundCounter}`,
        conversationId: body.conversationId,
        direction: 'outbound',
        text: body.text,
      });
      const list = conversations.get(body.conversationId) ?? [];
      list.push(message);
      conversations.set(body.conversationId, list);
      return {
        ok: true,
        commandId: `cmd-${outboundCounter}`,
        messageId: message.messageId,
        conversationId: body.conversationId,
        status: 'accepted',
        replay: false,
      };
    },
  };
}

function createEngineHarness() {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-auto-reply-'));
  const runtimeDir = path.join(tempRoot, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    path.join(runtimeDir, 'console.json'),
    JSON.stringify({ ai: { model: { provider: 'mock' } } }, null, 2),
    'utf8'
  );
  const store = openStore(runtimeDir);
  const allbot = createFakeAllbot();
  const skybotCalls = [];
  const skybot = {
    async call(method, pathname) {
      skybotCalls.push({ method, path: pathname });
      throw new Error('keyword auto-reply must not call skybot');
    },
  };
  const config = {
    runtimeDir,
    paths: { runtimeDir, logsDir: path.join(runtimeDir, 'logs') },
    allbot: { baseUrl: 'http://127.0.0.1:8788' },
    skybot: { baseUrl: 'http://127.0.0.1:8789' },
  };
  const log = { log() {}, warn() {}, error() {} };
  const engine = createAiEngine({ config, store, allbot, skybot, log });

  function cleanup() {
    try {
      engine.stop();
    } finally {
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
  return { engine, store, allbot, skybotCalls, cleanup };
}

function inboundEvent(conversationId, message, eventId = 1) {
  return {
    event: 'message.created',
    eventId,
    data: {
      eventType: 'message.created',
      conversationId,
      messageId: message.messageId,
      source: { channelId: 'http' },
      data: message,
    },
  };
}

async function deliver(harness, conversationId, messageId, text) {
  const message = makeMessage({ messageId, conversationId, text });
  const list = harness.allbot.conversations.get(conversationId) ?? [];
  list.push(message);
  harness.allbot.conversations.set(conversationId, list);
  return harness.engine.handleEvent(inboundEvent(conversationId, message));
}

test('store: 同一渠道/账号可保存多条关键词规则并完整往返', () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-auto-reply-store-'));
  const store = openStore(path.join(tempRoot, 'runtime'));
  try {
    const first = store.createAutoReplyRule({
      channelId: 'qqbot',
      accountId: null,
      matchMode: 'contains',
      keywords: ['价格', '多少钱'],
      replyText: '固定回复：99元',
      enabled: true,
    });
    const second = store.createAutoReplyRule({
      channelId: 'qqbot',
      accountId: 'qqbot-main',
      matchMode: 'exact',
      keywords: ['你好'],
      replyText: '您好',
      enabled: false,
    });
    assert.notEqual(first.id, second.id);
    assert.deepEqual(first.keywords, ['价格', '多少钱']);
    assert.equal(first.accountId, null);
    assert.equal(first.enabled, true);
    assert.equal(second.enabled, false);

    assert.equal(store.listAutoReplyRules().length, 2);
    const updated = store.updateAutoReplyRule(first.id, {
      replyText: '固定回复：100元',
      enabled: false,
    });
    assert.equal(updated.replyText, '固定回复：100元');
    assert.equal(updated.enabled, false);
    assert.deepEqual(updated.keywords, ['价格', '多少钱'], '部分更新不清空未改字段');

    assert.equal(store.deleteAutoReplyRule(first.id), true);
    assert.equal(store.getAutoReplyRule(first.id), null);
    assert.equal(store.listAutoReplyRules().length, 1);
    assert.equal(store.deleteAutoReplyRule(first.id), false);
  } finally {
    store.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('自动回复规则校验：关键词解析与必填项', () => {
  const ok = normalizeAutoReplyCreate({
    channelId: 'qqbot',
    keywords: '价格，多少钱\n发货时间',
    replyText: '固定回复',
    matchMode: 'contains',
  });
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.value.keywords, ['价格', '多少钱', '发货时间']);
  assert.equal(ok.value.accountId, null);
  assert.equal(ok.value.enabled, true);
  assert.equal(normalizeAutoReplyCreate({ channelId: 'qqbot', keywords: '', replyText: 'x' }).error, '请至少填写一个触发词');
  assert.equal(normalizeAutoReplyCreate({ channelId: 'qqbot', keywords: ['a'], replyText: '' }).error, '请填写回复内容');
  assert.equal(normalizeAutoReplyCreate({ keywords: ['a'], replyText: 'x' }).error, '请选择渠道');
  assert.equal(normalizeAutoReplyCreate({ channelId: 'qqbot', keywords: ['a'], replyText: 'x', matchMode: 'bad' }).error.includes('匹配方式'), true);
});

test('匹配：包含/完全一致、账号范围与优先级', () => {
  const base = {
    matchMode: 'contains',
    replyText: 'reply',
    enabled: true,
    updatedAt: '2026-12-23T00:00:00.000Z',
  };
  const rules = [
    { ...base, id: 'wide', channelId: 'qqbot', accountId: null, keywords: ['价格'] },
    { ...base, id: 'exact-account', channelId: 'qqbot', accountId: 'qqbot-main', matchMode: 'exact', keywords: ['价格'] },
    { ...base, id: 'disabled', channelId: 'qqbot', accountId: 'qqbot-main', enabled: false, keywords: ['退货'] },
    { ...base, id: 'other-channel', channelId: 'feishu', accountId: null, keywords: ['价格'] },
  ];
  const matched = matchAutoReplyRule(rules, {
    text: '价格',
    channelId: 'qqbot',
    accountId: 'qqbot-main',
  });
  assert.equal(matched.rule.id, 'exact-account');
  assert.equal(matched.matchMode, 'exact');
  const wideMatched = matchAutoReplyRule(rules, {
    text: '请问价格是多少',
    channelId: 'qqbot',
    accountId: 'qqbot-main',
  });
  assert.equal(wideMatched.rule.id, 'wide');
  const contains = matchAutoReplyRule(
    [{ ...base, id: 'contains', channelId: 'qqbot', accountId: null, keywords: ['Price'] }],
    { text: 'what is the PRICE?', channelId: 'qqbot', accountId: 'qqbot-main' }
  );
  assert.equal(contains.rule.id, 'contains');
  assert.equal(
    matchAutoReplyRule(rules, { text: '退货', channelId: 'qqbot', accountId: 'qqbot-main' }),
    null,
    '停用规则不参与匹配'
  );
  assert.equal(
    matchAutoReplyRule(rules, { text: '你好', channelId: 'qqbot', accountId: 'qqbot-main' }),
    null
  );
});

test('引擎：命中关键词后发送固定回复、写审计且不调用 SkyBot', async () => {
  const harness = createEngineHarness();
  try {
    harness.store.createAutoReplyRule({
      channelId: 'http',
      accountId: 'local',
      matchMode: 'contains',
      keywords: ['价格', '多少钱'],
      replyText: '固定回复：99元',
      enabled: true,
    });

    const result = await deliver(harness, 'conv-1', 'm-1', '请问价格是多少？');
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.equal(result.provider, 'keyword');
    assert.equal(result.text, '固定回复：99元');
    assert.equal(harness.allbot.posts.length, 1);
    assert.equal(harness.allbot.posts[0].body.text, '固定回复：99元');
    assert.equal(harness.allbot.posts[0].body.idempotencyKey, 'ai:conv-1:m-1');
    assert.equal(harness.skybotCalls.length, 0, '关键词回复不调用 SkyBot');

    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].provider, 'keyword');
    assert.equal(events[0].ok, true);
    assert.equal(events[0].output, '固定回复：99元');

    const duplicate = await harness.engine.handleEvent(
      inboundEvent('conv-1', makeMessage({ messageId: 'm-1', conversationId: 'conv-1', text: '请问价格是多少？' }), 2)
    );
    assert.equal(duplicate.skipped, 'duplicate');
    assert.equal(harness.allbot.posts.length, 1, '同一条入站消息不重复回复');
  } finally {
    harness.cleanup();
  }
});

test('引擎：未命中关键词时保留原有智能体自动回复', async () => {
  const harness = createEngineHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
      skipIfHumanReplied: false,
    });
    harness.store.createAutoReplyRule({
      channelId: 'http',
      accountId: 'local',
      keywords: ['价格'],
      replyText: '固定回复：99元',
      enabled: true,
    });

    const nonMatch = await deliver(harness, 'conv-2', 'm-1', '你好');
    assert.equal(nonMatch.sent, true);
    assert.notEqual(nonMatch.provider, 'keyword');
    assert.match(harness.allbot.posts[0].body.text, /【模拟 AI】/);

    const matched = await deliver(harness, 'conv-2', 'm-2', '价格多少');
    assert.equal(matched.provider, 'keyword');
    assert.equal(harness.allbot.posts[1].body.text, '固定回复：99元');
  } finally {
    harness.cleanup();
  }
});

test('routes: 自动回复规则 CRUD 与错误校验', async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-auto-reply-routes-'));
  const store = openStore(path.join(tempRoot, 'runtime'));
  const router = createRouter();
  const base = { route: router.route, store, config: {}, allbot: null, skybot: null, ai: undefined };
  registerAutoReplyRoutes(base);

  async function call(method, url, body) {
    const hasBody = body !== undefined;
    const req = {
      method,
      url,
      headers: {
        host: '127.0.0.1:6180',
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
      },
      resume() {},
      async *[Symbol.asyncIterator]() {
        if (hasBody) yield Buffer.from(JSON.stringify(body));
      },
    };
    const res = {
      statusCode: 0,
      headers: {},
      body: null,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = { ...headers };
        this.headersSent = true;
      },
      end(buffer) {
        this.body = buffer ? JSON.parse(String(buffer)) : null;
        this.writableEnded = true;
      },
      destroy() { this.destroyed = true; },
      on() {},
    };
    await router.handle(req, res, base);
    return { status: res.statusCode, body: res.body };
  }

  try {
    let response = await call('GET', '/api/console/auto-replies');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.rules, []);

    response = await call('POST', '/api/console/auto-replies', {
      channelId: 'qqbot',
      matchMode: 'exact',
      keywords: ['你好'],
      replyText: '您好，有什么可以帮您？',
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.rule.matchMode, 'exact');
    assert.deepEqual(response.body.rule.keywords, ['你好']);
    const id = response.body.rule.id;
    assert.ok(id);

    response = await call('POST', '/api/console/auto-replies', { channelId: 'qqbot', keywords: [], replyText: 'x' });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'INVALID_AUTO_REPLY');

    response = await call('PUT', `/api/console/auto-replies/${id}`, { replyText: '新回复', enabled: false });
    assert.equal(response.status, 200);
    assert.equal(response.body.rule.replyText, '新回复');
    assert.equal(response.body.rule.enabled, false);

    response = await call('GET', '/api/console/auto-replies');
    assert.equal(response.body.rules.length, 1);
    assert.equal(response.body.rules[0].enabled, false);

    response = await call('PUT', '/api/console/auto-replies/missing', { replyText: 'x' });
    assert.equal(response.status, 404);

    response = await call('DELETE', `/api/console/auto-replies/${id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.deleted, true);
    response = await call('GET', '/api/console/auto-replies');
    assert.equal(response.body.rules.length, 0);
  } finally {
    store.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('UI：AutoReplyDrawer 提供关键词/回复配置，AiPage 用新规则抽屉替换新建入口', () => {
  const drawer = readFileSync(
    path.join(ROOT, 'ui/app/javascript/dashboard/routes/console/components/ai/AutoReplyDrawer.vue'),
    'utf8'
  );
  assert.match(drawer, /触发词/);
  assert.match(drawer, /回复内容/);
  assert.match(drawer, /包含触发词/);
  assert.match(drawer, /完全一致/);
  assert.match(drawer, /api\.post\('\/api\/console\/auto-replies'/);
  assert.match(drawer, /api\.put\(/);
  assert.match(drawer, /\/api\/console\/auto-replies\/\$\{encodeURIComponent\(props\.rule\.id\)\}/);

  const page = readFileSync(
    path.join(ROOT, 'ui/app/javascript/dashboard/routes/console/pages/AiPage.vue'),
    'utf8'
  );
  assert.match(page, /AutoReplyDrawer/);
  assert.match(page, /openAutoCreate/);
  assert.match(page, /自动回复规则/);
  assert.doesNotMatch(page, /智能体自动回复规则（原有）/);
  assert.doesNotMatch(page, /ConversationOverridePanel/);
  assert.doesNotMatch(page, /RuleDrawer/);
  assert.match(page, /调用审计/);
  assert.match(page, /对话筛选/);
  assert.match(page, /audit-conversation-filter/);
  assert.match(page, /上一页/);
  assert.match(page, /下一页/);
  assert.match(page, /AUDIT_PAGE_SIZES/);
  assert.match(page, /api\.get\('\/api\/console\/auto-replies'\)/);
  assert.match(page, /query\.conversationId = auditConversationId\.value/);
  assert.doesNotMatch(page, /@click="openCreate"/, 'AI 托管的「新建规则」应打开关键词自动回复抽屉');

  const auditTable = readFileSync(
    path.join(ROOT, 'ui/app/javascript/dashboard/routes/console/components/ai/AuditEventsTable.vue'),
    'utf8'
  );
  assert.doesNotMatch(auditTable, /审计详情/);
  assert.doesNotMatch(auditTable, /JsonViewer/);
  assert.doesNotMatch(auditTable, /expandedId/);
});

test('审计事件 API：按对话筛选并返回分页信息', async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-audit-pages-'));
  const store = openStore(path.join(tempRoot, 'runtime'));
  const baseAt = Date.parse('2026-12-23T00:00:00.000Z');
  const add = (index, conversationUuid) => store.addAiEvent({
    at: baseAt + index * 1000,
    conversationUuid,
    messageUuid: `m-${index}`,
    ruleId: 'rule-1',
    provider: 'keyword',
    ok: true,
    input: `输入 ${index}`,
    output: `输出 ${index}`,
  });
  add(0, 'conv-a');
  add(1, 'conv-b');
  add(2, 'conv-a');
  add(3, 'conv-b');
  add(4, 'conv-a');

  const router = createRouter();
  const base = {
    route: router.route,
    store,
    config: {},
    allbot: null,
    skybot: null,
    ai: undefined,
    log: { log() {}, warn() {}, error() {} },
  };
  registerAiRoutes(base);

  async function call(url) {
    const req = {
      method: 'GET',
      url,
      headers: { host: '127.0.0.1:6180' },
      resume() {},
      async *[Symbol.asyncIterator]() {},
    };
    const res = {
      statusCode: 0,
      headers: {},
      body: null,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = { ...headers };
        this.headersSent = true;
      },
      end(buffer) {
        this.body = buffer ? JSON.parse(String(buffer)) : null;
        this.writableEnded = true;
      },
      destroy() { this.destroyed = true; },
      on() {},
    };
    await router.handle(req, res, base);
    return { status: res.statusCode, body: res.body };
  }

  try {
    let response = await call('/api/console/ai/events?page=1&limit=2');
    assert.equal(response.status, 200);
    assert.equal(response.body.events.length, 2);
    assert.equal(response.body.total, 5);
    assert.equal(response.body.totalPages, 3);
    assert.equal(response.body.page, 1);
    assert.equal(response.body.perPage, 2);
    assert.equal(response.body.events[0].output, '输出 4', '按时间倒序');

    response = await call('/api/console/ai/events?page=3&limit=2');
    assert.equal(response.body.events.length, 1);
    assert.equal(response.body.page, 3);

    response = await call('/api/console/ai/events?page=1&limit=2&conversationId=conv-a');
    assert.equal(response.body.total, 3);
    assert.equal(response.body.totalPages, 2);
    assert.equal(response.body.events.length, 2);
    assert.equal(response.body.events.every(event => event.conversationId === 'conv-a'), true);

    response = await call('/api/console/ai/events?page=2&limit=2&conversationId=conv-a');
    assert.equal(response.body.events.length, 1);
    assert.equal(response.body.events[0].output, '输出 0');

    response = await call('/api/console/ai/events?conversationId=not-found');
    assert.equal(response.body.total, 0);
    assert.equal(response.body.totalPages, 1);
    assert.deepEqual(response.body.events, []);
  } finally {
    try {
      globalThis.__consoleAiEngine?.stop?.();
    } finally {
      delete globalThis.__consoleAiEngine;
      delete globalThis.__consoleAiStore;
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }
});
