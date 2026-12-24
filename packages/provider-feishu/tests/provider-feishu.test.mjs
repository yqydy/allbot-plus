import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createFeishuProviders } from '../index.js';
import { createFeishuClient } from '../src/client.js';
import { FeishuMediaError } from '../src/media-errors.js';
import { encryptMessage, signature } from './fake-feishu.mjs';
import { FakeWebSocket } from './fake-feishu-ws.mjs';

const APP_ID = 'cli_test';
const APP_SECRET = 'app-secret';
const ENCRYPT_KEY = 'test-encrypt-key';
const VERIFICATION_TOKEN = 'verify-token';
const PATH = '/feishu';

function makeAccount(overrides = {}) {
  return {
    id: 'feishu-main',
    appId: APP_ID,
    appSecret: APP_SECRET,
    encryptKey: ENCRYPT_KEY,
    verificationToken: VERIFICATION_TOKEN,
    port: 0,
    path: PATH,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function makeEvent({
  messageId = 'om_1',
  chatId = 'oc_1',
  chatType = 'p2p',
  content = { text: '你好' },
  senderType = 'user',
  token = VERIFICATION_TOKEN,
  messageType = 'text',
  mentions,
  parentId,
  rootId,
} = {}) {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt_1',
      event_type: 'im.message.receive_v1',
      create_time: '1762900000000',
      token,
      app_id: APP_ID,
      tenant_key: 'tenant',
    },
    event: {
      sender: {
        sender_id: { open_id: 'ou_user' },
        sender_type: senderType,
        tenant_key: 'tenant',
      },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: messageType,
        content: JSON.stringify(content),
        ...(mentions ? { mentions } : {}),
        ...(parentId ? { parent_id: parentId } : {}),
        ...(rootId ? { root_id: rootId } : {}),
        create_time: '1762900000000',
      },
    },
  };
}

function encryptedBody(payload) {
  return { encrypt: encryptMessage({ encryptKey: ENCRYPT_KEY, payload }) };
}

function setup({ account, fetchImpl, deps } = {}) {
  const calls = [];
  const defaultFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/contact/v3/users/')) {
      return jsonResponse({ code: 0, data: { user: { name: '王五' } } });
    }
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'om_sent' } });
    }
    if (url.includes('/im/v1/files')) {
      return jsonResponse({ code: 0, data: { file_key: 'file_1' } });
    }
    return jsonResponse({ code: 0 });
  };

  const provider = createFeishuProviders(
    { accounts: [makeAccount(account)] },
    { fetchImpl: fetchImpl ?? defaultFetch, ...deps },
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

async function start(hub, provider) {
  const result = hub.startChannel('feishu', 'feishu-main');
  await waitFor(() => provider.inbound.address('feishu-main')?.port);
  return { result, port: provider.inbound.address('feishu-main').port };
}

async function postJson(
  port,
  body,
  { timestamp = '1762900000', nonce = 'nonce-1', signatureOverride, inQuery = false } = {},
) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const msgSignature = signatureOverride ?? signature(ENCRYPT_KEY, timestamp, nonce, raw);
  const query = inQuery ? `?timestamp=${timestamp}&nonce=${nonce}` : '';

  return fetch(`http://127.0.0.1:${port}${PATH}${query}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lark-signature': msgSignature,
      ...(inQuery
        ? {}
        : {
          'x-lark-request-timestamp': timestamp,
          'x-lark-request-nonce': nonce,
        }),
    },
    body: raw,
  });
}

test('feishu：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createFeishuProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'feishu');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('feishu：配置账号后注册官方渠道并自描述', () => {
  const { provider } = setup();

  assert.equal(provider.id, 'feishu');
  assert.equal(provider.way, 'official');
  assert.equal(provider.risk, 'none');
  assert.equal(provider.source, '飞书开放平台');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
});

test('feishu：加密的 url_verification 返回 challenge', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postJson(port, encryptedBody({
    type: 'url_verification',
    challenge: 'challenge-123',
    token: VERIFICATION_TOKEN,
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { challenge: 'challenge-123' });

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：配置 encryptKey 后错误签名返回 401', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postJson(port, encryptedBody(makeEvent()), {
    signatureOverride: 'bad-signature',
  });

  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：加密事件解密后转统一草稿', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postJson(port, encryptedBody(makeEvent()));
  assert.equal(response.status, 200);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'om_1');
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionKey, 'feishu:dm:oc_1');
  assert.equal(messages[0].messageStr, '你好');
  assert.equal(messages[0].sender.id, 'ou_user');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：post 富文本转成 AMS 段', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageType: 'post',
    content: {
      zh_cn: {
        title: '',
        content: [
          [
            { tag: 'at', user_id: 'ou_a', user_name: '王五' },
            { tag: 'text', text: ' 看图' },
          ],
          [{ tag: 'img', image_key: 'img_1' }],
        ],
      },
    },
  })));
  await waitFor(() => messages.length === 1);

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'mention');
  assert.equal(segments[0].nativeId, 'ou_a');
  assert.equal(segments[1].type, 'text');
  assert.equal(segments[3].type, 'image');
  assert.equal(segments[3].media.native.id, 'img_1');
  assert.ok(messages[0].media.some((media) => media.native?.id === 'img_1'));

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：只收 sender_type=user，过滤机器人消息', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({ senderType: 'app' })));
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(messages.length, 0);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：verificationToken 不匹配返回 401', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postJson(port, encryptedBody(makeEvent({ token: 'wrong-token' })));

  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：缺 message_id 的消息交给 core 拒收', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({ messageId: null })));
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：出站私聊使用 open_id 与 tenant_access_token', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'feishu',
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    { text: '回复内容' },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'om_sent');

  const tokenCall = calls.find((call) => call.url.includes('/tenant_access_token/internal'));
  assert.ok(tokenCall);
  assert.deepEqual(JSON.parse(tokenCall.options.body), {
    app_id: APP_ID,
    app_secret: APP_SECRET,
  });

  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'));
  assert.ok(sendCall.url.includes('receive_id_type=open_id'));
  assert.equal(sendCall.options.headers.authorization, 'Bearer tenant-token');
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    receive_id: 'ou_peer',
    msg_type: 'text',
    content: JSON.stringify({ text: '回复内容' }),
  });
});

test('feishu：出站引用段编码为文本引用块', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'feishu',
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    {
      segments: [
        {
          type: 'custom',
          platform: 'feishu',
          schema: 'feishu.quote.v1',
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
          fallbackText: '「引用 张三」原文',
        },
      ],
      text: '',
    },
  );

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'));
  assert.equal(JSON.parse(sendCall.options.body).msg_type, 'text');
  assert.equal(JSON.parse(JSON.parse(sendCall.options.body).content).text, '「引用 张三」原文');
});

test('feishu：出站表情用收到的 file_key 发送 sticker', async () => {
  const { hub, calls } = setup();

  const result = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{
      type: 'sticker',
      kind: 'sticker',
      id: 'stk_in',
      media: {
        kind: 'native',
        native: { platform: 'feishu', connectionId: 'feishu|feishu-main', id: 'stk_in' },
      },
    }],
    text: '[表情]',
  });

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'));
  const body = JSON.parse(sendCall.options.body);
  assert.equal(body.msg_type, 'sticker');
  assert.deepEqual(JSON.parse(body.content), { file_key: 'stk_in' });
});

test('feishu：没有 file_key 的表情出站明确拒绝', async () => {
  const { hub } = setup();

  const result = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{ type: 'sticker', kind: 'face', id: '1', alt: '[表情]' }],
    text: '[表情]',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
});

test('feishu：出站图片先上传 image_key', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/a.png')) {
      return {
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from('x'),
      };
    }
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/im/v1/images')) return jsonResponse({ code: 0, data: { image_key: 'img_1' } });
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'om_media' } });
    }
    return jsonResponse({ code: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_u' }, {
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
  const upload = calls.find((call) => call.url.includes('/im/v1/images'));
  assert.ok(upload);
  assert.ok(upload.options.body instanceof FormData);

  const send = calls.find((call) => call.url.includes('/im/v1/messages'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msg_type, 'image');
  assert.deepEqual(JSON.parse(body.content), { image_key: 'img_1' });
});

test('feishu：私聊会话键是 chat_id 时用 chat_id 发送', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'feishu',
    'feishu-main',
    { messageType: 'dm', id: 'oc_chat' },
    { text: '私聊回复' },
  );

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'));
  assert.ok(sendCall.url.includes('receive_id_type=chat_id'));
  assert.equal(JSON.parse(sendCall.options.body).receive_id, 'oc_chat');
});

test('feishu：出站群聊使用 chat_id', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'feishu',
    'feishu-main',
    { messageType: 'group', id: 'oc_peer' },
    { text: '群回复' },
  );

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'));
  assert.ok(sendCall.url.includes('receive_id_type=chat_id'));
  assert.equal(JSON.parse(sendCall.options.body).receive_id, 'oc_peer');
});

test('feishu：429 可重试，400 不可重试', async () => {
  let sendAttempt = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    sendAttempt += 1;
    if (sendAttempt === 1) return jsonResponse({ code: 99991400, msg: 'rate limit' }, 429);
    return jsonResponse({ code: 230001, msg: 'invalid receive_id' }, 400);
  };
  const { hub } = setup({ fetchImpl });
  const peer = { messageType: 'dm', id: 'ou_peer' };

  const rateLimited = await hub.send('feishu', 'feishu-main', peer, { text: 'hi' });
  const badRequest = await hub.send('feishu', 'feishu-main', peer, { text: 'hi' });

  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.retryable, true);
  assert.equal(badRequest.ok, false);
  assert.equal(badRequest.retryable, false);
});

test('feishu：停止后端口释放', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;

  await assert.rejects(fetch(`http://127.0.0.1:${port}${PATH}`));
});

