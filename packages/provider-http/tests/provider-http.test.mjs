import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

function post(port, path, body, headers = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('http：外部 directoryUrl 提供群成员目录', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      ok: true,
      json: async () => ({
        users: [{ id: 'u1', name: '张三' }],
        roles: [{ id: 'r1', name: '管理员' }],
        special: ['all', 'here'],
      }),
    };
  };
  const { provider } = setup(
    { directoryUrl: 'http://dir.test/list' },
    { fetchImpl },
  );

  const directory = await provider.directory.list('local', {
    id: 'group-1',
    messageType: 'group',
    threadId: 't1',
  });
  assert.deepEqual(directory.users, [{ id: 'u1', name: '张三' }]);
  assert.deepEqual(directory.roles, [{ id: 'r1', name: '管理员' }]);
  assert.deepEqual(directory.special, ['all', 'here']);

  const url = new URL(calls[0]);
  assert.equal(url.origin + url.pathname, 'http://dir.test/list');
  assert.equal(url.searchParams.get('conversationId'), 'group-1');
  assert.equal(url.searchParams.get('messageType'), 'group');
  assert.equal(url.searchParams.get('threadId'), 't1');
});

test('http：未配置 directoryUrl 时返回空目录', async () => {
  const { provider } = setup();
  const directory = await provider.directory.list('local', {
    id: 'group-1',
    messageType: 'group',
  });
  assert.deepEqual(directory, { users: [], roles: [], special: [] });
});

test('http：宽松字段别名转成统一草稿', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await post(port, '/inbound', {
    content: '别名文本',
    from: 'u-1',
    conversationId: 'c-9',
    id: 'h1',
    type: 'dm',
  });
  assert.equal(response.status, 200);

  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageId, 'h1');
  assert.equal(messages[0].messageStr, '别名文本');
  assert.equal(messages[0].sessionId, 'c-9');
  assert.equal(messages[0].sender.id, 'u-1');

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：附件转成 AMS 媒体段', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await post(port, '/inbound', {
    id: 'h2',
    conversationId: 'c-9',
    from: 'u-1',
    content: '看图',
    attachments: [
      {
        type: 'image',
        url: 'https://example.com/a.png',
        mime: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
      },
    ],
  });

  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].segments[0].type, 'text');
  assert.equal(messages[0].segments[1].type, 'image');
  assert.equal(messages[0].segments[1].media.kind, 'url');
  assert.equal(messages[0].media.length, 1);
  assert.equal(messages[0].direction, 'inbound');

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：配置 token 后错误 token 返回 401 且不产生消息', async () => {
  const { hub, provider, messages } = setup({ token: 'secret' });
  const { result, port } = await start(hub, provider);

  const response = await post(port, '/inbound', { text: 'hi', conversationId: 'c-1', id: 'h2' });
  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：查询参数 token 可以通过校验', async () => {
  const { hub, provider, messages } = setup({ token: 'secret' });
  const { result, port } = await start(hub, provider);

  const response = await post(port, '/inbound?token=secret', {
    text: '带查询 token',
    conversationId: 'c-1',
    id: 'h3',
  });
  assert.equal(response.status, 200);

  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageStr, '带查询 token');

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：缺 messageId 的消息交给 core 拒收', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await post(port, '/inbound', { text: '没有 id', conversationId: 'c-1' });
  assert.equal(response.status, 200);
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  hub.stopChannel('http', 'local');
  await result.promise;
});

test('http：出站 POST 到 replyUrl', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ messageId: 'r1' }) };
  };
  const { hub } = setup({}, { fetchImpl });

  const result = await hub.send('http', 'local', { messageType: 'dm', id: 'peer-1' }, { text: '回复' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'r1');
  assert.equal(calls[0].url, 'http://127.0.0.1:9999/reply');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    conversationId: 'peer-1',
    messageType: 'dm',
    text: '回复',
  });
});

test('http：出站透传 AMS 段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ messageId: 'r2' }) };
  };
  const { hub } = setup({}, { fetchImpl });
  const segments = [
    { type: 'text', text: '看图' },
    {
      type: 'image',
      media: {
        kind: 'url',
        url: 'https://example.com/a.png',
        mime: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
      },
    },
  ];

  const result = await hub.send(
    'http',
    'local',
    { messageType: 'dm', id: 'peer-1' },
    { segments, text: '看图[图片]' },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.text, '看图[图片]');
  assert.equal(body.segments[0].type, 'text');
  assert.equal(body.segments[1].type, 'image');
});

test('http：uploadId 附件转成 base64 段', async () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const dir = mkdtempSync(join(root, 'temp', 'http-media-'));
  const uploadId = 'upl_33333333-3333-3333-3333-333333333333';
  writeFileSync(join(dir, `${uploadId}.bin`), Buffer.from('png'));
  writeFileSync(join(dir, `${uploadId}.json`), JSON.stringify({
    uploadId,
    filename: 'a.png',
    mime: 'image/png',
    size: 3,
  }));

  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  try {
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push({ url, options });
      return { ok: true, json: async () => ({ messageId: 'r3' }) };
    };
    const { hub } = setup({}, { fetchImpl });

    const result = await hub.send('http', 'local', { messageType: 'dm', id: 'peer-1' }, {
      segments: [{
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId,
          mime: 'image/png',
          size: 3,
          width: 1,
          height: 1,
        },
      }],
      text: '[图片]',
    });

    assert.equal(result.ok, true);
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.segments[0].media.kind, 'data');
    assert.equal(Buffer.from(body.segments[0].media.data, 'base64').toString(), 'png');
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('http：停止后端口释放', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  hub.stopChannel('http', 'local');
  await result.promise;

  await assert.rejects(post(port, '/inbound', { text: 'after stop' }));
});

test('http：eventType=message.deleted 走事件通道，不产生消息', async () => {
  const { provider, hub, messages } = setup();
  const events = [];
  hub.onEvent((event) => events.push(event));
  const { result, port } = await start(hub, provider);
  try {
    const response = await post(port, '/inbound', {
      protocolVersion: '1.0',
      eventId: 'recall-1',
      eventType: 'message.deleted',
      messageRef: { nativeId: 'm-1' },
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      occurredAt: '2026-12-11T10:00:00.000Z',
      data: {},
    });
    assert.equal(response.status, 200);
    await waitFor(() => events.length === 1);
    assert.equal(events[0].eventType, 'message.deleted');
    assert.equal(events[0].messageRef.nativeId, 'm-1');
    assert.equal(events[0].conversation.nativeId, 'peer-1');
    assert.equal(messages.length, 0);
  } finally {
    hub.stopChannel('http', 'local');
    await result.promise;
  }
});
