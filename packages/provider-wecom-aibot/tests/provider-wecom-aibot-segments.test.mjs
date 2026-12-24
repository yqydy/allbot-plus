// 企业微信智能机器人声明的入站段类型契约测试：file/video/未知与 mixed 图片降级。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWecomAibotProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const BOT_ID = 'bot-1';
const SECRET = 'secret-1';
const WS_URL = 'wss://openws.test/ws';
const ACCOUNT_ID = 'aibot-main';

function setup() {
  FakeWebSocket.instances = [];
  const provider = createWecomAibotProviders(
    { accounts: [{ id: ACCOUNT_ID, botId: BOT_ID, secret: SECRET, wsUrl: WS_URL }] },
    {
      WebSocketImpl: FakeWebSocket,
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      heartbeatMs: 60_000,
      ackTimeoutMs: 50,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { hub, messages };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function start(hub) {
  const result = hub.startChannel('wecom_aibot', ACCOUNT_ID);
  await waitFor(() => FakeWebSocket.instances.length > 0);
  const socket = FakeWebSocket.instances[0];
  const subscribe = socket.sent.map((item) => JSON.parse(item))
    .find((frame) => frame.cmd === 'aibot_subscribe');
  socket.emit({ headers: { req_id: subscribe.headers.req_id }, errcode: 0, errmsg: 'ok' });
  return { result, socket };
}

async function stop(hub, result) {
  hub.stopChannel('wecom_aibot', ACCOUNT_ID);
  await result.promise;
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

test('wecom_aibot：文件与视频消息降级为 unsupported', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callback({
    msgid: 'msg-file',
    msgtype: 'file',
    text: undefined,
    file: { url: 'https://example.test/a.pdf', filename: 'a.pdf' },
  }));
  socket.emit(callback({
    msgid: 'msg-video',
    msgtype: 'video',
    text: undefined,
    video: { url: 'https://example.test/v.mp4' },
  }));
  await waitFor(() => messages.length === 2);

  const file = messages.find((item) => item.messageId === 'msg-file');
  assert.equal(file.segments[0].type, 'unsupported');
  assert.equal(file.segments[0].nativeType, 'file');

  const video = messages.find((item) => item.messageId === 'msg-video');
  assert.equal(video.segments[0].type, 'unsupported');
  assert.equal(video.segments[0].nativeType, 'video');

  await stop(hub, result);
});

test('wecom_aibot：未知 msgtype 与 mixed 中的图片降级 unsupported', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callback({
    msgid: 'msg-location',
    msgtype: 'location',
    text: undefined,
    location: { latitude: 31.2, longitude: 121.5 },
  }));
  socket.emit(callback({
    msgid: 'msg-mixed',
    msgtype: 'mixed',
    text: undefined,
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: '说明' } },
        { msgtype: 'image', image: { url: 'https://example.test/a.jpg' } },
      ],
    },
  }));
  await waitFor(() => messages.length === 2);

  const location = messages.find((item) => item.messageId === 'msg-location');
  assert.equal(location.segments[0].type, 'unsupported');
  assert.equal(location.segments[0].nativeType, 'location');

  const mixed = messages.find((item) => item.messageId === 'msg-mixed');
  assert.deepEqual(mixed.segments.map((segment) => segment.type), ['text', 'unsupported']);
  assert.equal(mixed.segments[0].text, '说明');
  assert.equal(mixed.segments[1].nativeType, 'image');

  await stop(hub, result);
});
