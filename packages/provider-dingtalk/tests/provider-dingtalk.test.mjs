import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createDingtalkProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const CLIENT_ID = 'ding-client';
const CLIENT_SECRET = 'ding-secret';
const ENDPOINT = 'wss://dingtalk.test/connect';
const WEBHOOK = 'https://oapi.dingtalk.com/robot/sendBySession?session=abc';

function makeAccount(overrides = {}) {
  return {
    id: 'ding-main',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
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
    sessionWebhook: WEBHOOK,
    sessionWebhookExpiredTime: Date.now() + 3_600_000,
    ...overrides,
  };
}

function setup({ account, sendBehavior, gatewayBehavior, providerDeps } = {}) {
  FakeWebSocket.instances = [];
  const calls = [];
  let ticketSeq = 0;

  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/v1.0/gateway/connections/open')) {
      if (gatewayBehavior) {
        const custom = await gatewayBehavior(url, options, calls);
        if (custom !== undefined) return custom;
      }
      ticketSeq += 1;
      return jsonResponse({ endpoint: ENDPOINT, ticket: `ticket-${ticketSeq}` });
    }
    if (url.includes('/v1.0/oauth2/accessToken')) {
      return jsonResponse({ accessToken: 'token-1', expireIn: 7200 });
    }
    if (sendBehavior) {
      const custom = await sendBehavior(url, options, calls);
      if (custom !== undefined) return custom;
    }
    if (url.includes('/v1.0/robot/oToMessages/batchSend')) {
      return jsonResponse({ processQueryKey: 'pq-1', invalidStaffIdList: [], flowControlledStaffIdList: [] });
    }
    if (url.includes('/v1.0/robot/groupMessages/send')) {
      return jsonResponse({ processQueryKey: 'pq-2' });
    }
    return jsonResponse({ errcode: 0, errmsg: 'ok' });
  };

  const provider = createDingtalkProviders(
    { accounts: [makeAccount(account)] },
    {
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      ...providerDeps,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages, calls };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function start(hub, index = 0) {
  const result = hub.startChannel('dingtalk', 'ding-main');
  await waitFor(() => FakeWebSocket.instances.length > index);
  return { result, socket: FakeWebSocket.instances[index] };
}

async function stop(hub, result) {
  hub.stopChannel('dingtalk', 'ding-main');
  await result.promise;
}

function callbackFrame(data, messageId = 'frame-1') {
  return {
    type: 'CALLBACK',
    headers: { messageId, topic: '/v1.0/im/bot/messages/get', contentType: 'application/json' },
    data: JSON.stringify(data),
  };
}

test('dingtalk：群聊 directory 读取成员', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/v1.0/oauth2/accessToken')) {
      return jsonResponse({ accessToken: 'tok-1', expireIn: 7200 });
    }
    if (url.includes('/v1.0/im/sceneGroups/members/batchQuery')) {
      return jsonResponse({
        members: [
          { memberId: 'u1', memberName: '张三', memberType: 1 },
          { memberId: 'bot-1', memberName: '机器人', memberType: 4 },
        ],
      });
    }
    return jsonResponse({}, 404);
  };
  const provider = createDingtalkProviders(
    { accounts: [makeAccount()] },
    { fetchImpl, WebSocketImpl: FakeWebSocket },
  )[0];

  const directory = await provider.directory.list('ding-main', {
    messageType: 'group',
    id: 'cid/abc',
  });
  assert.deepEqual(directory.users, [
    { id: 'u1', name: '张三' },
    { id: 'bot-1', name: '机器人', bot: true },
  ]);
  assert.deepEqual(directory.special, ['all']);
  const call = calls.find((item) => item.url.includes('/sceneGroups/members/batchQuery'));
  assert.deepEqual(JSON.parse(call.options.body), {
    openConversationId: 'cid/abc',
    maxResults: 100,
  });
  assert.equal(call.options.headers['x-acs-dingtalk-access-token'], 'tok-1');
});