test('feishu：兼容 query 传 timestamp / nonce', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postJson(port, encryptedBody(makeEvent()), { inQuery: true });
  assert.equal(response.status, 200);
  await waitFor(() => messages.length === 1);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：文本消息把 mentions 占位符转成 AMS mention 段', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    content: { text: '@_user_1 你好' },
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_a' }, name: '王五' }],
  })));
  await waitFor(() => messages.length === 1);

  const [mention, text] = messages[0].segments;
  assert.equal(mention.type, 'mention');
  assert.equal(mention.nativeId, 'ou_a');
  assert.equal(mention.name, '王五');
  assert.equal(text.type, 'text');
  assert.equal(text.text, ' 你好');
  assert.equal(messages[0].messageStr, '@王五 你好');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：文本+@机器人+引用同一事件不被过滤，生成 mention/text 段与 quote replyTo', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageId: 'om_mention_quote',
    content: { text: '@_user_1 请看这条引用' },
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '机器人' }],
    parentId: 'om_parent',
    rootId: 'om_parent',
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageId, 'om_mention_quote');
  const [mention, text] = messages[0].segments;
  assert.equal(mention.type, 'mention');
  assert.equal(mention.nativeId, 'ou_bot');
  assert.equal(mention.name, '机器人');
  assert.equal(text.type, 'text');
  assert.equal(text.text, ' 请看这条引用');
  assert.equal(messages[0].messageStr, '@机器人 请看这条引用');
  assert.deepEqual(messages[0].replyTo, {
    messageId: 'om_parent',
    nativeMessageId: 'om_parent',
    mode: 'quote',
  });

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：root_id 与 parent_id 不同时 replyTo 保持 thread 模式', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageId: 'om_thread_reply',
    content: { text: '线程内回复' },
    parentId: 'om_parent_2',
    rootId: 'om_root_2',
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'text');
  assert.equal(messages[0].replyTo.messageId, 'om_parent_2');
  assert.equal(messages[0].replyTo.nativeMessageId, 'om_parent_2');
  assert.equal(messages[0].replyTo.mode, 'thread');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：回复使用 AMS replyTo.messageId 调 reply 端点', async () => {
  const { hub, calls } = setup();

  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{ type: 'text', text: '回复' }],
    text: '回复',
    replyTo: { messageId: 'internal-4c1f', nativeMessageId: 'om_parent', mode: 'quote' },
  });

  assert.equal(sent.ok, true);
  const replyCall = calls.find((call) => call.url.includes('/im/v1/messages/om_parent/reply'));
  assert.ok(replyCall);
  assert.deepEqual(JSON.parse(replyCall.options.body), {
    msg_type: 'text',
    content: JSON.stringify({ text: '回复' }),
  });
});

test('feishu：单条消息把 outbox 幂等键作为 uuid 透传', async () => {
  const { provider, calls } = setup();

  const sent = await provider.outbound.send(
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    {
      segments: [{ type: 'text', text: 'hi' }],
      text: 'hi',
      idempotencyKey: 'cmd-123',
    },
  );

  assert.equal(sent.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/im/v1/messages'));
  assert.equal(JSON.parse(sendCall.options.body).uuid, 'cmd-123');
});

test('feishu：超出 150 KB 的文本直接拒绝', async () => {
  const { hub } = setup();
  const text = 'x'.repeat(150 * 1024 + 1);

  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{ type: 'text', text }],
    text,
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'INVALID_REQUEST');
  assert.equal(sent.retryable, false);
});

test('feishu：非 OPUS 语音在本地拒绝，不上传', async () => {
  const { hub, calls } = setup();

  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{
      type: 'audio',
      media: { kind: 'data', data: 'eA==', mime: 'audio/mpeg' },
    }],
    text: '[语音]',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(calls.length, 0);
});

function wsSetup({ config = {}, now } = {}) {
  FakeWebSocket.reset();
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/callback/ws/endpoint')) {
      return jsonResponse({
        code: 0,
        data: {
          URL: 'ws://feishu.test/ws?device_id=device-1&service_id=42',
          ClientConfig: {
            ReconnectCount: -1,
            ReconnectInterval: 1,
            ReconnectNonce: 0,
            PingInterval: 120,
            ...config,
          },
        },
      });
    }
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/contact/v3/users/')) {
      return jsonResponse({ code: 0, data: { user: { name: '王五' } } });
    }
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'om_sent' } });
    }
    return jsonResponse({ code: 0 });
  };
  const { hub, provider, messages } = setup({
    account: { mode: 'ws', port: undefined },
    fetchImpl,
    deps: {
      apiBase: 'http://feishu.test/open-apis',
      WebSocketImpl: FakeWebSocket,
      ...(now ? { now } : {}),
    },
  });
  return { hub, provider, messages, calls };
}

