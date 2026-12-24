import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWeiboWebProviders } from '../index.js';
import { planOutbound } from '../src/mapper.js';
import { startWeiboWebTestServer } from './fake-weibo-web-server.mjs';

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

async function setup({ accountCookie = 'SUB=ok', deps = {} } = {}) {
  const server = await startWeiboWebTestServer();
  const errors = [];
  const provider = createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: accountCookie,
      apiOrigin: server.apiOrigin,
      handshakeUrl: server.handshakeUrl,
      renewUrl: server.renewUrl,
    }],
  }, {
    logger: { error: (...args) => errors.push(args) },
    pollIntervalMs: 20,
    retryDelayMs: 20,
    requestTimeoutMs: 1000,
    ...deps,
  })[0];

  const hub = createHub({ logger: { error: (...args) => errors.push(args) } });
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));

  return { server, provider, hub, messages, errors };
}

async function start(hub) {
  const started = hub.startChannel('weibo_web', 'weibo-friends');
  return { started };
}

async function stop(hub, started) {
  hub.stopChannel('weibo_web', 'weibo-friends');
  await started.promise;
}

test('weibo_web：自描述为网页版 Cookie 私信渠道', () => {
  const [provider] = createWeiboWebProviders({
    accounts: [{ id: 'weibo-friends', cookie: 'SUB=x' }],
  });
  assert.equal(provider.id, 'weibo_web');
  assert.equal(provider.label, '微博好友私信');
  assert.equal(provider.platform, '微博');
  assert.equal(provider.way, 'automation');
  assert.equal(provider.status, 'implemented');
  assert.equal(provider.risk, 'high');
  assert.match(provider.source, /api\.weibo\.com\/webim/);
  assert.match(provider.source, /bili-weibo-dm-backup/);
  assert.equal(provider.login.kind, 'credentials');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'link', 'image', 'custom']);
  assert.deepEqual(provider.capabilities.custom, ['weibo-web.quote.v1']);
  assert.ok(provider.capabilities.segments.receive.includes('unsupported'));
});

test('weibo_web：没有账号时仍注册 provider，便于页面绑定第一个账号', () => {
  const providers = createWeiboWebProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'weibo_web');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('weibo_web：Cookie 缺失时渠道失败并给出配置错误', async () => {
  const { server, hub } = await setup({ accountCookie: '' });
  const { started } = await start(hub);
  await started.promise;
  assert.equal(hub.stats().failed, 1);
  await server.close();
});

test('weibo_web：联系人列表中的单聊未读消息转 AMS', async () => {
  const { server, hub, messages } = await setup();
  server.setContacts([{
    unread_count: 1,
    message: { text: '你好' },
    user: { id: 7, screen_name: '好友' },
  }]);
  server.setConversation('7', [{
    id: 100,
    idstr: '100',
    sender_id: 7,
    recipient_id: 42,
    sender_screen_name: '好友',
    text: '你好，微博好友',
    media_type: 0,
    created_at: '2026-11-16 14:00:00',
  }]);

  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  const message = messages[0];
  assert.equal(message.messageId, '100');
  assert.equal(message.sessionId, '7');
  assert.equal(message.messageType, 'dm');
  assert.equal(message.direction, 'inbound');
  assert.equal(message.sender.id, '7');
  assert.equal(message.sender.name, '好友');
  assert.equal(message.messageStr, '你好，微博好友');
  assert.deepEqual(message.segments, [{ type: 'text', text: '你好，微博好友' }]);
  assert.equal(message.timestamp, '2026-11-16T06:00:00.000Z');

  await stop(hub, started);
  await server.close();
});

test('weibo_web：自发消息默认不入库，群聊联系人被跳过', async () => {
  const { server, hub, messages } = await setup();
  server.setContacts([
    {
      unread_count: 2,
      message: { text: '自发' },
      user: { id: 8, screen_name: '好友二' },
    },
    {
      unread_count: 1,
      message: { text: '群消息' },
      user: { id: 99, name: '某群', type: 2, group_type: 1 },
    },
  ]);
  server.setConversation('8', [
    {
      id: 201,
      sender_id: 8,
      recipient_id: 42,
      sender_screen_name: '好友二',
      text: '对方消息',
      media_type: 0,
      created_at: '2026-11-16 14:01:00',
    },
    {
      id: 202,
      sender_id: 42,
      recipient_id: 8,
      sender_screen_name: '我',
      text: '我在手机上发的',
      media_type: 0,
      created_at: '2026-11-16 14:02:00',
    },
  ]);
  server.setConversation('99', [{
    id: 300,
    sender_id: 99,
    recipient_id: 42,
    text: '群消息',
    media_type: 0,
    created_at: '2026-11-16 14:03:00',
  }]);

  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  await sleep(60);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageId, '201');
  assert.equal(messages[0].messageStr, '对方消息');

  await stop(hub, started);
  await server.close();
});