test('dingtalk：成员接口无权限时回退 @全体', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/v1.0/oauth2/accessToken')) {
      return jsonResponse({ accessToken: 'tok-1', expireIn: 7200 });
    }
    return jsonResponse({ code: 'Forbidden.AccessDenied', message: 'no permission' }, 403);
  };
  const provider = createDingtalkProviders(
    { accounts: [makeAccount()] },
    { fetchImpl, WebSocketImpl: FakeWebSocket },
  )[0];
  const directory = await provider.directory.list('ding-main', {
    messageType: 'group',
    id: 'cid/abc',
  });
  assert.deepEqual(directory.users, []);
  assert.deepEqual(directory.roles, []);
  assert.deepEqual(directory.special, ['all']);
  assert.equal(directory.error, 'DIRECTORY_UNAVAILABLE');
  assert.match(directory.message, /no permission/);
});

test('dingtalk：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createDingtalkProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'dingtalk');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('dingtalk：配置账号后注册官方渠道并自描述', () => {
  const { provider } = setup();

  assert.equal(provider.id, 'dingtalk');
  assert.equal(provider.way, 'official');
  assert.equal(provider.risk, 'none');
  assert.equal(provider.source, '钉钉开放平台（Stream）');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
});

test('dingtalk：gateway open 必须带 Accept: application/json', async () => {
  const { hub, calls } = setup();
  const { result } = await start(hub);

  const openCall = calls.find((call) => call.url.includes('/v1.0/gateway/connections/open'));
  assert.ok(openCall);
  assert.equal(openCall.options.headers.accept, 'application/json');
  assert.deepEqual(JSON.parse(openCall.options.body), {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    subscriptions: [{ type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' }],
    ua: 'allbot-node/1.0',
  });

  await stop(hub, result);
});

test('dingtalk：WebSocket 连接到 endpoint?ticket，每次重连换新 ticket', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  assert.equal(socket.url, `${ENDPOINT}?ticket=ticket-1`);

  socket.close();
  await waitFor(() => FakeWebSocket.instances.length >= 2);
  assert.equal(FakeWebSocket.instances[1].url, `${ENDPOINT}?ticket=ticket-2`);

  await stop(hub, result);
});

test('dingtalk：SYSTEM ping 原样回显 headers 与 opaque', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  socket.emit({
    type: 'SYSTEM',
    headers: { messageId: 'sys-1', topic: 'ping', contentType: 'application/json' },
    data: '{"opaque":"abc"}',
  });
  await waitFor(() => socket.sent.length === 1);

  const ack = JSON.parse(socket.sent[0]);
  assert.equal(ack.code, 200);
  assert.equal(ack.message, 'OK');
  assert.equal(ack.headers.messageId, 'sys-1');
  assert.equal(ack.headers.topic, 'ping');
  assert.equal(ack.data, '{"opaque":"abc"}');

  await stop(hub, result);
});

test('dingtalk：未知 SYSTEM 帧（CONNECTED / KEEPALIVE）不 ACK', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  socket.emit({ type: 'SYSTEM', headers: { topic: 'CONNECTED' }, data: '{}' });
  socket.emit({ type: 'SYSTEM', headers: { topic: 'KEEPALIVE' }, data: '{}' });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(socket.sent.length, 0);

  await stop(hub, result);
});

test('dingtalk：SYSTEM disconnect 先 ACK 再关闭并重连', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  socket.emit({
    type: 'SYSTEM',
    headers: { messageId: 'sys-2', topic: 'disconnect' },
    data: '{"reason":"server"}',
  });
  await waitFor(() => socket.closed && FakeWebSocket.instances.length >= 2);

  const ack = JSON.parse(socket.sent.at(-1));
  assert.equal(ack.code, 200);
  assert.equal(ack.headers.messageId, 'sys-2');
  assert.equal(ack.data, '{"reason":"server"}');

  await stop(hub, result);
});

test('dingtalk：群聊 @机器人 补 mention 段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    conversationType: '2',
    conversationId: 'cid-group',
    text: { content: ' 你好' },
    isInAtList: true,
    chatbotUserId: '$:bot-dingtalk-id',
    atUsers: [{ dingtalkId: '$:bot-dingtalk-id' }],
  })));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments[0], {
    type: 'mention',
    kind: 'user',
    nativeId: '$:bot-dingtalk-id',
    name: '机器人',
  });
  assert.equal(messages[0].segments[1].text, '你好');
  assert.match(messages[0].messageStr, /^@机器人/);

  await stop(hub, result);
});

