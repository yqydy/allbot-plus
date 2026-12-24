import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createBilibiliProviders } from '../index.js';

function fakeMediaFetch({ ok = true, bytes = Buffer.from('bili-inbound-image'), mime = 'image/jpeg' } = {}) {
  return async () => ({
    ok,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? mime : null) },
    async arrayBuffer() { return Uint8Array.from(bytes).buffer; },
  });
}

function makeAccount(overrides = {}) {
  return {
    id: 'bilibili-main',
    selfName: '我自己',
    pollSeconds: 10,
    ...overrides,
  };
}

function fakeSpawn({
  watchEvents = [
    { event: 'ready', me: 100 },
    {
      event: 'message',
      uid: 456,
      name: '测试用户',
      from: 'them',
      type: 'text',
      text: '你好',
      time: '2026-11-14T10:00:00.000Z',
      seqno: 1,
    },
  ],
  sendEnvelope = { ok: true, data: { sent: true, msg_keys: ['7001'] } },
  spawnError = null,
} = {}) {
  const calls = [];
  const imageChecks = [];

  const spawnImpl = (command, args) => {
    const call = { command, args, input: undefined };
    calls.push(call);
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === '--image' && args[index + 1]) {
        const path = args[index + 1];
        imageChecks.push({
          path,
          exists: existsSync(path),
          size: existsSync(path) ? statSync(path).size : 0,
        });
      }
    }

    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.stdin = { end: (input) => { call.input = input; } };
    child.kill = () => {
      queueMicrotask(() => child.emit('close', 0, 'SIGTERM'));
    };

    if (spawnError) {
      queueMicrotask(() => child.emit('error', spawnError));
      return child;
    }

    if (args[0] === 'dm' && args[1] === 'watch') {
      queueMicrotask(() => {
        for (const event of watchEvents) {
          child.stdout.emit('data', `${JSON.stringify(event)}\n`);
        }
      });
      return child;
    }

    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(sendEnvelope)}\n`);
      child.emit('close', sendEnvelope.ok === true ? 0 : 1);
    });
    return child;
  };

  return { calls, imageChecks, spawnImpl };
}

function setup({ account, fakeOptions, deps } = {}) {
  const fake = fakeSpawn(fakeOptions);
  const [provider] = createBilibiliProviders(
    { binPath: 'bili', accounts: [makeAccount(account)] },
    {
      spawnImpl: fake.spawnImpl,
      logger: { warn() {}, info() {}, error() {} },
      ...deps,
    },
  );
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { fake, provider, hub, messages };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function start(hub) {
  const result = hub.startChannel('bilibili', 'bilibili-main');
  assert.equal(result.ok, true);
  return result;
}

async function stop(hub, result) {
  hub.stopChannel('bilibili', 'bilibili-main');
  await result.promise;
}

test('bilibili：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createBilibiliProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'bilibili');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('bilibili：渠道自描述为 bili-cli 外部 CLI', () => {
  const { provider } = setup();

  assert.equal(provider.id, 'bilibili');
  assert.equal(provider.way, 'cli');
  assert.equal(provider.status, 'implemented');
  assert.equal(provider.risk, 'high');
  assert.equal(provider.login.kind, 'qr');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.media.inbound, ['image']);
  assert.deepEqual(provider.capabilities.media.outbound, ['image']);
  assert.deepEqual(provider.capabilities.segments.receive, ['text', 'image', 'sticker', 'custom', 'unsupported']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'image', 'custom']);
  assert.deepEqual(provider.capabilities.custom, ['bilibili.quote.v1']);
  assert.deepEqual(provider.capabilities.maxTextLength, { value: 500, unit: 'codepoints' });
  assert.match(provider.source, /github\.com\/kukemc\/bili-cli/);
});

test('bilibili：启动 bili dm watch 并解析文本消息', async () => {
  const { fake, hub, messages } = setup();
  const result = start(hub);

  await waitFor(() => messages.length === 1);
  assert.deepEqual(fake.calls[0].args, ['dm', 'watch', '--poll', '10', '--mark-read']);

  const message = messages[0];
  assert.equal(message.messageId, '456:1');
  assert.equal(message.sessionKey, 'bilibili:dm:456');
  assert.equal(message.sender.id, '456');
  assert.equal(message.sender.name, '测试用户');
  assert.equal(message.messageStr, '你好');
  assert.equal(message.direction, 'inbound');
  assert.equal(message.segments[0].type, 'text');

  await stop(hub, result);
});

test('bilibili：可配置 backlog / no-push / 不自动已读', async () => {
  const { fake, hub } = setup({
    account: {
      backlog: true,
      noPush: true,
      markRead: false,
      includeSelf: true,
      pollSeconds: 30,
      resyncSeconds: 60,
    },
  });
  const result = start(hub);

  await waitFor(() => fake.calls.length === 1);
  assert.deepEqual(fake.calls[0].args, [
    'dm', 'watch', '--poll', '30', '--backlog', '--include-self', '--no-push', '--resync', '60',
  ]);

  await stop(hub, result);
});

test('bilibili：图片事件落盘为 uploadId，分享/通知/撤回降级为 AMS 段', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-inbound-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  try {
    const { hub, messages } = setup({
      deps: { fetchImpl: fakeMediaFetch() },
      fakeOptions: {
        watchEvents: [
          { event: 'ready', me: 100 },
          {
            event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'image',
            text: '[图片] https://i0.hdslb.com/a.jpg', width: 300, height: 200,
            imageType: 'jpeg', time: '2026-11-14T10:00:01.000Z', seqno: 2,
          },
          {
            event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'video_share',
            text: '[分享视频] 合成大西瓜 BV1xx', time: '2026-11-14T10:00:02.000Z', seqno: 3,
          },
          {
            event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'notification',
            text: '系统通知', time: '2026-11-14T10:00:03.000Z', seqno: 4,
          },
          {
            event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'withdrawn',
            text: '撤回', time: '2026-11-14T10:00:04.000Z', seqno: 5,
          },
        ],
      },
    });
    const result = start(hub);
    try {
      await waitFor(() => messages.length === 4);

      const image = messages.find((message) => message.messageId === '456:2');
      assert.equal(image.segments[0].type, 'image');
      assert.equal(image.segments[0].media.kind, 'uploadId');
      assert.match(image.segments[0].media.uploadId, /^upl_[0-9a-f-]{36}$/);
      assert.equal(image.segments[0].media.width, 300);
      assert.equal(image.segments[0].media.height, 200);
      assert.equal(image.segments[0].media.mime, 'image/jpeg');
      assert.equal(existsSync(join(dir, `${image.segments[0].media.uploadId}.bin`)), true);

      const share = messages.find((message) => message.messageId === '456:3');
      assert.equal(share.segments[0].type, 'custom');
      assert.equal(share.segments[0].schema, 'bilibili.share.v1');

      const notification = messages.find((message) => message.messageId === '456:4');
      assert.equal(notification.segments[0].type, 'custom');
      assert.equal(notification.segments[0].schema, 'bilibili.notification.v1');

      const withdrawn = messages.find((message) => message.messageId === '456:5');
      assert.equal(withdrawn.direction, 'system');
      assert.equal(withdrawn.segments[0].type, 'unsupported');
      assert.equal(withdrawn.segments[0].summary, '[消息已撤回]');
    } finally {
      await stop(hub, result);
    }
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bilibili：图片下载失败时保留原 URL，不丢消息', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-inbound-fail-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  try {
    const { hub, messages } = setup({
      deps: { fetchImpl: fakeMediaFetch({ ok: false }) },
      fakeOptions: {
        watchEvents: [
          { event: 'ready', me: 100 },
          {
            event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'image',
            text: '[图片] https://i0.hdslb.com/broken.jpg', width: 300, height: 200,
            imageType: 'jpeg', time: '2026-11-14T10:00:01.000Z', seqno: 2,
          },
        ],
      },
    });
    const result = start(hub);
    try {
      await waitFor(() => messages.length === 1);
      const image = messages[0];
      assert.equal(image.segments[0].type, 'image');
      assert.equal(image.segments[0].media.kind, 'url');
      assert.equal(image.segments[0].media.url, 'https://i0.hdslb.com/broken.jpg');
    } finally {
      await stop(hub, result);
    }
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bilibili：昵称支持 name/uname/nickname，缺失回退 UID', async () => {
  const { hub, messages } = setup({
    fakeOptions: {
      watchEvents: [
        { event: 'ready', me: 100 },
        {
          event: 'message', uid: 456, uname: '别名用户', from: 'them', type: 'text',
          text: '别名', time: '2026-11-14T10:00:01.000Z', seqno: 1,
        },
        {
          event: 'message', uid: 457, from: 'them', type: 'text',
          text: '无名', time: '2026-11-14T10:00:02.000Z', seqno: 1,
        },
      ],
    },
  });
  const result = start(hub);
  await waitFor(() => messages.length === 2);

  assert.equal(messages.find((message) => message.sessionId === '456').sender.name, '别名用户');
  assert.equal(messages.find((message) => message.sessionId === '457').sender.name, '457');

  await stop(hub, result);
});

test('bilibili：type=6 自定义表情映射为 AMS sticker', async () => {
  const { hub, messages } = setup({
    fakeOptions: {
      watchEvents: [
        { event: 'ready', me: 100 },
        {
          event: 'message', uid: 456, name: '测试用户', from: 'them', type: 6,
          text: '[表情]', time: '2026-11-14T10:00:01.000Z', seqno: 1,
        },
        {
          event: 'message', uid: 456, name: '测试用户', from: 'them', type: 6,
          text: '[图片] https://i0.hdslb.com/s.webp', width: 64, height: 64,
          imageType: 'webp', time: '2026-11-14T10:00:02.000Z', seqno: 2,
        },
      ],
    },
  });
  const result = start(hub);
  await waitFor(() => messages.length === 2);

  const plain = messages.find((message) => message.messageId === '456:1');
  assert.equal(plain.segments[0].type, 'sticker');
  assert.equal(plain.segments[0].kind, 'sticker');
  assert.equal(plain.segments[0].alt, '[表情]');
  assert.equal(plain.messageStr, '[表情]');

  const media = messages.find((message) => message.messageId === '456:2');
  assert.equal(media.segments[0].type, 'sticker');
  assert.equal(media.segments[0].media.url, 'https://i0.hdslb.com/s.webp');
  assert.equal(media.segments[0].media.width, 64);
  assert.equal(media.segments[0].media.height, 64);
  assert.equal(media.segments[0].media.mime, 'image/webp');

  await stop(hub, result);
});

test('bilibili：type="sticker" 字符串入站映射 sticker，card 映射 custom', async () => {
  const { hub, messages } = setup({
    fakeOptions: {
      watchEvents: [
        { event: 'ready', me: 100 },
        {
          event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'sticker',
          kind: 'face', text: '[图片] https://i0.hdslb.com/face.png', width: 32, height: 32,
          imageType: 'png', time: '2026-11-14T10:00:01.000Z', seqno: 1,
        },
        {
          event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'card',
          text: '卡片摘要', time: '2026-11-14T10:00:02.000Z', seqno: 2,
        },
      ],
    },
  });
  const result = start(hub);
  await waitFor(() => messages.length === 2);

  const sticker = messages.find((message) => message.messageId === '456:1');
  assert.equal(sticker.segments[0].type, 'sticker');
  assert.equal(sticker.segments[0].kind, 'face');
  assert.equal(sticker.segments[0].media.url, 'https://i0.hdslb.com/face.png');
  assert.equal(sticker.segments[0].media.width, 32);

  const card = messages.find((message) => message.messageId === '456:2');
  assert.equal(card.segments[0].type, 'custom');
  assert.equal(card.segments[0].schema, 'bilibili.card.v1');
  assert.equal(card.segments[0].payload.text, '卡片摘要');
  assert.equal(card.segments[0].fallbackText, '卡片摘要');

  await stop(hub, result);
});

test('bilibili：自发消息与 B 站自动回复分别标记为 outbound / system', async () => {
  const { hub, messages } = setup({
    fakeOptions: {
      watchEvents: [
        { event: 'ready', me: 100 },
        {
          event: 'message', uid: 456, name: '测试用户', from: 'me', type: 'text',
          text: '我发的', time: '2026-11-14T10:00:01.000Z', seqno: 2,
        },
        {
          event: 'message', uid: 456, name: '测试用户', from: 'me', type: 'text',
          text: '自动回复', time: '2026-11-14T10:00:02.000Z', seqno: 3, auto_reply: true,
        },
      ],
    },
  });
  const result = start(hub);
  await waitFor(() => messages.length === 2);

  const mine = messages.find((message) => message.messageId === '456:2');
  assert.equal(mine.isSelf, true);
  assert.equal(mine.direction, 'outbound');
  assert.equal(mine.sender.id, '100');
  assert.equal(mine.sender.name, '我自己');

  const auto = messages.find((message) => message.messageId === '456:3');
  assert.equal(auto.isSelf, false);
  assert.equal(auto.direction, 'system');

  await stop(hub, result);
});

test('bilibili：type=18 系统提示标记为 system，不当作自发消息', async () => {
  const { hub, messages } = setup({
    fakeOptions: {
      watchEvents: [
        { event: 'ready', me: 100 },
        {
          event: 'message',
          uid: 456,
          name: '测试用户',
          from: 'me',
          type: 18,
          text: '[{"text":"对方主动回复或关注你前，最多发送1条消息"}]',
          time: '2026-11-14T10:00:01.000Z',
          seqno: 2,
        },
      ],
    },
  });
  const result = start(hub);
  await waitFor(() => messages.length === 1);

  const message = messages[0];
  assert.equal(message.isSelf, false);
  assert.equal(message.direction, 'system');
  assert.equal(message.messageStr, '[系统提示]');
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].summary, '[系统提示]');

  await stop(hub, result);
});

test('bilibili：缺少 seqno 的消息交给 core 拒收', async () => {
  const { hub, messages } = setup({
    fakeOptions: {
      watchEvents: [
        { event: 'ready', me: 100 },
        { event: 'message', uid: 456, name: '测试用户', from: 'them', type: 'text', text: '没有 id' },
      ],
    },
  });
  const result = start(hub);

  await waitFor(() => hub.stats().rejected === 1);
  assert.equal(messages.length, 0);

  await stop(hub, result);
});

test('bilibili：文本出站调用 bili dm send --file -', async () => {
  const { fake, hub } = setup();

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { text: '你好' },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '7001');
  assert.deepEqual(fake.calls[0].args, ['dm', 'send', '456', '--file', '-']);
  assert.equal(fake.calls[0].input, '你好');
});

test('bilibili：出站引用段编码为引用块文本', async () => {
  const { fake, hub } = setup();

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    {
      segments: [
        {
          type: 'custom',
          platform: 'bilibili',
          schema: 'bilibili.quote.v1',
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
          fallbackText: '「引用 张三」原文',
        },
        { type: 'text', text: '收到' },
      ],
      text: '',
    },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(fake.calls[0].args, ['dm', 'send', '456', '--file', '-']);
  assert.equal(fake.calls[0].input, '「引用 张三」原文收到');
});

test('bilibili：图片出站先落临时文件再传 --image', async () => {
  const { fake, hub } = setup();
  const data = Buffer.from('fake-image-bytes').toString('base64');

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    {
      segments: [{
        type: 'image',
        media: { kind: 'data', data, mime: 'image/png', filename: 'a.png' },
      }],
    },
  );

  assert.equal(result.ok, true);
  assert.equal(fake.imageChecks.length, 1);
  assert.equal(fake.imageChecks[0].exists, true);
  assert.equal(fake.imageChecks[0].size, Buffer.from('fake-image-bytes').length);
  assert.match(fake.calls[0].args.join(' '), /--image .*image-0\.png/);
});

test('bilibili：图片出站支持 uploadId 来源', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-media-'));
  const uploadId = 'upl_11111111-1111-4111-8111-111111111111';
  const bytes = Buffer.from('upload-image-bytes');
  writeFileSync(join(dir, `${uploadId}.bin`), bytes);
  writeFileSync(join(dir, `${uploadId}.json`), JSON.stringify({ mime: 'image/png', filename: 'a.png' }));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const { fake, hub } = setup();
  try {
    const result = await hub.send(
      'bilibili',
      'bilibili-main',
      { messageType: 'dm', id: '456' },
      { segments: [{ type: 'image', media: { kind: 'uploadId', uploadId } }] },
    );

    assert.equal(result.ok, true);
    assert.equal(fake.imageChecks.length, 1);
    assert.equal(fake.imageChecks[0].exists, true);
    assert.equal(fake.imageChecks[0].size, bytes.length);
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bilibili：图片出站支持 url 来源', async () => {
  const bytes = Buffer.from('url-image-bytes');
  const fetchImpl = async (url) => {
    assert.equal(url, 'https://example.com/a.png');
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
  const { fake, hub } = setup({ deps: { fetchImpl } });

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { segments: [{ type: 'image', media: { kind: 'url', url: 'https://example.com/a.png' } }] },
  );

  assert.equal(result.ok, true);
  assert.equal(fake.imageChecks.length, 1);
  assert.equal(fake.imageChecks[0].exists, true);
  assert.equal(fake.imageChecks[0].size, bytes.length);
});

test('bilibili：图片下载失败时返回 MEDIA_UNRESOLVED，不启动 dm send', async () => {
  const fetchImpl = async () => {
    throw new Error('network down');
  };
  const { fake, hub } = setup({ deps: { fetchImpl } });

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { segments: [{ type: 'image', media: { kind: 'url', url: 'https://example.com/x.png' } }] },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
  assert.equal(fake.calls.length, 0);
});

test('bilibili：允许新会话时追加 --allow-new', async () => {
  const { fake, hub } = setup({ account: { allowNew: true } });

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { text: '主动私信' },
  );

  assert.equal(result.ok, true);
  assert.ok(fake.calls[0].args.includes('--allow-new'));
});

test('bilibili：不支持的段、超长文本、过多图片在发送前拒绝', async () => {
  const { fake, hub } = setup();

  const video = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { segments: [{ type: 'video', media: { kind: 'url', url: 'https://example.com/a.mp4' } }] },
  );
  assert.equal(video.ok, false);
  assert.equal(video.code, 'UNSUPPORTED_SEGMENT');

  const long = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { text: 'a'.repeat(501) },
  );
  assert.equal(long.ok, false);
  assert.equal(long.code, 'TEXT_TOO_LONG');

  const images = Array.from({ length: 4 }, (_, index) => ({
    type: 'image',
    media: {
      kind: 'data',
      data: Buffer.from(`image-${index}`).toString('base64'),
      mime: 'image/png',
    },
  }));
  const tooMany = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { segments: images },
  );
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'TOO_MANY_IMAGES');

  assert.equal(fake.calls.length, 0);
});

test('bilibili：bili-cli 错误映射为限流/风控/鉴权/首次私信', async () => {
  const cases = [
    {
      name: 'rate_limited',
      envelope: { ok: false, error: { code: 'rate_limited', message: '还需等待 12 秒' } },
      expect: { code: 'RATE_LIMITED', retryable: true, retryAfterMs: 12_000 },
    },
    {
      name: 'risk_control',
      envelope: { ok: false, error: { code: 'risk_control', message: '触发风控' } },
      expect: { code: 'RISK_CONTROL', retryable: false },
    },
    {
      name: 'not_logged_in',
      envelope: { ok: false, error: { code: 'not_logged_in', message: '未登录' } },
      expect: { code: 'AUTH', retryable: false },
    },
    {
      name: 'need_allow_new',
      envelope: {
        ok: false,
        error: { code: 'invalid_argument', message: '对方没有给你发过私信，也不是互关好友。' },
      },
      expect: { code: 'NEED_ALLOW_NEW', retryable: false },
    },
    {
      name: 'network_error',
      envelope: { ok: false, error: { code: 'network_error', message: '连接超时' } },
      expect: { code: 'NETWORK', retryable: true, outcomeKnown: false },
    },
  ];

  for (const item of cases) {
    const { hub } = setup({ fakeOptions: { sendEnvelope: item.envelope } });
    const result = await hub.send(
      'bilibili',
      'bilibili-main',
      { messageType: 'dm', id: '456' },
      { text: '测试' },
    );
    assert.equal(result.ok, false, item.name);
    assert.equal(result.code, item.expect.code, item.name);
    assert.equal(result.retryable, item.expect.retryable, item.name);
    if (item.expect.retryAfterMs !== undefined) {
      assert.equal(result.retryAfterMs, item.expect.retryAfterMs, item.name);
    }
    if (item.expect.outcomeKnown !== undefined) {
      assert.equal(result.outcomeKnown, item.expect.outcomeKnown, item.name);
    }
  }
});

test('bilibili：找不到 bili 命令时给出安装提示且可重试', async () => {
  const { hub } = setup({
    fakeOptions: { spawnError: Object.assign(new Error('spawn bili ENOENT'), { code: 'ENOENT' }) },
  });

  const result = await hub.send(
    'bilibili',
    'bilibili-main',
    { messageType: 'dm', id: '456' },
    { text: '测试' },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UPSTREAM_UNAVAILABLE');
  assert.equal(result.retryable, true);
  assert.equal(result.outcomeKnown, true);
  assert.match(result.error, /uv tool install bili-agent/);
});

test('bilibili：watch 收到 error 事件时停止并抛错', async () => {
  const fake = fakeSpawn({
    watchEvents: [
      { event: 'ready', me: 100 },
      { event: 'error', error: { code: 'auth_expired', message: '凭证已失效' } },
    ],
  });
  const [provider] = createBilibiliProviders(
    { binPath: 'bili', accounts: [makeAccount()] },
    { spawnImpl: fake.spawnImpl, logger: { warn() {}, info() {}, error() {} } },
  );
  const controller = new AbortController();

  await assert.rejects(
    () => provider.inbound.start('bilibili-main', () => {}, controller.signal),
    /凭证已失效/,
  );
});
