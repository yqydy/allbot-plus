import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createQqbotProviders } from '../index.js';
import { verifySignature, signPayload } from '../src/crypto.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const SANDBOX = 'https://sandbox.api.sgroup.qq.com';

function makeAccount(overrides = {}) {
  return {
    id: 'qqbot-main',
    appId: 'app-1',
    appSecret: 'secret-1',
    sandbox: true,
    intents: 33554432,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const MEDIA_URL = 'https://cdn.test/attachment.png';

function bytesResponse(body, contentType = 'image/png') {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    arrayBuffer: async () => Buffer.from(body),
  };
}

// 让入站附件 URL 返回真实字节；token / gateway 仍需按启动流程响应。
function mediaFetch({ cacheFail = false } = {}) {
  return async (url) => {
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url === `${SANDBOX}/gateway`) return jsonResponse({ url: 'wss://gateway.test/ws' });
    if (url === MEDIA_URL) {
      return cacheFail ? { ok: false, status: 500, headers: { get: () => null } } : bytesResponse('png-bytes');
    }
    return jsonResponse({ id: 'sent-1' });
  };
}

async function withMediaDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-qqbot-inbound-'));
  const previousDir = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (previousDir === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  }
}

// 按 AllBot 媒体存储约定写出 <uploadId>.bin + <uploadId>.json，供出站 mediaBytes 读取。
function writeUpload(dir, uploadId, bytes, meta = {}) {
  writeFileSync(join(dir, `${uploadId}.bin`), bytes);
  writeFileSync(join(dir, `${uploadId}.json`), JSON.stringify({ uploadId, ...meta }));
}

function setup({ account, sendBehavior, fetchImpl: customFetch, now } = {}) {
  FakeWebSocket.instances = [];
  const calls = [];
  const defaultFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url === `${SANDBOX}/gateway`) return jsonResponse({ url: 'wss://gateway.test/ws' });
    if (sendBehavior) return sendBehavior(url, options, calls);
    return jsonResponse({ id: 'sent-1' });
  };
  const fetchImpl = customFetch ?? defaultFetch;

  const provider = createQqbotProviders(
    { accounts: [makeAccount(account)] },
    {
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      ...(now ? { now } : {}),
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages, calls };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startInbound(hub) {
  const result = hub.startChannel('qqbot', 'qqbot-main');
  assert.equal(result.ok, true);
  await waitFor(() => FakeWebSocket.instances.length === 1);
  const socket = FakeWebSocket.instances[0];
  await waitFor(() => socket.sent.length > 0);
  return { result, socket };
}

async function startWebhook(hub, provider) {
  const result = hub.startChannel('qqbot', 'qqbot-main');
  assert.equal(result.ok, true);
  await waitFor(() => provider.inbound.address('qqbot-main') !== null);
  const { port } = provider.inbound.address('qqbot-main');
  return { result, url: `http://127.0.0.1:${port}/qqbot` };
}

async function stop(hub, result) {
  hub.stopChannel('qqbot', 'qqbot-main');
  await result.promise;
}

function c2cEvent(overrides = {}) {
  return {
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'msg-c2c-1',
      author: { user_openid: 'USER_OPENID_1' },
      content: '你好',
      timestamp: '2026-11-13T10:00:00+08:00',
      ...overrides,
    },
  };
}

function groupEvent(overrides = {}) {
  return {
    op: 0,
    t: 'GROUP_AT_MESSAGE_CREATE',
    d: {
      id: 'msg-group-1',
      group_openid: 'GROUP_OPENID_1',
      author: { member_openid: 'MEMBER_OPENID_1' },
      content: ' 你好',
      timestamp: '2026-11-13T10:00:00+08:00',
      ...overrides,
    },
  };
}

test('qqbot：群聊 directory 读取成员', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url.includes('/v2/groups/group-1/members')) {
      return jsonResponse({
        members: [{ member_openid: 'm1', username: '张三', bot: false }],
        next_cursor: '',
      });
    }
    return jsonResponse({}, 404);
  };
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list('qqbot-main', {
    messageType: 'group',
    id: 'group-1',
  });
  assert.deepEqual(directory.users, [{ id: 'm1', name: '张三' }]);
  assert.deepEqual(directory.roles, []);
  assert.deepEqual(directory.special, ['all']);
  const membersCall = calls.find((item) => item.url.includes('/v2/groups/group-1/members'));
  assert.equal(membersCall.options.headers.authorization, 'QQBot tok-1');
  assert.match(membersCall.url, /limit=30/);
});

test('qqbot：成员接口未授权（11253）时回退 @全体', async () => {
  const fetchImpl = async (url) => {
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    return jsonResponse({ code: 11253, message: 'no permission' }, 403);
  };
  const { provider } = setup({ fetchImpl });
  const directory = await provider.directory.list('qqbot-main', {
    messageType: 'group',
    id: 'group-1',
  });
  assert.deepEqual(directory.users, []);
  assert.deepEqual(directory.roles, []);
  assert.deepEqual(directory.special, ['all']);
  assert.equal(directory.error, 'DIRECTORY_UNAVAILABLE');
  assert.match(directory.message, /11253/);
});

