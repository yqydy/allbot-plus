// 微博声明的入站/出站段类型契约测试：这里覆盖主测试未涉及的段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createWeiboProviders } from '../index.js';
import { FakeWebSocket } from './fake-weibo-ws.mjs';

const ACCOUNT = Object.freeze({
  id: 'weibo-main',
  appId: 'app-1',
  appSecret: 'secret-1',
});

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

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

function setup() {
  FakeWebSocket.reset();
  const fetchImpl = async () => jsonResponse({
    code: 0,
    data: { uid: 42, token: 'tok-1', expire_in: 3600 },
  });
  const provider = createWeiboProviders(
    { accounts: [ACCOUNT] },
    {
      fetchImpl,
      WebSocketImpl: FakeWebSocket,
      logger: { error() {} },
      reconnectBaseMs: 5,
      reconnectMaxMs: 20,
      pingIntervalMs: 20,
      pongTimeoutMs: 200,
      sendChunkDelayMs: 1,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { hub, messages };
}

async function start(hub) {
  const started = hub.startChannel('weibo', 'weibo-main');
  await waitFor(() => FakeWebSocket.instances.length === 1);
  return { started, socket: FakeWebSocket.instances[0] };
}

async function stop(hub, started) {
  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
}

test('weibo：link 出站段编码为「标题 + URL」文本', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{ type: 'link', url: 'https://example.com/post', title: '微博帖子' }],
  });
  assert.equal(result.ok, true);

  const frame = socket.frames().find((item) => item.type === 'send_message');
  assert.equal(frame.payload.toUserId, 'u-1');
  assert.equal(frame.payload.text, '微博帖子 https://example.com/post');

  await stop(hub, started);
});

test('weibo：link 没有标题时只发送 URL', async () => {
  const { hub } = setup();
  const { started, socket } = await start(hub);

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-1' }, {
    segments: [{ type: 'link', url: 'https://example.com/post' }],
  });
  assert.equal(result.ok, true);

  const frame = socket.frames().find((item) => item.type === 'send_message');
  assert.equal(frame.payload.text, 'https://example.com/post');

  await stop(hub, started);
});

test('weibo：超大 base64 媒体落盘为 uploadId，不再降级 [图片]', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-weibo-media-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);
  try {
    socket.emit({
      type: 'message',
      payload: {
        messageId: 'm-big-image',
        fromUserId: 'u-1',
        timestamp: 1750000200,
        input: [{
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_image',
            filename: 'big.png',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: Buffer.alloc(300_000, 7).toString('base64'),
            },
          }],
        }],
      },
    });
    await waitFor(() => messages.length === 1);
    assert.equal(messages[0].segments[0].type, 'image');
    assert.equal(messages[0].segments[0].media.kind, 'uploadId');
    assert.ok(existsSync(join(dir, `${messages[0].segments[0].media.uploadId}.bin`)));
  } finally {
    await stop(hub, started);
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('weibo：入站 input_image/input_file 的 URL 来源保留为 url 媒体', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-url-media',
      fromUserId: 'u-1',
      timestamp: 1750000100,
      input: [{
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_image',
            filename: 'a.png',
            source: {
              type: 'url',
              media_type: 'image/png',
              url: 'https://cdn.example/a.png',
            },
          },
          {
            type: 'input_file',
            filename: 'b.pdf',
            source: {
              type: 'url',
              media_type: 'application/pdf',
              url: 'https://cdn.example/b.pdf',
            },
          },
        ],
      }],
    },
  });

  await waitFor(() => messages.length === 1);
  const [image, file] = messages[0].segments;
  assert.equal(image.type, 'image');
  assert.deepEqual(image.media, {
    kind: 'url',
    url: 'https://cdn.example/a.png',
    mime: 'image/png',
    filename: 'a.png',
  });
  assert.equal(file.type, 'file');
  assert.deepEqual(file.media, {
    kind: 'url',
    url: 'https://cdn.example/b.pdf',
    mime: 'application/pdf',
    filename: 'b.pdf',
  });
  assert.equal(messages[0].media[0].kind, 'url');
  assert.equal(messages[0].media[1].kind, 'url');

  await stop(hub, started);
});

test('weibo：未知 input 段降级为 unsupported，不静默丢弃', async () => {
  const { hub, messages } = setup();
  const { started, socket } = await start(hub);

  socket.emit({
    type: 'message',
    payload: {
      messageId: 'm-unknown-part',
      fromUserId: 'u-1',
      timestamp: 1750000101,
      input: [{
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_video',
            source: { type: 'url', url: 'https://cdn.example/v.mp4' },
          },
        ],
      }],
    },
  });

  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'input_video');
  assert.match(messages[0].segments[0].summary, /暂不支持/);

  await stop(hub, started);
});
