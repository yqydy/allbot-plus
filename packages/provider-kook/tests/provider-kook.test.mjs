import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createKookProviders } from '../index.js';
import {
  FakeKookWebSocket,
  createFakeKookFetch,
  helloFrame,
  messageEvent,
} from './fake-kook.mjs';
import { kookCardImageEvent } from './fixtures/kook-card-image-event.mjs';

const TOKEN = 'kook-token';
const ACCOUNT_ID = 'kook-main';

async function withMediaDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-kook-inbound-'));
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

function mediaResponse(bytes, contentType) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return contentType;
        if (key === 'content-length') return String(bytes.length);
        return null;
      },
    },
    arrayBuffer: async () => Buffer.from(bytes),
  };
}

function makeAccount(overrides = {}) {
  return {
    id: ACCOUNT_ID,
    token: TOKEN,
    baseUrl: 'https://kook.test',
    ...overrides,
  };
}

function setup({ account, providerDeps, fetchImpl } = {}) {
  FakeKookWebSocket.instances = [];
  const fakeFetch = fetchImpl ?? createFakeKookFetch();
  const provider = createKookProviders(
    { accounts: [makeAccount(account)] },
    {
      WebSocketImpl: FakeKookWebSocket,
      fetchImpl: fakeFetch,
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      heartbeatMs: 60_000,
      helloTimeoutMs: 100,
      ...providerDeps,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages, fetchImpl: fakeFetch };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function start(hub, index = 0) {
  const result = hub.startChannel('kook', ACCOUNT_ID);
  await waitFor(() => FakeKookWebSocket.instances.length > index);
  const socket = FakeKookWebSocket.instances[index];
  await waitFor(() => socket.frames().some((frame) => frame.s !== undefined) || socket.sent.length >= 0);
  socket.emit(helloFrame(`session-${index + 1}`));
  return { result, socket };
}

async function stop(hub, result) {
  hub.stopChannel('kook', ACCOUNT_ID);
  await result.promise;
}

test('kook：没有配置账号时仍注册渠道', () => {
  const providers = createKookProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'kook');
  assert.equal(providers[0].label, 'KOOK');
  assert.equal(providers[0].platform, 'KOOK');
  assert.equal(providers[0].way, 'official');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('kook：暴露账号配置路径与表单登录', async () => {
  const { provider } = setup();
  assert.deepEqual(provider.accounts.configPath(), ['kook', 'accounts']);

  const flow = provider.accounts.login.start();
  assert.equal(flow.kind, 'form');
  assert.ok(flow.fields.some((field) => field.name === 'token'));

  const submitted = await provider.accounts.login.submit(flow.flowId, { token: TOKEN });
  assert.equal(submitted.state, 'success');
  assert.equal(submitted.result.config.account.token, TOKEN);
});

test('kook：连接时用 Bot 鉴权头获取网关并等待 HELLO', async () => {
  const { hub, fetchImpl } = setup();
  const { result, socket } = await start(hub);

  const gateway = fetchImpl.callsTo('/api/v3/gateway/index')[0];
  assert.equal(gateway.headers.Authorization, `Bot ${TOKEN}`);
  assert.equal(gateway.url.searchParams.get('compress'), '0');
  assert.equal(socket.url, 'wss://kook.test/gateway?compress=0');

  await stop(hub, result);
});

test('kook：群聊文本入站映射为 AMS 消息', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent());
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'msg-1');
  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, 'channel-1');
  assert.equal(messages[0].sender.id, 'user-1');
  assert.equal(messages[0].sender.name, '张三');
  assert.deepEqual(messages[0].segments, [{ type: 'text', text: '你好' }]);

  await stop(hub, result);
});

test('kook：私聊使用发送者 ID 作为会话', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    channel_type: 'PERSON',
    target_id: 'bot-1',
    author_id: 'user-9',
    msg_id: 'msg-dm',
    extra: { type: 1, author: { id: 'user-9', nickname: '李四', bot: false } },
  }));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, 'user-9');
  assert.equal(messages[0].sender.id, 'user-9');

  await stop(hub, result);
});

test('kook：私聊自身消息按 outbound 入库并指向对方会话', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    sn: 1,
    channel_type: 'PERSON',
    author_id: 'bot-1',
    target_id: 'user-9',
    msg_id: 'self-dm',
    content: '我发出的',
    extra: { type: 1, author: { id: 'bot-1', nickname: '机器人', bot: true } },
  }));
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, 'user-9');
  assert.equal(messages[0].direction, 'outbound');
  assert.equal(messages[0].isSelf, true);

  await stop(hub, result);
});

