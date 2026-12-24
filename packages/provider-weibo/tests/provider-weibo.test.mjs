import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createHub } from '../../core/index.js';
import { createWeiboProviders } from '../index.js';
import { planOutbound } from '../src/mapper.js';
import { FakeWebSocket } from './fake-weibo-ws.mjs';

const ACCOUNT = Object.freeze({
  id: 'weibo-main',
  appId: 'app-1',
  appSecret: 'secret-1',
});

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function waitFor(check, timeoutMs = 1500) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error('等待超时'));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setup({ account = ACCOUNT, tokenResponse, fetchImpl, deps = {} } = {}) {
  FakeWebSocket.reset();
  const calls = [];
  const errors = [];
  const fetchImpl2 = fetchImpl ?? (async (url, options = {}) => {
    calls.push({ url, options });
    return jsonResponse(tokenResponse ?? {
      code: 0,
      data: { uid: 42, token: 'tok-1', expire_in: 3600 },
    });
  });

  const provider = createWeiboProviders(
    { accounts: [account] },
    {
      fetchImpl: fetchImpl2,
      WebSocketImpl: FakeWebSocket,
      logger: { error: (...args) => errors.push(args) },
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      pingIntervalMs: 20,
      pongTimeoutMs: 200,
      sendChunkDelayMs: 1,
      ...deps,
    },
  )[0];

  const hub = createHub({ logger: { error: (...args) => errors.push(args) } });
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { hub, provider, messages, calls, errors, fetchImpl: fetchImpl2 };
}

async function start(hub) {
  const started = hub.startChannel('weibo', 'weibo-main');
  await waitFor(() => FakeWebSocket.instances.length === 1);
  return { started, socket: FakeWebSocket.instances[0] };
}

test('weibo：自描述为官方 Open IM 个人机器人渠道', () => {
  const [provider] = createWeiboProviders({ accounts: [ACCOUNT] });

  assert.equal(provider.id, 'weibo');
  assert.equal(provider.label, '微博个人机器人');
  assert.equal(provider.platform, '微博');
  assert.equal(provider.way, 'official');
  assert.equal(provider.status, 'implemented');
  assert.equal(provider.risk, 'none');
  assert.match(provider.source, /open-im\.api\.weibo\.com/);
  assert.match(provider.note, /仅转发所有者本人/);
  assert.equal(provider.login.kind, 'credentials');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.media, {
    inbound: ['image', 'file'],
    outbound: ['image', 'file'],
  });
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'link', 'image', 'file', 'custom']);
  assert.deepEqual(provider.capabilities.custom, ['weibo.quote.v1']);
  assert.ok(provider.capabilities.segments.receive.includes('image'));
  assert.ok(provider.capabilities.segments.receive.includes('file'));
  assert.ok(provider.capabilities.segments.receive.includes('unsupported'));
});

