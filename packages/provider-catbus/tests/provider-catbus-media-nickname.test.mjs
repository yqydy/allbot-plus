import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus-media.mjs', import.meta.url));
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=';

// 入站媒体落盘会下载 URL；假平台测试默认拒绝网络，避免访问 example.com。
const noNetworkFetch = async () => { throw new Error('测试不访问网络'); };

function makeProvider(platform, deps = {}) {
  const account = {
    id: `${platform}-main`,
    platform,
    account: 'default',
    binPath: process.execPath,
    script: FAKE,
    credentialPath: join(tmpdir(), 'allbot-test-no-catbus-credential.json'),
  };
  return createCatbusProviders(
    { binPath: 'catbus', accounts: [account] },
    { fetchImpl: noNetworkFetch, ...deps },
  ).find((item) => item.id === account.platform);
}

async function runInbound(provider) {
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  const result = hub.startChannel(provider.id, `${provider.id}-main`);
  assert.equal(result.ok, true);
  await result.promise;
  return messages;
}

function fakeSpawn(onSpawn) {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push(args);
    onSpawn?.(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: true, data: { id: 'sent-media' } })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

const EXPECTED_NICKNAMES = {
  xianyu: '闲鱼昵称',
  taobao: '淘宝昵称',
  xhs: '小红书昵称',
  jd: '京东昵称',
};

test('catbus：四平台入站 sender.name 映射平台昵称', async () => {
  for (const [platform, nickname] of Object.entries(EXPECTED_NICKNAMES)) {
    const messages = await runInbound(makeProvider(platform));
    const message = messages.find((item) => item.messageId === `${platform}-text`);
    assert.ok(message, `${platform} text missing`);
    assert.equal(message.sender.name, nickname, platform);
    assert.notEqual(message.sender.id, nickname, platform);
  }
});

test('catbus：四平台图片下载失败时保留 url 与宽高', async () => {
  for (const platform of Object.keys(EXPECTED_NICKNAMES)) {
    const messages = await runInbound(makeProvider(platform));
    const message = messages.find((item) => item.messageId === `${platform}-image`);
    assert.ok(message, `${platform} image missing`);
    assert.equal(message.segments[0].type, 'image', platform);
    assert.equal(message.segments[0].media.kind, 'url', platform);
    assert.equal(message.segments[0].media.width, 800, platform);
    assert.equal(message.segments[0].media.height, 600, platform);
  }
});

test('catbus：四平台卡片入站映射 custom 段与文本兜底', async () => {
  for (const platform of Object.keys(EXPECTED_NICKNAMES)) {
    const messages = await runInbound(makeProvider(platform));
    const message = messages.find((item) => item.messageId === `${platform}-card`);
    assert.ok(message, `${platform} card missing`);
    assert.equal(message.segments[0].type, 'custom', platform);
    assert.equal(message.segments[0].platform, platform, platform);
    assert.equal(message.segments[0].schema, `${platform}.card.v1`, platform);
    assert.equal(message.segments[0].payload.orderId, '202611140001', platform);
    assert.equal(message.segments[0].fallbackText, '订单卡片', platform);
    assert.equal(message.messageStr, '订单卡片', platform);
  }
});

test('catbus：xhs 视频入站映射 durationMs', async () => {
  const messages = await runInbound(makeProvider('xhs'));
  const message = messages.find((item) => item.messageId === 'xhs-video');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'video');
  assert.equal(message.segments[0].media.durationMs, 12500);
});

test('catbus：四平台未支持的文件类型降级 unsupported，不丢整条消息', async () => {
  for (const platform of Object.keys(EXPECTED_NICKNAMES)) {
    const messages = await runInbound(makeProvider(platform));
    const message = messages.find((item) => item.messageId === `${platform}-file`);
    assert.ok(message, `${platform} file missing`);
    assert.equal(message.segments[0].type, 'unsupported', platform);
    assert.equal(message.segments[0].nativeType, 'file', platform);
    assert.equal(message.messageStr, '文件', platform);
  }
});