test('qqbot：token 失效时目录返回具体原因', async () => {
  const fetchImpl = async (url) => {
    if (url === TOKEN_URL) return jsonResponse({ code: 100016, message: 'invalid appid or secret' });
    return jsonResponse({}, 404);
  };
  const { provider } = setup({ fetchImpl });
  const directory = await provider.directory.list('qqbot-main', {
    messageType: 'group',
    id: 'group-1',
  });
  assert.equal(directory.error, 'DIRECTORY_UNAVAILABLE');
  assert.match(directory.message, /100016/);
  assert.match(directory.message, /invalid appid or secret/);
});

test('qqbot：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createQqbotProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'qqbot');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('qqbot：配置账号后注册官方渠道并自描述', () => {
  const { provider } = setup();

  assert.equal(provider.id, 'qqbot');
  assert.equal(provider.way, 'official');
  assert.equal(provider.risk, 'none');
  assert.equal(provider.source, 'QQ 开放平台');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
});

test('qqbot：token → 沙箱网关 → WebSocket Identify', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await startInbound(hub);

  assert.equal(calls[0].url, TOKEN_URL);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    appId: 'app-1',
    clientSecret: 'secret-1',
  });
  assert.equal(calls[1].url, `${SANDBOX}/gateway`);
  assert.equal(calls[1].options.headers.authorization, 'QQBot tok-1');
  assert.equal(socket.url, 'wss://gateway.test/ws');

  const identify = JSON.parse(socket.sent[0]);
  assert.equal(identify.op, 2);
  assert.equal(identify.d.token, 'QQBot tok-1');
  assert.equal(identify.d.intents, 33554432);

  await stop(hub, result);
});

test('qqbot：WebSocket 断开后 status 立即变为 offline', async () => {
  const { provider, hub } = setup();
  const { result, socket } = await startInbound(hub);

  const online = await provider.accounts.status('qqbot-main');
  assert.equal(online.state, 'online');
  assert.match(online.detail, /WebSocket 已连接/);

  socket.close();
  const offline = await provider.accounts.status('qqbot-main');
  assert.equal(offline.state, 'offline');
  assert.match(offline.detail, /WebSocket 未连接/);

  await stop(hub, result);
});

test('qqbot：群 @ 消息转群聊草稿并去掉前导空格', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent());
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'msg-group-1');
  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, 'GROUP_OPENID_1');
  assert.equal(messages[0].sessionKey, 'qqbot:group:GROUP_OPENID_1');
  assert.equal(messages[0].sender.id, 'MEMBER_OPENID_1');
  assert.equal(messages[0].messageStr, '你好');
  assert.equal(messages[0].segments[0].text, '你好');

  await stop(hub, result);
});

test('qqbot：单聊消息转私聊草稿', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(c2cEvent());
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, 'USER_OPENID_1');
  assert.equal(messages[0].sender.id, 'USER_OPENID_1');

  await stop(hub, result);
});

test('qqbot：群附件、@ 与表情转成 AMS 段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent({
    content: '<@!user-9> 看图 <qqbot-at-everyone /> <emoji:4>',
    attachments: [{
      content_type: 'image/png',
      url: 'https://example.com/a.png',
      filename: 'a.png',
      size: 1024,
      width: 10,
      height: 10,
    }],
    ark_data: { template_id: 1 },
  }));
  await waitFor(() => messages.length === 1);

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'mention');
  assert.equal(segments[0].nativeId, 'user-9');
  assert.equal(segments[2].type, 'mention_all');
  assert.equal(segments[4].type, 'sticker');
  assert.equal(segments[5].type, 'image');
  assert.equal(segments[5].media.kind, 'url');
  assert.equal(segments[6].type, 'custom');

  await stop(hub, result);
});

test('qqbot：message_type=103 只引用不发言时读取 msg_elements', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'msg-quote-1',
      author: { user_openid: 'USER_OPENID_1' },
      content: '',
      message_type: 103,
      timestamp: '2026-11-13T10:00:00+08:00',
      msg_elements: [{
        message_type: 0,
        content: '被引用的内容',
        attachments: [{
          content_type: 'image/png',
          url: 'https://example.com/quote.png',
        }],
      }],
    },
  });
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageStr, '被引用的内容[图片]');
  assert.equal(messages[0].segments[0].type, 'custom');
  assert.equal(messages[0].segments[0].schema, 'qqbot.quote.v1');
  assert.deepEqual(messages[0].segments[0].payload.quoted[0], { type: 'text', text: '被引用的内容' });
  assert.equal(messages[0].segments[0].payload.quoted[1].type, 'image');
  assert.equal(messages[0].segments[0].fallbackText, '被引用的内容[图片]');
  assert.equal(messages[0].messageStr, '被引用的内容[图片]');

  await stop(hub, result);
});