test('kook：KMarkdown 入站保留 markdown 文本', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({ type: 9, content: '**加粗**', msg_id: 'msg-md' }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{ type: 'text', text: '**加粗**', format: 'markdown' }]);

  await stop(hub, result);
});

test('kook：KMarkdown 角色 @ 归一化为可读文本', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 9,
    content: '(rol)80117227(rol) 你会说话吗？',
    msg_id: 'msg-role',
    extra: {
      type: 9,
      kmarkdown: {
        mention_role_part: [{ role_id: 80117227, name: '阿斯顿撒' }],
      },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [
    { type: 'mention', kind: 'role', nativeId: '80117227', name: '阿斯顿撒' },
    { type: 'text', text: ' 你会说话吗？', format: 'markdown' },
  ]);
  assert.equal(messages[0].messageStr, '@阿斯顿撒 你会说话吗？');

  await stop(hub, result);
});

test('kook：KMarkdown 用户 @ 映射为 mention，@全体 映射为 mention_all', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 9,
    content: '(met)867079479(met) 你好 (met)all(met)',
    msg_id: 'msg-met',
    extra: {
      type: 9,
      kmarkdown: {
        mention_part: [{ id: '867079479', username: '张三' }],
      },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [
    { type: 'mention', kind: 'user', nativeId: '867079479', name: '张三' },
    { type: 'text', text: ' 你好 ', format: 'markdown' },
    { type: 'mention_all' },
  ]);

  await stop(hub, result);
});

test('kook：KMarkdown @在线 保留 scope=here', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 9,
    content: '(met)here(met) 大家看一下',
    msg_id: 'msg-here',
    extra: { type: 9, kmarkdown: {} },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [
    { type: 'mention_all', scope: 'here' },
    { type: 'text', text: ' 大家看一下', format: 'markdown' },
  ]);
  assert.equal(messages[0].messageStr, '@在线成员 大家看一下');

  await stop(hub, result);
});

test('kook：KMarkdown 频道 @ 映射为 mention kind=channel', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 9,
    content: '(chn)3792639613103747(chn) 看这里',
    msg_id: 'msg-chn',
    extra: {
      type: 9,
      kmarkdown: {
        mention_channel_part: [{ channel_id: '3792639613103747', name: '文字频道' }],
      },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [
    { type: 'mention', kind: 'channel', nativeId: '3792639613103747', name: '文字频道' },
    { type: 'text', text: ' 看这里', format: 'markdown' },
  ]);
  assert.equal(messages[0].messageStr, '#文字频道 看这里');

  await stop(hub, result);
});

test('kook：图片入站使用 URL 媒体引用', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 2,
    content: 'https://img.kook.test/a.png',
    msg_id: 'msg-img',
    extra: { type: 2, attachments: { url: 'https://img.kook.test/a.png' } },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'image',
    media: { kind: 'url', url: 'https://img.kook.test/a.png' },
  }]);

  await stop(hub, result);
});

