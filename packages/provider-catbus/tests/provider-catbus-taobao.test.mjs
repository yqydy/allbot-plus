import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createCatbusProviders } from '../index.js';

const FAKE_TAOBAO = fileURLToPath(new URL('./fake-catbus-taobao.mjs', import.meta.url));
const CONVERSATION = '100001.1-200002.1#11001';
const UPLOAD_ID = 'upl_00000000-0000-0000-0000-000000000001';

// 入站媒体落盘会下载 URL；假平台测试默认拒绝网络，避免访问 example.com。
const noNetworkFetch = async () => { throw new Error('测试不访问网络'); };

function makeAccount() {
  return {
    id: 'taobao-acc',
    platform: 'taobao',
    account: 'default',
    binPath: process.execPath,
    script: FAKE_TAOBAO,
    // 假平台测试不读本机真实 catbus 凭证，强制回退到 catbus msg listen。
    credentialPath: fileURLToPath(new URL('./no-such-taobao-credential.json', import.meta.url)),
  };
}

function setup() {
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { fetchImpl: noNetworkFetch },
  ).find((item) => item.id === 'taobao');
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runInbound(hub) {
  const result = hub.startChannel('taobao', 'taobao-acc');
  assert.equal(result.ok, true);
  await result.promise;
}

function fakeSpawn() {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: true, data: { id: 'tb-sent-1' } })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

function withFakeSpawn() {
  const { calls, spawnImpl } = fakeSpawn();
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { spawnImpl },
  ).find((item) => item.id === 'taobao');
  const hub = createHub();
  hub.register(provider);
  return { calls, hub };
}

test('taobao：按上游 conversation_id / from / created_at 生成会话与发送者', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'tb1');
  assert.ok(message);
  assert.equal(message.sessionKey, `taobao:dm:${CONVERSATION}`);
  assert.equal(message.sessionId, CONVERSATION);
  assert.equal(message.messageStr, '在吗');
  assert.equal(message.sender.id, '200002');
  assert.equal(message.sender.name, '买家小号');
  assert.equal(message.timestamp, '2026-11-14T02:00:00.000Z');
  assert.equal(message.way, 'cli');
});

test('taobao：图片下载失败时保留 url 与宽高', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'tb2');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'image');
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.url, 'https://example.com/taobao.png');
  assert.equal(message.segments[0].media.width, 800);
  assert.equal(message.segments[0].media.height, 600);
});

test('taobao：卡片转 custom 段，未知类型转 unsupported 段', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const card = messages.find((item) => item.messageId === 'tb3');
  assert.equal(card.segments[0].type, 'custom');
  assert.equal(card.segments[0].schema, 'taobao.card.v1');
  assert.equal(card.segments[0].fallbackText, '订单卡片摘要');

  const other = messages.find((item) => item.messageId === 'tb4');
  assert.equal(other.segments[0].type, 'unsupported');
  assert.equal(other.segments[0].nativeType, 'other');
});

test('taobao：坏行不毁整条流，缺 id 仍交给 core 拒收', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(messages.length, 4);
  assert.equal(hub.stats().inbound, 4);
  assert.equal(hub.stats().rejected, 1);
  assert.ok(messages.every((item) => item.messageStr !== '缺 id 的消息'));
});

test('taobao：能力声明只有文字与图片，登录提示说明 Cookie', () => {
  const provider = createCatbusProviders({ accounts: [makeAccount()] })
    .find((item) => item.id === 'taobao');
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'image', 'custom']);
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.match(provider.login.hint, /cookie/i);
  assert.match(provider.source, /github\.com\/cv-cat\/catbus/);
});

test('taobao：回复已有会话用 --conversation', async () => {
  const { calls, hub } = withFakeSpawn();
  const peer = { messageType: 'dm', id: CONVERSATION };

  const result = await hub.send('taobao', 'taobao-acc', peer, {
    segments: [{ type: 'text', text: '回复' }],
  });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--conversation') + 1], CONVERSATION);
  assert.equal(args.includes('--item'), false);
});

test('taobao：商品链接走 --item 发起会话', async () => {
  const { calls, hub } = withFakeSpawn();
  const itemUrl = 'https://item.taobao.com/item.htm?id=654321';

  const result = await hub.send('taobao', 'taobao-acc', { messageType: 'dm', id: itemUrl }, {
    segments: [{ type: 'text', text: '请问有现货吗' }],
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].args[calls[0].args.indexOf('--item') + 1], itemUrl);
  assert.equal(calls[0].args.includes('--conversation'), false);
});

test('taobao：纯数字商品 ID 走 --item，不误判为会话', async () => {
  const { calls, hub } = withFakeSpawn();

  const result = await hub.send('taobao', 'taobao-acc', { messageType: 'dm', id: '654321' }, {
    segments: [{ type: 'text', text: '询价' }],
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].args[calls[0].args.indexOf('--item') + 1], '654321');
});

test('taobao：文字和多张图片一起发送，每张图片一个 --image', async () => {
  const { calls, hub } = withFakeSpawn();
  const peer = { messageType: 'dm', id: CONVERSATION };

  const result = await hub.send('taobao', 'taobao-acc', peer, {
    segments: [
      { type: 'text', text: '看这两张' },
      { type: 'image', media: { kind: 'url', url: 'https://example.com/a.png', mime: 'image/png', size: 1, width: 1, height: 1 } },
      { type: 'image', media: { kind: 'uploadId', uploadId: UPLOAD_ID } },
    ],
  });

  assert.equal(result.ok, true);
  const args = calls[0].args;
  assert.ok(args.includes('看这两张'));
  const imageIndexes = args.reduce((all, value, index) => (value === '--image' ? [...all, index] : all), []);
  assert.equal(imageIndexes.length, 2);
  assert.equal(args[imageIndexes[0] + 1], 'https://example.com/a.png');
  assert.match(args[imageIndexes[1] + 1], /allbot\.media[\\/].+\.bin$/);
});

test('taobao：视频在 provider 层拒绝，不启动子进程', async () => {
  const { calls, hub } = withFakeSpawn();

  const result = await hub.send('taobao', 'taobao-acc', { messageType: 'dm', id: CONVERSATION }, {
    segments: [{ type: 'video', media: { kind: 'url', url: 'https://example.com/a.mp4', mime: 'video/mp4', size: 1, width: 1, height: 1, durationMs: 1000 } }],
  });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.match(result.error, /不支持/);
  assert.equal(calls.length, 0);
});
