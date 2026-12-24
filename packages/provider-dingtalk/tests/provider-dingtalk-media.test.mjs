import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createDingtalkProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const ENDPOINT = 'wss://dingtalk.test/connect';
const UPLOAD_ID = 'upl_123e4567-e89b-12d3-a456-426614174000';

function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function bytes(body, contentType = 'application/octet-stream') {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    arrayBuffer: async () => Buffer.from(body),
  };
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

function setup({ download = 'ok', upload = 'ok', cacheFail = false } = {}) {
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
    if (url.includes('/v1.0/robot/messageFiles/download')) {
      return download === 'ok'
        ? json({ downloadUrl: 'https://cdn.test/media/1' })
        : json({ code: 'invalidParameter.downloadCode', message: 'downloadCode 无效' }, 400);
    }
    if (url.includes('/media/upload')) {
      return upload === 'ok'
        ? json({ errcode: 0, media_id: 'media-1' })
        : json({ errcode: 40004, errmsg: 'invalid media' });
    }
    if (url.includes('/v1.0/robot/groupMessages/send')
      || url.includes('/v1.0/robot/oToMessages/batchSend')) {
      return json({ processQueryKey: 'pq-1' });
    }
    if (url.includes('sendBySession')) return json({ errcode: 0 });
    if (url.startsWith('https://cdn.test/media')) {
      if (cacheFail) return { ok: false, status: 500, headers: { get: () => null } };
      const type = url.endsWith('.mp4') ? 'video/mp4' : (url.endsWith('.jpg') ? 'image/jpeg' : 'audio/mpeg');
      return bytes('media-bytes', type);
    }
    return json({ errcode: 0 });
  };

  const provider = createDingtalkProviders(
    {
      accounts: [{
        id: 'ding-main',
        clientId: 'ding-client',
        clientSecret: 'ding-secret',
        robotCode: 'robot-config',
      }],
    },
    { fetchImpl, WebSocketImpl: FakeWebSocket, reconnectBaseMs: 5, reconnectMaxMs: 10 },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages, calls, fetchImpl };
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

// 入站落盘需要稳定的媒体目录，测试结束后恢复环境并清空临时文件。
async function withMediaDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-dingtalk-inbound-'));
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

test('dingtalk 媒体：入站 picture 下载后落盘为 uploadId', async () => {
  await withMediaDir(async (dir) => {
    const { hub, messages, calls } = setup();
    const { result, socket } = await start(hub);
    try {
      socket.emit(callbackFrame(message({
        msgId: 'msg-pic',
        msgtype: 'picture',
        text: undefined,
        content: { downloadCode: 'dl-pic' },
      })));
      await waitFor(() => messages.length === 1);

      const segment = messages[0].segments[0];
      assert.equal(segment.type, 'image');
      assert.equal(segment.media.kind, 'uploadId');
      assert.match(segment.media.uploadId, /^upl_/);
      assert.equal(segment.media.url, undefined);
      assert.equal(segment.media.native, undefined);
      assert.equal(existsSync(join(dir, `${segment.media.uploadId}.bin`)), true);

      const downloadCall = calls.find((call) => call.url.includes('/v1.0/robot/messageFiles/download'));
      assert.deepEqual(JSON.parse(downloadCall.init.body), {
        downloadCode: 'dl-pic',
        robotCode: 'ding-robot',
      });
      assert.equal(downloadCall.init.headers['x-acs-dingtalk-access-token'], 'token-1');
    } finally {
      await stop(hub, result);
    }
  });
});

test('dingtalk 媒体：richText 内嵌图片也走下载并落盘', async () => {
  await withMediaDir(async (dir) => {
    const { hub, messages } = setup();
    const { result, socket } = await start(hub);
    try {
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

      const image = messages[0].segments.find((segment) => segment.type === 'image');
      assert.equal(image.media.kind, 'uploadId');
      assert.equal(existsSync(join(dir, `${image.media.uploadId}.bin`)), true);
      assert.equal(messages[0].messageStr, '看图：[图片]完');
    } finally {
      await stop(hub, result);
    }
  });
});

test('dingtalk 媒体：下载失败保留 native 引用，不丢消息', async () => {
  const { hub, messages } = setup({ download: 'fail' });
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    msgId: 'msg-file',
    msgtype: 'file',
    text: undefined,
    content: { downloadCode: 'dl-file', fileName: 'report.pdf' },
  })));
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'file');
  assert.equal(segment.media.kind, 'native');
  assert.equal(segment.media.native.id, 'dl-file');
  assert.equal(segment.media.filename, 'report.pdf');

  await stop(hub, result);
});