test('kook：入站图片不带 Referer/Origin 下载并落盘为 uploadId，保留文件名/尺寸', async () => {
  await withMediaDir(async (dir) => {
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const mediaCalls = [];
    const baseFetch = createFakeKookFetch();
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://img.kook.test/cached.png') {
        const headers = init.headers ?? {};
        const headerKeys = Object.keys(headers).map((key) => key.toLowerCase());
        mediaCalls.push({ headers, headerKeys });
        // 模拟真实 KOOK CDN 热链保护：浏览器/控制台带 Referer 时 403。
        if (headerKeys.includes('referer') || headerKeys.includes('origin')) {
          return { ok: false, status: 403, headers: { get: () => null }, json: async () => ({}) };
        }
        return mediaResponse(imageBytes, 'image/png');
      }
      return baseFetch(url, init);
    };
    const { hub, messages } = setup({ fetchImpl });
    const { result, socket } = await start(hub);

    socket.emit(messageEvent({
      type: 2,
      content: 'https://img.kook.test/cached.png',
      msg_id: 'msg-img-cached',
      extra: {
        type: 2,
        attachments: {
          type: 'image',
          name: '原图.png',
          url: 'https://img.kook.test/cached.png',
          width: 640,
          height: 480,
        },
        author: { id: 'user-1', username: 'zhangsan', nickname: '张三', bot: false },
      },
    }));
    await waitFor(() => messages.length === 1);

    const segment = messages[0].segments[0];
    assert.equal(messages[0].messageStr, '[图片]');
    assert.equal(segment.type, 'image');
    assert.equal(segment.media.kind, 'uploadId');
    assert.match(segment.media.uploadId, /^upl_/);
    assert.equal(segment.media.mime, 'image/png');
    assert.equal(segment.media.size, imageBytes.length);
    assert.equal(segment.media.filename, '原图.png');
    assert.equal(segment.media.width, 640);
    assert.equal(segment.media.height, 480);
    assert.equal(existsSync(join(dir, `${segment.media.uploadId}.bin`)), true);
    assert.deepEqual(readFileSync(join(dir, `${segment.media.uploadId}.bin`)), imageBytes);

    assert.equal(mediaCalls.length, 1);
    const keys = mediaCalls[0].headerKeys;
    assert.equal(keys.includes('referer'), false);
    assert.equal(keys.includes('origin'), false);
    assert.equal(typeof mediaCalls[0].headers['user-agent'], 'string');
    assert.ok(mediaCalls[0].headers['user-agent'].length > 0);

    await stop(hub, result);
  });
});

test('kook：图片下载失败保留原 URL 并记录可读原因，不丢消息', async () => {
  await withMediaDir(async () => {
    const warnings = [];
    const baseFetch = createFakeKookFetch();
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://img.kook.test/blocked.png') {
        return { ok: false, status: 403, headers: { get: () => null }, json: async () => ({}) };
      }
      return baseFetch(url, init);
    };
    const { hub, messages } = setup({
      fetchImpl,
      providerDeps: { logger: { error() {}, warn: (message) => warnings.push(message) } },
    });
    const { result, socket } = await start(hub);

    socket.emit(messageEvent({
      type: 2,
      content: 'https://img.kook.test/blocked.png',
      msg_id: 'msg-img-blocked',
      extra: {
        type: 2,
        attachments: { type: 'image', url: 'https://img.kook.test/blocked.png' },
        author: { id: 'user-1', username: 'zhangsan', nickname: '张三', bot: false },
      },
    }));
    await waitFor(() => messages.length === 1);

    assert.equal(messages[0].messageId, 'msg-img-blocked');
    assert.equal(messages[0].messageStr, '[图片]');
    assert.deepEqual(messages[0].segments, [{
      type: 'image',
      media: { kind: 'url', url: 'https://img.kook.test/blocked.png' },
    }]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /kook 入站image媒体缓存失败/);
    assert.match(warnings[0], /img\.kook\.test/);
    assert.match(warnings[0], /HTTP 403/);
    assert.match(warnings[0], /保留原 URL/);
    assert.equal(warnings[0].includes('blocked.png'), false);

    await stop(hub, result);
  });
});

test('kook：卡片图片解析后同样落盘为 uploadId', async () => {
  await withMediaDir(async (dir) => {
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
    let downloads = 0;
    const baseFetch = createFakeKookFetch();
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://img.kook.test/card-cache.png') {
        downloads += 1;
        return mediaResponse(imageBytes, 'image/png');
      }
      return baseFetch(url, init);
    };
    const { hub, messages } = setup({ fetchImpl });
    const { result, socket } = await start(hub);

    socket.emit(messageEvent({
      type: 10,
      content: JSON.stringify([{
        type: 'card',
        modules: [{
          type: 'image-group',
          elements: [
            { type: 'image', src: 'https://img.kook.test/card-cache.png', alt: '卡片图' },
            { type: 'image', src: 'https://img.kook.test/card-cache.png', alt: '重复图' },
          ],
        }],
      }]),
      msg_id: 'msg-card-cached',
      extra: {
        type: 10,
        author: { id: 'user-1', username: 'zhangsan', nickname: '张三', bot: false },
      },
    }));
    await waitFor(() => messages.length === 1);

    assert.equal(messages[0].segments.length, 2);
    assert.equal(downloads, 1);
    const segment = messages[0].segments[0];
    assert.equal(segment.type, 'image');
    assert.equal(segment.alt, '卡片图');
    assert.equal(segment.media.kind, 'uploadId');
    assert.match(segment.media.uploadId, /^upl_/);
    assert.equal(segment.media.filename, 'card-cache.png');
    assert.equal(segment.media.mime, 'image/png');
    assert.equal(segment.media.size, imageBytes.length);
    assert.equal(existsSync(join(dir, `${segment.media.uploadId}.bin`)), true);
    assert.equal(messages[0].segments[1].media.uploadId, segment.media.uploadId);
    assert.equal(messages[0].segments[1].alt, '重复图');

    await stop(hub, result);
  });
});