test('weibo：没有账号时仍注册 provider，便于页面绑定第一个账号', () => {
  const providers = createWeiboProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'weibo');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('weibo：入站文本转 AMS，并按秒级时间戳归一化', async () => {
  const { hub, messages, calls } = setup();
  const { started, socket } = await start(hub);

  const tokenCall = calls[0];
  assert.equal(tokenCall.url, 'https://open-im.api.weibo.com/open/auth/ws_token');
  assert.equal(tokenCall.options.method, 'POST');
  assert.deepEqual(JSON.parse(tokenCall.options.body), {
    app_id: 'app-1',
    app_secret: 'secret-1',
  });

  const url = new URL(socket.url);
  assert.equal(url.origin, 'wss://open-im.api.weibo.com');
  assert.equal(url.pathname, '/ws/stream');
  assert.equal(url.searchParams.get('app_id'), 'app-1');
  assert.equal(url.searchParams.get('token'), 'tok-1');

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-1',
      fromUserId: 'u-1',
      text: '你好，微博',
      timestamp: 1750000000,
    },
  });

  await waitFor(() => messages.length === 1);
  const message = messages[0];
  assert.equal(message.messageId, 'm-1');
  assert.equal(message.sessionId, 'u-1');
  assert.equal(message.messageType, 'dm');
  assert.equal(message.direction, 'inbound');
  assert.equal(message.sender.id, 'u-1');
  assert.equal(message.messageStr, '你好，微博');
  assert.deepEqual(message.segments, [{ type: 'text', text: '你好，微博' }]);
  assert.equal(message.timestamp, new Date(1750000000 * 1000).toISOString());

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：缺 messageId 由 core 拒收，不伪造 ID', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: { fromUserId: 'u-1', text: '没有 ID', timestamp: 1750000000 },
  });

  await sleep(30);
  assert.equal(messages.length, 0);
  assert.equal(hub.stats().rejected, 1);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：input 中的文本、图片、文件都保留为 AMS 段', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-2',
      fromUserId: 'u-2',
      timestamp: 1750000001,
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '看这个' },
          {
            type: 'input_image',
            filename: 'a.png',
            source: { type: 'base64', media_type: 'image/png', data: 'AQID' },
          },
          {
            type: 'input_file',
            filename: 'b.pdf',
            source: { type: 'base64', media_type: 'application/pdf', data: 'BAUG' },
          },
        ],
      }],
    },
  });

  await waitFor(() => messages.length === 1);
  const message = messages[0];
  assert.match(message.messageStr, /^看这个/);
  assert.equal(message.segments[0].type, 'text');
  assert.equal(message.segments[1].type, 'image');
  assert.deepEqual(message.segments[1].media, {
    kind: 'data',
    data: 'AQID',
    mime: 'image/png',
    filename: 'a.png',
  });
  assert.equal(message.segments[2].type, 'file');
  assert.equal(message.segments[2].filename, 'b.pdf');
  assert.deepEqual(message.segments[2].media, {
    kind: 'data',
    data: 'BAUG',
    mime: 'application/pdf',
    filename: 'b.pdf',
  });
  assert.equal(message.media.length, 2);
  assert.equal(message.media[0].kind, 'data');
  assert.equal(message.media[1].kind, 'data');

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：入站昵称优先 sender/from 对象，缺失回退 uid', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-nick-1',
      fromUserId: 'u-1',
      sender: { id: 'u-1', name: '小鱼' },
      text: '你好',
      timestamp: 1750000002,
    },
  });
  await waitFor(() => messages.length === 1);
  assert.deepEqual(messages[0].sender, { id: 'u-1', name: '小鱼' });

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-nick-2',
      fromUserId: 'u-2',
      text: '你好',
      timestamp: 1750000003,
    },
  });
  await waitFor(() => messages.length === 2);
  assert.deepEqual(messages[1].sender, { id: 'u-2', name: 'u-2' });

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：from 对象的 uid/nick 也能映射发送者', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-nick-3',
      from: { uid: 'u-3', nick: '阿蓝' },
      text: '你好',
      timestamp: 1750000004,
    },
  });
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].sessionId, 'u-3');
  assert.deepEqual(messages[0].sender, { id: 'u-3', name: '阿蓝' });

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：超长 base64 入站落盘为 uploadId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weibo-big-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  try {
    socket.emit({
      type: 'message',
      payload: {
        messageId: 'm-big',
        fromUserId: 'u-1',
        timestamp: 1750000005,
        input: [{
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_image',
            filename: 'big.png',
            source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(349527) },
          }],
        }],
      },
    });
    await waitFor(() => messages.length === 1);
    assert.equal(messages[0].segments[0].type, 'image');
    assert.equal(messages[0].segments[0].media.kind, 'uploadId');
    assert.ok(existsSync(join(dir, `${messages[0].segments[0].media.uploadId}.bin`)));
  } finally {
    hub.stopChannel('weibo', 'weibo-main');
    await started.promise;
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('weibo：缺少可读取数据的媒体降级 unsupported', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-no-data',
      fromUserId: 'u-1',
      timestamp: 1750000006,
      input: [{
        type: 'message',
        role: 'user',
        content: [{
          type: 'input_image',
          filename: 'empty.png',
          source: { type: 'base64' },
        }],
      }],
    },
  });
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.match(messages[0].segments[0].summary, /未提供/);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：心跳发送 ping，并响应服务端 ping', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  socket.emit({ type: 'ping' });
  await waitFor(() => socket.frames().some((frame) => frame.type === 'pong'));
  await waitFor(() => socket.frames().some((frame) => frame.type === 'ping'), 500);

  socket.emit('pong');
  await sleep(20);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：入站长连接下 sendText 复用同一条连接', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, { text: '回复' });
  assert.equal(result.ok, true);
  assert.equal(result.confirmed, false);

  const frame = socket.frames().find((item) => item.type === 'send_message');
  assert.ok(frame);
  assert.equal(frame.payload.toUserId, 'u-1');
  assert.equal(frame.payload.text, '回复');
  assert.equal(frame.payload.chunkId, 0);
  assert.equal(frame.payload.done, true);
  assert.match(frame.payload.messageId, /^msg_/);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：超长文本按 2000 字符分块且共享 messageId', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const text = `${'a'.repeat(1990)}\n${'b'.repeat(20)}`;
  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, { text });
  assert.equal(result.ok, true);

  const frames = socket.frames().filter((item) => item.type === 'send_message');
  assert.equal(frames.length, 2);
  assert.equal(frames[0].payload.messageId, frames[1].payload.messageId);
  assert.equal(frames[0].payload.chunkId, 0);
  assert.equal(frames[0].payload.done, false);
  assert.equal(frames[1].payload.chunkId, 1);
  assert.equal(frames[1].payload.done, true);
  assert.ok(frames.every((item) => item.payload.text.length <= 2000));

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：图片段按官方 input_image 帧发送', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const data = Buffer.from('png-bytes').toString('base64');
  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'data', data, mime: 'image/png', filename: 'a.png' },
    }],
  });
  assert.equal(result.ok, true);

  const frame = socket.frames().find((item) => item.type === 'send_message');
  const content = frame.payload.input[0].content[0];
  assert.equal(frame.payload.done, true);
  assert.equal(content.type, 'input_image');
  assert.equal(content.filename, 'a.png');
  assert.deepEqual(content.source, {
    type: 'base64',
    media_type: 'image/png',
    data,
  });

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：文件段按官方 input_file 帧发送', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const data = Buffer.from('pdf-bytes').toString('base64');
  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{
      type: 'file',
      filename: 'a.pdf',
      media: { kind: 'data', data, mime: 'application/pdf', filename: 'a.pdf' },
    }],
  });
  assert.equal(result.ok, true);

  const frame = socket.frames().find((item) => item.type === 'send_message');
  const content = frame.payload.input[0].content[0];
  assert.equal(content.type, 'input_file');
  assert.equal(content.filename, 'a.pdf');
  assert.deepEqual(content.source, {
    type: 'base64',
    media_type: 'application/pdf',
    data,
  });

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：URL 图片先下载再按 base64 发送', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/ws_token')) {
      return jsonResponse({ code: 0, data: { uid: 42, token: 'tok-1', expire_in: 3600 } });
    }
    if (String(url) === 'https://example.com/a.png') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from('img-bytes'),
      };
    }
    return jsonResponse({}, 404);
  };
  const { hub } = setup({ fetchImpl });
  const { started, socket } = await start(hub);

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: 'https://example.com/a.png' },
    }],
  });
  assert.equal(result.ok, true);

  const frame = socket.frames().find((item) => item.type === 'send_message');
  const content = frame.payload.input[0].content[0];
  assert.equal(content.type, 'input_image');
  assert.equal(content.source.media_type, 'image/png');
  assert.equal(content.source.data, Buffer.from('img-bytes').toString('base64'));

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：uploadId 图片从媒体目录读取并发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weibo-media-'));
  const uploadId = `upl_${randomUUID()}`;
  writeFileSync(join(dir, `${uploadId}.bin`), Buffer.from('uploaded-image'));
  writeFileSync(join(dir, `${uploadId}.json`), JSON.stringify({ mime: 'image/png', filename: 'a.png' }));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;

  try {
    const { hub } = setup();
    const { started, socket } = await start(hub);

    const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
      segments: [{ type: 'image', media: { kind: 'uploadId', uploadId } }],
    });
    assert.equal(result.ok, true);

    const frame = socket.frames().find((item) => item.type === 'send_message');
    const content = frame.payload.input[0].content[0];
    assert.equal(content.filename, 'a.png');
    assert.equal(content.source.media_type, 'image/png');
    assert.equal(content.source.data, Buffer.from('uploaded-image').toString('base64'));

    hub.stopChannel('weibo', 'weibo-main');
    await started.promise;
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('weibo：native 媒体无法解析时拒绝发送', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'native',
        native: { platform: 'weibo', connectionId: 'weibo|weibo-main', id: 'native-1' },
      },
    }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
  assert.equal(result.retryable, false);
  assert.equal(socket.frames().some((item) => item.type === 'send_message'), false);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：不支持的段在发送前拒绝', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{ type: 'video', media: { kind: 'url', url: 'https://example.com/v.mp4' } }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  assert.equal(result.retryable, false);
  assert.equal(socket.frames().some((item) => item.type === 'send_message'), false);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：未启动监听时出站会建立临时连接并关闭', async () => {
  const { hub, messages } = setup();

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-9' }, { text: '单独发送' });
  assert.equal(result.ok, true);
  assert.equal(FakeWebSocket.instances.length, 1);

  const socket = FakeWebSocket.instances[0];
  const frame = socket.frames().find((item) => item.type === 'send_message');
  assert.equal(frame.payload.toUserId, 'u-9');
  await waitFor(() => socket.closed === true);
  assert.equal(messages.length, 0);
});