test('weibo_web：同一消息在后续轮询中不会重复入库', async () => {
  const { server, hub, messages } = await setup();
  server.setContacts([{
    unread_count: 1,
    message: { text: '你好' },
    user: { id: 7, screen_name: '好友' },
  }]);
  server.setConversation('7', [{
    id: 100,
    sender_id: 7,
    recipient_id: 42,
    text: '只发一次',
    media_type: 0,
    created_at: '2026-11-16 14:00:00',
  }]);

  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  await sleep(100);
  assert.equal(messages.length, 1);
  assert.equal(hub.stats().deduped, 0);

  await stop(hub, started);
  await server.close();
});

test('weibo_web：联系人在手机上被已读时，签名变化仍能补到新消息', async () => {
  const { server, hub, messages } = await setup();
  server.setContacts([{
    unread_count: 0,
    message: { text: '旧消息', created_at: '2026-11-16 13:00:00' },
    user: { id: 7, screen_name: '好友' },
  }]);
  server.setConversation('7', [{
    id: 100,
    sender_id: 7,
    recipient_id: 42,
    text: '旧消息',
    media_type: 0,
    created_at: '2026-11-16 13:00:00',
  }]);

  const { started } = await start(hub);
  await waitFor(() => server.requests.some((item) => item.path.endsWith('/contacts.json')));
  await sleep(40);
  assert.equal(messages.length, 0);

  server.setContacts([{
    unread_count: 0,
    message: { text: '手机已读的新消息', created_at: '2026-11-16 14:00:00' },
    user: { id: 7, screen_name: '好友' },
  }]);
  server.setConversation('7', [
    {
      id: 101,
      sender_id: 7,
      recipient_id: 42,
      text: '手机已读的新消息',
      media_type: 0,
      created_at: '2026-11-16 14:00:00',
    },
    {
      id: 100,
      sender_id: 7,
      recipient_id: 42,
      text: '旧消息',
      media_type: 0,
      created_at: '2026-11-16 13:00:00',
    },
  ]);

  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageId, '101');

  await stop(hub, started);
  await server.close();
});

test('weibo_web：出站文本走 new.json 并返回平台消息 ID', async () => {
  const { server, hub } = await setup();
  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, { text: '回复好友' });
  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '9000');

  const send = server.requests.find((item) => item.path === '/webim/2/direct_messages/new.json');
  assert.ok(send);
  const params = new URLSearchParams(send.body);
  assert.equal(params.get('uid'), '7');
  assert.equal(params.get('text'), '回复好友');
  assert.equal(params.get('content'), '回复好友');
  assert.equal(params.get('source'), '209678993');
  assert.equal(params.get('media_type'), '0');
  assert.match(params.get('annotations'), /"webchat":1/);
  assert.match(params.get('annotations'), /"clientid":"cid-test"/);
  assert.equal(send.headers.cookie, 'SUB=ok');

  await server.close();
});

test('weibo_web：超长文本按 2000 字符分块', async () => {
  const { server, hub } = await setup();
  const text = `${'a'.repeat(1995)}\n${'b'.repeat(20)}`;
  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, { text });
  assert.equal(result.ok, true);

  const sends = server.requests.filter((item) => item.path === '/webim/2/direct_messages/new.json');
  assert.equal(sends.length, 2);
  const first = new URLSearchParams(sends[0].body).get('text');
  const second = new URLSearchParams(sends[1].body).get('text');
  assert.equal(Array.from(first).length, 1996);
  assert.equal(Array.from(second).length, 20);

  await server.close();
});

