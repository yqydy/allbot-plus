// AI 引用上下文档测（WP-ADAPTER-QUOTE）。
//
// 覆盖：SSE 不带 quoted 时从会话回读补齐、quoted 直接携带、console_quote 字段兼容、
// 无引用时 prompt 保持原样、敏感字段不进 prompt/日志/审计。
// 全部使用进程内 fake AllBot/SkyBot + 临时 runtime，不访问网络、不启动真实服务。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAiEngine } from '../adapter/src/ai/engine.mjs';
import { openStore } from '../adapter/src/store.mjs';

const CHANNEL_ID = 'feishu';
const ACCOUNT_ID = 'acct_example';

function isoNow() {
  return new Date().toISOString();
}

function makeMessage({
  messageId,
  conversationId,
  direction = 'inbound',
  text = '',
  occurredAt = isoNow(),
  sender = {},
  ...extra
}) {
  const segments = extra.segments ?? (text ? [{ type: 'text', text }] : []);
  delete extra.segments;
  return {
    messageId,
    direction,
    conversation: { conversationId, kind: 'dm' },
    sender: {
      senderId: direction === 'outbound' ? 'self' : 'user_a',
      isSelf: direction === 'outbound',
      type: 'user',
      ...sender,
    },
    segments,
    text,
    occurredAt,
    receivedAt: occurredAt,
    ...extra,
  };
}

function createFakeAllbot() {
  const handlers = new Set();
  const posts = [];
  const conversations = new Map();
  let outboundCounter = 0;

  function conversationResult(conversationId, limit = 50) {
    return {
      ok: true,
      conversation: { conversationId, kind: 'dm', nativeId: 'peer-example' },
      connection: { providerId: CHANNEL_ID, accountId: ACCOUNT_ID, connectionId: `conn-${CHANNEL_ID}` },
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
      if (match) return conversationResult(decodeURIComponent(match[1]));
      if (pathname === '/api/inboxes') return { ok: true, inboxes: [] };
      if (pathname === '/api/accounts' || pathname.startsWith('/api/accounts?')) {
        return {
          ok: true,
          channels: [{
            id: CHANNEL_ID,
            label: '示例渠道',
            statusSupported: true,
            accounts: [{
              id: ACCOUNT_ID,
              label: '示例账号',
              status: { state: 'online', checkedAt: isoNow() },
            }],
          }],
        };
      }
      throw Object.assign(new Error(`unexpected GET ${pathname}`), { code: 'UNEXPECTED_REQUEST' });
    },
    async sendMessage(body) {
      posts.push({ path: '/api/messages', body });
      outboundCounter += 1;
      const message = makeMessage({
        messageId: `ai-out-${outboundCounter}`,
        conversationId: body.conversationId,
        direction: 'outbound',
        text: body.text,
        sender: { senderId: 'self', name: 'AI' },
      });
      const list = conversations.get(body.conversationId) ?? [];
      list.push(message);
      conversations.set(body.conversationId, list);
      return {
        ok: true,
        commandId: `ai-cmd-${outboundCounter}`,
        messageId: message.messageId,
        conversationId: body.conversationId,
        status: 'accepted',
        replay: false,
      };
    },
  };
}

function createFakeSkybot({ reply = '已收到引用消息', failMessage = null } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, pathname, options = {}) {
      calls.push({ method, path: pathname, options });
      if (method === 'POST' && /^\/api\/v1\/pipelines\/([^/]+)\/run$/.test(pathname)) {
        if (failMessage) return { ok: false, code: 'SKYBOT_ERROR', msg: failMessage };
        return { ok: true, code: 0, data: { status: 'completed', reply, replies: [reply] } };
      }
      return { ok: false, code: 'FAKE_SKYBOT_UNKNOWN', msg: `fake skybot: ${method} ${pathname}` };
    },
  };
}