async function startWs(hub) {
  const result = hub.startChannel('feishu', 'feishu-main');
  await waitFor(() => FakeWebSocket.instances.length === 1);
  return { result, socket: FakeWebSocket.instances[0] };
}

function eventFrame(event, { messageId = 'frame-1', sum = 1, seq = 0, type = 'event' } = {}) {
  return {
    seqID: 1,
    logID: 2,
    service: 42,
    method: 1,
    headers: [
      { key: 'type', value: type },
      { key: 'message_id', value: messageId },
      { key: 'sum', value: String(sum) },
      { key: 'seq', value: String(seq) },
      { key: 'trace_id', value: 'trace-1' },
    ],
    payload: new TextEncoder().encode(JSON.stringify(event)),
  };
}

function ackBody(frame) {
  return JSON.parse(new TextDecoder().decode(frame.payload));
}

test('feishu：入站解析发送者昵称并缓存', async () => {
  const { hub, provider, messages, calls } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({ messageId: 'om_name_1' })));
  await postJson(port, encryptedBody(makeEvent({ messageId: 'om_name_2' })));
  await waitFor(() => messages.length === 2);

  assert.equal(messages[0].sender.name, '王五');
  assert.equal(messages[1].sender.name, '王五');
  assert.equal(
    calls.filter((call) => call.url.includes('/contact/v3/users/')).length,
    1,
  );

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：昵称解析失败不阻塞消息，回退发送者 id', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/contact/v3/users/')) {
      return jsonResponse({ code: 99991672, msg: 'no permission' }, 403);
    }
    return jsonResponse({ code: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({ messageId: 'om_name_fail' })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].sender.id, 'ou_user');
  assert.equal(messages[0].sender.name, undefined);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：入站图片/文件/音频/视频/表情映射 AMS 段与 media', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const cases = [
    { messageType: 'image', content: { image_key: 'img_in' }, type: 'image', nativeId: 'img_in' },
    { messageType: 'file', content: { file_key: 'file_in', file_name: 'a.txt' }, type: 'file', nativeId: 'file_in' },
    { messageType: 'audio', content: { file_key: 'aud_in' }, type: 'audio', nativeId: 'aud_in' },
    { messageType: 'media', content: { file_key: 'vid_in' }, type: 'video', nativeId: 'vid_in' },
    { messageType: 'sticker', content: { file_key: 'stk_in' }, type: 'sticker', nativeId: 'stk_in' },
  ];

  for (const [index, item] of cases.entries()) {
    await postJson(port, encryptedBody(makeEvent({
      messageId: `om_media_${index}`,
      messageType: item.messageType,
      content: item.content,
    })));
  }
  await waitFor(() => messages.length === cases.length);

  for (const [index, item] of cases.entries()) {
    const message = messages.find((entry) => entry.messageId === `om_media_${index}`);
    assert.ok(message);
    assert.equal(message.segments[0].type, item.type);
    assert.equal(message.segments[0].media.native.id, item.nativeId);
    assert.ok(message.media.some((media) => media.native?.id === item.nativeId));
  }
  assert.equal(messages.find((entry) => entry.messageId === 'om_media_1').segments[0].filename, 'a.txt');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：图片入站 image_key 保持 native media，带引用时同样保留', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageId: 'om_img_quote',
    messageType: 'image',
    content: { image_key: 'img_in_quote' },
    parentId: 'om_parent_img',
    rootId: 'om_parent_img',
  })));
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'image');
  assert.equal(segment.media.kind, 'native');
  assert.equal(segment.media.native.platform, 'feishu');
  assert.equal(segment.media.native.id, 'img_in_quote');
  assert.ok(messages[0].media.some((media) => media.native?.id === 'img_in_quote'));
  assert.equal(messages[0].replyTo.mode, 'quote');
  assert.equal(messages[0].replyTo.nativeMessageId, 'om_parent_img');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：出站图片支持 data 来源', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/im/v1/images')) {
      return jsonResponse({ code: 0, data: { image_key: 'img_data' } });
    }
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'om_data' } });
    }
    return jsonResponse({ code: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: Buffer.from('x').toString('base64'),
        mime: 'image/png',
        size: 1,
        width: 1,
        height: 1,
      },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, true);
  assert.ok(calls.some((url) => url.includes('/im/v1/images')));
  const send = calls.find((url) => url.includes('/im/v1/messages'));
  assert.ok(send);
});

test('feishu：出站文件支持 uploadId 来源', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-media-'));
  const uploadId = 'upl_12345678-1234-4123-8123-123456789abc';
  writeFileSync(join(dir, `${uploadId}.bin`), Buffer.from('x'));
  writeFileSync(join(dir, `${uploadId}.json`), JSON.stringify({ mime: 'application/pdf', filename: 'a.pdf' }));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;

  try {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url, options });
      if (url.includes('/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
      }
      if (url.includes('/im/v1/files')) {
        return jsonResponse({ code: 0, data: { file_key: 'file_uploaded' } });
      }
      if (url.includes('/im/v1/messages')) {
        return jsonResponse({ code: 0, data: { message_id: 'om_file' } });
      }
      return jsonResponse({ code: 0 });
    };
    const { hub } = setup({ fetchImpl });

    const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
      segments: [{
        type: 'file',
        media: { kind: 'uploadId', uploadId, mime: 'application/pdf', size: 1 },
        filename: 'a.pdf',
      }],
      text: '[文件]',
    });

    assert.equal(sent.ok, true);
    const upload = calls.find((call) => call.url.includes('/im/v1/files'));
    assert.ok(upload);
    assert.equal(upload.options.body.get('file_type'), 'pdf');
    const send = calls.find((call) => call.url.includes('/im/v1/messages'));
    assert.equal(JSON.parse(send.options.body).msg_type, 'file');
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('feishu：出站视频/音频走文件上传', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/im/v1/files')) {
      return jsonResponse({ code: 0, data: { file_key: 'media_uploaded' } });
    }
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'om_media_sent' } });
    }
    return jsonResponse({ code: 0 });
  };
  const { hub } = setup({ fetchImpl });
  const media = (mime) => ({
    kind: 'data',
    data: Buffer.from('x').toString('base64'),
    mime,
    size: 1,
  });

  const video = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{ type: 'video', media: media('video/mp4') }],
    text: '[视频]',
  });
  const audio = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{ type: 'audio', media: media('audio/ogg'), audioKind: 'voice' }],
    text: '[语音]',
  });

  assert.equal(video.ok, true);
  assert.equal(audio.ok, true);
  const uploads = calls.filter((call) => call.url.includes('/im/v1/files'));
  assert.equal(uploads.length, 2);
  assert.equal(uploads[0].options.body.get('file_type'), 'mp4');
  assert.equal(uploads[1].options.body.get('file_type'), 'opus');
  const sends = calls
    .filter((call) => call.url.includes('/im/v1/messages'))
    .map((call) => JSON.parse(call.options.body).msg_type);
  assert.deepEqual(sends, ['media', 'audio']);
});