test('kook：文件/音频入站 URL 同样落盘为 uploadId 并保留文件名/MIME', async () => {
  await withMediaDir(async (dir) => {
    const pdfBytes = Buffer.from('%PDF-1.4 test');
    const audioBytes = Buffer.from('audio-test-bytes');
    const baseFetch = createFakeKookFetch();
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://file.kook.test/doc.pdf') {
        return mediaResponse(pdfBytes, 'application/pdf');
      }
      if (String(url) === 'https://audio.kook.test/a.mp3') {
        return mediaResponse(audioBytes, 'audio/mpeg');
      }
      return baseFetch(url, init);
    };
    const { hub, messages } = setup({ fetchImpl });
    const { result, socket } = await start(hub);

    socket.emit(messageEvent({
      sn: 1,
      type: 4,
      content: 'https://file.kook.test/doc.pdf',
      msg_id: 'msg-file-cached',
      extra: {
        type: 4,
        attachments: { type: 'file', url: 'https://file.kook.test/doc.pdf', name: 'doc.pdf' },
        author: { id: 'user-1', username: 'zhangsan', nickname: '张三', bot: false },
      },
    }));
    socket.emit(messageEvent({
      sn: 2,
      type: 8,
      content: 'https://audio.kook.test/a.mp3',
      msg_id: 'msg-audio-cached',
      extra: {
        type: 8,
        attachments: { type: 'audio', url: 'https://audio.kook.test/a.mp3', name: 'a.mp3' },
        author: { id: 'user-1', username: 'zhangsan', nickname: '张三', bot: false },
      },
    }));
    await waitFor(() => messages.length === 2);

    const file = messages[0].segments[0];
    assert.equal(file.type, 'file');
    assert.equal(file.media.kind, 'uploadId');
    assert.equal(file.media.filename, 'doc.pdf');
    assert.equal(file.media.mime, 'application/pdf');
    assert.equal(file.media.size, pdfBytes.length);
    assert.equal(existsSync(join(dir, `${file.media.uploadId}.bin`)), true);

    const audio = messages[1].segments[0];
    assert.equal(audio.type, 'audio');
    assert.equal(audio.media.kind, 'uploadId');
    assert.equal(audio.media.filename, 'a.mp3');
    assert.equal(audio.media.mime, 'audio/mpeg');
    assert.equal(audio.media.size, audioBytes.length);
    assert.equal(existsSync(join(dir, `${audio.media.uploadId}.bin`)), true);

    await stop(hub, result);
  });
});

test('kook：AMS 能力声明与实现一致', () => {
  const { provider } = setup();

  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
  assert.deepEqual(provider.capabilities.segments.receive, [
    'text', 'mention', 'mention_all', 'image', 'video', 'audio', 'file', 'unsupported',
  ]);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'mention', 'mention_all', 'image']);
  assert.deepEqual(provider.capabilities.mentions, {
    users: true, all: true, here: true, requiresGroup: false,
  });
  assert.deepEqual(provider.capabilities.media, {
    inbound: ['image', 'video', 'audio', 'file'],
    outbound: ['image'],
  });
  assert.deepEqual(provider.capabilities.reply, { quote: true, thread: false, passive: false });
  assert.deepEqual(provider.capabilities.maxTextLength, { value: 8000, unit: 'codepoints' });
});

test('kook：视频入站保留宽高与时长', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 3,
    content: 'https://video.kook.test/a.mp4',
    msg_id: 'msg-video',
    extra: {
      type: 3,
      attachments: {
        url: 'https://video.kook.test/a.mp4', width: 640, height: 360, duration: 1000,
      },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'video',
    media: {
      kind: 'url',
      url: 'https://video.kook.test/a.mp4',
      width: 640,
      height: 360,
      durationMs: 1000,
    },
  }]);

  await stop(hub, result);
});

