import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createOnebotProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const ACCOUNT = {
  id: 'qq-main',
  wsUrl: 'ws://127.0.0.1:3001',
  httpUrl: 'http://127.0.0.1:3000',
  accessToken: 'secret',
};

function setup({ accounts = [ACCOUNT] } = {}) {
  FakeWebSocket.instances = [];
  const provider = createOnebotProviders({ accounts }, { WebSocketImpl: FakeWebSocket })[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  const events = [];
  hub.onMessage((message) => messages.push(message));
  hub.onEvent((event) => events.push(event));
  return { provider, hub, messages, events };
}

async function connect(hub) {
  const result = hub.startChannel('onebot', 'qq-main');
  assert.equal(result.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  const socket = FakeWebSocket.instances[0];
  assert.ok(socket, '应该建立 WebSocket 连接');
  return { result, socket };
}

async function waitForInboundAddress(provider, accountId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const address = provider.inbound.address(accountId);
    if (address?.port) return address;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('入站服务未在预期时间内启动');
}

test('onebot：群消息撤回通知转 message.deleted 事件', async () => {
  const { hub, events } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'notice',
    notice_type: 'group_recall',
    group_id: 888,
    user_id: 42,
    operator_id: 42,
    message_id: 501,
    time: 1762900100,
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].conversation.kind, 'group');
  assert.equal(events[0].conversation.nativeId, '888');
  assert.equal(events[0].data.nativeId, '501');
  assert.equal(events[0].data.operator.nativeId, '42');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：好友消息撤回通知转 message.deleted 事件', async () => {
  const { hub, events } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'notice',
    notice_type: 'friend_recall',
    user_id: 42,
    message_id: 502,
    time: 1762900101,
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].conversation.kind, 'dm');
  assert.equal(events[0].conversation.nativeId, '42');
  assert.equal(events[0].data.nativeId, '502');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：普通消息不会触发事件监听器', async () => {
  const { hub, messages, events } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 503,
    user_id: 42,
    sender: { user_id: 42 },
    message: [{ type: 'text', data: { text: '你好' } }],
    time: 1762900102,
  });

  assert.equal(messages.length, 1);
  assert.equal(events.length, 0);

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：能力声明包含 message.deleted 事件与 delete', () => {
  const { provider } = setup();
  assert.deepEqual(provider.capabilities.events.receive, ['message.created', 'message.deleted']);
  assert.deepEqual(provider.capabilities.events.interactions, []);
  assert.equal(provider.capabilities.delete, true);
});

test('onebot：HTTP POST 入站的撤回通知转 message.deleted', async () => {
  const account = {
    ...ACCOUNT,
    inbound: { mode: 'http', port: 0, path: '/onebot', token: 'post-secret' },
  };
  const { provider, hub, messages, events } = setup({ accounts: [account] });
  const result = hub.startChannel('onebot', 'qq-main');
  const address = await waitForInboundAddress(provider, 'qq-main');
  const url = `http://127.0.0.1:${address.port}/onebot`;

  const accepted = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer post-secret' },
    body: JSON.stringify({
      post_type: 'notice',
      notice_type: 'group_recall',
      group_id: 888,
      user_id: 42,
      operator_id: 42,
      message_id: 601,
      time: 1762900200,
    }),
  });

  assert.equal(accepted.status, 204);
  assert.equal(messages.length, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].conversation.nativeId, '888');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});