test('feishu：媒体上传失败返回 MEDIA_UNRESOLVED，不发送假消息', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/im/v1/images')) {
      return jsonResponse({ code: 230001, msg: 'upload failed' });
    }
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'should_not_send' } });
    }
    return jsonResponse({ code: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: Buffer.from('x').toString('base64'),
        mime: 'image/png',
        size: 1,
        width: 1,
        height: 1,
      },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'MEDIA_UNRESOLVED');
  assert.equal(calls.some((url) => url.includes('/im/v1/messages')), false);
});

function imageSendPayload() {
  return {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: Buffer.from('x').toString('base64'),
        mime: 'image/png',
        size: 1,
        width: 1,
        height: 1,
      },
    }],
    text: '[图片]',
  };
}

test('feishu 媒体：上传非 2xx 保留 HTTP 状态与飞书 code/msg，不发送假消息', async () => {
  const cases = [
    {
      status: 403,
      body: { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:resource:upload]' },
      reason: 'permission_denied',
      retryable: false,
    },
    {
      status: 404,
      body: { code: 234003, msg: 'File not in message.' },
      reason: 'not_found',
      retryable: false,
    },
    {
      status: 500,
      body: { code: 99999, msg: 'internal error' },
      reason: 'upstream',
      retryable: true,
    },
  ];

  for (const item of cases) {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).includes('/tenant_access_token/internal')) {
        return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
      }
      if (String(url).includes('/im/v1/images')) {
        return jsonResponse(item.body, item.status);
      }
      if (String(url).includes('/im/v1/messages')) {
        return jsonResponse({ code: 0, data: { message_id: 'should_not_send' } });
      }
      return jsonResponse({ code: 0 });
    };
    const { hub } = setup({ fetchImpl });

    const sent = await hub.send(
      'feishu',
      'feishu-main',
      { messageType: 'dm', id: 'ou_peer' },
      imageSendPayload(),
    );

    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'MEDIA_UNRESOLVED');
    assert.equal(sent.reason, item.reason);
    assert.equal(sent.retryable, item.retryable);
    assert.equal(sent.httpStatus, item.status);
    assert.equal(sent.feishuCode, item.body.code);
    assert.equal(sent.feishuMsg, item.body.msg);
    assert.match(sent.error, new RegExp(`HTTP ${item.status}`));
    assert.ok(sent.error.includes(String(item.body.code)));
    assert.ok(sent.error.includes(item.body.msg));
    assert.doesNotMatch(sent.error, /tenant-token|app-secret/);
    assert.equal(calls.some((url) => url.includes('/im/v1/messages')), false);
  }
});

test('feishu 媒体：上传网络异常标记 network 且可重试', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (String(url).includes('/im/v1/images')) throw new TypeError('fetch failed');
    return jsonResponse({ code: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const sent = await hub.send(
    'feishu',
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    imageSendPayload(),
  );

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'MEDIA_UNRESOLVED');
  assert.equal(sent.reason, 'network');
  assert.equal(sent.retryable, true);
  assert.match(sent.error, /网络错误/);
  assert.equal(sent.httpStatus, undefined);
});

test('feishu 媒体：provider.media.fetch 不吞下载错误并记录可读原因（不含凭据）', async () => {
  const errors = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (String(url).includes('/resources/')) {
      return jsonResponse({ code: 99991672, msg: 'scope required: im:resource' }, 403);
    }
    return jsonResponse({ code: 0 });
  };
  const { provider } = setup({
    fetchImpl,
    deps: { logger: { error: (...args) => errors.push(args) } },
  });

  await assert.rejects(
    () => provider.media.fetch({
      accountId: 'feishu-main',
      segment: {
        type: 'image',
        media: {
          kind: 'native',
          native: { platform: 'feishu', connectionId: 'feishu|feishu-main', id: 'img_1' },
        },
      },
      message: { nativeId: 'om_1' },
    }),
    (error) => {
      assert.ok(error instanceof FeishuMediaError);
      assert.equal(error.code, 'MEDIA_PERMISSION_DENIED');
      assert.equal(error.reason, 'permission_denied');
      assert.equal(error.httpStatus, 403);
      assert.equal(error.feishuCode, 99991672);
      assert.equal(error.retryable, false);
      assert.match(error.message, /权限不足/);
      assert.match(error.message, /99991672/);
      return true;
    },
  );

  assert.equal(errors.length, 1);
  const logged = JSON.stringify(errors[0]);
  assert.match(logged, /MEDIA_PERMISSION_DENIED/);
  assert.match(logged, /99991672/);
  assert.doesNotMatch(logged, /tenant-token|app-secret/);
});

