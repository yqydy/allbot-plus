// 收件箱与统一发送 API：鉴权、CSRF、隔离、入队与幂等。
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { startAmsReplyStub } from './fake-ams-platform.mjs';
import {
  createDirectSession,
  fakeProvider,
  signIn,
  startApp,
} from './helpers.mjs';
import { openStore } from '../../store-sqlite/index.js';
import { createHub } from '../../core/index.js';
import { createOutboxWorker } from '../../core/outbox-worker.js';
import { createHttpProviders } from '../../provider-http/index.js';
import { createInboxService } from '../src/inbox.js';

function seedInbound(ctx, {
  tenantId = 'default',
  userId = 'default',
  providerId = 'http',
  accountId = 'local',
  peerId = 'peer-1',
  messageId = 'msg-1',
  text = '你好',
  kind = 'dm',
  senderId = 'peer-1',
  senderName = 'Peer',
} = {}) {
  return ctx.store.recordInbound({
    tenantId,
    userId,
    providerId,
    accountId,
    conversation: { kind, nativeId: peerId },
    message: { nativeId: messageId, text, senderId, senderName },
  });
}

function csrfHeaders(ctx, client = ctx.client) {
  return { 'x-csrf-token': client.csrf() };
}

async function readAmsFrames(ctx, cursor, until) {
  const response = await fetch(`${ctx.base}/api/events?after=0`, {
    headers: { cookie: ctx.client.cookieHeader(), 'last-event-id': String(cursor) },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let remaining = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error('SSE 提前关闭');
      const frames = (remaining + decoder.decode(value, { stream: true })).split('\n\n');
      remaining = frames.pop();
      for (const frame of frames) {
        if (!frame.includes('event: event\n')) continue;
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        const event = JSON.parse(data.slice(6));
        assert.ok(event.cursor > cursor);
        events.push(event);
        if (until(event)) return events;
      }
    }
  } finally {
    await reader.cancel();
  }
}