function createHarness({ model = { provider: 'mock' }, skybotOptions } = {}) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-ai-quote-'));
  const runtimeDir = path.join(tempRoot, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    path.join(runtimeDir, 'console.json'),
    JSON.stringify({ ai: { model } }, null, 2),
    'utf8',
  );
  const store = openStore(runtimeDir);
  const allbot = createFakeAllbot();
  const skybot = createFakeSkybot(skybotOptions);
  const logLines = [];
  const log = {
    log: (message) => logLines.push(String(message)),
    warn: (message) => logLines.push(String(message)),
    error: (message) => logLines.push(String(message)),
  };
  const config = {
    runtimeDir,
    paths: { runtimeDir, logsDir: path.join(runtimeDir, 'logs') },
    allbot: { baseUrl: 'http://127.0.0.1:1' },
    skybot: { baseUrl: 'http://127.0.0.1:1' },
  };
  const engine = createAiEngine({ config, store, allbot, skybot, log });

  function cleanup() {
    try {
      engine.stop();
    } finally {
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return { engine, store, allbot, skybot, logLines, cleanup };
}

function bindPipeline(harness, extra = {}) {
  harness.store.upsertBinding({
    channelId: CHANNEL_ID,
    accountId: ACCOUNT_ID,
    mode: 'auto',
    provider: 'pipeline',
    pipelineId: 'pipeline-quote',
    minIntervalMs: 0,
    ...extra,
  });
}

function inboundEvent(conversationId, message, eventId = 1) {
  return {
    event: 'message.created',
    eventId,
    data: {
      eventType: 'message.created',
      conversationId,
      messageId: message.messageId,
      source: { channelId: CHANNEL_ID },
      data: message,
    },
  };
}

function pipelinePromptOf(harness) {
  const runCall = harness.skybot.calls.find(
    (call) => call.method === 'POST' && call.path.endsWith('/run'),
  );
  assert.ok(runCall, 'expected a SkyBot pipeline run call');
  return runCall.options.body.message;
}

test('AI prompt 带引用原文：SSE 无 quoted 时从回读的会话时间线补齐', async () => {
  const harness = createHarness();
  try {
    bindPipeline(harness);
    const conversationId = 'conv-quote';
    const target = makeMessage({
      messageId: 'm-target',
      conversationId,
      text: '示例引用原文',
      sender: { senderId: 'user_b', name: '示例用户' },
    });
    target.nativeId = 'om_example_parent';
    const current = makeMessage({
      messageId: 'm-current',
      conversationId,
      text: '请解释这个引用',
      replyTo: { messageId: 'om_example_parent', nativeMessageId: 'om_example_parent', mode: 'quote' },
      quoted: {
        messageId: 'm-target',
        nativeId: 'om_example_parent',
        direction: 'inbound',
        senderName: '示例用户',
        text: '示例引用原文',
        segments: [{ type: 'text', text: '示例引用原文' }],
      },
    });
    harness.allbot.conversations.set(conversationId, [target, current]);

    // SSE 事件里的 message 没有 quoted（AllBot 只在会话接口补）。
    const sseMessage = makeMessage({
      messageId: 'm-current',
      conversationId,
      text: '请解释这个引用',
      replyTo: { messageId: 'om_example_parent', nativeMessageId: 'om_example_parent', mode: 'quote' },
    });
    const result = await harness.engine.handleEvent(inboundEvent(conversationId, sseMessage));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.sent, true);

    const prompt = pipelinePromptOf(harness);
    assert.match(prompt, /【引用消息】/);
    assert.match(prompt, /发送者：示例用户/);
    assert.match(prompt, /原文：示例引用原文/);
    assert.match(prompt, /请解释这个引用/);
    assert.ok(
      prompt.indexOf('示例引用原文') < prompt.indexOf('请解释这个引用'),
      '引用原文应作为上下文排在当前消息之前',
    );

    // 引用上下文不改变去重语义：同一条入站消息重放仍被跳过。
    const replay = await harness.engine.handleEvent(inboundEvent(conversationId, sseMessage));
    assert.equal(replay.skipped, 'duplicate');
  } finally {
    harness.cleanup();
  }
});

