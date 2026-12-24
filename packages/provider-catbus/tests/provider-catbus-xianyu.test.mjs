import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createCatbusProviders } from '../index.js';

// 闲鱼专属契约测试：假 catbus 按 catbus-cli 0.3.0 的真实 JSONL 输出，
// 覆盖 conversation_id / from / created_at / media 字段，避免只测自造字段。
const FAKE = fileURLToPath(new URL('./fake-catbus-xianyu.mjs', import.meta.url));

// 入站媒体落盘会下载 URL；假平台测试默认拒绝网络，避免访问阿里图床。
const noNetworkFetch = async () => { throw new Error('测试不访问网络'); };

function makeAccount() {
  return {
    id: 'xianyu-acc',
    platform: 'xianyu',
    account: 'default',
    binPath: process.execPath,
    script: FAKE,
    // 不让测试读到本机真实的 catbus 登录态，否则会走唤醒/轮询路径。
    credentialPath: join(tmpdir(), 'allbot-test-no-xianyu-credential.json'),
  };
}

function setup() {
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { fetchImpl: noNetworkFetch },
  ).find((item) => item.id === 'xianyu');
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runInbound(hub) {
  const result = hub.startChannel('xianyu', 'xianyu-acc');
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
      child.stdout.emit('data', `${JSON.stringify({ ok: true, data: { id: 'sent-media' } })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('xianyu：catbus 现行契约的文本消息生成正确会话与发送者', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xy-1');
  assert.ok(message);
  assert.equal(message.channel, 'xianyu');
  assert.equal(message.way, 'cli');
  assert.equal(message.messageType, 'dm');
  assert.equal(message.sessionKey, 'xianyu:dm:47983389096');
  assert.equal(message.sender.id, '2202640918079');
  assert.equal(message.sender.name, '闲鱼买家');
  assert.equal(message.messageStr, '这个还在吗');
  assert.equal(message.timestamp, '2026-11-14T10:00:00.000Z');
  assert.deepEqual(message.segments, [{ type: 'text', text: '这个还在吗' }]);
});

test('xianyu：图片下载失败时把 catbus media 映射为 url 图片段', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xy-2');
  assert.ok(message);
  assert.equal(message.messageStr, '[图片]');
  assert.equal(message.segments[0].type, 'image');
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.url, 'https://img.alicdn.com/bao/uploaded/i1/demo.jpg');
  assert.equal(message.segments[0].media.width, 800);
  assert.equal(message.segments[0].media.height, 600);
});

test('xianyu：交易卡片转 custom 段，摘要作兜底文字', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xy-3');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'custom');
  assert.equal(message.segments[0].platform, 'xianyu');
  assert.equal(message.segments[0].schema, 'xianyu.card.v1');
  assert.equal(message.segments[0].fallbackText, '卖家已发货，待付款');
  assert.equal(message.messageStr, '卖家已发货，待付款');
});

test('xianyu：缺 id 的消息由 core 拒收，坏行不毁整条流', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(hub.stats().inbound, 3);
  assert.equal(hub.stats().rejected, 1);
  assert.ok(messages.every((item) => item.messageStr !== '没有消息 id'));
  assert.ok(messages.some((item) => item.messageId === 'xy-3'));
});

test('xianyu：能力声明为私聊，只支持文字和图片', () => {
  const [provider] = createCatbusProviders({ binPath: 'catbus', accounts: [makeAccount()] });
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.media.inbound, ['image']);
  assert.deepEqual(provider.capabilities.media.outbound, ['image']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'image', 'custom']);
  assert.equal(provider.risk, 'high');
});

test('xianyu：出站按会话发送文字和图片，带 --conversation / --image', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { spawnImpl },
  )[0];
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('xianyu', 'xianyu-acc', { messageType: 'dm', id: '47983389096' }, {
    segments: [
      { type: 'text', text: '还在的' },
      { type: 'image', media: { kind: 'url', url: 'https://example.com/goods.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
    ],
    text: '还在的',
  });

  assert.equal(result.ok, true);
  const args = calls[0].args;
  assert.ok(args.includes('--conversation'));
  assert.equal(args[args.indexOf('--conversation') + 1], '47983389096');
  assert.equal(args[args.indexOf('--image') + 1], 'https://example.com/goods.jpg');
  // 测试账号带 script 覆盖，平台参数在脚本路径之后
  assert.equal(args[1], 'xianyu');
});

test('xianyu：多张图片出站每张一个 --image', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { spawnImpl },
  )[0];
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('xianyu', 'xianyu-acc', { messageType: 'dm', id: '47983389096' }, {
    segments: [
      { type: 'image', media: { kind: 'url', url: 'https://example.com/1.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
      { type: 'image', media: { kind: 'url', url: 'https://example.com/2.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
    ],
    text: '[图片]',
  });

  assert.equal(result.ok, true);
  const args = calls[0].args;
  const imageValues = args.flatMap((value, index) => (value === '--image' ? [args[index + 1]] : []));
  assert.deepEqual(imageValues, ['https://example.com/1.jpg', 'https://example.com/2.jpg']);
});

test('xianyu：出站 JSON 信封取平台 messageId', async () => {
  const { hub } = setup();
  const result = await hub.send('xianyu', 'xianyu-acc', { messageType: 'dm', id: '47983389096' }, { text: '你好' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-xy-1');
});

test('xianyu：风控不可重试，网络错误可重试', async () => {
  const { hub } = setup();
  const peer = { messageType: 'dm', id: '47983389096' };

  const risk = await hub.send('xianyu', 'xianyu-acc', peer, { text: 'risk' });
  const network = await hub.send('xianyu', 'xianyu-acc', peer, { text: 'network' });

  assert.equal(risk.ok, false);
  assert.equal(risk.code, 'RISK_CONTROL');
  assert.equal(risk.retryable, false);
  assert.equal(network.ok, false);
  assert.equal(network.retryable, true);
});