test('qqbot：103 带正文时引用内容与正文都保留', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit({
    op: 0,
    t: 'C2C_MESSAGE_CREATE',
    d: {
      id: 'msg-quote-2',
      author: { user_openid: 'USER_OPENID_1' },
      content: '收到',
      message_type: 103,
      timestamp: '2026-11-13T10:00:00+08:00',
      msg_elements: [{ message_type: 0, content: '原文' }],
    },
  });
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'custom');
  assert.equal(messages[0].segments[0].schema, 'qqbot.quote.v1');
  assert.equal(messages[0].segments[0].payload.text, '原文');
  assert.equal(messages[0].segments[1].type, 'text');
  assert.equal(messages[0].segments[1].text, '收到');
  assert.equal(messages[0].messageStr, '原文收到');

  await stop(hub, result);
});

test('qqbot：频道事件继续支持，频道 ID 为数字', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit({
    op: 0,
    t: 'AT_MESSAGE_CREATE',
    d: {
      id: 'msg-channel-1',
      channel_id: '900001',
      guild_id: '800001',
      content: '频道消息',
      author: { id: 'user-1', username: '小明' },
      timestamp: '2026-11-13T10:00:00Z',
    },
  });
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, '900001');
  assert.equal(messages[0].sender.name, '小明');

  await stop(hub, result);
});

test('qqbot：缺 message id 的消息交给 core 拒收', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent({ id: undefined }));
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  await stop(hub, result);
});

test('qqbot：监听器内收到消息后立即回复也能拿到被动上下文', async () => {
  const { hub, calls } = setup();
  let pendingReply = null;

  hub.onMessage((message) => {
    if (message.direction !== 'inbound') return;
    pendingReply = hub.send(
      'qqbot',
      'qqbot-main',
      { messageType: message.messageType, id: message.sessionId },
      { text: '立即回复' },
    );
  });

  const { result, socket } = await startInbound(hub);
  socket.emit(c2cEvent());
  await waitFor(() => pendingReply !== null);
  const sent = await pendingReply;

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/v2/users/USER_OPENID_1/messages'));
  assert.ok(send);
  assert.deepEqual(JSON.parse(send.options.body), {
    content: '立即回复',
    msg_type: 0,
    msg_id: 'msg-c2c-1',
    msg_seq: 1,
  });

  await stop(hub, result);
});

test('qqbot：群聊出站走 /v2/groups 并自动带 msg_id + msg_seq 递增', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent());
  await waitFor(() => hub.stats().inbound === 1);

  const first = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_OPENID_1' },
    { text: '收到' },
  );
  const second = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_OPENID_1' },
    { text: '再说一次' },
  );

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  const sends = calls.filter((call) => call.url.includes('/v2/groups/GROUP_OPENID_1/messages'));
  assert.equal(sends.length, 2);
  assert.deepEqual(JSON.parse(sends[0].options.body), {
    content: '收到',
    msg_type: 0,
    msg_id: 'msg-group-1',
    msg_seq: 1,
  });
  assert.deepEqual(JSON.parse(sends[1].options.body), {
    content: '再说一次',
    msg_type: 0,
    msg_id: 'msg-group-1',
    msg_seq: 2,
  });

  await stop(hub, result);
});

test('qqbot：单聊出站走 /v2/users 并带被动回复', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(c2cEvent());
  await waitFor(() => hub.stats().inbound === 1);

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'dm', id: 'USER_OPENID_1' },
    { text: '你好' },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/v2/users/USER_OPENID_1/messages'));
  assert.ok(send);
  assert.deepEqual(JSON.parse(send.options.body), {
    content: '你好',
    msg_type: 0,
    msg_id: 'msg-c2c-1',
    msg_seq: 1,
  });

  await stop(hub, result);
});

test('qqbot：出站引用段编码为引用块文本', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(c2cEvent());
  await waitFor(() => hub.stats().inbound === 1);

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'dm', id: 'USER_OPENID_1' },
    {
      segments: [
        {
          type: 'custom',
          platform: 'qqbot',
          schema: 'qqbot.quote.v1',
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
          fallbackText: '「引用 张三」原文',
        },
        { type: 'text', text: '收到' },
      ],
      text: '',
    },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/v2/users/USER_OPENID_1/messages'));
  assert.ok(send);
  assert.equal(JSON.parse(send.options.body).content, '「引用 张三」原文收到');

  await stop(hub, result);
});

test('qqbot：只有引用段时不重复引用文本', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(c2cEvent());
  await waitFor(() => hub.stats().inbound === 1);

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'dm', id: 'USER_OPENID_1' },
    {
      segments: [
        {
          type: 'custom',
          platform: 'qqbot',
          schema: 'qqbot.quote.v1',
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
          fallbackText: '「引用 张三」原文',
        },
      ],
      text: '',
    },
  );

  assert.equal(sent.ok, true);
  const send = calls.filter((call) => call.url.includes('/v2/users/USER_OPENID_1/messages')).at(-1);
  assert.equal(JSON.parse(send.options.body).content, '「引用 张三」原文');

  await stop(hub, result);
});