test('kook：文件入站保留文件名', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 4,
    content: 'https://file.kook.test/a.pdf',
    msg_id: 'msg-file',
    extra: {
      type: 4,
      attachments: { url: 'https://file.kook.test/a.pdf', name: 'a.pdf' },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'file',
    media: { kind: 'url', url: 'https://file.kook.test/a.pdf', filename: 'a.pdf' },
    filename: 'a.pdf',
  }]);

  await stop(hub, result);
});

test('kook：音频入站映射为 voice 段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 8,
    content: 'https://audio.kook.test/a.mp3',
    msg_id: 'msg-audio',
    extra: { type: 8 },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'audio',
    media: { kind: 'url', url: 'https://audio.kook.test/a.mp3' },
    audioKind: 'voice',
  }]);

  await stop(hub, result);
});

test('kook：卡片消息转 unsupported 并保留平台类型', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({ type: 10, content: '{}', msg_id: 'msg-card' }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'unsupported',
    nativeType: '10',
    summary: '[卡片消息]',
  }]);

  await stop(hub, result);
});

test('kook：卡片消息（脱敏 fixture）中的图片归一化为 image 段并保留标题/@/正文', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(kookCardImageEvent);
  await waitFor(() => messages.length === 1);

  const segments = messages[0].segments;
  assert.equal(messages[0].messageId, 'msg-card-image-0001');
  assert.equal(messages[0].messageStr.startsWith('示例卡片标题@example_other 请看这张图'), true);
  assert.equal(messages[0].messageStr.includes('底部说明'), true);
  assert.deepEqual(segments, [
    { type: 'text', text: '示例卡片标题' },
    { type: 'mention', kind: 'user', nativeId: 'user-example-02', name: 'example_other' },
    { type: 'text', text: ' 请看这张图', format: 'markdown' },
    {
      type: 'image',
      media: { kind: 'url', url: 'https://img.kook.test/card-accessory.png' },
      alt: '侧边图',
    },
    {
      type: 'image',
      media: { kind: 'url', url: 'https://img.kook.test/card-a.png' },
      alt: '图片一',
    },
    { type: 'image', media: { kind: 'url', url: 'https://img.kook.test/card-b.png' } },
    { type: 'image', media: { kind: 'url', url: 'https://img.kook.test/card-c.png' } },
    { type: 'text', text: '底部说明' },
    { type: 'image', media: { kind: 'url', url: 'https://img.kook.test/card-d.png' } },
  ]);
  assert.equal(segments.filter((segment) => segment.type === 'image').length, 5);
  assert.equal(segments.some((segment) => segment.type === 'unsupported'), false);

  await stop(hub, result);
});

test('kook：不认识的卡片结构仍降级为 unsupported，不丢消息', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 10,
    content: JSON.stringify([
      { type: 'card', modules: [{ type: 'divider' }, { type: 'countdown', endTime: 1762900000000 }] },
    ]),
    msg_id: 'msg-card-unknown',
    extra: { type: 10, author: { id: 'user-1', nickname: '张三', bot: false } },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'unsupported',
    nativeType: '10',
    summary: '[卡片消息]',
  }]);

  await stop(hub, result);
});

test('kook：卡片事件额外附带图片附件时兜底识别为 image 段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 10,
    content: '',
    msg_id: 'msg-card-attachment',
    extra: {
      type: 10,
      attachments: {
        type: 'image',
        name: 'a.png',
        url: 'https://img.kook.test/card-attachment.png',
      },
      author: { id: 'user-1', nickname: '张三', bot: false },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'image',
    media: {
      kind: 'url',
      url: 'https://img.kook.test/card-attachment.png',
      filename: 'a.png',
    },
    alt: 'a.png',
  }]);

  await stop(hub, result);
});

test('kook：卡片中的文件/视频/音频模块映射为对应媒体段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 10,
    content: JSON.stringify([{
      type: 'card',
      modules: [
        { type: 'file', src: 'https://file.kook.test/report.pdf', title: '报告.pdf' },
        { type: 'video', src: 'https://video.kook.test/clip.mp4' },
        { type: 'audio', src: 'https://audio.kook.test/song.mp3' },
      ],
    }]),
    msg_id: 'msg-card-media',
    extra: { type: 10, author: { id: 'user-1', nickname: '张三', bot: false } },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [
    {
      type: 'file',
      media: { kind: 'url', url: 'https://file.kook.test/report.pdf', filename: '报告.pdf' },
      filename: '报告.pdf',
    },
    { type: 'video', media: { kind: 'url', url: 'https://video.kook.test/clip.mp4' } },
    { type: 'audio', media: { kind: 'url', url: 'https://audio.kook.test/song.mp3' } },
  ]);

  await stop(hub, result);
});

