import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus-xhs.mjs', import.meta.url));

function makeAccount() {
  return {
    id: 'xhs-acc',
    platform: 'xhs',
    account: 'default',
    selfId: 'self-1',
    binPath: process.execPath,
    script: FAKE,
  };
}

function setup(deps = {}) {
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    deps,
  ).find((item) => item.id === 'xhs');
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runInbound(hub) {
  const result = hub.startChannel('xhs', 'xhs-acc');
  assert.equal(result.ok, true);
  await result.promise;
}

test('xhs：现行 Message 契约解析出会话、发送者与时间', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xhs-1');
  assert.ok(message);
  assert.equal(message.channel, 'xhs');
  assert.equal(message.way, 'cli');
  assert.equal(message.messageType, 'dm');
  assert.equal(message.sessionKey, 'xhs:dm:user-a');
  assert.equal(message.sender.id, 'user-a');
  assert.equal(message.sender.name, '小红书客户');
  assert.equal(message.messageStr, '你好');
  assert.equal(message.timestamp, '2026-11-14T10:00:00.000Z');
  assert.equal(message.direction, 'inbound');
});

test('xhs：单聊自发消息按会话 id 与发送者 id 识别为 outbound', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xhs-2');
  assert.ok(message);
  assert.equal(message.isSelf, true);
  assert.equal(message.direction, 'outbound');
  assert.equal(message.sessionId, 'user-b');
});

test('xhs：group: 前缀识别为群聊', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xhs-3');
  assert.ok(message);
  assert.equal(message.messageType, 'group');
  assert.equal(message.sessionId, 'group:g-1');
  assert.equal(message.direction, 'inbound');
});

test('xhs：群聊里配置的 selfId 能识别自发消息', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xhs-6');
  assert.ok(message);
  assert.equal(message.messageType, 'group');
  assert.equal(message.isSelf, true);
  assert.equal(message.direction, 'outbound');
});

test('xhs：图片消息没有媒体 URL 时降级为 unsupported 段，不丢整条消息', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xhs-4');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].nativeType, 'image');
});

test('xhs：卡片消息转 custom 段，文本作兜底', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'xhs-5');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'custom');
  assert.equal(message.segments[0].platform, 'xhs');
  assert.equal(message.segments[0].schema, 'xhs.card.v1');
  assert.equal(message.segments[0].fallbackText, '商品卡片');
});

test('xhs：缺 id 的消息交给 core 拒收，坏行不毁流', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 6);
  assert.ok(messages.every((item) => item.messageStr !== '没有消息 id'));
});

test('xhs：能力声明为群聊只读、出站纯文本', () => {
  const { provider } = setup();

  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
  assert.deepEqual(provider.capabilities.media.inbound, ['image', 'video']);
  assert.deepEqual(provider.capabilities.media.outbound, []);
  assert.deepEqual(provider.capabilities.segments.receive, ['text', 'image', 'video', 'custom', 'unsupported']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'custom']);
  assert.match(provider.source, /github\.com\/cv-cat\/catbus/);
});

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
      child.stdout.emit('data', `${JSON.stringify({ ok: true, data: { id: 'sent-xhs-1' } })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('xhs：群聊会话拒绝发送，且不启动 catbus 子进程', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const { hub } = setup({ spawnImpl });

  const result = await hub.send('xhs', 'xhs-acc', { messageType: 'group', id: 'group:g-1' }, { text: '群回复' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(result.retryable, false);
  assert.equal(calls.length, 0);
});

test('xhs：只有 messageType=group、没有 group: 前缀时也拒绝发送', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const { hub } = setup({ spawnImpl });

  const result = await hub.send('xhs', 'xhs-acc', { messageType: 'group', id: 'g-1' }, { text: '群回复' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(calls.length, 0);
});

test('xhs：单聊发送走 --conversation，并解析平台 messageId', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const { hub } = setup({ spawnImpl });

  const result = await hub.send('xhs', 'xhs-acc', { messageType: 'dm', id: 'user-a' }, { text: '收到' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-xhs-1');
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--conversation') + 1], 'user-a');
  assert.equal(args[args.indexOf('-a') + 1], 'default');
  assert.ok(args.includes('-o') && args[args.indexOf('-o') + 1] === 'json');
});

test('xhs：风控不可重试，网络错误可重试', async () => {
  const { hub } = setup();
  const peer = { messageType: 'dm', id: 'user-a' };

  const risk = await hub.send('xhs', 'xhs-acc', peer, { text: 'risk' });
  const network = await hub.send('xhs', 'xhs-acc', peer, { text: 'network' });

  assert.equal(risk.ok, false);
  assert.equal(risk.retryable, false);
  assert.equal(risk.code, 'RISK_CONTROL');
  assert.equal(network.retryable, true);
});