test('dingtalk 媒体：入站 audio / video 下载后落盘并保留时长', async () => {
  await withMediaDir(async (dir) => {
    const { hub, messages } = setup();
    const { result, socket } = await start(hub);
    try {
      socket.emit(callbackFrame(message({
        msgId: 'msg-audio',
        msgtype: 'audio',
        text: undefined,
        content: { downloadCode: 'dl-audio', recognition: '你好' },
      })));
      socket.emit(callbackFrame(message({
        msgId: 'msg-video',
        msgtype: 'video',
        text: undefined,
        content: { downloadCode: 'dl-video', duration: '5', videoType: 'mp4' },
      })));
      await waitFor(() => messages.length === 2);

      const audio = messages.find((item) => item.messageId === 'msg-audio');
      const video = messages.find((item) => item.messageId === 'msg-video');
      assert.equal(audio.segments[0].type, 'audio');
      assert.equal(audio.segments[0].media.kind, 'uploadId');
      assert.equal(audio.segments[0].audioKind, 'voice');
      assert.equal(video.segments[0].type, 'video');
      assert.equal(video.segments[0].media.kind, 'uploadId');
      assert.equal(video.segments[0].durationMs, 5000);
      assert.equal(existsSync(join(dir, `${audio.segments[0].media.uploadId}.bin`)), true);
      assert.equal(existsSync(join(dir, `${video.segments[0].media.uploadId}.bin`)), true);
    } finally {
      await stop(hub, result);
    }
  });
});

test('dingtalk 媒体：入站文件落盘为 uploadId 且保留文件名', async () => {
  await withMediaDir(async (dir) => {
    const { hub, messages } = setup();
    const { result, socket } = await start(hub);
    try {
      socket.emit(callbackFrame(message({
        msgId: 'msg-report',
        msgtype: 'file',
        text: undefined,
        content: { downloadCode: 'dl-report', fileName: 'report.pdf' },
      })));
      await waitFor(() => messages.length === 1);

      const segment = messages[0].segments[0];
      assert.equal(segment.type, 'file');
      assert.equal(segment.media.kind, 'uploadId');
      assert.equal(segment.media.filename, 'report.pdf');
      assert.equal(segment.filename, 'report.pdf');
      assert.equal(existsSync(join(dir, `${segment.media.uploadId}.bin`)), true);
    } finally {
      await stop(hub, result);
    }
  });
});

test('dingtalk 媒体：落盘失败保留临时 url，不丢消息', async () => {
  await withMediaDir(async () => {
    const { hub, messages } = setup({ cacheFail: true });
    const { result, socket } = await start(hub);
    try {
      socket.emit(callbackFrame(message({
        msgId: 'msg-cache-fail',
        msgtype: 'picture',
        text: undefined,
        content: { downloadCode: 'dl-pic' },
      })));
      await waitFor(() => messages.length === 1);

      const segment = messages[0].segments[0];
      assert.equal(segment.type, 'image');
      assert.equal(segment.media.kind, 'url');
      assert.equal(segment.media.url, 'https://cdn.test/media/1');
    } finally {
      await stop(hub, result);
    }
  });
});

test('dingtalk 媒体：缺 senderNick 时昵称回退 staffId', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(callbackFrame(message({
    msgId: 'msg-nick',
    senderNick: undefined,
    senderStaffId: 'staff-9',
  })));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].sender.id, 'staff-9');
  assert.equal(messages[0].sender.name, 'staff-9');

  await stop(hub, result);
});

test('dingtalk 媒体：data 图片上传后发 sampleImageMsg', async () => {
  const { hub, calls } = setup();
  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: Buffer.from('image-bytes').toString('base64'),
        mime: 'image/png',
        filename: 'a.png',
      },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, true);
  const upload = calls.find((call) => call.url.includes('/media/upload'));
  assert.ok(upload);
  assert.equal(upload.init.body.get('type'), 'image');
  const uploaded = upload.init.body.get('media');
  assert.equal(uploaded.name, 'a.png');
  assert.equal(uploaded.type, 'image/png');

  const send = calls.find((call) => call.url.includes('/v1.0/robot/groupMessages/send'));
  const body = JSON.parse(send.init.body);
  assert.equal(body.msgKey, 'sampleImageMsg');
  assert.deepEqual(JSON.parse(body.msgParam), { photoURL: 'media-1' });
});

test('dingtalk 媒体：url 音频上传为 voice 并发 sampleAudio', async () => {
  const { hub, calls } = setup();
  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [{
      type: 'audio',
      media: {
        kind: 'url',
        url: 'https://cdn.test/media/a.mp3',
        mime: 'audio/mpeg',
        filename: 'a.mp3',
        durationMs: 3000,
      },
      durationMs: 3000,
    }],
    text: '[语音]',
  });

  assert.equal(sent.ok, true);
  const upload = calls.find((call) => call.url.includes('/media/upload'));
  assert.equal(upload.init.body.get('type'), 'voice');

  const send = calls.find((call) => call.url.includes('/v1.0/robot/groupMessages/send'));
  const body = JSON.parse(send.init.body);
  assert.equal(body.msgKey, 'sampleAudio');
  assert.deepEqual(JSON.parse(body.msgParam), { mediaId: 'media-1', duration: '3000' });
});

