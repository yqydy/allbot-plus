import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createWecomAibotProviders } from '../index.js';
import { createWecomAibotClient } from '../src/client.js';
import { FakeWebSocket } from './fake-websocket.mjs';

function encryptForAibot(plain, key) {
  const iv = key.subarray(0, 16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  return Buffer.concat([cipher.update(padded), cipher.final()]);
}

const BOT_ID = 'bot-1';
const SECRET = 'secret-1';
const WS_URL = 'wss://openws.test/ws';
const ACCOUNT_ID = 'aibot-main';

function makeAccount(overrides = {}) {
  return {
    id: ACCOUNT_ID,
    botId: BOT_ID,
    secret: SECRET,
    wsUrl: WS_URL,
    ...overrides,
  };
}

function setup({ account, providerDeps } = {}) {
  FakeWebSocket.instances = [];
  const provider = createWecomAibotProviders(
    { accounts: [makeAccount(account)] },
    {
      WebSocketImpl: FakeWebSocket,
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      heartbeatMs: 60_000,
      ackTimeoutMs: 50,
      ...providerDeps,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function start(hub, index = 0) {
  const result = hub.startChannel('wecom_aibot', ACCOUNT_ID);
  await waitFor(() => FakeWebSocket.instances.length > index);
  return { result, socket: FakeWebSocket.instances[index] };
}

async function stop(hub, result) {
  hub.stopChannel('wecom_aibot', ACCOUNT_ID);
  await result.promise;
}

function sentFrames(socket) {
  return socket.sent.map((item) => JSON.parse(item));
}

async function authenticate(socket) {
  const subscribe = sentFrames(socket).find((frame) => frame.cmd === 'aibot_subscribe');
  assert.ok(subscribe, '未发送 aibot_subscribe');
  socket.emit({ headers: { req_id: subscribe.headers.req_id }, errcode: 0, errmsg: 'ok' });
  return subscribe;
}

function callback(body) {
  return {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'cb-1' },
    body: {
      aibotid: BOT_ID,
      chattype: 'single',
      from: { userid: 'user-1' },
      create_time: 1762900000,
      msgtype: 'text',
      text: { content: '你好' },
      ...body,
    },
  };
}

test('wecom_aibot：没有配置账号时仍注册渠道', () => {
  const providers = createWecomAibotProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'wecom_aibot');
  assert.equal(providers[0].label, '企业微信智能机器人');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('wecom_aibot：暴露账号绑定、状态与配置路径', () => {
  const { provider } = setup();

  assert.equal(typeof provider.accounts.login.start, 'function');
  assert.equal(typeof provider.accounts.login.submit, 'function');
  assert.equal(typeof provider.accounts.status, 'function');
  assert.deepEqual(provider.accounts.configPath(), ['wecomAibot', 'accounts']);
});

test('wecom_aibot：连接后发送 aibot_subscribe 携带 bot_id 和 secret', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  const subscribe = sentFrames(socket)[0];
  assert.equal(subscribe.cmd, 'aibot_subscribe');
  assert.equal(subscribe.body.bot_id, BOT_ID);
  assert.equal(subscribe.body.secret, SECRET);
  assert.match(subscribe.headers.req_id, /^aibot_subscribe_/);

  await stop(hub, result);
});

test('wecom_aibot：单聊文本入站映射为 AMS 消息', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.emit(callback({ msgid: 'msg-1' }));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'msg-1');
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, 'user-1');
  assert.equal(messages[0].sender.id, 'user-1');
  assert.equal(messages[0].direction, 'inbound');
  assert.deepEqual(messages[0].segments, [{ type: 'text', text: '你好' }]);

  await stop(hub, result);
});

test('wecom_aibot：群聊使用 chatid 作为会话 ID', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.emit(callback({ msgid: 'msg-2', chattype: 'group', chatid: 'group-1' }));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, 'group-1');

  await stop(hub, result);
});

test('wecom_aibot：入站引用消息映射为引用段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.emit(callback({
    msgid: 'msg-quote',
    quote: { msgtype: 'text', text: { content: '被引用的原文' } },
  }));
  await waitFor(() => messages.length === 1);

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'custom');
  assert.equal(segments[0].schema, 'wecom-aibot.quote.v1');
  assert.equal(segments[0].payload.text, '被引用的原文');
  assert.deepEqual(segments[1], { type: 'text', text: '你好' });

  await stop(hub, result);
});

test('wecom_aibot：缺 msgid 的消息交给 core 拒收', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.emit(callback({ msgid: undefined }));
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  await stop(hub, result);
});

test('wecom_aibot：语音消息使用转写文本入站', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.emit(callback({ msgid: 'msg-3', msgtype: 'voice', text: undefined, voice: { content: '语音转写' } }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{ type: 'text', text: '语音转写' }]);

  await stop(hub, result);
});