test('dingtalk：sessionWebhook 回复支持 @ 成员', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    conversationType: '2',
    conversationId: 'cid-group',
  })));
  await waitFor(() => FakeWebSocket.instances.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-group' }, {
    segments: [
      { type: 'mention', kind: 'user', nativeId: 'staff-9', name: '张三' },
      { type: 'text', text: ' 你好' },
    ],
    text: '',
  });

  assert.equal(sent.ok, true);
  const webhookCall = calls.find((call) => call.url.includes('sendBySession'));
  assert.ok(webhookCall);
  const body = JSON.parse(webhookCall.options.body);
  assert.deepEqual(body.at, { atUserIds: ['staff-9'] });
  assert.match(body.text.content, /@staff-9/);

  await stop(hub, result);
});

test('dingtalk：无 webhook 时 @ 返回 MENTION_REQUIRES_WEBHOOK', async () => {
  const { hub } = setup();

  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [
      { type: 'mention', kind: 'user', nativeId: 'staff-9', name: '张三' },
      { type: 'text', text: ' 你好' },
    ],
    text: '',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'MENTION_REQUIRES_WEBHOOK');
  assert.equal(sent.retryable, false);
});

test('dingtalk：入站引用映射为 quote 段与 replyTo', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    text: {
      content: '收到',
      isReplyMsg: true,
      repliedMsg: {
        msgId: 'orig-1',
        senderId: '$:bot-dingtalk-id',
        content: { text: '原消息' },
      },
    },
    chatbotUserId: '$:bot-dingtalk-id',
  })));
  await waitFor(() => messages.length === 1);

  const [quote] = messages[0].segments.filter((segment) => segment.type === 'custom');
  assert.equal(quote.schema, 'dingtalk.quote.v1');
  assert.equal(quote.payload.text, '原消息');
  assert.equal(quote.payload.senderName, '机器人');
  assert.equal(messages[0].replyTo, undefined);
  assert.equal(
    messages[0].extensions['dingtalk.sender'].value.openDingTalkId,
    'sender-open-id',
  );

  await stop(hub, result);
});

test('dingtalk：出站引用退回文本引用块（机器人接口不支持原生引用）', async () => {
  const { provider, calls } = setup({ account: { robotCode: 'ding-robot' } });

  const sent = await provider.outbound.send('ding-main', { id: 'cid-group', messageType: 'group' }, {
    segments: [{ type: 'text', text: '收到' }],
    text: '收到',
    replyTo: {
      mode: 'quote',
      messageId: 'm',
      nativeMessageId: 'msg-orig',
      senderOpenDingTalkId: '$:sender-open-id',
      fallbackText: '「引用」原消息',
    },
  });

  assert.equal(sent.ok, true);
  const call = calls.find((item) => item.url.includes('/v1.0/robot/groupMessages/send'));
  const body = JSON.parse(call.options.body);
  assert.equal(body.msgKey, 'sampleText');
  assert.equal(body.msgParam, JSON.stringify({ content: '「引用」原消息收到' }));
  assert.equal(body.referenceOpenMessageId, undefined);
});

test('dingtalk：缺原生引用 ID 时退回文本引用块', async () => {
  const { provider, calls } = setup({ account: { robotCode: 'ding-robot' } });

  const sent = await provider.outbound.send('ding-main', { id: 'cid-group', messageType: 'group' }, {
    segments: [{ type: 'text', text: '收到' }],
    text: '收到',
    replyTo: {
      mode: 'quote',
      messageId: 'm',
      nativeMessageId: 'msg-orig',
      fallbackText: '「引用」原消息',
    },
  });

  assert.equal(sent.ok, true);
  const call = calls.find((item) => item.url.includes('/v1.0/robot/groupMessages/send'));
  const body = JSON.parse(call.options.body);
  assert.equal(body.msgKey, 'sampleText');
  assert.equal(body.msgParam, JSON.stringify({ content: '「引用」原消息收到' }));
});