test('feishu：长连接先向官方端点换地址，再 ACK 事件', async () => {
  const { hub, messages, calls } = wsSetup();
  const { result, socket } = await startWs(hub);

  const endpointCall = calls.find((call) => call.url.includes('/callback/ws/endpoint'));
  assert.ok(endpointCall);
  assert.equal(endpointCall.url, 'http://feishu.test/callback/ws/endpoint');
  assert.deepEqual(JSON.parse(endpointCall.options.body), {
    AppID: APP_ID,
    AppSecret: APP_SECRET,
  });
  assert.equal(socket.url, 'ws://feishu.test/ws?device_id=device-1&service_id=42');

  socket.emitFrame(eventFrame(makeEvent()));
  await waitFor(() => messages.length === 1);
  await waitFor(() => socket.frames().some((frame) => frame.method === 1 && frame.payload.length > 0));

  const ack = socket.frames().find((frame) => frame.method === 1 && frame.payload.length > 0);
  assert.deepEqual(ackBody(ack), { code: 200 });
  assert.ok(ack.headers.some((header) => header.key === 'biz_rt'));

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：长连接按 sum/seq 重组分片事件', async () => {
  const { hub, messages } = wsSetup();
  const { result, socket } = await startWs(hub);

  const payload = new TextEncoder().encode(JSON.stringify(makeEvent({ messageId: 'om_split' })));
  const middle = Math.floor(payload.length / 2);
  const headers = (seq) => [
    { key: 'type', value: 'event' },
    { key: 'message_id', value: 'split-1' },
    { key: 'sum', value: '2' },
    { key: 'seq', value: String(seq) },
  ];

  socket.emitFrame({
    seqID: 1,
    logID: 2,
    service: 42,
    method: 1,
    headers: headers(1),
    payload: payload.subarray(middle),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(messages.length, 0);

  socket.emitFrame({
    seqID: 1,
    logID: 2,
    service: 42,
    method: 1,
    headers: headers(0),
    payload: payload.subarray(0, middle),
  });
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageId, 'om_split');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：长连接只 ACK event 帧，card 帧不 ACK', async () => {
  const { hub } = wsSetup();
  const { result, socket } = await startWs(hub);

  socket.emitFrame(eventFrame(makeEvent(), { type: 'card' }));
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(socket.sent.length, 0);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：长连接鉴权失败时渠道退出并记录错误', async () => {
  FakeWebSocket.reset();
  const errors = [];
  const fetchImpl = async () => jsonResponse({ code: 514, msg: 'auth failed' });
  const provider = createFeishuProviders(
    { accounts: [makeAccount({ mode: 'ws', port: undefined })] },
    {
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      apiBase: 'http://feishu.test/open-apis',
      logger: { error: (...args) => errors.push(args) },
    },
  )[0];
  const hub = createHub({ logger: { error: (...args) => errors.push(args) } });
  hub.register(provider);

  const result = hub.startChannel('feishu', 'feishu-main');
  await result.promise;

  assert.ok(errors.length >= 1);
  assert.equal(hub.stats().failed, 1);
});

test('feishu：accounts.status 映射在线/失效/离线/未知', async () => {
  const online = setup();
  assert.equal((await online.provider.accounts.status('feishu-main')).state, 'online');

  const expired = setup({
    fetchImpl: async () => jsonResponse({ code: 10014, msg: 'app secret invalid' }),
  });
  assert.equal((await expired.provider.accounts.status('feishu-main')).state, 'expired');

  const offline = setup({
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal((await offline.provider.accounts.status('feishu-main')).state, 'offline');

  const unknown = setup({
    fetchImpl: async () => jsonResponse({ code: 99999, msg: 'unexpected' }),
  });
  assert.equal((await unknown.provider.accounts.status('feishu-main')).state, 'unknown');
});

test('feishu：accounts.describe 不泄露 AppSecret，configPath 指向 feishu.accounts', () => {
  const { provider } = setup();
  const described = provider.accounts.describe('feishu-main');

  assert.equal(described.id, 'feishu-main');
  assert.match(described.detail, /AppID cli_test/);
  assert.doesNotMatch(JSON.stringify(described), /app-secret/);
  assert.deepEqual(provider.accounts.configPath('feishu-main'), ['feishu', 'accounts']);
});

test('feishu：未配置 AppID/AppSecret 时状态为 offline', async () => {
  const { provider } = setup({ account: { appId: '', appSecret: '' } });
  const status = await provider.accounts.status('feishu-main');

  assert.equal(status.state, 'offline');
  assert.match(status.detail, /未配置/);
});

test('feishu：login 表单验证成功后返回完整账号配置', async () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: null });

  assert.equal(started.kind, 'form');
  assert.deepEqual(started.fields.map((field) => field.name), ['appId', 'appSecret']);
  assert.equal(started.fields[1].type, 'password');

  const submitted = await provider.accounts.login.submit(started.flowId, {
    appId: 'cli_new',
    appSecret: 'new-secret',
  });

  assert.equal(submitted.state, 'success');
  assert.deepEqual(submitted.result.config.path, ['feishu', 'accounts']);
  assert.equal(submitted.result.config.account.appId, 'cli_new');
  assert.equal(submitted.result.config.account.appSecret, 'new-secret');
  assert.equal(submitted.result.config.account.mode, 'ws');
  assert.match(submitted.result.config.account.id, /^feishu-/);
});

test('feishu：login 有 accountId 时复用 id 并保留现有字段', async () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: 'feishu-main' });

  assert.equal(started.fields[0].help, '已保存：cli_test；留空沿用');

  const submitted = await provider.accounts.login.submit(started.flowId, {
    appId: 'cli_new',
    appSecret: 'new-secret',
  });

  assert.equal(submitted.state, 'success');
  assert.equal(submitted.result.config.account.id, 'feishu-main');
  assert.equal(submitted.result.config.account.port, 0);
  assert.equal(submitted.result.config.account.path, PATH);
});

test('feishu：重新登录字段可留空，placeholder/help 指向已保存值', () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: 'feishu-main' });
  const appId = started.fields.find((field) => field.name === 'appId');
  const appSecret = started.fields.find((field) => field.name === 'appSecret');

  assert.equal(appId.required, false);
  assert.equal(appId.placeholder, APP_ID);
  assert.match(appId.help, /留空沿用/);
  assert.equal(appSecret.required, false);
  assert.equal(appSecret.placeholder, '已保存，留空沿用');
  assert.match(appSecret.help, /留空沿用/);
});

test('feishu：重新登录全部留空沿用已保存 AppID/AppSecret', async () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: 'feishu-main' });
  const submitted = await provider.accounts.login.submit(started.flowId, {});

  assert.equal(submitted.state, 'success');
  assert.equal(submitted.result.config.account.id, 'feishu-main');
  assert.equal(submitted.result.config.account.appId, APP_ID);
  assert.equal(submitted.result.config.account.appSecret, APP_SECRET);
  assert.equal(submitted.result.config.account.port, 0);
  assert.equal(submitted.result.config.account.path, PATH);
});

test('feishu：重新登录只填 AppID 时沿用已保存 AppSecret', async () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: 'feishu-main' });
  const submitted = await provider.accounts.login.submit(started.flowId, {
    appId: 'cli_new',
    appSecret: '   ',
  });

  assert.equal(submitted.state, 'success');
  assert.equal(submitted.result.config.account.appId, 'cli_new');
  assert.equal(submitted.result.config.account.appSecret, APP_SECRET);
});

test('feishu：首次绑定仍要求 AppID 与 AppSecret，空提交失败', async () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: null });
  assert.ok(started.fields.every((field) => field.required === true));

  const submitted = await provider.accounts.login.submit(started.flowId, {});
  assert.equal(submitted.state, 'failed');
  assert.match(submitted.message, /必填/);
  assert.equal(submitted.result, undefined);
});

test('feishu：login 验证失败返回 failed，不返回写回配置', async () => {
  const { provider } = setup({
    fetchImpl: async () => jsonResponse({ code: 10014, msg: 'app secret invalid' }),
  });
  const started = provider.accounts.login.start({ accountId: null });
  const submitted = await provider.accounts.login.submit(started.flowId, {
    appId: 'cli_x',
    appSecret: 'bad',
  });

  assert.equal(submitted.state, 'failed');
  assert.match(submitted.message, /无效/);
  assert.equal(submitted.result, undefined);
});

test('feishu：login 取消后 poll 返回 expired', () => {
  const { provider } = setup();
  const started = provider.accounts.login.start({ accountId: null });

  assert.equal(provider.accounts.login.poll(started.flowId).state, 'pending');
  provider.accounts.login.cancel(started.flowId);
  assert.equal(provider.accounts.login.poll(started.flowId).state, 'expired');
});

test('feishu：logout 清理客户端缓存，后续状态检测重新请求 token', async () => {
  const { provider, calls } = setup();
  assert.equal((await provider.accounts.status('feishu-main')).state, 'online');
  const before = calls.filter((call) => call.url.includes('tenant_access_token')).length;

  await provider.accounts.logout('feishu-main');
  assert.equal((await provider.accounts.status('feishu-main')).state, 'online');
  const after = calls.filter((call) => call.url.includes('tenant_access_token')).length;

  assert.ok(after > before);
});