test('qqbot：没有被动上下文时拒绝群/单聊主动发送', async () => {
  const { hub, calls } = setup();

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_UNKNOWN' },
    { text: '主动消息' },
  );

  assert.equal(sent.ok, false);
  assert.equal(sent.retryable, false);
  assert.match(sent.error, /只能被动回复/);
  assert.equal(calls.length, 0);
});

test('qqbot：allowActive=true 时无被动上下文也可按主动消息发送', async () => {
  const { hub, calls } = setup({ account: { allowActive: true } });

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_ACTIVE' },
    { text: '主动消息' },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/v2/groups/GROUP_ACTIVE/messages'));
  assert.ok(send);
  assert.deepEqual(JSON.parse(send.options.body), { content: '主动消息', msg_type: 0 });
});

test('qqbot：被动回复过期后拒绝发送', async () => {
  let clock = 1_000_000;
  const { hub, calls } = setup({ now: () => clock });
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent());
  await waitFor(() => hub.stats().inbound === 1);

  clock += 6 * 60 * 1000;
  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_OPENID_1' },
    { text: '晚到的回复' },
  );

  assert.equal(sent.ok, false);
  assert.match(sent.error, /只能被动回复/);
  assert.equal(calls.filter((call) => call.url.includes('/v2/groups/')).length, 0);

  await stop(hub, result);
});

test('qqbot：频道出站使用数字 ID 区分 /channels 与 /dms', async () => {
  const { hub, calls } = setup();

  const channel = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: '900001' },
    { text: '频道' },
  );
  const direct = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'dm', id: '900002' },
    { text: '私信' },
  );

  assert.equal(channel.ok, true);
  assert.equal(direct.ok, true);
  assert.ok(calls.some((call) => call.url.includes('/channels/900001/messages')));
  assert.ok(calls.some((call) => call.url.includes('/dms/900002/messages')));
});

test('qqbot：生产环境默认使用 api.bot.qq.com', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    return jsonResponse({ id: 'sent-1' });
  };
  const { hub } = setup({ account: { sandbox: false }, fetchImpl });

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'dm', id: '900003' },
    { text: 'hi' },
  );

  assert.equal(sent.ok, true);
  assert.ok(calls.some((call) => call.url === 'https://api.bot.qq.com/dms/900003/messages'));
});

test('qqbot：群聊图片先上传再发 msg_type=7', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url === `${SANDBOX}/gateway`) return jsonResponse({ url: 'wss://gateway.test/ws' });
    if (url.includes('/files')) return jsonResponse({ file_info: 'fi-1', ttl: 3600 });
    return jsonResponse({ id: 'sent-media' });
  };
  const { hub } = setup({ fetchImpl });
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent());
  await waitFor(() => hub.stats().inbound === 1);

  const sent = await hub.send('qqbot', 'qqbot-main', { messageType: 'group', id: 'GROUP_OPENID_1' }, {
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
    text: '[图片]',
  });

  assert.equal(sent.ok, true);
  const upload = calls.find((call) => call.url.includes('/v2/groups/GROUP_OPENID_1/files'));
  assert.ok(upload);
  const uploadBody = JSON.parse(upload.options.body);
  assert.equal(uploadBody.file_type, 1);
  assert.equal(uploadBody.url, 'https://example.com/a.png');
  assert.equal(uploadBody.file_data, undefined);
  assert.equal(uploadBody.file_name, undefined);

  const send = calls.find((call) => call.url.includes('/v2/groups/GROUP_OPENID_1/messages'));
  const sendBody = JSON.parse(send.options.body);
  assert.equal(sendBody.msg_type, 7);
  assert.equal(sendBody.content, '[图片]');
  assert.deepEqual(sendBody.media, { file_info: 'fi-1' });
  assert.equal(sendBody.msg_id, 'msg-group-1');

  await stop(hub, result);
});