test('dingtalk：入站消息学到 robotCode 并写回配置', async () => {
  const updates = [];
  const { provider, hub, messages } = setup({
    account: { robotCode: '' },
    providerDeps: {
      updateAccount: async (payload) => {
        updates.push(payload);
        return { ok: true };
      },
    },
  });
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({ robotCode: 'learned-robot' })));
  await waitFor(() => messages.length === 1);
  await waitFor(() => updates.length === 1);

  assert.deepEqual(updates[0], {
    channelId: 'dingtalk',
    accountId: 'ding-main',
    patch: { robotCode: 'learned-robot' },
  });
  assert.equal(provider.accounts.resolveAccount('ding-main').robotCode, 'learned-robot');

  await stop(hub, result);
});

test('dingtalk：Stream 打开后账号状态为在线', async () => {
  const { provider, hub } = setup();
  const { result } = await start(hub);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const status = await provider.accounts.status('ding-main');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /Stream 已连接/);

  await stop(hub, result);
});

test('dingtalk：CALLBACK 帧回 ACK 并转私聊草稿', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message()));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'msg-1');
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionKey, 'dingtalk:dm:conv-1');
  assert.equal(messages[0].messageStr, '你好');
  assert.equal(messages[0].sender.name, '张三');
  assert.equal(messages[0].sender.id, 'staff-1');

  const ack = JSON.parse(socket.sent.at(-1));
  assert.equal(ack.code, 200);
  assert.equal(ack.headers.messageId, 'frame-1');
  assert.equal(ack.message, 'OK');
  assert.equal(ack.data, '{"response":null}');

  await stop(hub, result);
});

test('dingtalk：EVENT 帧响应 SUCCESS', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  socket.emit({
    type: 'EVENT',
    headers: { messageId: 'evt-1', topic: 'user_add_org' },
    data: '{}',
  });
  await waitFor(() => socket.sent.length === 1);

  const ack = JSON.parse(socket.sent[0]);
  assert.equal(ack.code, 200);
  assert.deepEqual(JSON.parse(ack.data), { status: 'SUCCESS' });

  await stop(hub, result);
});

test('dingtalk：conversationType=2 按群聊处理', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({ conversationType: '2', conversationId: 'cid-group' })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, 'cid-group');

  await stop(hub, result);
});

test('dingtalk：缺 msgId 的消息交给 core 拒收', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({ msgId: undefined })));
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  await stop(hub, result);
});

test('dingtalk：picture / video / audio / file 转成 AMS 媒体段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    msgId: 'msg-pic',
    msgtype: 'picture',
    text: undefined,
    content: { downloadCode: 'dl-pic', pictureDownloadCode: 'picture-code' },
  })));
  socket.emit(callbackFrame(message({
    msgId: 'msg-video',
    msgtype: 'video',
    text: undefined,
    content: { downloadCode: 'dl-video', duration: '5', videoType: 'mp4' },
  })));
  socket.emit(callbackFrame(message({
    msgId: 'msg-audio',
    msgtype: 'audio',
    text: undefined,
    content: { downloadCode: 'dl-audio', recognition: '你好' },
  })));
  socket.emit(callbackFrame(message({
    msgId: 'msg-file',
    msgtype: 'file',
    text: undefined,
    content: { downloadCode: 'dl-file', fileName: 'report.pdf' },
  })));
  await waitFor(() => messages.length === 4);

  const [picture, video, audio, file] = messages;
  assert.equal(picture.segments[0].type, 'image');
  assert.equal(picture.segments[0].media.native.id, 'dl-pic');
  assert.equal(video.segments[0].type, 'video');
  assert.equal(video.segments[0].durationMs, 5000);
  assert.equal(audio.segments[0].type, 'audio');
  assert.equal(audio.segments[0].audioKind, 'voice');
  assert.equal(file.segments[0].type, 'file');
  assert.equal(file.segments[0].media.filename, 'report.pdf');

  await stop(hub, result);
});

test('dingtalk：richText 按顺序拆成文本与图片段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    msgId: 'msg-rich',
    msgtype: 'richText',
    text: undefined,
    content: {
      richText: [
        { text: '看图：' },
        { type: 'picture', downloadCode: 'dl-rich', pictureDownloadCode: 'pic-rich' },
        { text: '完' },
      ],
    },
  })));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments.map((segment) => segment.type), ['text', 'image', 'text']);
  assert.equal(messages[0].segments[1].media.native.id, 'dl-rich');
  assert.equal(messages[0].messageStr, '看图：[图片]完');

  await stop(hub, result);
});