test('kook：KMarkdown 内联图片归一化为 image 段并保留文本与 @', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({
    type: 9,
    content: '看这个 ![示意图](https://img.kook.test/inline.png) 和 (met)user-example-02(met) '
      + '再看 [img]https://img.kook.test/bb.png[/img] 以及 '
      + '<img src="https://img.kook.test/html.png" alt="x">',
    msg_id: 'msg-md-image',
    extra: {
      type: 9,
      kmarkdown: {
        mention_part: [{ id: 'user-example-02', username: 'example_other' }],
      },
      author: { id: 'user-1', nickname: '张三', bot: false },
    },
  }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [
    { type: 'text', text: '看这个 ', format: 'markdown' },
    {
      type: 'image',
      media: { kind: 'url', url: 'https://img.kook.test/inline.png' },
      alt: '示意图',
    },
    { type: 'text', text: ' 和 ', format: 'markdown' },
    { type: 'mention', kind: 'user', nativeId: 'user-example-02', name: 'example_other' },
    { type: 'text', text: ' 再看 ', format: 'markdown' },
    { type: 'image', media: { kind: 'url', url: 'https://img.kook.test/bb.png' } },
    { type: 'text', text: ' 以及 ', format: 'markdown' },
    { type: 'image', media: { kind: 'url', url: 'https://img.kook.test/html.png' } },
  ]);
  assert.equal(
    messages[0].messageStr,
    '看这个 [图片] 和 @example_other 再看 [图片] 以及 [图片]',
  );

  await stop(hub, result);
});

test('kook：未知入站类型转 unsupported，不丢消息', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({ type: 99, content: 'x', msg_id: 'msg-unknown' }));
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments, [{
    type: 'unsupported',
    nativeType: '99',
    summary: '[暂不支持的消息类型]',
  }]);
  assert.equal(messages[0].replyTo, undefined);
  assert.match(messages[0].timestamp, /Z$/);

  await stop(hub, result);
});

test('kook：群聊 directory 读取成员与角色', async () => {
  const { provider, fetchImpl } = setup();

  const directory = await provider.directory.list(ACCOUNT_ID, {
    id: 'channel-1',
    messageType: 'group',
  });

  assert.deepEqual(directory.users, [
    { id: 'bot-1', name: '阿斯顿撒', avatar: 'https://img.test/bot.png', bot: true },
    { id: 'user-9', name: '190*****285' },
  ]);
  assert.deepEqual(directory.roles, [{ id: '80117192', name: '管理员' }]);
  assert.deepEqual(directory.special, ['all', 'here']);
  assert.equal(fetchImpl.callsTo('/api/v3/channel/view').length, 1);
});

test('kook：成员目录分页合并', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    id: `user-${index}`,
    username: `用户${index}`,
    nickname: `用户${index}`,
  }));
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const ok = (data) => ({ ok: true, status: 200, json: async () => ({ code: 0, message: 'ok', data }) });
    if (parsed.pathname === '/api/v3/channel/view') return ok({ guild_id: 'guild-1' });
    if (parsed.pathname === '/api/v3/guild/user-list') {
      const page = Number(parsed.searchParams.get('page') ?? '1');
      return ok({
        items: page === 1 ? firstPage : [{ id: 'user-100', username: '最后一位' }],
        meta: { page: page, page_total: 2, page_size: 100 },
      });
    }
    if (parsed.pathname === '/api/v3/guild-role/list') return ok({ items: [] });
    return ok({});
  };
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list(ACCOUNT_ID, {
    id: 'channel-1',
    messageType: 'group',
  });
  assert.equal(directory.users.length, 101);
  assert.equal(directory.users[100].id, 'user-100');
  assert.equal(directory.truncated, undefined);
});

test('kook：私聊 directory 不返回成员/角色', async () => {
  const { provider } = setup();
  const directory = await provider.directory.list(ACCOUNT_ID, {
    id: 'user-9',
    messageType: 'dm',
  });
  assert.deepEqual(directory, { users: [], roles: [], special: [] });
});