test('weibo：4002 会清空 token 并重连', async () => {
  const { hub, calls } = setup();
  const { started, socket } = await start(hub);

  socket.serverClose(4002, 'invalid token');
  await waitFor(() => FakeWebSocket.instances.length === 2);
  await waitFor(() => calls.length === 2);
  assert.equal(
    new URL(FakeWebSocket.instances[1].url).searchParams.get('token'),
    'tok-1',
  );

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
});

test('weibo：鉴权失败时渠道退出并计数', async () => {
  const { hub, errors } = setup({
    fetchImpl: async () => jsonResponse({ error: 'bad credentials' }, 401),
  });

  const started = hub.startChannel('weibo', 'weibo-main');
  await started.promise;

  assert.equal(hub.stats().failed, 1);
  assert.ok(errors.length >= 1);
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('weibo：临时连接复用 token 缓存', async () => {
  const { hub, calls } = setup();

  const first = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, { text: '一' });
  const second = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, { text: '二' });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(FakeWebSocket.instances.length, 2);
});

test('weibo：出站引用段编码为引用块文本', () => {
  const plan = planOutbound({
    segments: [
      {
        type: 'custom',
        platform: 'weibo',
        schema: 'weibo.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
  });
  assert.equal(plan.error, undefined);
  assert.equal(plan.text, '「引用 张三」原文收到');
});