function peerNameFetch({ chat, members = [], botOpenId = 'ou_bot', contactName = '李四', failChat = false } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/bot/v3/info')) {
      return jsonResponse({ code: 0, bot: { open_id: botOpenId } });
    }
    if (url.includes('/members')) {
      return jsonResponse({ code: 0, data: { items: members } });
    }
    if (url.includes('/im/v1/chats/')) {
      if (failChat) return jsonResponse({ code: 99991672, msg: 'no permission' }, 403);
      return jsonResponse({ code: 0, data: chat });
    }
    if (url.includes('/contact/v3/users/')) {
      return jsonResponse({ code: 0, data: { user: { name: contactName } } });
    }
    return jsonResponse({ code: 0 });
  };
  return { calls, fetchImpl };
}

test('feishu：群聊 directory 读取成员列表', async () => {
  const { fetchImpl } = peerNameFetch({
    members: [
      { member_id: 'ou_bot', name: '机器人' },
      { member_id: 'ou_user', name: '张三' },
    ],
  });
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list('feishu-main', {
    messageType: 'group',
    id: 'oc_group',
  });
  assert.deepEqual(directory.users, [
    { id: 'ou_bot', name: '机器人', bot: true },
    { id: 'ou_user', name: '张三' },
  ]);
  assert.deepEqual(directory.roles, []);
  assert.deepEqual(directory.special, ['all']);
});

test('feishu：成员目录分页合并', async () => {
  const pages = {
    '': { items: [{ member_id: 'ou_1', name: '甲' }], has_more: true, page_token: 'p2' },
    p2: { items: [{ member_id: 'ou_2', name: '乙' }], has_more: false },
  };
  const fetchImpl = async (url) => {
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/bot/v3/info')) {
      return jsonResponse({ code: 0, bot: { open_id: 'ou_bot' } });
    }
    if (url.includes('/members')) {
      const token = new URL(url).searchParams.get('page_token') ?? '';
      return jsonResponse({ code: 0, data: pages[token] });
    }
    return jsonResponse({ code: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list('feishu-main', {
    messageType: 'group',
    id: 'oc_group',
  });
  assert.deepEqual(directory.users, [
    { id: 'ou_1', name: '甲' },
    { id: 'ou_2', name: '乙' },
  ]);
  assert.equal(directory.truncated, undefined);
});

test('feishu：私聊 directory 为空', async () => {
  const { provider } = setup({});
  const directory = await provider.directory.list('feishu-main', {
    messageType: 'dm',
    id: 'oc_dm',
  });
  assert.deepEqual(directory, { users: [], roles: [], special: [] });
});

test('feishu：resolvePeerName 用成员昵称补 DM 会话名', async () => {
  const { calls, fetchImpl } = peerNameFetch({
    chat: { chat_id: 'oc_dm', name: '', chat_mode: 'p2p' },
    members: [
      { member_id: 'ou_bot', name: '机器人' },
      { member_id: 'ou_user', name: '张三' },
    ],
  });
  const { provider } = setup({ fetchImpl });

  const name = await provider.accounts.resolvePeerName('feishu-main', {
    kind: 'dm',
    nativeId: 'oc_dm',
  });

  assert.equal(name, '张三');
  assert.ok(calls.some((url) => url.includes('/im/v1/chats/oc_dm/members')));
  assert.equal(calls.some((url) => url.includes('/contact/v3/users/')), false);
});

test('feishu：resolvePeerName DM 成员无昵称时回退 contact', async () => {
  const { fetchImpl } = peerNameFetch({
    chat: { chat_id: 'oc_dm', name: '', chat_mode: 'p2p' },
    members: [{ member_id: 'ou_bot' }, { member_id: 'ou_user' }],
    contactName: '李四',
  });
  const { provider } = setup({ fetchImpl });

  const name = await provider.accounts.resolvePeerName('feishu-main', {
    kind: 'dm',
    nativeId: 'oc_dm',
  });

  assert.equal(name, '李四');
});

test('feishu：resolvePeerName 群聊用 chat.name，空名返回 null', async () => {
  const named = peerNameFetch({
    chat: { chat_id: 'oc_group', name: '项目群', chat_mode: 'group' },
  });
  const namedProvider = setup({ fetchImpl: named.fetchImpl }).provider;
  assert.equal(
    await namedProvider.accounts.resolvePeerName('feishu-main', { kind: 'group', nativeId: 'oc_group' }),
    '项目群',
  );
  assert.equal(named.calls.some((url) => url.includes('/members')), false);

  const empty = peerNameFetch({
    chat: { chat_id: 'oc_empty', name: '   ', chat_mode: 'group' },
  });
  const emptyProvider = setup({ fetchImpl: empty.fetchImpl }).provider;
  assert.equal(
    await emptyProvider.accounts.resolvePeerName('feishu-main', { kind: 'group', nativeId: 'oc_empty' }),
    null,
  );
});

test('feishu：resolvePeerName 接口失败返回 null 不抛错', async () => {
  const { fetchImpl } = peerNameFetch({ failChat: true });
  const { provider } = setup({ fetchImpl });

  await assert.doesNotReject(async () => {
    assert.equal(
      await provider.accounts.resolvePeerName('feishu-main', { kind: 'group', nativeId: 'oc_fail' }),
      null,
    );
    assert.equal(
      await provider.accounts.resolvePeerName('feishu-main', { kind: 'dm', nativeId: 'oc_fail_dm' }),
      null,
    );
  });
});

test('feishu：resolvePeerName 命中缓存，不重复请求', async () => {
  const { calls, fetchImpl } = peerNameFetch({
    chat: { chat_id: 'oc_dm', name: '', chat_mode: 'p2p' },
    members: [
      { member_id: 'ou_bot', name: '机器人' },
      { member_id: 'ou_user', name: '张三' },
    ],
  });
  const { provider } = setup({ fetchImpl });

  assert.equal(
    await provider.accounts.resolvePeerName('feishu-main', { kind: 'dm', nativeId: 'oc_dm' }),
    '张三',
  );
  assert.equal(
    await provider.accounts.resolvePeerName('feishu-main', { kind: 'dm', nativeId: 'oc_dm' }),
    '张三',
  );
  assert.equal(calls.filter((url) => url.includes('/im/v1/chats/oc_dm/members')).length, 1);
});

test('feishu：长连接按配置发送 ping 心跳帧', async () => {
  const { hub } = wsSetup({ config: { PingInterval: 1 } });
  const { result, socket } = await startWs(hub);

  await waitFor(
    () => socket.frames().some(
      (frame) => frame.method === 0
        && frame.headers.some((header) => header.key === 'type' && header.value === 'ping'),
    ),
    2500,
  );

  const ping = socket.frames().find((frame) => frame.method === 0);
  assert.equal(ping.service, 42);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
  assert.equal(socket.closed, true);
});

test('feishu：长连接状态反映 WS 连接与最近事件时间，token 有效但未连接不算 online', async () => {
  let clock = 1000;
  const now = () => clock;
  const { hub, provider, messages } = wsSetup({ now });

  const before = await provider.accounts.status('feishu-main');
  assert.equal(before.state, 'offline');
  assert.equal(before.ws.state, 'idle');
  assert.match(before.detail, /长连接未启动/);

  const { result, socket } = await startWs(hub);
  let status = await provider.accounts.status('feishu-main');
  const deadline = Date.now() + 2000;
  while (status.state !== 'online' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    status = await provider.accounts.status('feishu-main');
  }

  assert.equal(status.state, 'online');
  assert.equal(status.ws.state, 'connected');
  assert.equal(status.ws.connectedAt, 1000);
  assert.equal(status.ws.lastEventAt, null);
  assert.match(status.detail, /长连接已连接/);
  assert.match(status.detail, /尚未收到事件/);

  clock = 2000;
  socket.emitFrame(eventFrame(makeEvent({ messageId: 'om_ws_diag' })));
  await waitFor(() => messages.length === 1);

  status = await provider.accounts.status('feishu-main');
  assert.equal(status.state, 'online');
  assert.equal(status.ws.lastEventAt, 2000);
  assert.equal(status.ws.eventsReceived, 1);
  assert.match(status.detail, /最近事件 1970-01-01T00:00:02\.000Z/);
  assert.doesNotMatch(status.detail, /tenant-token|app-secret/);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;

  const after = await provider.accounts.status('feishu-main');
  assert.equal(after.state, 'offline');
  assert.equal(after.ws.state, 'stopped');
  assert.equal(after.ws.lastEventAt, 2000);
  assert.match(after.detail, /长连接已停止/);
});

test('feishu：长连接断开后诊断进入 reconnecting，重连成功恢复 connected', async () => {
  const { hub, provider } = wsSetup();
  const { result, socket } = await startWs(hub);

  const waitStatus = async (predicate, timeout = 3000) => {
    const deadlineAt = Date.now() + timeout;
    let current = await provider.accounts.status('feishu-main');
    while (!predicate(current) && Date.now() < deadlineAt) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      current = await provider.accounts.status('feishu-main');
    }
    return current;
  };

  const connected = await waitStatus((status) => status.ws?.state === 'connected');
  assert.equal(connected.state, 'online');

  // 模拟服务端断开连接：provider 应退避重连，而不是把 token 有效当作已连接。
  socket.onclose?.({});
  const reconnecting = await waitStatus((status) => status.ws?.state === 'reconnecting');
  assert.equal(reconnecting.state, 'offline');
  assert.equal(reconnecting.ws.state, 'reconnecting');
  assert.equal(reconnecting.ws.reconnects, 1);
  assert.match(reconnecting.detail, /长连接重连中/);

  const reconnected = await waitStatus((status) => status.ws?.state === 'connected');
  assert.equal(reconnected.state, 'online');
  assert.equal(reconnected.ws.state, 'connected');
  assert.match(reconnected.detail, /长连接已连接/);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：未知段类型返回 UNSUPPORTED_SEGMENT', async () => {
  const { hub } = setup();
  const sent = await hub.send('feishu', 'feishu-main', { messageType: 'dm', id: 'ou_peer' }, {
    segments: [{ type: 'location', latitude: 31.2, longitude: 121.5 }],
    text: '[位置]',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'UNSUPPORTED_SEGMENT');
});

test('feishu：post 链接段转 AMS link', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageType: 'post',
    content: {
      zh_cn: {
        title: '',
        content: [[
          { tag: 'text', text: '文档：' },
          { tag: 'a', text: '接口说明', href: 'https://example.com/doc' },
        ]],
      },
    },
  })));
  await waitFor(() => messages.length === 1);

  const link = messages[0].segments.find((segment) => segment.type === 'link');
  assert.deepEqual(link, { type: 'link', url: 'https://example.com/doc', title: '接口说明' });

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：post @all 转 mention_all', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageType: 'post',
    content: {
      zh_cn: {
        title: '',
        content: [[
          { tag: 'at', user_id: 'all' },
          { tag: 'text', text: ' 请注意' },
        ]],
      },
    },
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'mention_all');
  assert.equal(messages[0].segments[1].type, 'text');
  assert.equal(messages[0].messageStr, '@所有人 请注意');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：interactive 卡片转 custom 段并保留 payload', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const card = { elements: [{ tag: 'div', text: { tag: 'lark_md', content: '**提醒**' } }] };
  await postJson(port, encryptedBody(makeEvent({
    messageType: 'interactive',
    content: card,
  })));
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'custom');
  assert.equal(segment.platform, 'feishu');
  assert.equal(segment.schema, 'feishu.card.v1');
  assert.deepEqual(segment.payload, card);

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：未知 message_type 转 unsupported 段', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postJson(port, encryptedBody(makeEvent({
    messageType: 'share_chat',
    content: { chat_id: 'oc_shared' },
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'share_chat');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