test('kook：缺 msg_id 交给 core 拒收', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({ msg_id: undefined }));
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  await stop(hub, result);
});

test('kook：系统与其他机器人消息跳过，自身消息按 outbound 入库', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({ sn: 1, type: 255, msg_id: 'sys-1', extra: { type: 'joined_guild' } }));
  socket.emit(messageEvent({
    sn: 2,
    msg_id: 'bot-2',
    extra: { type: 1, author: { id: 'user-1', bot: true } },
  }));
  socket.emit(messageEvent({
    sn: 3,
    author_id: 'bot-1',
    msg_id: 'self-1',
    content: '自己发的',
    extra: { type: 1, author: { id: 'bot-1', nickname: '机器人', bot: true } },
  }));

  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageId, 'self-1');
  assert.equal(messages[0].direction, 'outbound');
  assert.equal(messages[0].isSelf, true);

  await stop(hub, result);
});

test('kook：群聊文本出站调用 message/create', async () => {
  const { hub, fetchImpl } = setup();
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, { text: '收到' });

  assert.equal(sent.ok, true);
  assert.equal(sent.platformMessageId, 'msg-out-1');
  const call = fetchImpl.callsTo('/api/v3/message/create')[0];
  assert.equal(call.headers.Authorization, `Bot ${TOKEN}`);
  assert.deepEqual(call.body, { target_id: 'channel-1', content: '收到', type: 1 });

  await stop(hub, result);
});

test('kook：私聊文本出站调用 direct-message/create', async () => {
  const { hub, fetchImpl } = setup();
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'user-9', messageType: 'dm' }, { text: '收到' });

  assert.equal(sent.ok, true);
  assert.equal(sent.platformMessageId, 'dm-out-1');
  const call = fetchImpl.callsTo('/api/v3/direct-message/create')[0];
  assert.deepEqual(call.body, { target_id: 'user-9', content: '收到', type: 1 });

  await stop(hub, result);
});

test('kook：出站 mention/mention_all 编码为 KMarkdown', async () => {
  const { provider, fetchImpl } = setup();

  const sent = await provider.outbound.send(ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [
      { type: 'mention', kind: 'user', nativeId: '867079479', name: '张三' },
      { type: 'text', text: ' 你好 ' },
      { type: 'mention_all' },
      { type: 'mention', kind: 'role', nativeId: '80117227', name: '阿斯顿撒' },
      { type: 'mention', kind: 'channel', nativeId: '3792639613103747', name: '文字频道' },
    ],
    text: '',
  });

  assert.equal(sent.ok, true);
  const calls = fetchImpl.callsTo('/api/v3/message/create');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.type, 9);
  assert.equal(
    calls[0].body.content,
    '(met)867079479(met) 你好 (met)all(met)(rol)80117227(rol)(chn)3792639613103747(chn)',
  );
});

test('kook：出站 @在线 编码为 (met)here(met)', async () => {
  const { provider, fetchImpl } = setup();

  const sent = await provider.outbound.send(ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [
      { type: 'mention_all', scope: 'here' },
      { type: 'text', text: ' 看一下' },
    ],
    text: '',
  });

  assert.equal(sent.ok, true);
  const calls = fetchImpl.callsTo('/api/v3/message/create');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.content, '(met)here(met) 看一下');
});

test('kook：出站引用携带 quote', async () => {
  const { hub, fetchImpl } = setup();
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [{ type: 'text', text: '收到' }],
    replyTo: { messageId: 'msg-1', mode: 'quote' },
  });

  assert.equal(sent.ok, true);
  assert.equal(fetchImpl.callsTo('/api/v3/message/create')[0].body.quote, 'msg-1');

  await stop(hub, result);
});

test('kook：Markdown 与纯文本不合并，按各自 type 发送', async () => {
  const { provider, fetchImpl } = setup();

  const sent = await provider.outbound.send(ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [
      { type: 'text', text: '**加粗**', format: 'markdown' },
      { type: 'text', text: '普通' },
    ],
    text: '**加粗**普通',
  });

  assert.equal(sent.ok, true);
  const calls = fetchImpl.callsTo('/api/v3/message/create');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.type, 9);
  assert.equal(calls[0].body.content, '**加粗**');
  assert.equal(calls[1].body.type, 1);
  assert.equal(calls[1].body.content, '普通');
});