test('weibo_web：图片先上传再以 fids 发送', async () => {
  const { server, hub } = await setup();
  const data = Buffer.from('png-bytes').toString('base64');
  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, {
    segments: [{
      type: 'image',
      media: { kind: 'data', data, mime: 'image/png', filename: 'a.png' },
    }],
  });
  assert.equal(result.ok, true);

  const upload = server.requests.find((item) => item.path === '/webim/uploadx.json');
  assert.ok(upload);
  assert.match(upload.headers['content-type'], /multipart\/form-data/);
  const send = server.requests.find((item) => item.path === '/webim/2/direct_messages/new.json');
  const params = new URLSearchParams(send.body);
  assert.equal(params.get('media_type'), '1');
  assert.equal(params.get('fids'), 'fid-1');
  assert.equal(params.get('text'), '分享图片');

  await server.close();
});

test('weibo_web：不支持的文件段在发送前拒绝', async () => {
  const { server, hub } = await setup();
  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, {
    segments: [{
      type: 'file',
      media: { kind: 'data', data: 'QQ==', mime: 'application/pdf' },
      filename: 'a.pdf',
    }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  assert.equal(server.requests.some((item) => item.path.endsWith('/new.json')), false);
  await server.close();
});

test('weibo_web：Cookie 失效时入站渠道失败', async () => {
  const server = await startWeiboWebTestServer({ cookie: 'SUB=other' });
  const errors = [];
  const provider = createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: 'SUB=ok',
      apiOrigin: server.apiOrigin,
      handshakeUrl: server.handshakeUrl,
      renewUrl: server.renewUrl,
    }],
  }, { logger: { error: (...args) => errors.push(args) }, pollIntervalMs: 20 })[0];
  const hub = createHub({ logger: { error: (...args) => errors.push(args) } });
  hub.register(provider);

  const started = hub.startChannel('weibo_web', 'weibo-friends');
  await started.promise;
  assert.equal(hub.stats().failed, 1);
  assert.ok(errors.length >= 1);
  await server.close();
});

test('weibo_web：发送接口返回 21301 时标记为鉴权失败', async () => {
  const { server, hub } = await setup();
  server.setSendFailure(21301);
  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, { text: '会被拒绝' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AUTH');
  assert.equal(result.retryable, false);
  await server.close();
});

test('weibo_web：Cookie 失效后可用 weibo.com 滚动会话续期一次', async () => {
  const server = await startWeiboWebTestServer({ cookie: 'SUB=new' });
  server.setRenewCookie('SUB=new; Path=/; Domain=.weibo.com');
  const provider = createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: 'SUB=old',
      apiOrigin: server.apiOrigin,
      handshakeUrl: server.handshakeUrl,
      renewUrl: server.renewUrl,
    }],
  }, { pollIntervalMs: 20, retryDelayMs: 20 })[0];
  const hub = createHub({ logger: { error() {} } });
  hub.register(provider);
  server.setContacts([]);

  const started = hub.startChannel('weibo_web', 'weibo-friends');
  await waitFor(() => server.requests.some((item) => item.path.endsWith('/contacts.json')));
  assert.equal(hub.stats().failed, 0);
  assert.ok(server.requests.some((item) => item.path === '/renew'));

  hub.stopChannel('weibo_web', 'weibo-friends');
  await started.promise;
  await server.close();
});

test('weibo_web：出站引用段编码为引用块文本', () => {
  const plan = planOutbound({
    segments: [
      {
        type: 'custom',
        platform: 'weibo_web',
        schema: 'weibo-web.quote.v1',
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

test('weibo_web：轮询到 recall_status=1 时投递 message.deleted 事件', async () => {
  const { server, hub, messages } = await setup();
  const events = [];
  hub.onEvent((event) => events.push(event));
  server.setContacts([{
    unread_count: 1,
    message: { text: '说错了' },
    user: { id: 7, screen_name: '好友' },
  }]);
  server.setConversation('7', [{
    id: 100,
    idstr: '100',
    sender_id: 7,
    recipient_id: 42,
    sender_screen_name: '好友',
    text: '说错了',
    media_type: 0,
    recall_status: 1,
    created_at: '2026-11-16 14:00:00',
  }]);

  const { started } = await start(hub);
  await waitFor(() => events.length === 1);
  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].messageRef.nativeId, '100');
  assert.equal(events[0].conversation.nativeId, '7');
  // 原始消息不在库里时，仍保留一条系统占位，页面至少有可见痕迹。
  assert.equal(messages.length, 1);
  assert.equal(messages[0].direction, 'system');

  await stop(hub, started);
  await server.close();
});