test('feishu：出站 mention / mention_all / link 合并为文本并编码 at 标签', async () => {
  const { provider, calls } = setup();

  const sent = await provider.outbound.send(
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    {
      segments: [
        { type: 'mention', nativeId: 'ou_a', name: '王五' },
        { type: 'text', text: ' 请看 ' },
        { type: 'link', url: 'https://example.com/x', title: '文档' },
        { type: 'mention_all' },
      ],
      text: '',
    },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/im/v1/messages'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msg_type, 'text');
  assert.equal(
    JSON.parse(body.content).text,
    '<at user_id="ou_a">王五</at> 请看 文档 https://example.com/x<at user_id="all">所有人</at>',
  );
});

test('feishu：出站 card 转 interactive 卡片', async () => {
  const { provider, calls } = setup();

  const sent = await provider.outbound.send(
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    {
      segments: [{ type: 'card', title: '通知', fallbackText: '卡片正文' }],
      text: '',
    },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/im/v1/messages'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(body.content), {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: '通知' } },
    elements: [{ tag: 'div', text: { tag: 'plain_text', content: '卡片正文' } }],
  });
});

test('feishu：出站 custom（feishu）原样发送 interactive payload', async () => {
  const { provider, calls } = setup();
  const payload = {
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: '**提醒**' } }],
  };

  const sent = await provider.outbound.send(
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    {
      segments: [{
        type: 'custom',
        platform: 'feishu',
        schema: 'feishu.card.v1',
        description: '飞书卡片',
        payload,
        fallbackText: '[飞书卡片]',
      }],
      text: '',
    },
  );

  assert.equal(sent.ok, true);
  const send = calls.find((call) => call.url.includes('/im/v1/messages'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(body.content), payload);
});