test('dingtalk：未知 msgtype 转 unsupported 段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    msgId: 'msg-unknown',
    msgtype: 'unknownMsgType',
    text: undefined,
    content: { unknownMsgType: 'markdown' },
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'markdown');

  await stop(hub, result);
});

test('dingtalk：出站文本 POST 到消息体里的 sessionWebhook', async () => {
  const { hub, calls } = setup();
  const peer = { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK };

  const result = await hub.send('dingtalk', 'ding-main', peer, { text: '回复内容' });

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('sendBySession'));
  assert.ok(sendCall);
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    msgtype: 'text',
    text: { content: '回复内容' },
  });
});

test('dingtalk：出站引用段编码为引用块文本', async () => {
  const { hub, calls } = setup();
  const peer = { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK };

  const result = await hub.send('dingtalk', 'ding-main', peer, {
    segments: [
      {
        type: 'custom',
        platform: 'dingtalk',
        schema: 'dingtalk.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('sendBySession'));
  assert.ok(sendCall);
  assert.equal(JSON.parse(sendCall.options.body).text.content, '「引用 张三」原文收到');
});

test('dingtalk：出站图片走 sessionWebhook 的 image 消息', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message()));
  await waitFor(() => calls.some((call) => call.url.includes('/v1.0/gateway/connections/open')));

  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'dm', id: 'conv-1' }, {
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
  const call = calls.filter((item) => item.url.includes('sendBySession')).at(-1);
  const body = JSON.parse(call.options.body);
  assert.equal(body.msgtype, 'image');
  assert.equal(body.image.photoURL, 'https://example.com/a.png');

  await stop(hub, result);
});

test('dingtalk：本地附件图片明确拒绝，不静默降级', async () => {
  const { hub } = setup();
  const peer = { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK };

  const result = await hub.send('dingtalk', 'ding-main', peer, {
    segments: [{ type: 'image', media: { kind: 'uploadId', uploadId: 'up-1', mime: 'image/png' } }],
    text: '[图片]',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
  assert.equal(result.retryable, false);
});

test('dingtalk：sessionWebhook 过期后走 OpenAPI 单聊 batchSend', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({ sessionWebhookExpiredTime: Date.now() - 1000 })));
  await waitFor(() => FakeWebSocket.instances.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'dm', id: 'conv-1' }, { text: '迟到回复' });

  assert.equal(sent.ok, true);
  assert.equal(calls.some((call) => call.url.includes('sendBySession')), false);

  const tokenCall = calls.find((call) => call.url.includes('/v1.0/oauth2/accessToken'));
  assert.ok(tokenCall);
  assert.deepEqual(JSON.parse(tokenCall.options.body), {
    appKey: CLIENT_ID,
    appSecret: CLIENT_SECRET,
  });

  const sendCall = calls.find((call) => call.url.includes('/v1.0/robot/oToMessages/batchSend'));
  assert.ok(sendCall);
  assert.equal(sendCall.options.headers['x-acs-dingtalk-access-token'], 'token-1');
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    robotCode: 'ding-robot',
    userIds: ['staff-1'],
    msgKey: 'sampleText',
    msgParam: JSON.stringify({ content: '迟到回复' }),
  });

  await stop(hub, result);
});

test('dingtalk：群聊主动发送走 groupMessages/send', async () => {
  const { hub, calls } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    conversationType: '2',
    conversationId: 'cid-group',
    sessionWebhookExpiredTime: Date.now() - 1000,
  })));
  await waitFor(() => FakeWebSocket.instances.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-group' }, { text: '群回复' });

  assert.equal(sent.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/v1.0/robot/groupMessages/send'));
  assert.ok(sendCall);
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    robotCode: 'ding-robot',
    openConversationId: 'cid-group',
    msgKey: 'sampleText',
    msgParam: JSON.stringify({ content: '群回复' }),
  });

  await stop(hub, result);
});