test('wecom_aibot：图片消息解密并落盘为 uploadId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-aibot-media-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const key = randomBytes(32);
  const encrypted = encryptForAibot(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3]), key);
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => 'application/octet-stream' },
    async arrayBuffer() { return Uint8Array.from(encrypted).buffer; },
  });
  const { hub, messages } = setup({ providerDeps: { fetchImpl } });
  const { result, socket } = await start(hub);
  await authenticate(socket);

  try {
    socket.emit(callback({
      msgid: 'msg-4',
      msgtype: 'image',
      text: undefined,
      image: { url: 'https://example.test/a.jpg', aeskey: key.toString('base64') },
    }));
    await waitFor(() => messages.length === 1);

    const segment = messages[0].segments[0];
    assert.equal(segment.type, 'image');
    assert.equal(segment.media.kind, 'uploadId');
    assert.equal(segment.media.mime, 'image/jpeg');
    assert.ok(existsSync(join(dir, `${segment.media.uploadId}.bin`)));
  } finally {
    await stop(hub, result);
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wecom_aibot：sendText 发送 aibot_send_msg 并等待回执', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  const pending = hub.send('wecom_aibot', ACCOUNT_ID, { id: 'user-1' }, { text: '收到' });
  await waitFor(() => sentFrames(socket).some((frame) => frame.cmd === 'aibot_send_msg'));

  const frame = sentFrames(socket).find((item) => item.cmd === 'aibot_send_msg');
  assert.deepEqual(frame.body, {
    chatid: 'user-1',
    msgtype: 'markdown',
    markdown: { content: '收到' },
  });

  socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: 'ok' });
  const sent = await pending;
  assert.equal(sent.ok, true);

  await stop(hub, result);
});

test('wecom_aibot：出站引用段编码为引用块 markdown', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  const pending = hub.send('wecom_aibot', ACCOUNT_ID, { id: 'user-1' }, {
    segments: [
      {
        type: 'custom',
        platform: 'wecom_aibot',
        schema: 'wecom-aibot.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });
  await waitFor(() => sentFrames(socket).some((frame) => frame.cmd === 'aibot_send_msg'));

  const frame = sentFrames(socket).find((item) => item.cmd === 'aibot_send_msg');
  assert.equal(frame.body.markdown.content, '「引用 张三」原文收到');

  socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: 'ok' });
  assert.equal((await pending).ok, true);

  await stop(hub, result);
});

test('wecom_aibot：引用文本中的 markdown 被转义', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  const pending = hub.send('wecom_aibot', ACCOUNT_ID, { id: 'user-1' }, {
    segments: [
      {
        type: 'custom',
        platform: 'wecom_aibot',
        schema: 'wecom-aibot.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '[x](https://evil.example)' },
      },
    ],
    text: '',
  });
  await waitFor(() => sentFrames(socket).some((frame) => frame.cmd === 'aibot_send_msg'));

  const frame = sentFrames(socket).find((item) => item.cmd === 'aibot_send_msg');
  assert.equal(frame.body.markdown.content, '「引用 张三」\\[x\\]\\(https://evil.example\\)');
  assert.equal(frame.body.markdown.content.includes('[x](https://evil.example)'), false);

  socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 0, errmsg: 'ok' });
  assert.equal((await pending).ok, true);

  await stop(hub, result);
});

test('wecom_aibot：出站图片分片上传后按 media_id 发送', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  const pending = hub.send('wecom_aibot', ACCOUNT_ID, { id: 'user-1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'data', data: Buffer.from('image-bytes').toString('base64'), mime: 'image/png' },
    }],
    text: '[图片]',
  });

  const handled = new Set();
  const deadline = Date.now() + 3000;
  let sendFrame = null;
  while (!sendFrame && Date.now() < deadline) {
    const frame = sentFrames(socket).find((item) => (
      item.headers?.req_id && !handled.has(item.headers.req_id) && item.cmd !== 'ping'
    ));
    if (!frame) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }
    handled.add(frame.headers.req_id);
    if (frame.cmd === 'aibot_upload_media_init') {
      socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 0, body: { upload_id: 'upload-1' } });
    } else if (frame.cmd === 'aibot_upload_media_chunk') {
      socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 0, body: {} });
    } else if (frame.cmd === 'aibot_upload_media_finish') {
      socket.emit({
        headers: { req_id: frame.headers.req_id },
        errcode: 0,
        body: { type: 'image', media_id: 'media-1' },
      });
    } else if (frame.cmd === 'aibot_send_msg') {
      sendFrame = frame;
      socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 0, body: {} });
    }
  }
  assert.ok(sendFrame);
  assert.deepEqual(sendFrame.body, {
    chatid: 'user-1',
    msgtype: 'image',
    image: { media_id: 'media-1' },
  });
  assert.ok(sentFrames(socket).some((frame) => frame.cmd === 'aibot_upload_media_init'));
  assert.ok(sentFrames(socket).some((frame) => frame.cmd === 'aibot_upload_media_chunk'));
  assert.equal((await pending).ok, true);

  await stop(hub, result);
});