test('qqbot：群聊 uploadId 图片以 file_data(base64)+file_name 上传', async () => {
  await withMediaDir(async (dir) => {
    const uploadId = 'upl_11111111-1111-1111-1111-111111111111';
    const imageBytes = Buffer.from('fake-png-bytes-for-test');
    writeUpload(dir, uploadId, imageBytes, {
      filename: '示例图.png',
      mime: 'image/png',
      size: imageBytes.length,
    });
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url, options });
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url.includes('/files')) return jsonResponse({ file_info: 'fi-b64', ttl: 3600 });
      return jsonResponse({ id: 'sent-media' });
    };
    const { hub } = setup({ account: { allowActive: true }, fetchImpl });

    const sent = await hub.send('qqbot', 'qqbot-main', { messageType: 'group', id: 'GROUP_OPENID_1' }, {
      segments: [{
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId,
          mime: 'image/png',
          size: imageBytes.length,
          width: 10,
          height: 10,
        },
      }],
      text: '[图片]',
    });

    assert.equal(sent.ok, true);
    const upload = calls.find((call) => call.url.includes('/v2/groups/GROUP_OPENID_1/files'));
    assert.ok(upload);
    const uploadBody = JSON.parse(upload.options.body);
    assert.equal(uploadBody.file_type, 1);
    assert.equal(uploadBody.file_name, '示例图.png');
    assert.equal(uploadBody.file_data, imageBytes.toString('base64'));
    assert.equal(uploadBody.url, undefined);
    assert.equal(uploadBody.srv_send_msg, false);

    const send = calls.find((call) => call.url.includes('/v2/groups/GROUP_OPENID_1/messages'));
    assert.ok(send);
    const sendBody = JSON.parse(send.options.body);
    assert.equal(sendBody.msg_type, 7);
    assert.deepEqual(sendBody.media, { file_info: 'fi-b64' });
  });
});

test('qqbot：单聊 data 图片上传走 /v2/users，缺文件名时按 MIME 推导默认名', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url.includes('/files')) return jsonResponse({ file_info: 'fi-data', ttl: 3600 });
    return jsonResponse({ id: 'sent-data' });
  };
  const { hub } = setup({ account: { allowActive: true }, fetchImpl });
  const imageBytes = Buffer.from('data-png-bytes');

  const sent = await hub.send('qqbot', 'qqbot-main', { messageType: 'dm', id: 'USER_OPENID_DATA' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: imageBytes.toString('base64'),
        mime: 'image/png',
        size: imageBytes.length,
        width: 10,
        height: 10,
      },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, true);
  const upload = calls.find((call) => call.url.includes('/v2/users/USER_OPENID_DATA/files'));
  assert.ok(upload);
  const uploadBody = JSON.parse(upload.options.body);
  assert.equal(uploadBody.file_type, 1);
  assert.equal(uploadBody.file_name, 'image.png');
  assert.equal(uploadBody.file_data, imageBytes.toString('base64'));
  assert.equal(uploadBody.url, undefined);
});

test('qqbot：上传记录文件名为 .bin 时按图片 MIME 纠正为合法扩展名', async () => {
  await withMediaDir(async (dir) => {
    const uploadId = 'upl_77777777-7777-7777-7777-777777777777';
    const imageBytes = Buffer.from('fake-png-bytes');
    writeUpload(dir, uploadId, imageBytes, {
      filename: 'attachment-deadbeef.bin',
      mime: 'image/png',
      size: imageBytes.length,
    });
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url, options });
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url.includes('/files')) return jsonResponse({ file_info: 'fi-ext', ttl: 3600 });
      return jsonResponse({ id: 'sent-media' });
    };
    const { hub } = setup({ account: { allowActive: true }, fetchImpl });

    const sent = await hub.send('qqbot', 'qqbot-main', { messageType: 'group', id: 'GROUP_MEDIA' }, {
      segments: [{
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId,
          mime: 'image/png',
          size: imageBytes.length,
          width: 10,
          height: 10,
        },
      }],
      text: '[图片]',
    });

    assert.equal(sent.ok, true);
    const upload = calls.find((call) => call.url.includes('/v2/groups/GROUP_MEDIA/files'));
    assert.ok(upload);
    const uploadBody = JSON.parse(upload.options.body);
    assert.equal(uploadBody.file_type, 1);
    assert.equal(uploadBody.file_name, 'attachment-deadbeef.png');
    assert.equal(uploadBody.file_data, imageBytes.toString('base64'));
  });
});