test('dingtalk 媒体：uploadId 文件上传并发 sampleFile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-dingtalk-media-'));
  const previousDir = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  writeFileSync(join(dir, `${UPLOAD_ID}.bin`), Buffer.from('pdf-bytes'));
  writeFileSync(join(dir, `${UPLOAD_ID}.json`), JSON.stringify({
    mime: 'application/pdf',
    filename: 'report.pdf',
  }));

  try {
    const { hub, calls } = setup();
    const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
      segments: [{
        type: 'file',
        media: { kind: 'uploadId', uploadId: UPLOAD_ID, mime: 'application/pdf', filename: 'report.pdf' },
        filename: 'report.pdf',
      }],
      text: '[文件]',
    });

    assert.equal(sent.ok, true);
    const upload = calls.find((call) => call.url.includes('/media/upload'));
    assert.equal(upload.init.body.get('type'), 'file');
    assert.equal(upload.init.body.get('media').name, 'report.pdf');

    const send = calls.find((call) => call.url.includes('/v1.0/robot/groupMessages/send'));
    const body = JSON.parse(send.init.body);
    assert.equal(body.msgKey, 'sampleFile');
    assert.deepEqual(JSON.parse(body.msgParam), {
      mediaId: 'media-1',
      fileName: 'report.pdf',
      fileType: 'pdf',
    });
  } finally {
    if (previousDir === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dingtalk 媒体：上传失败返回明确错误且不再调用发送', async () => {
  const { hub, calls } = setup({ upload: 'fail' });
  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'data', data: Buffer.from('x').toString('base64'), mime: 'image/png', filename: 'a.png' },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'errcode_40004');
  assert.equal(sent.retryable, false);
  assert.equal(calls.some((call) => call.url.includes('/v1.0/robot/groupMessages/send')), false);
});

test('dingtalk 媒体：不支持的扩展名明确拒绝', async () => {
  const { hub, calls } = setup();
  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [{
      type: 'file',
      media: { kind: 'data', data: Buffer.from('x').toString('base64'), mime: 'application/x-msdownload', filename: 'evil.exe' },
      filename: 'evil.exe',
    }],
    text: '[文件]',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(calls.some((call) => call.url.includes('/media/upload')), false);
});

test('dingtalk 媒体：视频上传 video+封面后发 sampleVideo', async () => {
  const { hub, calls } = setup();
  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [{
      type: 'video',
      media: {
        kind: 'url',
        url: 'https://cdn.test/media/a.mp4',
        mime: 'video/mp4',
        size: 1024,
        width: 10,
        height: 10,
        durationMs: 1000,
        thumbnail: { kind: 'url', url: 'https://cdn.test/media/a-cover.jpg', mime: 'image/jpeg' },
      },
    }],
    text: '[视频]',
  });

  assert.equal(sent.ok, true);
  const uploads = calls.filter((call) => call.url.includes('/media/upload'));
  assert.deepEqual(uploads.map((call) => call.init.body.get('type')), ['video', 'image']);
  const send = calls.find((call) => call.url.includes('/v1.0/robot/groupMessages/send'));
  const body = JSON.parse(send.init.body);
  assert.equal(body.msgKey, 'sampleVideo');
  assert.deepEqual(JSON.parse(body.msgParam), {
    videoMediaId: 'media-1',
    picMediaId: 'media-1',
    duration: '1',
    videoType: 'mp4',
  });
});

test('dingtalk 媒体：视频缺封面时明确拒绝', async () => {
  const { hub, calls } = setup();
  const sent = await hub.send('dingtalk', 'ding-main', { messageType: 'group', id: 'cid-1' }, {
    segments: [{
      type: 'video',
      media: {
        kind: 'url',
        url: 'https://cdn.test/media/a.mp4',
        mime: 'video/mp4',
        size: 1024,
        width: 10,
        height: 10,
        durationMs: 1000,
      },
    }],
    text: '[视频]',
  });

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'MEDIA_UNRESOLVED');
  assert.equal(calls.some((call) => call.url.includes('/media/upload')), false);
});

test('dingtalk 媒体：native downloadCode 用账号 robotCode 换临时 URL', async () => {
  const { provider, calls } = setup();
  const result = await provider.media.fetch({
    accountId: 'ding-main',
    segment: {
      type: 'image',
      media: { kind: 'native', native: { platform: 'dingtalk', connectionId: 'dingtalk|ding-main', id: 'dl-2' } },
    },
  });
  assert.deepEqual(result, { url: 'https://cdn.test/media/1' });
  const call = calls.find((item) => item.url.includes('/messageFiles/download'));
  assert.match(String(call.init.body), /dl-2/);
});

test('dingtalk 媒体：缺少 robotCode 时不下载', async () => {
  const provider = createDingtalkProviders(
    { accounts: [{ id: 'ding-main', clientId: 'c', clientSecret: 's' }] },
    { fetchImpl: async () => json({ accessToken: 't', expireIn: 7200 }), WebSocketImpl: FakeWebSocket },
  )[0];
  const result = await provider.media.fetch({
    accountId: 'ding-main',
    segment: {
      type: 'image',
      media: { kind: 'native', native: { platform: 'dingtalk', connectionId: 'dingtalk|ding-main', id: 'dl-3' } },
    },
  });
  assert.equal(result, null);
});