test('AMS：配置中的外部渠道能独立收发标准字段与公开扩展', async () => {
  const replyStub = await startAmsReplyStub();
  const { sent } = replyStub;
  const [provider] = createHttpProviders({
    channels: [{
      id: 'x-acme-orders',
      accounts: [{ id: 'shop', port: 0, token: 'local-test', replyUrl: replyStub.url }],
      capabilities: { custom: ['x-acme-orders.card.v1'], extensions: { send: ['x-acme.order-id'] } },
    }],
  });
  const ctx = await startApp({ providers: [provider] });
  let hub;
  let running;
  try {
    const login = await signIn(ctx);
    hub = createHub({ store: ctx.store, userId: login.json.user.id });
    hub.register(provider);
    running = hub.startChannel(provider.id, 'shop');
    for (let i = 0; i < 100 && !provider.inbound.address('shop'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const address = provider.inbound.address('shop');
    assert.ok(address);
    const extensions = { 'x-acme.order-id': { description: '订单系统的订单编号', value: 'ACME-42' } };
    const card = {
      type: 'custom', platform: provider.platform, schema: 'x-acme-orders.card.v1',
      description: '订单卡片', payload: { orderId: 'ACME-42' }, fallbackText: '订单 ACME-42',
    };
    const htmlText = {
      type: 'text',
      text: '<b>订单更新</b>',
      format: 'html',
      extensions: {
        'x-acme.source-format': {
          description: '订单系统原始正文格式与排版版本',
          value: { kind: 'html', layoutVersion: 3 },
        },
      },
    };
    const endpoint = `http://127.0.0.1:${address.port}/inbound`;
    const request = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channelId: 'forged', protocolVersion: '1.0', nativeId: 'event-1',
        conversation: { kind: 'group', nativeId: 'customer-1', threadId: 'thread-1' },
        sender: { nativeId: 'customer-1' }, segments: [htmlText, card], extensions,
      }),
    };
    const unauthenticated = await fetch(endpoint, request);
    assert.equal(unauthenticated.status, 401);
    const inbound = await fetch(endpoint, {
      ...request, headers: { ...request.headers, 'x-allbot-token': 'local-test' },
    });
    assert.equal(inbound.status, 200);
    const duplicate = await fetch(endpoint, {
      ...request, headers: { ...request.headers, 'x-allbot-token': 'local-test' },
    });
    assert.equal(duplicate.status, 200);
    const inbox = await ctx.client.request('GET', '/api/inbox');
    const [conversation] = inbox.json.conversations;
    assert.equal(conversation.providerId, provider.id);
    const timeline = await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`);
    assert.equal(timeline.json.messages.length, 1);
    assert.deepEqual(timeline.json.messages[0].extensions, extensions);
    assert.equal(timeline.json.messages[0].conversation.nativeId, 'customer-1');
    assert.equal(timeline.json.messages[0].nativeId, 'event-1');
    assert.deepEqual(timeline.json.messages[0].segments, [{ ...htmlText, format: 'plain' }, card]);
    assert.ok(timeline.json.messages[0].text.startsWith(htmlText.text));

    const body = {
      protocolVersion: '1.0', target: { connectionId: conversation.connectionId, conversationId: conversation.id },
      segments: [card], extensions, fallbackPolicy: 'reject', idempotencyKey: 'ams-roundtrip',
    };
    const send = (requestBody) => ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx), body: requestBody,
    });
    const mismatch = await send({ ...body, segments: [{ ...card, schema: 'x-acme-orders.card.v2' }] });
    assert.equal(mismatch.json.code, 'UNSUPPORTED_SEGMENT');
    const privateSend = await send({ ...body, extensions: {
      'x-acme.order-id': { ...extensions['x-acme.order-id'], visibility: 'private' },
    } });
    assert.equal(privateSend.json.code, 'FORBIDDEN');
    const accepted = await send(body);
    assert.equal(accepted.status, 202, accepted.text);
    assert.equal(typeof accepted.json.messageId, 'string');
    const replay = await send(body);
    assert.equal(replay.status, 202);
    assert.equal(replay.json.replay, true);
    assert.equal(replay.json.commandId, accepted.json.commandId);
    assert.equal(replay.json.messageId, accepted.json.messageId);
    const conflict = await send({ ...body, segments: [{ type: 'text', text: '不同内容' }] });
    assert.equal(conflict.status, 409);
    const pending = await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`);
    assert.equal(pending.json.messages[1].nativeId, null);
    assert.equal(pending.json.messages[1].commandId, accepted.json.commandId);
    assert.equal(pending.json.messages[1].messageId, accepted.json.messageId);
    const worker = createOutboxWorker({ store: ctx.store, providers: [provider] });
    await worker.tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].extensions, extensions);
    assert.deepEqual(sent[0].segments, [card]);
    assert.equal(sent[0].threadId, 'thread-1');
    const stored = await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`);
    assert.deepEqual(stored.json.messages[1].extensions, extensions);
    assert.equal(stored.json.messages[1].messageId, accepted.json.messageId);
    assert.equal(stored.json.messages[1].nativeId, 'reply-native-1');
    const submitted = (event) => event.eventType === 'command.status' && event.data.status === 'submitted'
      && event.data.commandId === accepted.json.commandId;
    const events = await readAmsFrames(ctx, 0, submitted);
    const created = events.find((event) => event.eventType === 'message.created'
      && event.messageId === accepted.json.messageId);
    assert.equal(created.data.nativeId, null);
    assert.equal(created.data.delivery.status, 'queued');
    assert.equal(events[0].data.messageId, timeline.json.messages[0].messageId);
    assert.deepEqual(events[0].data.segments, timeline.json.messages[0].segments);
    assert.equal(events.at(-1).data.nativeId, 'reply-native-1');
    const resumed = await readAmsFrames(ctx, created.cursor, submitted);
    assert.equal(resumed.at(-1).eventId, events.at(-1).eventId);

    const echo = await fetch(endpoint, {
      ...request,
      headers: { ...request.headers, 'x-allbot-token': 'local-test' },
      body: JSON.stringify({
        nativeId: 'reply-native-1', direction: 'outbound',
        conversation: { kind: 'group', nativeId: 'customer-1', threadId: 'thread-1' },
        sender: { nativeId: 'shop', isSelf: true }, segments: [card],
      }),
    });
    assert.equal(echo.status, 200);
    const afterEcho = await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`);
    assert.equal(afterEcho.json.messages.length, 2);
    const unrecognized = { 'x-acme.badge': { description: '订单提醒', value: 7, fallbackText: '有新提醒' } };
    const downgraded = await send({
      ...body, extensions: unrecognized, fallbackPolicy: 'text', idempotencyKey: 'ams-fallback',
    });
    assert.equal(downgraded.status, 202);
    assert.equal(downgraded.json.transformations[0].field, 'extensions.x-acme.badge');
    replyStub.loseNextResponse();
    await worker.tick();
    assert.equal(sent[1].extensions, undefined);
    assert.equal(sent[1].segments[1].text, '有新提醒');
    const result = ctx.store.getCommand({ commandId: downgraded.json.commandId });
    assert.deepEqual(result.command.payload.extensions, unrecognized);
    assert.equal(result.attempts[0].result.transformations[0].action, 'downgrade');
    assert.equal(result.command.status, 'unknown');
    await worker.tick();
    assert.equal(sent.length, 2);
    const observed = await fetch(endpoint, {
      ...request,
      headers: { ...request.headers, 'x-allbot-token': 'local-test' },
      body: JSON.stringify({
        nativeId: 'reply-native-2', direction: 'outbound', commandId: downgraded.json.commandId,
        conversation: { kind: 'group', nativeId: 'customer-1', threadId: 'thread-1' },
        sender: { nativeId: 'shop', isSelf: true }, segments: [card],
      }),
    });
    assert.equal(observed.status, 200);
    assert.equal(ctx.store.getCommand({ commandId: downgraded.json.commandId }).command.status, 'submitted');
    const finalTimeline = await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`);
    assert.equal(finalTimeline.json.messages.length, 3);
    assert.equal(finalTimeline.json.messages[2].messageId, downgraded.json.messageId);
    assert.equal(finalTimeline.json.messages[2].nativeId, 'reply-native-2');
    const recovered = await readAmsFrames(ctx, events.at(-1).cursor, (event) => event.eventType === 'command.status'
      && event.data.commandId === downgraded.json.commandId && event.data.status === 'submitted');
    assert.ok(recovered.some((event) => event.data.status === 'unknown'));
    if (process.env.ALLBOT_AMS_WIRE_OUTPUT) {
      writeFileSync(process.env.ALLBOT_AMS_WIRE_OUTPUT, JSON.stringify({
        messages: [...pending.json.messages, ...finalTimeline.json.messages],
        events: [...events, ...recovered],
        accepted: [accepted.json, replay.json, downgraded.json],
      }), 'utf8');
    }
  } finally {
    if (running?.ok) {
      hub.stopChannel(provider.id, 'shop');
      await running.promise;
    }
    await ctx.cleanup();
    await replyStub.close();
  }
});

test('inbox api：未登录访问收件箱返回 401', async () => {
  const ctx = await startApp();
  try {
    assert.equal((await ctx.client.request('GET', '/api/inbox')).status, 401);
    assert.equal((await ctx.client.request('GET', '/api/channels')).status, 401);
    assert.equal((await ctx.client.request('GET', '/api/events')).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：渠道列表包含零账号的已实现渠道（左侧渠道栏可见）', async () => {
  const ctx = await startApp({ providers: [fakeProvider({ id: 'demo', accounts: [] })] });
  try {
    await signIn(ctx);
    const response = await ctx.client.request('GET', '/api/channels');
    assert.equal(response.status, 200);
    const channel = response.json.channels.find((item) => item.id === 'demo');
    assert.ok(channel, '零账号渠道也应出现在 /api/channels');
    assert.deepEqual(channel.accounts, []);
    assert.equal(channel.outboundAvailable, false);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：http 与 openim 不在 Web 渠道列表展示', async () => {
  const ctx = await startApp({
    providers: [
      fakeProvider({ id: 'http' }),
      fakeProvider({ id: 'openim' }),
      fakeProvider({ id: 'demo' }),
    ],
  });
  try {
    await signIn(ctx);
    const response = await ctx.client.request('GET', '/api/channels');
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.channels.map((item) => item.id), ['demo']);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：登录后空收件箱与游标 0', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const response = await ctx.client.request('GET', '/api/inbox');
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.conversations, []);
    assert.equal(response.json.cursor, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：收件箱返回最后一条消息预览', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx, { text: '你 好' });
    await signIn(ctx);

    const response = await ctx.client.request('GET', '/api/inbox');
    assert.equal(response.status, 200);
    assert.equal(response.json.conversations.length, 1);
    const [conversation] = response.json.conversations;
    assert.equal(conversation.id, seeded.conversationId);
    assert.equal(conversation.providerId, 'http');
    assert.equal(conversation.accountId, 'local');
    assert.equal(conversation.lastMessage.text, '你 好');
    assert.ok(conversation.lastMessage.messageId);
    assert.deepEqual(conversation.lastMessage.segments, [{ type: 'text', text: '你 好' }]);
    assert.equal(response.json.cursor, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：按会话读取时间线', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/messages`);
    assert.equal(response.status, 200);
    assert.equal(response.json.conversation.id, seeded.conversationId);
    assert.equal(response.json.connection.providerId, 'http');
    assert.equal(response.json.messages.length, 1);
    assert.equal(response.json.messages[0].direction, 'inbound');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：群聊会话返回成员/角色目录', async () => {
  const provider = fakeProvider({ id: 'kook', accounts: ['kook-main'] });
  provider.directory = {
    async list(accountId, peer) {
      assert.equal(accountId, 'kook-main');
      assert.equal(peer.id, 'group-1');
      assert.equal(peer.messageType, 'group');
      return {
        users: [{ id: 'u1', name: '张三' }],
        roles: [{ id: 'r1', name: '管理员' }],
        special: ['all', 'here'],
      };
    },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'kook',
      accountId: 'kook-main',
      peerId: 'group-1',
      kind: 'group',
    });
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.users, [{ id: 'u1', name: '张三' }]);
    assert.deepEqual(response.json.roles, [{ id: 'r1', name: '管理员' }]);
    assert.deepEqual(response.json.special, ['all', 'here']);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：没有 directory 的渠道返回原因', async () => {
  const provider = fakeProvider({ id: 'kook', accounts: ['kook-main'] });
  provider.capabilities.mentions = { all: true };
  const ctx = await startApp({ providers: [provider] });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'kook',
      accountId: 'kook-main',
      peerId: 'group-1',
      kind: 'group',
    });
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.users, [{ id: 'peer-1', name: 'Peer' }]);
    assert.deepEqual(response.json.special, ['all']);
    assert.match(response.json.message, /暂不提供成员列表/);
    assert.match(response.json.message, /最近发言/);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：能力关闭时不展示成员也不回退', async () => {
  const provider = fakeProvider({ id: 'dingtalk', accounts: ['dingtalk-main'] });
  provider.capabilities.mentions = { users: false, all: false };
  provider.directory = {
    async list() {
      return {
        users: [{ id: 'u1', name: '张三' }],
        roles: [],
        special: ['all', 'here'],
      };
    },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'dingtalk',
      accountId: 'dingtalk-main',
      peerId: 'group-1',
      kind: 'group',
    });
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.users, []);
    assert.deepEqual(response.json.special, []);
    assert.equal(response.json.enabled, false);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：成员目录缓存命中，重复请求只调用一次平台', async () => {
  let calls = 0;
  const provider = fakeProvider({ id: 'kook', accounts: ['kook-main'] });
  provider.directory = {
    async list() {
      calls += 1;
      return { users: [{ id: 'u1', name: '张三' }], roles: [], special: ['all'] };
    },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'kook',
      accountId: 'kook-main',
      peerId: 'group-1',
      kind: 'group',
    });
    await signIn(ctx);

    for (let index = 0; index < 2; index += 1) {
      const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.json.users, [{ id: 'u1', name: '张三' }]);
    }
    assert.equal(calls, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：成员目录超时返回 DIRECTORY_TIMEOUT', async () => {
  const provider = fakeProvider({ id: 'kook', accounts: ['kook-main'] });
  provider.directory = {
    async list() {
      return new Promise(() => {});
    },
  };
  const ctx = await startApp({ providers: [provider], directoryTimeoutMs: 20 });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'kook',
      accountId: 'kook-main',
      peerId: 'group-1',
      kind: 'group',
    });
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.equal(response.json.error, 'DIRECTORY_TIMEOUT');
    assert.match(response.json.message, /超时/);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：目录为空时回退到最近发言成员', async () => {
  const provider = fakeProvider({ id: 'wechat_ipad', accounts: ['wechat-ipad-main'] });
  provider.directory = {
    async list() {
      return { users: [], roles: [], special: ['all'] };
    },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'wechat_ipad',
      accountId: 'wechat-ipad-main',
      peerId: 'group-1',
      messageId: 'm-1',
      kind: 'group',
      senderId: 'wxid_a',
      senderName: '张三',
    });
    seedInbound(ctx, {
      providerId: 'wechat_ipad',
      accountId: 'wechat-ipad-main',
      peerId: 'group-1',
      messageId: 'm-2',
      kind: 'group',
      senderId: 'wxid_b',
      senderName: '李四',
    });
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.users, [
      { id: 'wxid_b', name: '李四' },
      { id: 'wxid_a', name: '张三' },
    ]);
    assert.match(response.json.message, /最近发言/);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：directory 抛错时透传原因', async () => {
  const provider = fakeProvider({ id: 'kook', accounts: ['kook-main'] });
  provider.directory = {
    async list() {
      throw new Error('permission denied');
    },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const seeded = seedInbound(ctx, {
      providerId: 'kook',
      accountId: 'kook-main',
      peerId: 'group-1',
      kind: 'group',
    });
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.users, [{ id: 'peer-1', name: 'Peer' }]);
    assert.equal(response.json.error, 'DIRECTORY_UNAVAILABLE');
    assert.match(response.json.message, /permission denied/);
    assert.match(response.json.message, /最近发言/);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：渠道没有 directory 时返回空目录', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx, { kind: 'dm' });
    await signIn(ctx);
    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/directory`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, {
      ok: true,
      users: [],
      roles: [],
      special: [],
      enabled: true,
      message: '该渠道暂不提供成员列表',
    });
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：时间线返回 AMS Message 形状', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/messages`);
    const [message] = response.json.messages;
    assert.equal(message.protocolVersion, '1.0');
    assert.ok(message.messageId);
    assert.equal(message.nativeId, 'msg-1');
    assert.equal(message.conversation.conversationId, seeded.conversationId);
    assert.equal(message.conversation.kind, 'dm');
    assert.equal(message.sender.isSelf, false);
    assert.deepEqual(message.segments, [{ type: 'text', text: '你好' }]);
    assert.equal(message.text, '你好');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：segments 发送会保留段并推导文本', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: seeded.conversationId,
        segments: [
          { type: 'text', text: '分段' },
          { type: 'text', text: '消息' },
        ],
        fallbackPolicy: 'reject',
      },
    });
    assert.equal(response.status, 202);

    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: seeded.conversationId,
    });
    assert.equal(messages[1].text, '分段消息');
    assert.deepEqual(messages[1].segments, [
      { type: 'text', text: '分段' },
      { type: 'text', text: '消息' },
    ]);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：text 与 segments 同时出现返回 400', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: seeded.conversationId,
        text: 'a',
        segments: [{ type: 'text', text: 'b' }],
      },
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.code, 'INVALID_INPUT');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：平台不支持的段返回 422', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: seeded.conversationId,
        segments: [{
          type: 'image',
          media: {
            kind: 'url',
            url: 'https://example.com/a.png',
            mime: 'image/png',
            size: 1024,
            width: 10,
            height: 10,
          },
        }],
      },
    });
    assert.equal(response.status, 422);
    assert.equal(response.json.code, 'UNSUPPORTED_SEGMENT');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：fallbackPolicy=text 把不支持的图片降级为文本', async () => {
  const ctx = await startApp({ providers: [fakeProvider({ sendSegments: ['text'] })] });
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: seeded.conversationId,
        segments: [{
          type: 'image',
          media: {
            kind: 'url',
            url: 'https://example.com/a.png',
            mime: 'image/png',
            size: 1024,
            width: 10,
            height: 10,
          },
        }],
        fallbackPolicy: 'text',
      },
    });

    assert.equal(response.status, 202);
    assert.equal(response.json.transformations.length, 1);
    assert.equal(response.json.transformations[0].from, 'image');

    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: seeded.conversationId,
    });
    assert.deepEqual(messages[1].segments, [{ type: 'text', text: '[图片]' }]);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：渠道声明支持图片时接受 image 段', async () => {
  const ctx = await startApp({ providers: [fakeProvider({ sendSegments: ['text', 'image'] })] });
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: seeded.conversationId,
        segments: [{
          type: 'image',
          media: {
            kind: 'url',
            url: 'https://example.com/a.png',
            mime: 'image/png',
            size: 1024,
            width: 10,
            height: 10,
          },
        }],
      },
    });

    assert.equal(response.status, 202);
    assert.equal(response.json.transformations, undefined);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：其他账号读不到别人的会话', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx, ctx.client, 'owner@example.com');

    // 单用户实例不允许注册第二个账号；直接建会话验证资源归属。
    const other = createDirectSession(ctx, { email: 'second@example.com' });
    const response = await other.client.request('GET', `/api/conversations/${seeded.conversationId}/messages`);
    assert.equal(response.status, 404);
    assert.equal(response.json.code, 'CONVERSATION_NOT_FOUND');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：非法 limit 返回 400', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    assert.equal((await ctx.client.request('GET', '/api/inbox?limit=abc')).status, 400);
    assert.equal((await ctx.client.request('GET', '/api/inbox?limit=0')).status, 400);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：发送缺少 CSRF 返回 403', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const response = await ctx.client.request('POST', '/api/messages', {
      body: { channel: 'http', accountId: 'local', kind: 'dm', peerId: 'peer-1', text: 'hi' },
    });
    assert.equal(response.status, 403);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：非 JSON 请求返回 415', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const response = await ctx.client.request('POST', '/api/messages', {
      body: 'plain',
      headers: { 'content-type': 'text/plain', ...csrfHeaders(ctx) },
    });
    assert.equal(response.status, 415);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：按 conversationId 发送会入队并写入时间线', async () => {
  const ctx = await startApp();
  try {
    const seeded = seedInbound(ctx);
    await signIn(ctx);

    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: { conversationId: seeded.conversationId, text: '收到' },
    });
    assert.equal(response.status, 202);
    assert.equal(response.json.ok, true);
    assert.ok(response.json.commandId);

    assert.equal(ctx.store.listOutbox({ tenantId: 'default' }).length, 1);
    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: seeded.conversationId,
    });
    assert.equal(messages.length, 2);
    assert.equal(messages[1].direction, 'outbound');
    assert.equal(messages[1].text, '收到');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：按渠道/账号新建会话并发送', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        channel: 'http',
        accountId: 'local',
        kind: 'dm',
        peerId: 'peer-new',
        text: '主动打招呼',
      },
    });
    assert.equal(response.status, 202);
    assert.ok(response.json.conversationId);

    const conversation = ctx.store.getConversationById({
      tenantId: 'default',
      conversationId: response.json.conversationId,
    });
    assert.equal(conversation.nativeId, 'peer-new');
    const connection = ctx.store.getConnection({
      tenantId: 'default',
      connectionId: conversation.connectionId,
    });
    assert.equal(connection.userId, 'default');
    assert.equal(ctx.store.listOutbox({ tenantId: 'default' }).length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：已绑定账号不能被其他用户再次绑定', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx, ctx.client, 'owner@example.com');
    ctx.store.ensureConnection({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'local',
    });

    const other = createDirectSession(ctx, { email: 'second@example.com' });
    const response = await other.client.request('POST', '/api/messages', {
      headers: { 'x-csrf-token': other.client.csrf() },
      body: { channel: 'http', accountId: 'local', kind: 'dm', peerId: 'peer-1', text: 'hi' },
    });
    assert.equal(response.status, 409);
    assert.equal(response.json.code, 'ACCOUNT_ALREADY_BOUND');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：未知渠道、未实现渠道与未知账号', async () => {
  const ctx = await startApp({
    providers: [fakeProvider(), fakeProvider({ id: 'milky', status: 'planned', accounts: ['bot-1'] })],
  });
  try {
    await signIn(ctx);
    const headers = csrfHeaders(ctx);

    const unknown = await ctx.client.request('POST', '/api/messages', {
      headers,
      body: { channel: 'nope', accountId: 'x', kind: 'dm', peerId: 'p', text: 'hi' },
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.code, 'PROVIDER_NOT_FOUND');

    const planned = await ctx.client.request('POST', '/api/messages', {
      headers,
      body: { channel: 'milky', accountId: 'bot-1', kind: 'dm', peerId: 'p', text: 'hi' },
    });
    assert.equal(planned.status, 400);
    assert.equal(planned.json.code, 'CHANNEL_NOT_IMPLEMENTED');

    const account = await ctx.client.request('POST', '/api/messages', {
      headers,
      body: { channel: 'http', accountId: 'missing', kind: 'dm', peerId: 'p', text: 'hi' },
    });
    assert.equal(account.status, 400);
    assert.equal(account.json.code, 'ACCOUNT_NOT_FOUND');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：空文本与超长文本被拒绝', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const headers = csrfHeaders(ctx);
    const empty = await ctx.client.request('POST', '/api/messages', {
      headers,
      body: { channel: 'http', accountId: 'local', kind: 'dm', peerId: 'p', text: '   ' },
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'TEXT_REQUIRED');

    const long = await ctx.client.request('POST', '/api/messages', {
      headers,
      body: { channel: 'http', accountId: 'local', kind: 'dm', peerId: 'p', text: 'x'.repeat(8001) },
    });
    assert.equal(long.status, 400);
    assert.equal(long.json.code, 'TEXT_TOO_LONG');
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：幂等键重放与冲突', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const headers = csrfHeaders(ctx);
    const body = {
      channel: 'http', accountId: 'local', kind: 'dm', peerId: 'peer-idem', text: '一次', idempotencyKey: 'key-1',
    };

    const first = await ctx.client.request('POST', '/api/messages', { headers, body });
    assert.equal(first.status, 202);
    assert.equal(first.json.replay, false);

    const replay = await ctx.client.request('POST', '/api/messages', { headers, body });
    assert.equal(replay.status, 202);
    assert.equal(replay.json.replay, true);
    assert.equal(replay.json.commandId, first.json.commandId);

    const conflict = await ctx.client.request('POST', '/api/messages', {
      headers,
      body: { ...body, text: '二次' },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal(ctx.store.listOutbox({ tenantId: 'default' }).length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：渠道列表包含账号与发送能力', async () => {
  const ctx = await startApp({
    providers: [
      fakeProvider({ id: 'demo' }),
      fakeProvider({ id: 'milky', status: 'planned', accounts: [] }),
      fakeProvider({ id: 'nosend', accounts: ['a1'], outbound: false }),
    ],
  });
  try {
    await signIn(ctx);
    const response = await ctx.client.request('GET', '/api/channels');
    assert.equal(response.status, 200);
    const byId = Object.fromEntries(response.json.channels.map((item) => [item.id, item]));
    assert.deepEqual(byId.demo.accounts, ['local']);
    assert.equal(byId.demo.outboundAvailable, true);
    assert.equal(byId.milky.outboundAvailable, false);
    assert.equal(byId.nosend.outboundAvailable, false);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox api：重命名会话写入 peerName 并校验权限', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const seeded = seedInbound(ctx);
    const renamed = await ctx.client.request(
      'POST',
      `/api/conversations/${seeded.conversationId}/name`,
      { body: { name: '手动名称' }, headers: csrfHeaders(ctx) },
    );
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(renamed.json.peerName, '手动名称');

    const inbox = await ctx.client.request('GET', '/api/inbox');
    assert.equal(inbox.json.conversations[0].peerName, '手动名称');

    const empty = await ctx.client.request(
      'POST',
      `/api/conversations/${seeded.conversationId}/name`,
      { body: { name: '   ' }, headers: csrfHeaders(ctx) },
    );
    assert.equal(empty.status, 400);

    const withoutCsrf = await ctx.client.request(
      'POST',
      `/api/conversations/${seeded.conversationId}/name`,
      { body: { name: '无 CSRF' } },
    );
    assert.equal(withoutCsrf.status, 403);
  } finally {
    await ctx.cleanup();
  }
});

test('inbox：账号已不在配置里时，它的历史会话被过滤掉', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const seed = (accountId, messageId) => store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId,
      conversation: { kind: 'dm', nativeId: `peer-${accountId}` },
      message: { nativeId: messageId, text: '你好' },
    });
    seed('local', 'm1');
    seed('gone', 'm2');

    const inbox = createInboxService({
      store,
      providers: [{
        id: 'http',
        status: 'implemented',
        accounts: { listAccountIds: () => ['local'] },
      }],
    });

    const list = inbox.inbox({ userId: 'default' });
    assert.equal(list.length, 1);
    assert.equal(list[0].accountId, 'local');
  } finally {
    store.close();
  }
});

test('AMS：replyTo 原生保留；不支持的模式转换为 custom 引用段', async () => {
  const sent = [];
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text', 'custom'] });
  provider.capabilities.reply = { quote: true, thread: false, passive: false };
  provider.capabilities.custom = ['http.quote.v1'];
  provider.outbound = {
    async send(_accountId, _peer, outgoing) {
      sent.push(outgoing);
      return { ok: true };
    },
    async sendText() {
      return { ok: true };
    },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const inbox = await ctx.client.request('GET', '/api/inbox');
    const [conversation] = inbox.json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const send = (body) => ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx), body,
    });
    const worker = createOutboxWorker({ store: ctx.store, providers: [provider] });

    const quote = await send({
      conversationId: conversation.id,
      text: '收到',
      replyTo: { messageId: target.messageId, mode: 'quote' },
      idempotencyKey: 'reply-quote',
    });
    assert.equal(quote.status, 202, quote.text);
    await worker.tick();
    assert.equal(sent[0].replyTo.nativeMessageId, 'msg-1');
    assert.equal(sent[0].replyTo.mode, 'quote');

    const thread = await send({
      conversationId: conversation.id,
      text: '收到',
      replyTo: { messageId: target.messageId, mode: 'thread' },
      idempotencyKey: 'reply-thread',
    });
    assert.equal(thread.status, 202, thread.text);
    assert.equal(thread.json.transformations[0].field, 'replyTo');
    await worker.tick();
    assert.equal(sent[1].replyTo, undefined);
    assert.equal(sent[1].segments[0].schema, 'http.quote.v1');
    assert.equal(sent[1].text, '「引用 Peer」你好收到');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：Web 引用只传内部 ID 时补齐平台 ID 与 fallbackText', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: true, thread: true, passive: false };
  provider.outbound = {
    async send() { return { ok: true }; },
    async sendText() { return { ok: true }; },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-resolve-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.replyTo.nativeMessageId, 'msg-1');
    assert.match(command.payload.replyTo.fallbackText, /^> Peer: 你好/);
    assert.equal(command.payload.replyTo.senderId, 'peer-1');
    assert.equal(command.payload.replyTo.senderName, 'Peer');
    assert.equal(command.payload.replyTo.quotedText, '你好');
    assert.ok(command.payload.replyTo.quotedAt);
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：引用自己发出的消息使用 attempts 的平台消息 ID', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: true, thread: true, passive: false };
  provider.outbound = { async send() { return { ok: true }; }, async sendText() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    const seeded = seedInbound(ctx, { userId: login.json.user.id });
    const conversation = ctx.store.getConversationById({ tenantId: 'default', conversationId: seeded.conversationId });
    const queued = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'test',
      idempotencyKey: 'out-quote-1',
      action: 'message.send',
      target: { connectionId: conversation.connectionId, conversationId: conversation.id },
      payload: { segments: [{ type: 'text', text: '我发出的消息' }] },
      outboundMessage: {
        text: '我发出的消息',
        segments: [{ type: 'text', text: '我发出的消息' }],
        senderId: login.json.user.id,
        senderName: '我',
      },
    });
    ctx.store.claimOutbox({ tenantId: 'default', limit: 10 });
    ctx.store.completeAttempt({ commandId: queued.commandId, ok: true, platformMessageId: 'platform-9001' });
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const outbound = messages.find((message) => message.direction === 'outbound');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: outbound.messageId, mode: 'quote' },
        idempotencyKey: 'quote-outbound-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.replyTo.nativeMessageId, 'platform-9001');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：标准请求严格按引用降级策略执行', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text', 'custom'] });
  provider.capabilities.custom = ['http.quote.v1'];
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    const message = seedInbound(ctx, { userId: login.json.user.id });
    const conversation = ctx.store.getConversationById({ conversationId: message.conversationId });
    const body = {
      protocolVersion: '1.0', idempotencyKey: 'standard-quote',
      target: { connectionId: conversation.connectionId, conversationId: conversation.id },
      segments: [{ type: 'text', text: '收到' }],
      replyTo: { messageId: message.messageId, mode: 'quote' },
      fallbackPolicy: 'reject',
    };
    const send = (overrides) => ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx), body: { ...body, ...overrides },
    });
    assert.equal((await send({})).status, 422);
    assert.equal((await send({ idempotencyKey: undefined })).status, 400);
    assert.equal((await send({ segments: [{ type: 'text', text: '收到', format: 'rtf' }] })).status, 400);
    assert.deepEqual((await send({ protocolVersion: '1.1' })).json.supportedVersions, ['1.0']);

    const text = await send({ fallbackPolicy: 'text' });
    assert.equal(text.status, 202, text.text);
    assert.equal(text.json.transformations[0].field, 'replyTo');
    const oldSendTypes = provider.capabilities.segments.send;
    provider.capabilities.segments.send = [];
    const replay = await send({ fallbackPolicy: 'text' });
    assert.equal(replay.status, 202, replay.text);
    assert.equal(replay.json.replay, true);
    assert.equal(replay.json.messageId, text.json.messageId);
    assert.deepEqual(replay.json.transformations, text.json.transformations);
    provider.capabilities.segments.send = oldSendTypes;
    const drop = await send({ fallbackPolicy: 'drop', idempotencyKey: 'drop-quote' });
    assert.equal(drop.status, 202, drop.text);
    assert.equal(drop.json.transformations[0].action, 'drop');
    const timeline = await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`);
    const byId = new Map(timeline.json.messages.map((item) => [item.messageId, item]));
    assert.equal(byId.get(text.json.messageId).segments[0].text, '> Peer: 你好');
    assert.deepEqual(byId.get(drop.json.messageId).segments, body.segments);
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：目标不支持原生引用时转换为 custom 引用段', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text', 'custom'] });
  provider.capabilities.reply = { quote: false, thread: false, passive: false };
  provider.capabilities.custom = ['http.quote.v1'];
  provider.outbound = { async send() { return { ok: true }; }, async sendText() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-custom-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.replyTo, undefined);
    assert.equal(command.payload.segments[0].type, 'custom');
    assert.equal(command.payload.segments[0].schema, 'http.quote.v1');
    assert.equal(response.json.transformations[0].field, 'replyTo');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：引用目标不在会话内返回 400', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: true, thread: true, passive: false };
  provider.outbound = { async send() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: 'no-such-message', mode: 'quote' },
        idempotencyKey: 'quote-missing-1',
      },
    });
    assert.equal(response.status, 400, response.text);
    assert.equal(response.json.code, 'INVALID_INPUT');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：渠道未声明引用 schema 时返回 422', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: false, thread: false, passive: false };
  provider.outbound = { async send() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-noschema-1',
      },
    });
    assert.equal(response.status, 422, response.text);
    assert.equal(response.json.code, 'UNSUPPORTED_CAPABILITY');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：引用段排在附件之前', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text', 'custom', 'image'] });
  provider.capabilities.reply = { quote: false, thread: false, passive: false };
  provider.capabilities.custom = ['http.quote.v1'];
  provider.outbound = { async send() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        segments: [
          { type: 'image', media: { kind: 'url', url: 'https://example.test/a.png', mime: 'image/png', size: 1024, width: 10, height: 10 } },
          { type: 'text', text: '看图' },
        ],
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-order-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.segments[0].schema, 'http.quote.v1');
    assert.equal(command.payload.segments[1].type, 'image');
    assert.equal(command.payload.segments[2].text, '看图');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：引用回复能解析不在当前页的引用目标', async () => {
  const ctx = await startApp();
  try {
    const login = await signIn(ctx);
    const userId = login.json.user.id;
    const conversation = { kind: 'dm', nativeId: 'peer-quote' };
    const base = { tenantId: 'default', userId, providerId: 'http', accountId: 'local', conversation };
    const original = ctx.store.recordInbound({
      ...base,
      message: { nativeId: 'msg-q1', text: '原始消息', senderId: 'peer-quote', senderName: '对方' },
    });
    assert.equal(original.ok, true);
    const conversationId = original.conversationId;
    const stored = ctx.store.getConversationById({ tenantId: 'default', conversationId });
    assert.ok(stored);

    const queued = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'test',
      idempotencyKey: 'quote-1',
      action: 'message.send',
      target: { connectionId: stored.connectionId, conversationId },
      payload: { segments: [{ type: 'text', text: '我发出的消息' }] },
      outboundMessage: {
        text: '我发出的消息',
        segments: [{ type: 'text', text: '我发出的消息' }],
        senderId: userId,
        senderName: '我',
      },
    });
    assert.equal(queued.ok, true);
    ctx.store.claimOutbox({ tenantId: 'default', limit: 10 });
    ctx.store.completeAttempt({ commandId: queued.commandId, ok: true, platformMessageId: 'platform-9001' });

    ctx.store.recordInbound({
      ...base,
      message: {
        nativeId: 'msg-q2',
        text: '回复我们发出的消息',
        senderId: 'peer-quote',
        senderName: '对方',
        replyTo: { messageId: 'platform-9001', nativeMessageId: 'platform-9001', mode: 'quote' },
      },
    });
    ctx.store.recordInbound({
      ...base,
      message: {
        nativeId: 'msg-q3',
        text: '回复对方的原始消息',
        senderId: 'peer-quote',
        senderName: '对方',
        replyTo: { messageId: 'msg-q1', nativeMessageId: 'msg-q1', mode: 'quote' },
      },
    });

    const response = await ctx.client.request('GET', `/api/conversations/${conversationId}/messages`);
    assert.equal(response.status, 200, response.text);
    const byNative = new Map(response.json.messages.map((item) => [item.nativeId, item]));
    assert.equal(byNative.get('msg-q2').quoted?.text, '我发出的消息');
    assert.equal(byNative.get('msg-q2').quoted?.direction, 'outbound');
    assert.equal(byNative.get('msg-q3').quoted?.text, '原始消息');
    assert.equal(byNative.get('msg-q3').quoted?.direction, 'inbound');
  } finally {
    await ctx.cleanup();
  }
});

test('媒体：入站 native 媒体按需向 provider 取回', async () => {
  const fetched = [];
  const provider = fakeProvider({
    mediaFetch: async ({ accountId, segment }) => {
      fetched.push({ accountId, id: segment.media.native.id });
      return { bytes: Buffer.from('fake-image'), mime: 'image/png' };
    },
  });
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    const seeded = ctx.store.recordInbound({
      tenantId: 'default',
      userId: login.json.user.id,
      providerId: 'http',
      accountId: 'local',
      conversation: { kind: 'dm', nativeId: 'peer-media' },
      message: {
        nativeId: 'msg-media',
        text: '[图片]',
        segments: [{
          type: 'image',
          media: { kind: 'native', native: { platform: 'http', connectionId: 'http|local', id: 'media-1' } },
        }],
      },
    });
    assert.equal(seeded.ok, true);

    const response = await ctx.client.request('GET', `/api/messages/${seeded.messageId}/media/0`);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.text, 'fake-image');
    assert.match(response.headers.get('content-type'), /image\/png/);
    assert.deepEqual(fetched, [{ accountId: 'local', id: 'media-1' }]);

    const anonymous = await fetch(`${ctx.base}/api/messages/${seeded.messageId}/media/0`);
    assert.equal(anonymous.status, 401);

    const missing = await ctx.client.request('GET', `/api/messages/${seeded.messageId}/media/1`);
    assert.equal(missing.status, 404);
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：撤回事件在会话时间线标记 deletedAt，原消息仍返回', async () => {
  const ctx = await startApp();
  try {
    const login = await signIn(ctx);
    const userId = login.json.user.id;
    const seeded = seedInbound(ctx, { userId, messageId: 'm-recall', text: '说错了' });
    const recalled = ctx.store.recordEvent({
      tenantId: 'default',
      userId,
      providerId: 'http',
      accountId: 'local',
      eventId: 'recall-1',
      eventType: 'message.deleted',
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      messageRef: { nativeId: 'm-recall' },
      occurredAt: '2026-12-11T10:00:00.000Z',
    });
    assert.equal(recalled.ok, true);

    const timeline = await ctx.client.request('GET', `/api/conversations/${seeded.conversationId}/messages`);
    assert.equal(timeline.status, 200, timeline.text);
    assert.equal(timeline.json.messages[0].deletedAt, '2026-12-11T10:00:00.000Z');
    assert.equal(timeline.json.messages[0].text, '说错了');
  } finally {
    await ctx.cleanup();
  }
});