test('qqbot：群聊 uploadId 视频/语音按 file_type 2/3 以 file_data 上传', async () => {
  await withMediaDir(async (dir) => {
    const videoId = 'upl_22222222-2222-2222-2222-222222222222';
    const audioId = 'upl_33333333-3333-3333-3333-333333333333';
    const videoBytes = Buffer.from('fake-mp4');
    const audioBytes = Buffer.from('fake-silk');
    // 模拟历史上传记录缺少 filename，只保留 MIME；文件名应由 file_type + MIME 推导。
    writeUpload(dir, videoId, videoBytes, { mime: 'video/mp4', size: videoBytes.length });
    writeUpload(dir, audioId, audioBytes, { mime: 'audio/silk', size: audioBytes.length });
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url, options });
      if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
      if (url.includes('/files')) return jsonResponse({ file_info: 'fi-media', ttl: 3600 });
      return jsonResponse({ id: 'sent-media' });
    };
    const { hub } = setup({ account: { allowActive: true }, fetchImpl });

    const video = await hub.send('qqbot', 'qqbot-main', { messageType: 'group', id: 'GROUP_MEDIA' }, {
      segments: [{
        type: 'video',
        media: {
          kind: 'uploadId',
          uploadId: videoId,
          mime: 'video/mp4',
          size: videoBytes.length,
          width: 10,
          height: 10,
          durationMs: 1000,
        },
      }],
      text: '[视频]',
    });
    const audio = await hub.send('qqbot', 'qqbot-main', { messageType: 'group', id: 'GROUP_MEDIA' }, {
      segments: [{
        type: 'audio',
        audioKind: 'voice',
        media: {
          kind: 'uploadId',
          uploadId: audioId,
          mime: 'audio/silk',
          size: audioBytes.length,
          durationMs: 1000,
        },
      }],
      text: '[语音]',
    });

    assert.equal(video.ok, true);
    assert.equal(audio.ok, true);
    const uploads = calls.filter((call) => call.url.includes('/v2/groups/GROUP_MEDIA/files'));
    assert.equal(uploads.length, 2);
    const videoBody = JSON.parse(uploads[0].options.body);
    assert.equal(videoBody.file_type, 2);
    assert.equal(videoBody.file_name, 'video.mp4');
    assert.equal(videoBody.file_data, videoBytes.toString('base64'));
    const audioBody = JSON.parse(uploads[1].options.body);
    assert.equal(audioBody.file_type, 3);
    assert.equal(audioBody.file_name, 'audio.silk');
    assert.equal(audioBody.file_data, audioBytes.toString('base64'));
  });
});

test('qqbot：超过 5MB 的本地图片返回清晰错误且不发起上传', async () => {
  await withMediaDir(async (dir) => {
    const uploadId = 'upl_44444444-4444-4444-4444-444444444444';
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
    writeUpload(dir, uploadId, bytes, { filename: 'big.png', mime: 'image/png', size: bytes.length });
    const { provider, calls } = setup({ account: { allowActive: true } });

    const sent = await provider.outbound.send('qqbot-main', { messageType: 'group', id: 'GROUP_OPENID_1' }, {
      segments: [{
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId,
          mime: 'image/png',
          size: bytes.length,
          width: 10,
          height: 10,
        },
      }],
      text: '[图片]',
    });

    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'MEDIA_TOO_LARGE');
    assert.equal(sent.retryable, false);
    assert.match(sent.error, /5MB/);
    assert.equal(calls.some((call) => call.url.includes('/files')), false);
  });
});

test('qqbot：uploadId 文件不存在时返回 MEDIA_UNRESOLVED 且不上传', async () => {
  await withMediaDir(async () => {
    const { provider, calls } = setup({ account: { allowActive: true } });

    const sent = await provider.outbound.send('qqbot-main', { messageType: 'group', id: 'GROUP_OPENID_1' }, {
      segments: [{
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId: 'upl_55555555-5555-5555-5555-555555555555',
          mime: 'image/png',
          size: 3,
          width: 10,
          height: 10,
        },
      }],
      text: '[图片]',
    });

    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'MEDIA_UNRESOLVED');
    assert.equal(calls.some((call) => call.url.includes('/files')), false);
  });
});

test('qqbot：频道与频道私信上传本地图片明确报平台限制、不伪造成功', async () => {
  await withMediaDir(async (dir) => {
    const uploadId = 'upl_66666666-6666-6666-6666-666666666666';
    const bytes = Buffer.from('png');
    writeUpload(dir, uploadId, bytes, { filename: 'a.png', mime: 'image/png' });
    const { hub, calls } = setup();
    const segments = [{
      type: 'image',
      media: {
        kind: 'uploadId',
        uploadId,
        mime: 'image/png',
        size: bytes.length,
        width: 10,
        height: 10,
      },
    }];

    const channel = await hub.send(
      'qqbot',
      'qqbot-main',
      { messageType: 'group', id: '900001' },
      { segments, text: '[图片]' },
    );
    const direct = await hub.send(
      'qqbot',
      'qqbot-main',
      { messageType: 'dm', id: '900002' },
      { segments, text: '[图片]' },
    );

    assert.equal(channel.ok, false);
    assert.equal(direct.ok, false);
    assert.equal(channel.code, 'PLATFORM_UNSUPPORTED');
    assert.equal(direct.code, 'PLATFORM_UNSUPPORTED');
    assert.match(channel.error, /频道仅支持公网图片 URL/);
    assert.match(direct.error, /频道仅支持公网图片 URL/);
    assert.equal(calls.length, 0);
  });
});

test('qqbot：出站端点可由 config.paths.fallback 覆盖', async () => {
  const { hub, calls } = setup({
    account: { paths: { fallback: { group: '/custom/channels/{channel_id}/send' } } },
  });

  const result = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: '900001' },
    { text: '自定义端点' },
  );

  assert.equal(result.ok, true);
  assert.ok(calls.some((call) => call.url === `${SANDBOX}/custom/channels/900001/send`));
});

