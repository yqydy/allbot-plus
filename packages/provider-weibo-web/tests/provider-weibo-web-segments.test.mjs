// 微博网页版声明的段类型契约测试：补齐 link 出站与链接类入站。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWeiboWebProviders } from '../index.js';
import { recallEventOf, toDraft } from '../src/mapper.js';
import { startWeiboWebTestServer } from './fake-weibo-web-server.mjs';

function waitFor(check, timeoutMs = 2000) {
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

async function setup() {
  const server = await startWeiboWebTestServer();
  const provider = createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: 'SUB=ok',
      apiOrigin: server.apiOrigin,
      handshakeUrl: server.handshakeUrl,
      renewUrl: server.renewUrl,
    }],
  }, {
    logger: { error() {} },
    pollIntervalMs: 20,
    retryDelayMs: 20,
    requestTimeoutMs: 1000,
  })[0];

  const hub = createHub({ logger: { error() {} } });
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { server, hub, messages };
}

async function stop(hub, started) {
  hub.stopChannel('weibo_web', 'weibo-friends');
  await started.promise;
}

test('weibo_web：入站引用回复保留被引用消息', () => {
  const draft = toDraft({
    idstr: '1001',
    sender_id: '42',
    sender_screen_name: '好友',
    text: '好的',
    media_type: 0,
    created_at: 'Fri Nov 27 15:43:48 +0800 2026',
    source_msg_id: 999,
    source_msg: {
      idstr: '999',
      sender_id: '7',
      sender_screen_name: '自己',
      text: '原文内容',
      media_type: 0,
    },
  }, { selfUid: '7' });

  assert.equal(draft.replyTo.messageId, '999');
  assert.equal(draft.replyTo.nativeMessageId, '999');
  assert.equal(draft.replyTo.mode, 'quote');
  assert.equal(draft.replyTo.fallbackText, '「引用 自己」原文内容');
});

test('weibo_web：引用图片消息时给出图片占位', () => {
  const draft = toDraft({
    idstr: '1002',
    sender_id: '42',
    sender_screen_name: '好友',
    text: '这张图',
    media_type: 0,
    source_msg: { idstr: '998', sender_screen_name: '自己', media_type: 1, text: '' },
  }, { selfUid: '7' });

  assert.equal(draft.replyTo.nativeMessageId, '998');
  assert.equal(draft.replyTo.fallbackText, '「引用 自己」[图片]');
});

test('weibo_web：link 出站段编码为「标题 + URL」文本', async () => {
  const { server, hub } = await setup();

  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, {
    segments: [{ type: 'link', url: 'https://weibo.com/123', title: '好友动态' }],
  });
  assert.equal(result.ok, true);

  const send = server.requests.find((item) => item.path === '/webim/2/direct_messages/new.json');
  const params = new URLSearchParams(send.body);
  assert.equal(params.get('text'), '好友动态 https://weibo.com/123');
  assert.equal(params.get('media_type'), '0');

  await server.close();
});

test('weibo_web：link 没有标题时只发送 URL', async () => {
  const { server, hub } = await setup();

  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7' }, {
    segments: [{ type: 'link', url: 'https://weibo.com/123' }],
  });
  assert.equal(result.ok, true);

  const send = server.requests.find((item) => item.path === '/webim/2/direct_messages/new.json');
  assert.equal(new URLSearchParams(send.body).get('text'), 'https://weibo.com/123');

  await server.close();
});

test('weibo_web：media_type 11 链接消息入站转成文本 URL', async () => {
  const { server, hub, messages } = await setup();
  server.setContacts([{
    unread_count: 1,
    message: { text: '链接' },
    user: { id: 7, screen_name: '好友' },
  }]);
  server.setConversation('7', [{
    id: 7100,
    sender_id: 7,
    recipient_id: 42,
    sender_screen_name: '好友',
    text: '',
    media_type: 11,
    url_objects: [{ info: { url_long: 'https://weibo.com/123' } }],
    created_at: '2026-11-16 14:00:00',
  }]);

  const started = hub.startChannel('weibo_web', 'weibo-friends');
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{ type: 'text', text: 'https://weibo.com/123' }]);
  assert.equal(messages[0].messageStr, 'https://weibo.com/123');

  await stop(hub, started);
  await server.close();
});

test('weibo_web：recall_status=1 生成 message.deleted 事件', () => {
  const event = recallEventOf({
    id: 100,
    idstr: '100',
    sender_id: 7,
    recipient_id: 42,
    created_at: '2026-11-16 14:00:00',
    recall_status: 1,
  }, { selfUid: '42' });

  assert.equal(event.eventType, 'message.deleted');
  assert.equal(event.messageRef.nativeId, '100');
  assert.equal(event.conversation.kind, 'dm');
  assert.equal(event.conversation.nativeId, '7');
  assert.equal(event.occurredAt, '2026-11-16T06:00:00.000Z');
});
