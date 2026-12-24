// SSE：游标回放、实时推送、心跳、用户过滤与断开清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDirectSession,
  signIn,
  startApp,
} from './helpers.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('等待超时');
    await sleep(20);
  }
}

async function openSse(ctx, client, query = '') {
  const controller = new AbortController();
  const response = await fetch(`${ctx.base}/api/events${query}`, {
    headers: { cookie: client.cookieHeader() },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  async function readUntil(predicate, timeout = 3000) {
    const started = Date.now();
    while (!predicate(buffer)) {
      if (Date.now() - started > timeout) throw new Error(`SSE 等待超时：${buffer}`);
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  }

  return {
    response,
    text: () => buffer,
    readUntil,
    close() {
      try {
        controller.abort();
      } catch {
        // 已关闭
      }
    },
  };
}

function seedInbound(ctx, {
  userId = 'default',
  providerId = 'http',
  accountId = 'local',
  peerId = 'peer-1',
  messageId = 'msg-1',
  text = 'hello',
} = {}) {
  return ctx.store.recordInbound({
    tenantId: 'default',
    userId,
    providerId,
    accountId,
    conversation: { kind: 'dm', nativeId: peerId },
    message: { nativeId: messageId, text },
  });
}

test('sse：从游标回放后再实时推送', async () => {
  const ctx = await startApp({ sseHeartbeatMs: 10_000 });
  let stream;
  try {
    seedInbound(ctx, { messageId: 'm1' });
    seedInbound(ctx, { messageId: 'm2' });
    await signIn(ctx);

    stream = await openSse(ctx, ctx.client, '?after=0');
    await stream.readUntil((buffer) => buffer.includes('id: 2'));
    assert.ok(stream.text().includes('event: event'));

    seedInbound(ctx, { messageId: 'm3', text: 'third' });
    await stream.readUntil((buffer) => buffer.includes('id: 3'));
  } finally {
    stream?.close();
    await ctx.cleanup();
  }
});

test('sse：推送完整 AMS 事件信封', async () => {
  const ctx = await startApp({ sseHeartbeatMs: 10_000 });
  let stream;
  try {
    seedInbound(ctx, { messageId: 'm1', text: 'hello' });
    await signIn(ctx);

    stream = await openSse(ctx, ctx.client, '?after=0');
    await stream.readUntil((buffer) => buffer.includes('id: 1'));

    const payload = stream.text();
    assert.ok(payload.includes('"protocolVersion":"1.0"'));
    assert.ok(payload.includes('"eventType":"message.created"'));
    assert.ok(payload.includes('"source":{"channelId":"http"'));
    assert.ok(payload.includes('"conversationId"'));
    // AMS §14.2：data 就是完整 AMS Message（以 protocolVersion/messageId 开头）。
    assert.ok(payload.includes('"data":{"protocolVersion":"1.0","messageId"'));
    assert.ok(payload.includes('"direction":"inbound"'));
    assert.ok(payload.includes('"sender":{'));
    assert.ok(payload.includes('"segments"'));
  } finally {
    stream?.close();
    await ctx.cleanup();
  }
});

test('sse：不传游标时从最新开始', async () => {
  const ctx = await startApp({ sseHeartbeatMs: 10_000 });
  let stream;
  try {
    seedInbound(ctx, { messageId: 'm1' });
    await signIn(ctx);

    stream = await openSse(ctx, ctx.client);
    await stream.readUntil((buffer) => buffer.includes('event: ready'));
    assert.ok(stream.text().includes('"cursor":1'));

    seedInbound(ctx, { messageId: 'm2' });
    await stream.readUntil((buffer) => buffer.includes('id: 2'));
    assert.ok(!stream.text().includes('id: 1'));
  } finally {
    stream?.close();
    await ctx.cleanup();
  }
});

test('sse：发送心跳注释帧', async () => {
  const ctx = await startApp({ sseHeartbeatMs: 30 });
  let stream;
  try {
    await signIn(ctx);
    stream = await openSse(ctx, ctx.client);
    await stream.readUntil((buffer) => buffer.includes(': ping'), 2000);
  } finally {
    stream?.close();
    await ctx.cleanup();
  }
});

test('sse：只推送当前用户连接的事件', async () => {
  const ctx = await startApp({ sseHeartbeatMs: 10_000 });
  let stream;
  try {
    await signIn(ctx, ctx.client, 'owner@example.com');
    // 单用户实例不允许注册第二个账号；直接建会话验证 SSE 的 user 过滤。
    const other = createDirectSession(ctx, { email: 'second@example.com' });
    const otherUserId = other.user.id;
    assert.notEqual(otherUserId, 'default');

    stream = await openSse(ctx, other.client, '?after=0');
    await stream.readUntil((buffer) => buffer.includes('event: ready'));

    seedInbound(ctx, { userId: 'default', messageId: 'owner-message' });
    await sleep(150);
    assert.ok(!stream.text().includes('event: event'));

    seedInbound(ctx, {
      userId: otherUserId,
      accountId: 'other-account',
      peerId: 'other-peer',
      messageId: 'other-message',
    });
    await stream.readUntil((buffer) => buffer.includes('event: event'));
  } finally {
    stream?.close();
    await ctx.cleanup();
  }
});

test('sse：客户端断开后计数归零', async () => {
  const ctx = await startApp({ sseHeartbeatMs: 10_000 });
  let stream;
  try {
    await signIn(ctx);
    stream = await openSse(ctx, ctx.client);
    await stream.readUntil((buffer) => buffer.includes('event: ready'));
    assert.equal(ctx.server.sse.clientCount(), 1);

    stream.close();
    stream = null;
    await waitFor(() => ctx.server.sse.clientCount() === 0);
  } finally {
    stream?.close();
    await ctx.cleanup();
  }
});