test('qqbot：40054005 去重视为已发送', async () => {
  const { hub } = setup({
    sendBehavior: () => jsonResponse({ code: 40054005, message: '消息被去重' }),
  });

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'dm', id: '900010' },
    { text: '重复消息' },
  );

  assert.equal(sent.ok, true);
  assert.equal(sent.duplicate, true);
});

test('qqbot：401 不可重试，5xx 可重试', async () => {
  let attempt = 0;
  const { hub } = setup({
    sendBehavior: () => {
      attempt += 1;
      if (attempt === 1) return jsonResponse({ code: 11244, message: 'unauthorized' }, 401);
      return jsonResponse({ code: 500, message: 'boom' }, 500);
    },
  });
  const peer = { messageType: 'dm', id: '900009' };

  const unauthorized = await hub.send('qqbot', 'qqbot-main', peer, { text: 'hi' });
  const serverError = await hub.send('qqbot', 'qqbot-main', peer, { text: 'hi' });

  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.retryable, false);
  assert.equal(serverError.ok, false);
  assert.equal(serverError.retryable, true);
});

test('qqbot webhook：op=13 返回 Ed25519 校验签名', async () => {
  const { hub, provider } = setup({
    account: { transport: 'webhook', port: 0, path: '/qqbot', botSecret: 'secret-1' },
  });
  const { result, url } = await startWebhook(hub, provider);

  const eventTs = '1700000000';
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 13, d: { plain_token: 'token-1', event_ts: eventTs } }),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.plain_token, 'token-1');
  assert.equal(verifySignature('secret-1', eventTs, 'token-1', body.signature), true);

  await stop(hub, result);
});

test('qqbot webhook：校验签名后 ACK op=12 并投递事件', async () => {
  const { hub, provider, messages } = setup({
    account: { transport: 'webhook', port: 0, path: '/qqbot', botSecret: 'secret-1' },
  });
  const { result, url } = await startWebhook(hub, provider);

  const raw = JSON.stringify(c2cEvent());
  const timestamp = '1700000001';
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': signPayload('secret-1', `${timestamp}${raw}`),
      'x-signature-timestamp': timestamp,
    },
    body: raw,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { op: 12, d: 0 });
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageId, 'msg-c2c-1');

  await stop(hub, result);
});

test('qqbot webhook：错误签名返回 401 且不投递', async () => {
  const { hub, provider, messages } = setup({
    account: { transport: 'webhook', port: 0, path: '/qqbot', botSecret: 'secret-1' },
  });
  const { result, url } = await startWebhook(hub, provider);

  const raw = JSON.stringify(c2cEvent());
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': signPayload('wrong-secret', '1700000002' + raw),
      'x-signature-timestamp': '1700000002',
    },
    body: raw,
  });

  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);

  await stop(hub, result);
});

test('qqbot：视频/语音/文件附件转 AMS 媒体段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent({
    content: '',
    attachments: [
      {
        content_type: 'video/mp4',
        url: 'https://example.com/v.mp4',
        filename: 'v.mp4',
        size: 2048,
      },
      {
        content_type: 'voice',
        url: 'https://example.com/v.silk',
        filename: 'v.silk',
      },
      {
        content_type: 'application/pdf',
        url: 'https://example.com/doc.pdf',
        filename: '报告.pdf',
        size: 4096,
      },
    ],
  }));
  await waitFor(() => messages.length === 1);

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'video');
  assert.equal(segments[0].media.kind, 'url');
  assert.equal(segments[0].media.url, 'https://example.com/v.mp4');
  assert.equal(segments[0].media.mime, 'video/mp4');
  assert.equal(segments[0].media.size, 2048);

  assert.equal(segments[1].type, 'audio');
  assert.equal(segments[1].audioKind, 'voice');
  assert.equal(segments[1].media.url, 'https://example.com/v.silk');

  assert.equal(segments[2].type, 'file');
  assert.equal(segments[2].filename, '报告.pdf');
  assert.equal(segments[2].media.url, 'https://example.com/doc.pdf');

  await stop(hub, result);
});

test('qqbot：入站 URL 附件落盘为 uploadId', async () => {
  await withMediaDir(async (dir) => {
    const { hub, messages } = setup({ fetchImpl: mediaFetch() });
    const { result, socket } = await startInbound(hub);
    try {
      socket.emit(groupEvent({
        content: '',
        attachments: [{
          content_type: 'image/png',
          url: MEDIA_URL,
          filename: 'a.png',
          size: 1024,
          width: 10,
          height: 10,
        }],
      }));
      await waitFor(() => messages.length === 1);

      const media = messages[0].segments[0].media;
      assert.equal(messages[0].segments[0].type, 'image');
      assert.equal(media.kind, 'uploadId');
      assert.match(media.uploadId, /^upl_/);
      assert.equal(media.url, undefined);
      assert.equal(media.mime, 'image/png');
      assert.equal(media.filename, 'a.png');
      assert.equal(existsSync(join(dir, `${media.uploadId}.bin`)), true);
    } finally {
      await stop(hub, result);
    }
  });
});

