import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createWeiboWebProviders } from '../index.js';
import { startWeiboWebTestServer } from './fake-weibo-web-server.mjs';

function waitFor(check, timeoutMs = 2000, context = () => '') {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - startedAt > timeoutMs) return reject(new Error(`等待超时。${context()}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 公开 pic URL 用假 fetch 提供字节，避免测试访问真实外网；其余请求交给本地假服务。
function publicImageFetch(images = {}, { fail = false } = {}) {
  return async (url, init) => {
    const key = String(url);
    if (Object.prototype.hasOwnProperty.call(images, key)) {
      if (fail) {
        return {
          ok: false,
          headers: { get: () => null },
          async arrayBuffer() { return new ArrayBuffer(0); },
        };
      }
      const { bytes, mime } = images[key];
      return {
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? mime : null) },
        async arrayBuffer() { return Uint8Array.from(bytes).buffer; },
      };
    }
    return fetch(url, init);
  };
}

async function setup(t, {
  account = {},
  deps = {},
  contacts = [],
  conversation = [],
  peerId = '7001',
} = {}) {
  const server = await startWeiboWebTestServer();
  t.after(() => server.close());
  const mediaDir = mkdtempSync(join(tmpdir(), 'weibo-web-media-'));
  const previousMediaDir = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = mediaDir;
  t.after(() => {
    if (previousMediaDir === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previousMediaDir;
    rmSync(mediaDir, { recursive: true, force: true });
  });
  server.setContacts(contacts);
  if (conversation.length > 0) server.setConversation(peerId, conversation);

  const provider = createWeiboWebProviders({
    accounts: [{
      id: 'weibo-friends',
      cookie: 'SUB=ok',
      uid: '42',
      apiOrigin: server.apiOrigin,
      ...account,
    }],
  }, {
    logger: { error() {} },
    pollIntervalMs: 20,
    retryDelayMs: 20,
    requestTimeoutMs: 1000,
    mediaDir,
    mediaOrigin: server.apiOrigin,
    ...deps,
  })[0];

  const hub = createHub({ logger: { error() {} } });
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { server, provider, hub, messages, mediaDir, peerId };
}

async function start(hub) {
  const started = hub.startChannel('weibo_web', 'weibo-friends');
  return { started };
}

async function stop(hub, started) {
  hub.stopChannel('weibo_web', 'weibo-friends');
  await started.promise;
}

test('weibo_web 昵称：contacts remark > screen_name > name > id', async (t) => {
  const remarkContact = {
    unread_count: 1,
    message: { text: 'x' },
    user: { id: 7001, remark: '备注名', screen_name: '微博昵称', name: '名字' },
  };
  const { hub, messages, server } = await setup(t, {
    contacts: [remarkContact],
    conversation: [{
      id: 1001,
      sender_id: 7001,
      recipient_id: 42,
      text: '你好',
      media_type: 0,
      created_at: '2026-11-16 14:00:00',
    }],
  });
  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].sender.name, '备注名');
  await stop(hub, started);
});

test('weibo_web 昵称：没有备注时用 screen_name，再没有则回退 uid', async (t) => {
  const screenContact = {
    unread_count: 1,
    message: { text: 'x' },
    user: { id: 7002, screen_name: '昵称', name: '名字' },
  };
  const idContact = {
    unread_count: 1,
    message: { text: 'x' },
    user: { id: 7003 },
  };
  const { hub, messages, server } = await setup(t, {
    contacts: [screenContact, idContact],
    conversation: [
      { id: 2001, sender_id: 7002, recipient_id: 42, text: 'screen', media_type: 0, created_at: '2026-11-16 14:01:00' },
    ],
    peerId: '7002',
  });
  // 需要分别设置两个会话
  server.setConversation('7003', [{
    id: 2002,
    sender_id: 7003,
    recipient_id: 42,
    text: 'id',
    media_type: 0,
    created_at: '2026-11-16 14:02:00',
  }]);
  const { started } = await start(hub);
  await waitFor(() => messages.length === 2);
  const byPeer = new Map(messages.map((message) => [message.sessionId, message]));
  assert.equal(byPeer.get('7002').sender.name, '昵称');
  assert.equal(byPeer.get('7003').sender.name, '7003');
  await stop(hub, started);
});

test('weibo_web 媒体：入站公开 pic_infos URL 落盘为 uploadId', async (t) => {
  const publicUrl = 'https://wx1.sinaimg.cn/large/a.jpg';
  const { hub, messages, server, mediaDir } = await setup(t, {
    contacts: [{ unread_count: 1, message: { text: '图' }, user: { id: 7001, screen_name: '好友' } }],
    deps: {
      fetchImpl: publicImageFetch({
        [publicUrl]: { bytes: Buffer.from('weibo-public-image'), mime: 'image/jpeg' },
      }),
    },
    conversation: [{
      id: 3001,
      sender_id: 7001,
      recipient_id: 42,
      text: '',
      media_type: 1,
      pic_infos: [{ original_pic: publicUrl }],
      created_at: '2026-11-16 14:03:00',
    }],
  });
  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].segments.length, 1);
  assert.equal(messages[0].segments[0].type, 'image');
  const media = messages[0].segments[0].media;
  assert.equal(media.kind, 'uploadId');
  assert.match(media.uploadId, /^upl_[0-9a-f-]{36}$/);
  assert.equal(media.mime, 'image/jpeg');
  assert.equal(process.env.ALLBOT_MEDIA_DIR, mediaDir);
  assert.equal(existsSync(join(mediaDir, `${media.uploadId}.bin`)), true);
  await stop(hub, started);
});

test('weibo_web 媒体：公开 pic URL 下载失败保留原 URL，不丢消息', async (t) => {
  const publicUrl = 'https://wx1.sinaimg.cn/large/broken.jpg';
  const { hub, messages, server } = await setup(t, {
    contacts: [{ unread_count: 1, message: { text: '坏图' }, user: { id: 7001, screen_name: '好友' } }],
    deps: {
      fetchImpl: publicImageFetch({ [publicUrl]: { bytes: Buffer.from('x'), mime: 'image/jpeg' } }, { fail: true }),
    },
    conversation: [{
      id: 3002,
      sender_id: 7001,
      recipient_id: 42,
      text: '',
      media_type: 1,
      pic_infos: [{ original_pic: publicUrl }],
      created_at: '2026-11-16 14:03:01',
    }],
  });
  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].segments[0].type, 'image');
  assert.deepEqual(messages[0].segments[0].media, { kind: 'url', url: publicUrl });
  await stop(hub, started);
});

test('weibo_web 媒体：入站 att_ids 用 Cookie 下载并落盘为 uploadId', async (t) => {
  const { hub, messages, server, mediaDir } = await setup(t, {
    contacts: [{ unread_count: 1, message: { text: '附件图' }, user: { id: 7001, screen_name: '好友' } }],
    conversation: [{
      id: 4001,
      sender_id: 7001,
      recipient_id: 42,
      text: '',
      media_type: 1,
      att_ids: ['fid-1'],
      created_at: '2026-11-16 14:04:00',
    }],
  });
  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'image');
  assert.equal(segment.media.kind, 'uploadId');
  assert.match(segment.media.uploadId, /^upl_[0-9a-f-]{36}$/);
  assert.equal(segment.media.mime, 'image/png');
  assert.ok(segment.media.size > 0);
  assert.equal(existsSync(join(mediaDir, `${segment.media.uploadId}.bin`)), true);
  const meta = JSON.parse(readFileSync(join(mediaDir, `${segment.media.uploadId}.json`), 'utf8'));
  assert.equal(meta.mime, 'image/png');
  await stop(hub, started);
});

test('weibo_web 媒体：入站附件下载失败降级为 unsupported', async (t) => {
  const { hub, messages, server } = await setup(t, {
    contacts: [{ unread_count: 1, message: { text: '坏图' }, user: { id: 7001, screen_name: '好友' } }],
    conversation: [{
      id: 5001,
      sender_id: 7001,
      recipient_id: 42,
      text: '',
      media_type: 1,
      att_ids: ['missing-1'],
      created_at: '2026-11-16 14:05:00',
    }],
  });
  const { started } = await start(hub);
  await waitFor(
    () => messages.length === 1,
    2000,
    () => JSON.stringify(server.requests.map((item) => ({ path: item.path, search: item.search }))),
  );
  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'image');
  assert.deepEqual(
    messages[0].segments[0].extensions['weibo-web.attachments'].value.fids,
    ['missing-1'],
  );
  await stop(hub, started);
});

test('weibo_web 媒体：视频/语音入站降级为 unsupported', async (t) => {
  const { hub, messages, server } = await setup(t, {
    contacts: [{ unread_count: 1, message: { text: '媒体' }, user: { id: 7001, screen_name: '好友' } }],
    conversation: [{
      id: 6001,
      sender_id: 7001,
      recipient_id: 42,
      text: '',
      media_type: 10,
      created_at: '2026-11-16 14:06:00',
    }],
  });
  const { started } = await start(hub);
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'video');
  await stop(hub, started);
});

test('weibo_web 媒体：出站 uploadId 图片可上传并发送', async (t) => {
  const { hub, server, mediaDir } = await setup(t);
  const uploadId = 'upl_11111111-1111-1111-1111-111111111111';
  writeFileSync(join(mediaDir, `${uploadId}.bin`), Buffer.from('png-bytes'));
  writeFileSync(join(mediaDir, `${uploadId}.json`), JSON.stringify({
    uploadId,
    filename: 'a.png',
    mime: 'image/png',
    size: 9,
  }));

  const result = await hub.send('weibo_web', 'weibo-friends', { id: '7001' }, {
    segments: [{ type: 'image', media: { kind: 'uploadId', uploadId } }],
  });
  assert.equal(result.ok, true);
  assert.equal(server.requests.some((item) => item.path === '/webim/uploadx.json'), true);
  const send = server.requests.find((item) => item.path === '/webim/2/direct_messages/new.json');
  const params = new URLSearchParams(send.body);
  assert.equal(params.get('media_type'), '1');
  assert.equal(params.get('fids'), 'fid-1');
});

test('weibo_web 媒体：出站 url 图片可下载后上传；下载失败返回 MEDIA_UNRESOLVED', async (t) => {
  const { hub, server } = await setup(t);

  const ok = await hub.send('weibo_web', 'weibo-friends', { id: '7001' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: `${server.origin}/image.png`, mime: 'image/png' },
    }],
  });
  assert.equal(ok.ok, true);
  assert.equal(server.requests.some((item) => item.path === '/webim/uploadx.json'), true);

  const failed = await hub.send('weibo_web', 'weibo-friends', { id: '7001' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: `${server.origin}/missing.png` },
    }],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'MEDIA_UNRESOLVED');
});

test('weibo_web 能力：只声明实际支持的单聊文本/图片', async () => {
  const provider = createWeiboWebProviders({
    accounts: [{ id: 'weibo-friends', cookie: 'SUB=ok' }],
  })[0];
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.media, { inbound: ['image'], outbound: ['image'] });
  assert.deepEqual(provider.capabilities.segments.receive, ['text', 'image', 'unsupported']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'link', 'image', 'custom']);
  assert.equal(provider.capabilities.segments.receive.includes('video'), false);
  assert.equal(provider.capabilities.segments.receive.includes('file'), false);
  assert.equal(provider.capabilities.segments.receive.includes('audio'), false);
});