test('kook：长文本按 8000 字符分块发送', async () => {
  const { hub, fetchImpl } = setup();
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    text: 'a'.repeat(8001),
  });

  assert.equal(sent.ok, true);
  const calls = fetchImpl.callsTo('/api/v3/message/create');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.content.length, 8000);
  assert.equal(calls[1].body.content.length, 1);

  await stop(hub, result);
});

test('kook：图片出站先上传资源再发送 URL', async () => {
  const { hub, fetchImpl } = setup();
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [{
      type: 'image',
      media: { kind: 'data', data: Buffer.from('png-bytes').toString('base64'), mime: 'image/png' },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, true);
  assert.equal(fetchImpl.callsTo('/api/v3/asset/create').length, 1);
  const call = fetchImpl.callsTo('/api/v3/message/create')[0];
  assert.deepEqual(call.body, {
    target_id: 'channel-1',
    content: 'https://img.kook.test/asset.png',
    type: 2,
  });

  await stop(hub, result);
});

test('kook：未声明的出站段返回 UNSUPPORTED_SEGMENT', async () => {
  const { provider } = setup();
  const result = await provider.outbound.send(ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [{ type: 'location', latitude: 1, longitude: 2 }],
    text: '[位置]',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
});

test('kook：发送失败返回错误码且结果已知', async () => {
  const fetchImpl = createFakeKookFetch({ sendError: { body: { code: 50001, message: 'bad request' } } });
  const { hub } = setup({ fetchImpl });
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, { text: '收到' });

  assert.equal(sent.ok, false);
  assert.equal(sent.outcomeKnown, true);
  assert.match(sent.error, /50001|bad request/);

  await stop(hub, result);
});

test('kook：网络异常标记 outcomeKnown=false', async () => {
  const base = createFakeKookFetch();
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/message/create')) throw new Error('network down');
    return base(url, init);
  };
  const { hub } = setup({ fetchImpl });
  const { result } = await start(hub);

  const sent = await hub.send('kook', ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, { text: '收到' });

  assert.equal(sent.ok, false);
  assert.equal(sent.outcomeKnown, false);

  await stop(hub, result);
});

test('kook：link 段不做静默降级，返回 UNSUPPORTED_SEGMENT', async () => {
  const { provider } = setup();
  const result = await provider.outbound.send(ACCOUNT_ID, { id: 'channel-1', messageType: 'group' }, {
    segments: [{ type: 'link', url: 'https://example.test', title: '链接' }],
    text: '链接',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
});

test('kook：网关鉴权失败时渠道失败并停止重连', async () => {
  const fetchImpl = createFakeKookFetch({
    gatewayError: { code: 40101, message: 'invalid token' },
  });
  const { hub } = setup({ fetchImpl });

  const result = hub.startChannel('kook', ACCOUNT_ID);
  await result.promise;

  assert.equal(hub.stats().failed, 1);
  assert.equal(FakeKookWebSocket.instances.length, 0);
});

test('kook：连接关闭后自动重连', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  socket.close();
  await waitFor(() => FakeKookWebSocket.instances.length >= 2);
  const second = FakeKookWebSocket.instances[1];
  await waitFor(() => second.sent.length === 0 || second.onmessage);
  second.emit(helloFrame('session-2'));

  await stop(hub, result);
});

test('kook：断线重连带 resume 参数并恢复会话', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await start(hub);

  socket.emit(messageEvent({ sn: 7, msg_id: 'msg-resume-1' }));
  await waitFor(() => messages.length === 1);

  socket.close();
  await waitFor(() => FakeKookWebSocket.instances.length >= 2);
  const second = FakeKookWebSocket.instances[1];
  const url = new URL(second.url);
  assert.equal(url.searchParams.get('resume'), '1');
  assert.equal(url.searchParams.get('sn'), '7');
  assert.equal(url.searchParams.get('session_id'), 'session-1');

  second.emit({ s: 6, d: { session_id: 'session-1' } });
  second.emit(messageEvent({ sn: 8, msg_id: 'msg-resume-2', content: '再次' }));
  await waitFor(() => messages.length === 2);

  await stop(hub, result);
});

test('kook：停止后关闭连接且不再重连', async () => {
  const { hub } = setup();
  const { result, socket } = await start(hub);

  await stop(hub, result);
  const count = FakeKookWebSocket.instances.length;
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(socket.closed, true);
  assert.equal(FakeKookWebSocket.instances.length, count);
});