test('会话时间线里只有 replyTo 目标消息时，按目标补齐引用发送者/原文', async () => {
  const harness = createHarness();
  try {
    bindPipeline(harness);
    const conversationId = 'conv-replyto-target';
    const target = makeMessage({
      messageId: 'm-quoted-target',
      conversationId,
      text: '被引用的旧消息',
      sender: { senderId: 'user_b', name: '示例用户' },
    });
    target.nativeId = 'om_example_old';
    // AllBot 未给当前消息附加 quoted，但目标消息在回读时间线里。
    const current = makeMessage({
      messageId: 'm-current-reply',
      conversationId,
      text: '继续讨论',
      replyTo: { messageId: 'om_example_old', nativeMessageId: 'om_example_old', mode: 'quote' },
    });
    harness.allbot.conversations.set(conversationId, [target, current]);

    const result = await harness.engine.handleEvent(
      inboundEvent(conversationId, {
        ...current,
        quoted: undefined,
      }),
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    const prompt = pipelinePromptOf(harness);
    assert.match(prompt, /发送者：示例用户/);
    assert.match(prompt, /原文：被引用的旧消息/);
    assert.match(prompt, /继续讨论/);
  } finally {
    harness.cleanup();
  }
});

test('AI prompt：quoted 只带入发送者/原文，敏感字段不进 prompt/日志/审计', async () => {
  const harness = createHarness();
  try {
    bindPipeline(harness);
    const conversationId = 'conv-secret';
    const quotedSecret = 'SECRET_QUOTED_META_01';
    const rawSecret = 'SECRET_RAW_TOKEN_02';
    const eventSecret = 'SECRET_EVENT_TOKEN_03';
    const message = makeMessage({
      messageId: 'm-secret',
      conversationId,
      text: '请总结引用',
      quoted: {
        messageId: 'm-old',
        senderName: '示例用户',
        text: '示例引用原文',
        secret: quotedSecret,
        raw: { token: rawSecret },
      },
      raw: { token: rawSecret },
    });
    message.apiKey = eventSecret;
    const event = inboundEvent(conversationId, message);
    event.data.token = eventSecret;
    harness.allbot.conversations.set(conversationId, [message]);

    const result = await harness.engine.handleEvent(event);
    assert.equal(result.ok, true, JSON.stringify(result));
    const prompt = pipelinePromptOf(harness);
    assert.match(prompt, /原文：示例引用原文/);
    assert.match(prompt, /发送者：示例用户/);

    const logs = harness.logLines.join('\n');
    for (const secret of [quotedSecret, rawSecret, eventSecret]) {
      assert.equal(prompt.includes(secret), false, `${secret} 不得进入 LLM prompt`);
      assert.equal(logs.includes(secret), false, `${secret} 不得写日志`);
    }
    assert.equal(logs.includes('示例引用原文'), false, '日志不得输出引用原文');
    const audit = JSON.stringify(harness.store.listAiEvents({ limit: 10 }));
    for (const secret of [quotedSecret, rawSecret, eventSecret]) {
      assert.equal(audit.includes(secret), false, `${secret} 不得进入 AI 审计`);
    }
  } finally {
    harness.cleanup();
  }
});

test('无引用信息时 prompt 与审计输入保持原样，不添加任何引用标记', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: CHANNEL_ID,
      accountId: ACCOUNT_ID,
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });
    const conversationId = 'conv-plain';
    const message = makeMessage({ messageId: 'm-plain', conversationId, text: '你好，普通消息' });
    harness.allbot.conversations.set(conversationId, [message]);

    const result = await harness.engine.handleEvent(inboundEvent(conversationId, message));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.sent, true);
    assert.equal(harness.allbot.posts.length, 1);
    assert.equal(harness.allbot.posts[0].body.text.includes('【引用消息】'), false);
    assert.ok(harness.allbot.posts[0].body.text.includes('你好，普通消息'));
    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].input, '你好，普通消息', '没有 quoted 时 prompt 必须还是原文本');
  } finally {
    harness.cleanup();
  }
});