test('qqbot：URL 附件落盘失败保留 url', async () => {
  await withMediaDir(async () => {
    const { hub, messages } = setup({ fetchImpl: mediaFetch({ cacheFail: true }) });
    const { result, socket } = await startInbound(hub);
    try {
      socket.emit(groupEvent({
        content: '',
        attachments: [{ content_type: 'image/png', url: MEDIA_URL, filename: 'a.png' }],
      }));
      await waitFor(() => messages.length === 1);

      const media = messages[0].segments[0].media;
      assert.equal(media.kind, 'url');
      assert.equal(media.url, MEDIA_URL);
    } finally {
      await stop(hub, result);
    }
  });
});

test('qqbot：频道引用段转 unsupported', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await startInbound(hub);

  socket.emit(groupEvent({ content: '<#channel-1> 你好' }));
  await waitFor(() => messages.length === 1);

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'unsupported');
  assert.equal(segments[0].nativeType, 'channel_mention');
  assert.equal(segments[0].nativeId, 'channel-1');
  assert.equal(segments[1].type, 'text');
  assert.equal(segments[1].text, ' 你好');

  await stop(hub, result);
});

test('qqbot：出站 @/全体/链接/表情转文本', async () => {
  const { hub, calls } = setup({ account: { allowActive: true } });

  const sent = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_ACTIVE' },
    {
      segments: [
        { type: 'mention', nativeId: 'member-1', name: '小明' },
        { type: 'text', text: ' 你好 ' },
        { type: 'mention_all' },
        { type: 'link', url: 'https://example.com/news', title: '新闻' },
        { type: 'sticker', kind: 'face', id: '4', alt: '[表情]' },
      ],
      text: '',
    },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/v2/groups/GROUP_ACTIVE/messages'));
  assert.ok(send);
  assert.equal(
    JSON.parse(send.options.body).content,
    '<@member-1> 你好 <qqbot-at-everyone />新闻 https://example.com/news<emoji:4>',
  );
});

test('qqbot：出站视频/音频先上传再发送', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === TOKEN_URL) return jsonResponse({ access_token: 'tok-1', expires_in: 7200 });
    if (url.includes('/files')) return jsonResponse({ file_info: 'fi-1', ttl: 3600 });
    return jsonResponse({ id: 'sent-media' });
  };
  const { hub } = setup({ account: { allowActive: true }, fetchImpl });

  const video = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_ACTIVE' },
    {
      segments: [{
        type: 'video',
        media: { kind: 'url', url: 'https://example.com/v.mp4', mime: 'video/mp4', size: 2048 },
      }],
      text: '[视频]',
    },
  );
  const audio = await hub.send(
    'qqbot',
    'qqbot-main',
    { messageType: 'group', id: 'GROUP_ACTIVE' },
    {
      segments: [{
        type: 'audio',
        audioKind: 'voice',
        media: { kind: 'url', url: 'https://example.com/a.silk', mime: 'audio/silk', size: 512 },
      }],
      text: '[语音]',
    },
  );

  assert.equal(video.ok, true);
  assert.equal(audio.ok, true);

  const uploads = calls.filter((call) => call.url.includes('/v2/groups/GROUP_ACTIVE/files'));
  assert.equal(uploads.length, 2);
  assert.equal(JSON.parse(uploads[0].options.body).file_type, 2);
  assert.equal(JSON.parse(uploads[0].options.body).url, 'https://example.com/v.mp4');
  assert.equal(JSON.parse(uploads[1].options.body).file_type, 3);
  assert.equal(JSON.parse(uploads[1].options.body).url, 'https://example.com/a.silk');

  const sends = calls.filter((call) => call.url.includes('/v2/groups/GROUP_ACTIVE/messages'));
  assert.equal(sends.length, 2);
  assert.deepEqual(JSON.parse(sends[0].options.body), {
    content: '[视频]',
    msg_type: 7,
    media: { file_info: 'fi-1' },
  });
  assert.deepEqual(JSON.parse(sends[1].options.body), {
    content: '[语音]',
    msg_type: 7,
    media: { file_info: 'fi-1' },
  });
});

test('qqbot：频道消息删除事件转 message.deleted', async () => {
  const { hub } = setup();
  const events = [];
  hub.onEvent((event) => events.push(event));
  const { result, socket } = await startInbound(hub);

  socket.emit({
    op: 0,
    t: 'PUBLIC_MESSAGE_DELETE',
    d: {
      id: 'msg-channel-del',
      channel_id: '900001',
      guild_id: '800001',
      op_user: { id: 'user-1' },
    },
  });
  await waitFor(() => events.length === 1);

  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].messageRef.nativeId, 'msg-channel-del');
  assert.equal(events[0].conversation.kind, 'group');
  assert.equal(events[0].conversation.nativeId, '900001');
  assert.equal(events[0].data.operator.nativeId, 'user-1');

  await stop(hub, result);
});