test('feishu：出站 url 视频上传 mp4 并发 media', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/v.mp4')) {
      return {
        ok: true,
        headers: { get: () => 'video/mp4' },
        arrayBuffer: async () => Buffer.from('video-bytes'),
      };
    }
    if (url.includes('/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tenant-token', expire: 7200 });
    }
    if (url.includes('/im/v1/files')) {
      return jsonResponse({ code: 0, data: { file_key: 'video_key' } });
    }
    if (url.includes('/im/v1/messages')) {
      return jsonResponse({ code: 0, data: { message_id: 'om_video_sent' } });
    }
    return jsonResponse({ code: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const sent = await provider.outbound.send(
    'feishu-main',
    { messageType: 'dm', id: 'ou_peer' },
    {
      segments: [{
        type: 'video',
        media: {
          kind: 'url',
          url: 'https://example.com/v.mp4',
          mime: 'video/mp4',
          size: 11,
          width: 1280,
          height: 720,
          durationMs: 5000,
        },
      }],
      text: '[视频]',
    },
  );

  assert.equal(sent.ok, true);
  const upload = calls.find((call) => call.url.includes('/im/v1/files'));
  assert.equal(upload.options.body.get('file_type'), 'mp4');
  const send = calls.find((call) => call.url.includes('/im/v1/messages'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msg_type, 'media');
  assert.deepEqual(JSON.parse(body.content), { file_key: 'video_key' });
});

test('feishu 媒体：downloadResource 按 message_id + file_key 取字节', async () => {
  const { createFeishuClient } = await import('../src/client.js');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/tenant_access_token/internal')) {
      return Response.json({ code: 0, tenant_access_token: 'token-1', expire: 7200 });
    }
    if (String(url).includes('/resources/')) {
      return new Response(Buffer.from('image-bytes'), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    return Response.json({ code: 0 });
  };
  const client = createFeishuClient({ account: { appId: 'cli_test', appSecret: 'secret' }, apiBase: 'https://feishu.test', fetchImpl });
  const result = await client.downloadResource({ messageId: 'om_1', fileKey: 'file_1', type: 'image' });
  assert.equal(Buffer.from(result.bytes).toString(), 'image-bytes');
  assert.equal(result.mime, 'image/png');
  const call = calls.find((item) => item.url.includes('/resources/'));
  assert.match(call.url, /\/im\/v1\/messages\/om_1\/resources\/file_1\?type=image$/);
  assert.equal(call.init.headers.authorization, 'Bearer token-1');
});

function downloadClient(resourceResponse, { tokenResponse } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/tenant_access_token/internal')) {
      return tokenResponse ?? Response.json({ code: 0, tenant_access_token: 'token-secret-1', expire: 7200 });
    }
    if (String(url).includes('/resources/')) {
      return typeof resourceResponse === 'function'
        ? resourceResponse(url, init)
        : resourceResponse;
    }
    return Response.json({ code: 0 });
  };
  const client = createFeishuClient({
    account: { appId: 'cli_test', appSecret: 'app-secret' },
    apiBase: 'https://feishu.test',
    fetchImpl,
  });
  return { client, calls };
}

test('feishu 媒体：downloadResource 非 2xx 保留 HTTP 状态与飞书 code/msg 并区分错误类别', async () => {
  const cases = [
    {
      status: 403,
      body: { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:resource]' },
      code: 'MEDIA_PERMISSION_DENIED',
      reason: 'permission_denied',
      retryable: false,
    },
    {
      status: 404,
      body: { code: 234003, msg: 'File not in message.' },
      code: 'MEDIA_NOT_FOUND',
      reason: 'not_found',
      retryable: false,
    },
    {
      status: 500,
      body: { code: 99999, msg: 'internal error' },
      code: 'MEDIA_UPSTREAM_ERROR',
      reason: 'upstream',
      retryable: true,
    },
  ];

  for (const item of cases) {
    const { client, calls } = downloadClient(new Response(JSON.stringify(item.body), {
      status: item.status,
      headers: { 'content-type': 'application/json' },
    }));

    await assert.rejects(
      () => client.downloadResource({ messageId: 'om_1', fileKey: 'file_1', type: 'image' }),
      (error) => {
        assert.ok(error instanceof FeishuMediaError);
        assert.equal(error.code, item.code);
        assert.equal(error.reason, item.reason);
        assert.equal(error.httpStatus, item.status);
        assert.equal(error.feishuCode, item.body.code);
        assert.equal(error.feishuMsg, item.body.msg);
        assert.equal(error.retryable, item.retryable);
        assert.match(error.message, new RegExp(`HTTP ${item.status}`));
        assert.ok(error.message.includes(String(item.body.code)));
        assert.ok(error.message.includes(item.body.msg));
        assert.doesNotMatch(error.message, /token-secret-1|app-secret/);
        return true;
      },
    );
    assert.ok(calls.some((call) => call.url.includes('/resources/')));
  }
});

test('feishu 媒体：downloadResource 错误体不是 JSON 时仍保留 HTTP 状态', async () => {
  const { client } = downloadClient(new Response('<html>gateway</html>', {
    status: 404,
    headers: { 'content-type': 'text/html' },
  }));

  await assert.rejects(
    () => client.downloadResource({ messageId: 'om_1', fileKey: 'file_1', type: 'file' }),
    (error) => {
      assert.ok(error instanceof FeishuMediaError);
      assert.equal(error.code, 'MEDIA_NOT_FOUND');
      assert.equal(error.reason, 'not_found');
      assert.equal(error.httpStatus, 404);
      assert.equal(error.feishuCode, undefined);
      assert.match(error.message, /HTTP 404/);
      return true;
    },
  );
});

test('feishu 媒体：downloadResource 网络异常与凭据异常分别归类', async () => {
  const network = downloadClient(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(
    () => network.client.downloadResource({ messageId: 'om_1', fileKey: 'file_1', type: 'image' }),
    (error) => {
      assert.equal(error.code, 'MEDIA_NETWORK_ERROR');
      assert.equal(error.reason, 'network');
      assert.equal(error.retryable, true);
      assert.equal(error.httpStatus, undefined);
      assert.match(error.message, /网络错误/);
      assert.doesNotMatch(error.message, /token-secret-1/);
      return true;
    },
  );

  const auth = downloadClient(null, {
    tokenResponse: Response.json({ code: 10014, msg: 'app secret invalid' }, { status: 401 }),
  });
  await assert.rejects(
    () => auth.client.downloadResource({ messageId: 'om_1', fileKey: 'file_1', type: 'image' }),
    (error) => {
      assert.equal(error.code, 'MEDIA_AUTH_FAILED');
      assert.equal(error.reason, 'auth_failed');
      assert.equal(error.httpStatus, 401);
      assert.equal(error.retryable, false);
      assert.match(error.message, /鉴权失败/);
      return true;
    },
  );
});

test('feishu：im.message.recalled_v1 转 message.deleted 事件', async () => {
  const { hub, provider } = setup();
  const events = [];
  hub.onEvent((event) => events.push(event));
  const { result, port } = await start(hub, provider);

  const response = await postJson(port, encryptedBody(makeRecallEvent()));
  assert.equal(response.status, 200);
  await waitFor(() => events.length === 1);

  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].messageRef.nativeId, 'om_recall');
  assert.equal(events[0].occurredAt, '2025-11-18T02:59:49.000Z');
  assert.equal(events[0].data.recallType, 'message_owner');

  hub.stopChannel('feishu', 'feishu-main');
  await result.promise;
});

function makeRecallEvent({ messageId = 'om_recall' } = {}) {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt_recall_1',
      event_type: 'im.message.recalled_v1',
      create_time: '1762900000000',
      token: VERIFICATION_TOKEN,
      app_id: APP_ID,
      tenant_key: 'tenant',
    },
    event: {
      message_id: messageId,
      chat_id: 'oc_1',
      recall_time: '1763434789000',
      recall_type: 'message_owner',
    },
  };
}