test('AI prompt 兼容 console_quote 字段与 custom quote 段', async () => {
  const shapes = [
    (message) => {
      message.console_quote = {
        schema: 'qqbot.quote.v1',
        user: '示例用户',
        text: '示例引用原文',
        fallback: '[引用] 示例引用原文',
      };
    },
    (message) => {
      message.content_attributes = {
        console_quote: { user: '示例用户', text: '示例引用原文', fallback: '示例引用原文' },
      };
    },
    (message) => {
      message.segments = [
        { type: 'text', text: '请解释' },
        {
          type: 'custom',
          schema: 'wechat-ipad.quote.v1',
          payload: { quoteUser: '示例用户', quoteText: '示例引用原文' },
          fallbackText: '[引用 示例用户] 示例引用原文',
        },
      ];
    },
  ];
  for (const [index, decorate] of shapes.entries()) {
    const harness = createHarness();
    try {
      bindPipeline(harness);
      const conversationId = `conv-console-quote-${index}`;
      const message = makeMessage({
        messageId: `m-console-quote-${index}`,
        conversationId,
        text: '请解释',
      });
      decorate(message);
      harness.allbot.conversations.set(conversationId, [message]);

      const result = await harness.engine.handleEvent(inboundEvent(conversationId, message));
      assert.equal(result.ok, true, JSON.stringify(result));
      const prompt = pipelinePromptOf(harness);
      assert.match(prompt, /发送者：示例用户/, `shape ${index} 的发送者缺失`);
      assert.match(prompt, /原文：示例引用原文/, `shape ${index} 的引用原文缺失`);
      assert.match(prompt, /请解释/);
    } finally {
      harness.cleanup();
    }
  }
});

test('provider 失败：日志与错误不泄露引用原文/敏感字段', async () => {
  const harness = createHarness({ skybotOptions: { failMessage: '上游失败' } });
  try {
    bindPipeline(harness);
    const conversationId = 'conv-provider-fail';
    const secret = 'SECRET_QUOTE_META_04';
    const message = makeMessage({
      messageId: 'm-provider-fail',
      conversationId,
      text: '请回答',
      quoted: {
        messageId: 'm-old',
        senderName: '示例用户',
        text: '示例引用原文',
        secret,
      },
    });
    harness.allbot.conversations.set(conversationId, [message]);

    const result = await harness.engine.handleEvent(inboundEvent(conversationId, message));
    assert.equal(result.ok, false);
    const logs = harness.logLines.join('\n');
    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, false);
    for (const text of ['示例引用原文', secret]) {
      assert.equal(logs.includes(text), false, `日志不得包含 ${text}`);
      assert.equal(String(events[0].error).includes(text), false, `错误记录不得包含 ${text}`);
    }
  } finally {
    harness.cleanup();
  }
});

test('只有引用、没有正文：仍按 empty-text 跳过，文本提取语义不变', async () => {
  const harness = createHarness();
  try {
    bindPipeline(harness);
    const conversationId = 'conv-quote-only';
    const message = makeMessage({
      messageId: 'm-quote-only',
      conversationId,
      text: '',
      segments: [{
        type: 'custom',
        schema: 'qqbot.quote.v1',
        payload: { senderName: '示例用户', text: '示例引用原文' },
        fallbackText: '[引用] 示例引用原文',
      }],
      quoted: { messageId: 'm-old', senderName: '示例用户', text: '示例引用原文' },
    });
    harness.allbot.conversations.set(conversationId, [message]);

    const result = await harness.engine.handleEvent(inboundEvent(conversationId, message));
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'empty-text');
    assert.equal(harness.skybot.calls.length, 0, '没有正文时不得调用 provider');
    assert.equal(harness.allbot.posts.length, 0);
  } finally {
    harness.cleanup();
  }
});