test('dingtalk：webhook 报 session 不存在时自动改走 OpenAPI', async () => {
  const { hub, calls } = setup({
    sendBehavior: (url) => (url.includes('sendBySession')
      ? jsonResponse({ errcode: 300001, errmsg: 'session 不存在' })
      : undefined),
  });
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({ sessionWebhookExpiredTime: Date.now() + 3_600_000 })));
  await waitFor(() => FakeWebSocket.instances.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'dm', id: 'conv-1' }, { text: '兜底' });

  assert.equal(sent.ok, true);
  assert.ok(calls.some((call) => call.url.includes('sendBySession')));
  assert.ok(calls.some((call) => call.url.includes('/v1.0/robot/oToMessages/batchSend')));

  await stop(hub, result);
});

test('dingtalk：缺 robotCode / senderStaffId 时给出不可重试错误', async () => {
  const { hub } = setup({ account: { robotCode: '' } });
  const peer = { messageType: 'dm', id: 'conv-1' };

  const noRobot = await hub.send('dingtalk', 'ding-main', peer, { text: 'hi' });
  assert.equal(noRobot.ok, false);
  assert.equal(noRobot.code, 'MISSING_ROBOT_CODE');
  assert.equal(noRobot.retryable, false);

  const { hub: hub2, calls } = setup({ account: { robotCode: 'robot-config' } });
  void calls;
  const { result, socket } = await start(hub2);
  socket.emit(callbackFrame(message({ senderStaffId: undefined, sessionWebhookExpiredTime: Date.now() - 1000 })));
  await waitFor(() => FakeWebSocket.instances.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const noStaff = await hub2.send('dingtalk', 'ding-main', peer, { text: 'hi' });
  assert.equal(noStaff.ok, false);
  assert.equal(noStaff.code, 'MISSING_STAFF_ID');

  await stop(hub2, result);
});

test('dingtalk：accessToken 缓存，多次主动发送只取一次', async () => {
  const { hub, calls } = setup({ account: { robotCode: 'robot-config' } });

  const first = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, { text: 'a' });
  const second = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, { text: 'b' });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(calls.filter((call) => call.url.includes('/v1.0/oauth2/accessToken')).length, 1);
});