test('catbus：四平台 media/segments 能力与真实映射一致', () => {
  const expected = {
    xianyu: { inbound: ['image'], outbound: ['image'], receive: ['text', 'image', 'custom', 'unsupported'], send: ['text', 'image', 'custom'] },
    taobao: { inbound: ['image'], outbound: ['image'], receive: ['text', 'image', 'custom', 'unsupported'], send: ['text', 'image', 'custom'] },
    xhs: { inbound: ['image', 'video'], outbound: [], receive: ['text', 'image', 'video', 'custom', 'unsupported'], send: ['text', 'custom'] },
    jd: { inbound: ['image'], outbound: [], receive: ['text', 'image', 'custom', 'unsupported'], send: ['text', 'custom'] },
  };
  for (const [platform, spec] of Object.entries(expected)) {
    const provider = makeProvider(platform);
    assert.deepEqual(provider.capabilities.media.inbound, spec.inbound, platform);
    assert.deepEqual(provider.capabilities.media.outbound, spec.outbound, platform);
    assert.deepEqual(provider.capabilities.segments.receive, spec.receive, platform);
    assert.deepEqual(provider.capabilities.segments.send, spec.send, platform);
  }
});

test('catbus：xianyu 图片 data 来源写成临时文件，发送后清理', async () => {
  let seenPath = null;
  let seenBytes = null;
  const { spawnImpl } = fakeSpawn((args) => {
    seenPath = args[args.indexOf('--image') + 1];
    seenBytes = existsSync(seenPath) ? readFileSync(seenPath).toString('base64') : null;
  });
  const provider = makeProvider('xianyu', { spawnImpl });
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('xianyu', 'xianyu-main', { messageType: 'dm', id: 'conv-xianyu' }, {
    segments: [{ type: 'image', media: { kind: 'data', mime: 'image/png', data: PNG } }],
  });

  assert.equal(result.ok, true);
  assert.ok(seenPath);
  assert.equal(seenBytes, PNG);
  assert.equal(existsSync(seenPath), false);
});

test('catbus：xianyu 图片 uploadId 来源解析到媒体目录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catbus-media-'));
  const id = 'upl_123e4567-e89b-12d3-a456-426614174000';
  writeFileSync(join(dir, `${id}.bin`), Buffer.from(PNG, 'base64'));
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ mime: 'image/png', filename: 'a.png' }));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  let seenPath = null;
  try {
    const { spawnImpl } = fakeSpawn((args) => {
      seenPath = args[args.indexOf('--image') + 1];
    });
    const provider = makeProvider('xianyu', { spawnImpl });
    const hub = createHub();
    hub.register(provider);
    const result = await hub.send('xianyu', 'xianyu-main', { messageType: 'dm', id: 'conv-xianyu' }, {
      segments: [{ type: 'image', media: { kind: 'uploadId', uploadId: id, mime: 'image/png' } }],
    });
    assert.equal(result.ok, true);
    assert.equal(seenPath, join(dir, `${id}.bin`));
    assert.equal(existsSync(seenPath), true);
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catbus：taobao 图片 data 出站走 --image', async () => {
  let seenPath = null;
  const { spawnImpl } = fakeSpawn((args) => {
    seenPath = args[args.indexOf('--image') + 1];
  });
  const provider = makeProvider('taobao', { spawnImpl });
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('taobao', 'taobao-main', { messageType: 'dm', id: '100001.1-200002.1#11001' }, {
    segments: [{ type: 'image', media: { kind: 'data', mime: 'image/png', data: PNG } }],
  });
  assert.equal(result.ok, true);
  assert.ok(seenPath);
});

test('catbus：xhs/jd 图片出站在 spawn 前拒绝，不静默降级', async () => {
  for (const platform of ['xhs', 'jd']) {
    let spawned = 0;
    const { spawnImpl } = fakeSpawn(() => { spawned += 1; });
    const provider = makeProvider(platform, { spawnImpl });
    const hub = createHub();
    hub.register(provider);
    const peer = platform === 'xhs'
      ? { messageType: 'dm', id: 'peer-xhs' }
      : { messageType: 'dm', id: 'vender-jd' };
    const result = await hub.send(platform, `${platform}-main`, peer, {
      segments: [{ type: 'image', media: { kind: 'url', url: 'https://example.com/a.png' } }],
    });
    assert.equal(result.ok, false, platform);
    assert.equal(result.code, 'UNSUPPORTED_SEGMENT', platform);
    assert.equal(spawned, 0, platform);
  }
});
