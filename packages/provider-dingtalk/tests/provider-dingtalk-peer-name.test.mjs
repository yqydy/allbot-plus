import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createDingtalkProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const ENDPOINT = 'wss://dingtalk.test/connect';

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function message(overrides = {}) {
  return {
    msgId: 'msg-1',
    conversationId: 'conv-1',
    conversationType: '1',
    senderId: 'sender-open-id',
    senderStaffId: 'staff-1',
    senderNick: '张三',
    robotCode: 'ding-robot',
    text: { content: '你好' },
    createAt: 1762900000000,
    sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
    sessionWebhookExpiredTime: Date.now() + 3_600_000,
    ...overrides,
  };
}

function callbackFrame(data, messageId = 'frame-1') {
  return {
    type: 'CALLBACK',
    headers: { messageId, topic: '/v1.0/im/bot/messages/get', contentType: 'application/json' },
    data: JSON.stringify(data),
  };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function setup({ groupInfo = 'ok' } = {}) {
  FakeWebSocket.instances = [];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes('/v1.0/gateway/connections/open')) {
      return json({ endpoint: ENDPOINT, ticket: 'ticket-1' });
    }
    if (url.includes('/v1.0/oauth2/accessToken')) {
      return json({ accessToken: 'token-1', expireIn: 7200 });
    }
    if (url.includes('/topapi/sns/conversation/info')) {
      if (groupInfo === 'ok') return json({ errcode: 0, result: { title: '接口群名' } });
      if (groupInfo === 'timeout') return new Promise(() => {});
      return json({
        errcode: 88,
        sub_code: 60011,
        sub_msg: '应用尚未开通所需的权限：[open_app_api_base]',
        errmsg: 'ding talk error',
      });
    }
    return json({ errcode: 0 });
  };

  const provider = createDingtalkProviders(
    {
      accounts: [{
        id: 'ding-main',
        clientId: 'ding-client',
        clientSecret: 'ding-secret',
        robotCode: 'ding-robot',
      }],
    },
    {
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      probeTimeoutMs: 50,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages, calls };
}

async function start(hub) {
  const result = hub.startChannel('dingtalk', 'ding-main');
  await waitFor(() => FakeWebSocket.instances.length === 1);
  return { result, socket: FakeWebSocket.instances[0] };
}

async function stop(hub, result) {
  hub.stopChannel('dingtalk', 'ding-main');
  await result.promise;
}

test('dingtalk 补名：群聊优先用回调里的 conversationTitle', async () => {
  const { provider, hub, messages, calls } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    conversationType: '2',
    conversationId: 'cid-group',
    conversationTitle: '测试群',
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(
    await provider.accounts.resolvePeerName('ding-main', { kind: 'group', nativeId: 'cid-group' }),
    '测试群',
  );
  assert.equal(calls.some((call) => call.url.includes('/topapi/sns/conversation/info')), false);

  await stop(hub, result);
});

test('dingtalk 补名：群聊无缓存时调官方 topapi 查标题', async () => {
  const { provider, calls } = setup();

  const name = await provider.accounts.resolvePeerName('ding-main', {
    kind: 'group',
    nativeId: 'cid-group',
  });

  assert.equal(name, '接口群名');
  const call = calls.find((item) => item.url.includes('/topapi/sns/conversation/info'));
  assert.ok(call);
  assert.match(call.url, /access_token=token-1/);
  assert.deepEqual(JSON.parse(call.init.body), { open_conversation_id: 'cid-group' });
});

test('dingtalk 补名：群接口无 open_app_api_base 权限时返回 null 并熔断', async () => {
  const { provider, calls } = setup({ groupInfo: 'fail' });

  const first = await provider.accounts.resolvePeerName('ding-main', {
    kind: 'group',
    nativeId: 'cid-group-1',
  });
  const second = await provider.accounts.resolvePeerName('ding-main', {
    kind: 'group',
    nativeId: 'cid-group-2',
  });

  assert.equal(first, null);
  assert.equal(second, null);
  assert.equal(calls.filter((call) => call.url.includes('/topapi/sns/conversation/info')).length, 1);
});

test('dingtalk 补名：群接口超时返回 null 且不抛错', async () => {
  const { provider } = setup({ groupInfo: 'timeout' });

  const name = await provider.accounts.resolvePeerName('ding-main', {
    kind: 'group',
    nativeId: 'cid-group',
  });

  assert.equal(name, null);
});

test('dingtalk 补名：单聊用回调里的 senderNick', async () => {
  const { provider, hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    conversationId: 'conv-dm',
    senderNick: '李四',
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(
    await provider.accounts.resolvePeerName('ding-main', { kind: 'dm', nativeId: 'conv-dm' }),
    '李四',
  );

  await stop(hub, result);
});

test('dingtalk 补名：单聊无缓存返回 null，不调用群接口', async () => {
  const { provider, calls } = setup();

  const name = await provider.accounts.resolvePeerName('ding-main', {
    kind: 'dm',
    nativeId: 'conv-unknown',
  });

  assert.equal(name, null);
  assert.equal(calls.some((call) => call.url.includes('/topapi/sns/conversation/info')), false);
});

test('dingtalk 补名：未知会话类型返回 null', async () => {
  const { provider } = setup();
  assert.equal(
    await provider.accounts.resolvePeerName('ding-main', { kind: 'channel', nativeId: 'x' }),
    null,
  );
});