test('dingtalk：429 与 flowControlled 可重试，4xx 不可重试', async () => {
  const rateLimited = setup({
    sendBehavior: (url) => (url.includes('sendBySession')
      ? jsonResponse({ errcode: 130101, errmsg: 'send too fast' })
      : undefined),
  });
  const first = await rateLimited.hub.send(
    'dingtalk',
    'ding-main',
    { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK },
    { text: 'hi' },
  );
  assert.equal(first.ok, false);
  assert.equal(first.retryable, true);

  const flow = setup({
    sendBehavior: (url) => (url.includes('/v1.0/robot/oToMessages/batchSend')
      ? jsonResponse({ flowControlledStaffIdList: ['staff-1'], invalidStaffIdList: [] })
      : undefined),
  });
  const flowStarted = await start(flow.hub);
  flowStarted.socket.emit(callbackFrame(message({ sessionWebhookExpiredTime: Date.now() - 1000 })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await flow.hub.send(
    'dingtalk',
    'ding-main',
    { messageType: 'dm', id: 'conv-1' },
    { text: 'hi' },
  );
  assert.equal(second.ok, false);
  assert.equal(second.retryable, true);
  await stop(flow.hub, flowStarted.result);

  const invalid = setup({
    sendBehavior: (url) => (url.includes('/v1.0/robot/oToMessages/batchSend')
      ? jsonResponse({ invalidStaffIdList: ['staff-x'], flowControlledStaffIdList: [] })
      : undefined),
  });
  const invalidStarted = await start(invalid.hub);
  invalidStarted.socket.emit(callbackFrame(message({ sessionWebhookExpiredTime: Date.now() - 1000 })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const third = await invalid.hub.send(
    'dingtalk',
    'ding-main',
    { messageType: 'dm', id: 'conv-1' },
    { text: 'hi' },
  );
  assert.equal(third.ok, false);
  assert.equal(third.retryable, false);
  await stop(invalid.hub, invalidStarted.result);
});

test('dingtalk：不支持的出站段明确拒绝', async () => {
  const { hub } = setup();
  const result = await hub.send(
    'dingtalk',
    'ding-main',
    { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK },
    { segments: [{ type: 'sticker', kind: 'face', id: '1', alt: '[表情]' }], text: '[表情]' },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  assert.equal(result.retryable, false);
});

test('dingtalk：凭据错误（4xx）停止重连，网络错误继续重连', async () => {
  const fatal = setup({
    gatewayBehavior: () => jsonResponse({ code: 'invalidClientIdOrSecret' }, 400),
  });
  const fatalStart = fatal.hub.startChannel('dingtalk', 'ding-main');
  await waitFor(() => fatal.calls.filter((call) => call.url.includes('/v1.0/gateway/connections/open')).length === 1);
  await fatalStart.promise;
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(
    fatal.calls.filter((call) => call.url.includes('/v1.0/gateway/connections/open')).length,
    1,
  );
  assert.equal(FakeWebSocket.instances.length, 0);

  let attempts = 0;
  const transient = setup({
    gatewayBehavior: () => {
      attempts += 1;
      return attempts < 3 ? jsonResponse({ message: 'busy' }, 503) : undefined;
    },
  });
  const transientStart = transient.hub.startChannel('dingtalk', 'ding-main');
  await waitFor(() => FakeWebSocket.instances.length === 1);
  assert.equal(
    transient.calls.filter((call) => call.url.includes('/v1.0/gateway/connections/open')).length,
    3,
  );
  await stop(transient.hub, transientStart);
});

test('dingtalk：停止后 WebSocket 关闭且不再重连', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  await stop(hub, result);
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(socket.closed, true);
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('dingtalk：未知段类型返回 UNSUPPORTED_SEGMENT', async () => {
  const { hub } = setup();
  const result = await hub.send(
    'dingtalk',
    'ding-main',
    { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK },
    { segments: [{ type: 'location', latitude: 31.2, longitude: 121.5 }], text: '[位置]' },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  assert.equal(result.retryable, false);
});

test('dingtalk：出站 link 走 sessionWebhook 的 link 消息', async () => {
  const { hub, calls } = setup();
  const peer = { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK };

  const result = await hub.send('dingtalk', 'ding-main', peer, {
    segments: [{
      type: 'link',
      url: 'https://example.com/doc',
      title: '文档',
      description: '接口说明',
      thumbnail: { kind: 'url', url: 'https://example.com/thumb.png' },
    }],
    text: '[链接]',
  });

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('sendBySession'));
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    msgtype: 'link',
    link: {
      title: '文档',
      text: '接口说明',
      messageUrl: 'https://example.com/doc',
      picUrl: 'https://example.com/thumb.png',
    },
  });
});

test('dingtalk：出站 card 走 sessionWebhook 的 actionCard', async () => {
  const { hub, calls } = setup();
  const peer = { messageType: 'dm', id: 'conv-1', sessionWebhook: WEBHOOK };

  const result = await hub.send('dingtalk', 'ding-main', peer, {
    segments: [{
      type: 'card',
      title: '通知',
      fallbackText: '请查看订单',
      actions: [{ id: 'view', label: '查看订单', url: 'https://example.com/order' }],
    }],
    text: '[卡片]',
  });

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('sendBySession'));
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    msgtype: 'actionCard',
    actionCard: {
      title: '通知',
      text: '请查看订单',
      singleTitle: '查看订单',
      singleURL: 'https://example.com/order',
    },
  });
});

test('dingtalk：无 sessionWebhook 时 card 走 OpenAPI sampleActionCard', async () => {
  const { hub, calls } = setup({ account: { robotCode: 'robot-config' } });

  const result = await hub.send(
    'dingtalk',
    'ding-main',
    { messageType: 'group', id: 'cid-1' },
    {
      segments: [{
        type: 'card',
        title: '通知',
        fallbackText: '请查看订单',
        actions: [{ id: 'view', label: '查看订单', url: 'https://example.com/order' }],
      }],
      text: '[卡片]',
    },
  );

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/v1.0/robot/groupMessages/send'));
  const body = JSON.parse(sendCall.options.body);
  assert.equal(body.msgKey, 'sampleActionCard');
  assert.deepEqual(JSON.parse(body.msgParam), {
    title: '通知',
    text: '请查看订单',
    singleTitle: '查看订单',
    singleURL: 'https://example.com/order',
  });
});