test('wecom_aibot：发送回执 errcode 非 0 时返回失败', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  const pending = hub.send('wecom_aibot', ACCOUNT_ID, { id: 'user-1' }, { text: '收到' });
  await waitFor(() => sentFrames(socket).some((frame) => frame.cmd === 'aibot_send_msg'));

  const frame = sentFrames(socket).find((item) => item.cmd === 'aibot_send_msg');
  socket.emit({ headers: { req_id: frame.headers.req_id }, errcode: 40001, errmsg: 'bad request' });

  const sent = await pending;
  assert.equal(sent.ok, false);
  assert.match(sent.error, /40001/);

  await stop(hub, result);
});

test('wecom_aibot：心跳两次收不到回执后重连', async () => {
  const { hub } = setup({ providerDeps: { heartbeatMs: 20 } });
  const { result, socket } = await start(hub);
  await authenticate(socket);

  await waitFor(() => FakeWebSocket.instances.length >= 2);

  const pings = sentFrames(socket).filter((frame) => frame.cmd === 'ping');
  assert.ok(pings.length >= 1);
  assert.equal(socket.closed, true);

  await stop(hub, result);
});

test('wecom_aibot：连接关闭后自动重连并重新订阅', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.close();
  await waitFor(() => FakeWebSocket.instances.length >= 2);
  const second = FakeWebSocket.instances[1];
  await waitFor(() => sentFrames(second).some((frame) => frame.cmd === 'aibot_subscribe'));

  await stop(hub, result);
});

test('wecom_aibot client：鉴权成功回调 onAuthenticated，close 主动断开', async () => {
  FakeWebSocket.instances = [];
  const client = createWecomAibotClient({
    account: makeAccount(),
    WebSocketImpl: FakeWebSocket,
    heartbeatMs: 60_000,
    ackTimeoutMs: 50,
  });
  let authenticated = 0;
  const pending = client.connect({ onAuthenticated: () => { authenticated += 1; } });
  await waitFor(() => FakeWebSocket.instances.length === 1);
  const socket = FakeWebSocket.instances[0];
  const subscribe = sentFrames(socket)[0];
  socket.emit({ headers: { req_id: subscribe.headers.req_id }, errcode: 0, errmsg: 'ok' });

  await waitFor(() => authenticated === 1);
  client.close();
  await pending;
  assert.equal(socket.closed, true);
});

test('wecom_aibot client：成功鉴权后关闭时仍报告 authenticated=true', async () => {
  FakeWebSocket.instances = [];
  const client = createWecomAibotClient({
    account: makeAccount(),
    WebSocketImpl: FakeWebSocket,
    heartbeatMs: 60_000,
    ackTimeoutMs: 50,
  });
  const pending = client.connect({});
  await waitFor(() => FakeWebSocket.instances.length === 1);
  const socket = FakeWebSocket.instances[0];
  const subscribe = sentFrames(socket)[0];
  socket.emit({ headers: { req_id: subscribe.headers.req_id }, errcode: 0, errmsg: 'ok' });
  await waitFor(() => client.isAuthenticated() === true);

  socket.close();
  const result = await pending;
  assert.equal(result.opened, true);
  assert.equal(result.authenticated, true);
});

test('wecom_aibot：鉴权失败停止重连并计为渠道失败', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  const subscribe = sentFrames(socket)[0];

  socket.emit({ headers: { req_id: subscribe.headers.req_id }, errcode: 853000, errmsg: 'invalid bot_id or secret' });
  await result.promise;

  assert.equal(hub.stats().failed, 1);
  assert.equal(socket.closed, true);
  const count = FakeWebSocket.instances.length;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(FakeWebSocket.instances.length, count);
});

test('wecom_aibot：被新连接顶掉（disconnected_event）时停止重连', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  socket.emit({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'event-1' },
    body: { event: { eventtype: 'disconnected_event' } },
  });

  const outcome = await Promise.race([
    result.promise.then(() => 'stopped'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 300)),
  ]);
  assert.equal(outcome, 'stopped');
  assert.equal(hub.stats().failed, 1);

  const count = FakeWebSocket.instances.length;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(FakeWebSocket.instances.length, count);
});

test('wecom_aibot：停止后关闭连接且不再重连', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);
  await authenticate(socket);

  await stop(hub, result);
  const count = FakeWebSocket.instances.length;
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(socket.closed, true);
  assert.equal(FakeWebSocket.instances.length, count);
});

test('wecom_aibot：未声明的段在 provider 层返回 UNSUPPORTED_SEGMENT', async () => {
  const { provider } = setup();
  const result = await provider.outbound.send(ACCOUNT_ID, { id: 'user-1' }, {
    segments: [{ type: 'location', latitude: 1, longitude: 2 }],
    text: '[位置]',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
});
