import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createCatbusProviders } from '../index.js';
import { JD_SOURCE, jdPlatformMeta, jdSendTargetError } from '../src/jd.js';

const FAKE_JD = fileURLToPath(new URL('./fake-catbus-jd.mjs', import.meta.url));

// 入站媒体落盘会下载 URL；假平台测试默认拒绝网络，避免访问 example.com。
const noNetworkFetch = async () => { throw new Error('测试不访问网络'); };

function makeAccount(extra = {}) {
  return {
    id: 'jd-acc',
    platform: 'jd',
    account: 'default',
    binPath: process.execPath,
    script: FAKE_JD,
    ...extra,
  };
}

function setup(extra = {}) {
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount(extra)] },
    { fetchImpl: noNetworkFetch },
  ).find((item) => item.id === 'jd');
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runInbound(hub) {
  const result = hub.startChannel('jd', 'jd-acc');
  assert.equal(result.ok, true);
  await result.promise;
}

test('jd：现行契约的文本消息解析出商家会话、客服发送者与时间', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'jd-1');
  assert.ok(message);
  assert.equal(message.channel, 'jd');
  assert.equal(message.sessionKey, 'jd:dm:10086');
  assert.equal(message.sender.id, 'shop-waiter-pin');
  assert.equal(message.sender.name, '京东客服');
  assert.equal(message.messageStr, '请问什么时候发货？');
  assert.equal(message.timestamp, '2026-11-14T10:00:00.000Z');
  assert.equal(message.direction, 'inbound');
  assert.equal(message.isSelf, false);
});

test('jd：系统消息标成 system，保留 unsupported 段但不冒充客户消息', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'jd-2');
  assert.ok(message);
  assert.equal(message.direction, 'system');
  assert.equal(message.isSelf, false);
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].nativeType, 'other');
  assert.match(message.messageStr, /会话建立/);
});

test('jd：配置 selfId 后，自己发出的 echoed 消息标成 outbound', async () => {
  const { hub, messages } = setup({ selfId: 'me-pin' });
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'jd-3');
  assert.ok(message);
  assert.equal(message.direction, 'outbound');
  assert.equal(message.isSelf, true);
});

test('jd：未配置 selfId 时不能凭空判断自发消息，按 inbound 处理', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'jd-3');
  assert.ok(message);
  assert.equal(message.direction, 'inbound');
  assert.equal(message.isSelf, false);
});

test('jd：图片下载失败仍落 image 段并保留 url（出站能力另行限制）', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'jd-5');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'image');
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.url, 'https://example.com/jd.jpg');
  assert.equal(message.segments[0].media.width, 800);
  assert.equal(message.segments[0].media.height, 600);
});

test('jd：缺 id 的消息由 core 拒收，不编造 messageId', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 4);
  assert.ok(messages.every((item) => item.messageStr !== '没有消息 id'));
});

test('jd：能力声明是仅私聊、只发文本', () => {
  const provider = createCatbusProviders({ binPath: 'catbus', accounts: [makeAccount()] })
    .find((item) => item.id === 'jd');
  assert.equal(provider.source, JD_SOURCE);
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.media, { inbound: ['image'], outbound: [] });
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'custom']);
  assert.deepEqual(provider.capabilities.segments.receive, jdPlatformMeta.segments.receive);
});

test('jd：出站图片在 spawn 前拒绝，不偷偷降级成文本', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    throw new Error('不应 spawn');
  };
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { spawnImpl },
  ).find((item) => item.id === 'jd');
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('jd', 'jd-acc', { messageType: 'dm', id: '10086' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: 'https://example.com/a.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 },
    }],
    text: '[图片]',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  assert.equal(result.retryable, false);
  assert.equal(calls.length, 0);
});

test('jd：文本出站回填 conversation_id，命令带 --conversation 且不带 --to', async () => {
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
      child.stdout.emit('data', `${JSON.stringify({ ok: true, data: { id: 'sent-jd-1' } })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount()] },
    { spawnImpl },
  ).find((item) => item.id === 'jd');
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('jd', 'jd-acc', { messageType: 'dm', id: '10086' }, {
    segments: [{ type: 'text', text: '收到，马上处理' }],
    text: '收到，马上处理',
  });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-jd-1');
  const args = calls[0].args;
  assert.ok(args.includes('--conversation'));
  assert.equal(args[args.indexOf('--conversation') + 1], '10086');
  assert.ok(!args.includes('--to'));
  assert.ok(!args.includes('--image'));
});

test('jd：真子进程出站解析 JSON 信封并取 platformMessageId', async () => {
  const { hub } = setup();

  const result = await hub.send('jd', 'jd-acc', { messageType: 'dm', id: '10086' }, { text: '收到' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-jd-1');
});

test('jd：缺少会话目标时提前返回 INVALID_TARGET', () => {
  assert.equal(jdSendTargetError('10086'), null);
  const error = jdSendTargetError('');
  assert.equal(error.ok, false);
  assert.equal(error.code, 'INVALID_TARGET');
  assert.equal(error.retryable, false);
});

test('jd：风控不可重试，网络错误可重试', async () => {
  const { hub } = setup();
  const peer = { messageType: 'dm', id: '10086' };

  const risk = await hub.send('jd', 'jd-acc', peer, { text: 'risk' });
  const network = await hub.send('jd', 'jd-acc', peer, { text: 'network' });

  assert.equal(risk.ok, false);
  assert.equal(risk.code, 'RISK_CONTROL');
  assert.equal(risk.retryable, false);
  assert.equal(network.ok, false);
  assert.equal(network.code, 'NETWORK');
  assert.equal(network.retryable, true);
});
