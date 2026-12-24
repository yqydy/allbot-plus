// 通用 HTTP webhook 声明的段类型契约测试：video/audio/file/location/link/custom。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createHttpProviders } from '../index.js';

function setup(accountOverrides = {}, deps = {}) {
  const account = {
    id: 'local',
    port: 0,
    path: '/inbound',
    token: '',
    replyUrl: 'http://127.0.0.1:9999/reply',
    ...accountOverrides,
  };
  const provider = createHttpProviders({ accounts: [account] }, deps)[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function start(hub, provider) {
  const result = hub.startChannel('http', 'local');
  assert.equal(result.ok, true);
  const startedAt = Date.now();
  while (Date.now() - startedAt < 2000) {
    const address = provider.inbound.address('local');
    if (address?.port) return { result, port: address.port };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('HTTP 监听没有就绪');
}

function post(port, path, body) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('http：入站附件支持 video/audio/file/location/link', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await post(port, '/inbound', {
    id: 'h-seg-1',
    conversationId: 'c-1',
    from: 'u-1',
    attachments: [
      {
        type: 'video',
        url: 'https://cdn.example/v.mp4',
        mime: 'video/mp4',
        size: 2048,
        width: 1280,
        height: 720,
        durationMs: 5000,
        caption: '演示视频',
      },
      {
        type: 'audio',
        url: 'https://cdn.example/a.mp3',
        mime: 'audio/mpeg',
        size: 512,
        durationMs: 3000,
      },
      {
        type: 'file',
        url: 'https://cdn.example/b.pdf',
        mime: 'application/pdf',
        size: 1024,
        filename: 'b.pdf',
      },
      { type: 'location', latitude: 31.2304, longitude: 121.4737, title: '上海' },
      { type: 'link', url: 'https://example.com/page', title: '示例页面' },
    ],
  });
  assert.equal(response.status, 200);

  await waitFor(() => messages.length === 1);
  const [video, audio, file, location, link] = messages[0].segments;

  assert.equal(video.type, 'video');
  assert.equal(video.media.kind, 'url');
  assert.equal(video.media.url, 'https://cdn.example/v.mp4');
  assert.equal(video.media.durationMs, 5000);
  assert.equal(video.caption, '演示视频');

  assert.equal(audio.type, 'audio');
  assert.equal(audio.media.kind, 'url');
  assert.equal(audio.media.durationMs, 3000);

  assert.equal(file.type, 'file');
  assert.equal(file.filename, 'b.pdf');
  assert.equal(file.media.kind, 'url');

  assert.equal(location.type, 'location');
  assert.equal(location.latitude, 31.2304);
  assert.equal(location.longitude, 121.4737);
  assert.equal(location.title, '上海');

  assert.equal(link.type, 'link');
  assert.equal(link.url, 'https://example.com/page');
  assert.equal(link.title, '示例页面');

  assert.equal(messages[0].media.length, 3);
  assert.equal(messages[0].direction, 'inbound');

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：入站 body.segments 原样保留 custom 与 unsupported', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await post(port, '/inbound', {
    id: 'h-seg-2',
    conversationId: 'c-1',
    from: 'u-1',
    segments: [
      {
        type: 'custom',
        platform: 'http',
        schema: 'http.card.v1',
        description: 'HTTP 卡片消息',
        payload: { title: '卡片标题' },
        fallbackText: '[卡片] 卡片标题',
      },
      { type: 'unsupported', nativeType: 'sticker', summary: '[贴纸]' },
    ],
  });

  await waitFor(() => messages.length === 1);
  assert.deepEqual(messages[0].segments.map((segment) => segment.type), ['custom', 'unsupported']);
  assert.equal(messages[0].segments[0].schema, 'http.card.v1');
  assert.equal(messages[0].segments[1].nativeType, 'sticker');

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：出站透传 video/audio/file/location/link 段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ messageId: 'r-seg' }) };
  };
  const { hub } = setup({}, { fetchImpl });

  const segments = [
    {
      type: 'video',
      media: {
        kind: 'url',
        url: 'https://cdn.example/v.mp4',
        mime: 'video/mp4',
        size: 2048,
        width: 1280,
        height: 720,
        durationMs: 5000,
      },
    },
    {
      type: 'audio',
      media: {
        kind: 'url',
        url: 'https://cdn.example/a.mp3',
        mime: 'audio/mpeg',
        size: 512,
        durationMs: 3000,
      },
    },
    {
      type: 'file',
      media: {
        kind: 'url',
        url: 'https://cdn.example/b.pdf',
        mime: 'application/pdf',
        size: 1024,
        filename: 'b.pdf',
      },
      filename: 'b.pdf',
    },
    { type: 'location', latitude: 31.2304, longitude: 121.4737, title: '上海' },
    { type: 'link', url: 'https://example.com/page', title: '示例页面' },
  ];

  const result = await hub.send(
    'http',
    'local',
    { messageType: 'dm', id: 'peer-1' },
    { segments },
  );
  assert.equal(result.ok, true);

  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.segments.map((segment) => segment.type), [
    'video', 'audio', 'file', 'location', 'link',
  ]);
  assert.equal(body.segments[0].media.url, 'https://cdn.example/v.mp4');
  assert.equal(body.segments[1].media.durationMs, 3000);
  assert.equal(body.segments[2].filename, 'b.pdf');
  assert.equal(body.segments[3].latitude, 31.2304);
  assert.equal(body.segments[4].url, 'https://example.com/page');
});

test('http：通用 webhook 在 provider 层透传 custom 段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ messageId: 'r-custom' }) };
  };
  const { provider } = setup({}, { fetchImpl });

  const custom = {
    type: 'custom',
    platform: 'http',
    schema: 'http.card.v1',
    description: 'HTTP 卡片消息',
    payload: { title: '卡片标题' },
    fallbackText: '[卡片] 卡片标题',
  };
  const result = await provider.outbound.send(
    'local',
    { messageType: 'dm', id: 'peer-1' },
    { segments: [custom] },
  );
  assert.equal(result.ok, true);

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.segments[0].type, 'custom');
  assert.equal(body.segments[0].schema, 'http.card.v1');
});

test('http：配置渠道声明 custom schema 后 hub 可发送 custom 段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ messageId: 'r-x' }) };
  };
  const [provider] = createHttpProviders({
    channels: [{
      id: 'x-demo',
      accounts: [{ id: 'acct-1', token: 't-1', replyUrl: 'http://127.0.0.1:9999/x-reply' }],
      capabilities: { custom: ['x-demo.card.v1'] },
    }],
  }, { fetchImpl });
  const hub = createHub();
  hub.register(provider);

  const custom = {
    type: 'custom',
    platform: 'x-demo',
    schema: 'x-demo.card.v1',
    description: '示例卡片消息',
    payload: { title: '卡片标题' },
    fallbackText: '[卡片] 卡片标题',
  };
  const result = await hub.send('x-demo', 'acct-1', { id: 'peer-1' }, { segments: [custom] });
  assert.equal(result.ok, true);

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.channelId, 'x-demo');
  assert.equal(body.segments[0].type, 'custom');
  assert.equal(body.segments[0].schema, 'x-demo.card.v1');
});
