import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus.mjs', import.meta.url));
const FAKE_CONTRACT = fileURLToPath(new URL('./fake-catbus-douyin.mjs', import.meta.url));
const FAKE_SELF = fileURLToPath(new URL('./fake-catbus-douyin-self.mjs', import.meta.url));

// 入站媒体落盘会下载 URL；假平台测试默认拒绝网络，成功路径由专门用例注入 fetch。
const noNetworkFetch = async () => { throw new Error('测试不访问网络'); };

function makeAccount(platform = 'xianyu') {
  return {
    id: `${platform}-acc`,
    platform,
    account: 'default',
    binPath: process.execPath,
    script: FAKE,
    credentialPath: join(tmpdir(), 'allbot-test-no-xianyu-credential.json'),
  };
}

function setup(platform = 'xianyu', deps = {}) {
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount(platform)] },
    { fetchImpl: noNetworkFetch, ...deps },
  ).find((item) => item.id === platform);
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runInbound(hub, platform = 'xianyu') {
  const result = hub.startChannel(platform, `${platform}-acc`);
  assert.equal(result.ok, true);
  await result.promise;
}

test('catbus：jsonl 私聊消息解析为统一草稿', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'x1');
  assert.ok(message);
  assert.equal(message.sessionKey, 'xianyu:dm:user-1');
  assert.equal(message.messageStr, '你好');
  assert.equal(message.sender.name, '买家');
  assert.equal(message.way, 'cli');
});

test('catbus：group: 前缀识别为群聊', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'x3');
  assert.ok(message);
  assert.equal(message.messageType, 'group');
  assert.equal(message.sessionId, 'group:g1');
});

test('catbus：图片消息转成 AMS 媒体段', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'x4');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'image');
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.mime, 'image/png');
});

test('catbus：入站图片 URL 落盘为 uploadId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-catbus-inbound-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const fetchImpl = async (url) => {
    if (String(url) === 'https://example.com/a.png') {
      return {
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        async arrayBuffer() { return Uint8Array.from(Buffer.from('catbus-image')).buffer; },
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  try {
    const { hub, messages } = setup('xianyu', { fetchImpl });
    await runInbound(hub);

    const message = messages.find((item) => item.messageId === 'x4');
    assert.ok(message);
    const media = message.segments[0].media;
    assert.equal(media.kind, 'uploadId');
    assert.match(media.uploadId, /^upl_/);
    assert.equal(media.mime, 'image/png');
    assert.equal(media.width, 10);
    assert.equal(media.height, 10);
    assert.equal(existsSync(join(dir, `${media.uploadId}.bin`)), true);
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('catbus：入站媒体下载失败保留 url 媒体', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'x4');
  assert.ok(message);
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.url, 'https://example.com/a.png');
});

test('catbus：坏行不毁整条流', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(messages.length, 3);
  assert.ok(messages.some((item) => item.messageId === 'x3'));
  assert.equal(hub.stats().rejected, 1);
});

test('catbus：缺 id 的消息交给 core 拒收，不编造 messageId', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 3);
  assert.ok(messages.every((item) => item.messageStr !== '缺 id 的消息'));
});

test('catbus：没有配置账号时仍注册四个平台，便于页面绑定第一个账号', () => {
  const providers = createCatbusProviders({ accounts: [] });
  assert.deepEqual(providers.map((provider) => provider.id).sort(), ['jd', 'taobao', 'xhs', 'xianyu']);
  for (const provider of providers) assert.deepEqual(provider.accounts.listAccountIds(), []);
});

test('catbus：每个配置了账号的平台各注册一个渠道（抖音已迁出）', () => {
  const platforms = ['xianyu', 'taobao', 'xhs', 'jd'];
  const providers = createCatbusProviders({
    binPath: 'catbus',
    accounts: platforms.map((platform) => makeAccount(platform)),
  });

  assert.deepEqual(providers.map((provider) => provider.id).sort(), [...platforms].sort());
  for (const provider of providers) {
    assert.equal(provider.way, 'cli');
    assert.equal(provider.risk, 'high');
    assert.deepEqual(provider.accounts.listAccountIds(), [`${provider.id}-acc`]);
  }
  const xhs = providers.find((provider) => provider.id === 'xhs');
  assert.deepEqual(xhs.capabilities.chatTypes, ['dm', 'group']);
});

test('catbus：配置了 douyin 账号也不会注册 douyin 渠道', () => {
  const providers = createCatbusProviders({
    binPath: 'catbus',
    accounts: [makeAccount('douyin')],
  });
  assert.deepEqual(providers.map((provider) => provider.id).sort(), ['jd', 'taobao', 'xhs', 'xianyu']);
  assert.ok(!providers.some((provider) => provider.id === 'douyin'));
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
      child.stdout.emit('data', `${JSON.stringify({ ok: true, data: { id: 'sent-media' } })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('catbus：出站解析 JSON 信封', async () => {
  const { hub } = setup();

  const result = await hub.send('xianyu', 'xianyu-acc', { messageType: 'dm', id: 'user-1' }, { text: 'ok' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-1');
});

test('catbus：出站引用段编码为引用块文本', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [makeAccount('xianyu')] },
    { spawnImpl },
  ).find((item) => item.id === 'xianyu');
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('xianyu', 'xianyu-acc', { messageType: 'dm', id: 'user-1' }, {
    segments: [
      {
        type: 'custom',
        platform: 'xianyu',
        schema: 'xianyu.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });

  assert.equal(result.ok, true);
  assert.ok(calls[0].args.includes('「引用 张三」原文收到'), calls[0].args.join(' '));
});

test('catbus：四平台 custom 引用段都编码为引用块文本', async () => {
  const peers = {
    xianyu: '47983389096',
    taobao: '100001.1-200002.1#11001',
    xhs: 'user-a',
    jd: '10086',
  };
  for (const [platform, peerId] of Object.entries(peers)) {
    const { calls, spawnImpl } = fakeSpawn();
    const provider = createCatbusProviders(
      { binPath: 'catbus', accounts: [makeAccount(platform)] },
      { spawnImpl },
    ).find((item) => item.id === platform);
    const hub = createHub();
    hub.register(provider);

    const result = await hub.send(platform, `${platform}-acc`, { messageType: 'dm', id: peerId }, {
      segments: [
        {
          type: 'custom',
          platform,
          schema: `${platform}.quote.v1`,
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
          fallbackText: '「引用 张三」原文',
        },
        { type: 'text', text: '收到' },
      ],
      text: '',
    });

    assert.equal(result.ok, true, platform);
    assert.ok(calls.length > 0, `${platform} 未启动 catbus`);
    const args = calls[0].args;
    assert.ok(args.includes('「引用 张三」原文收到'), `${platform}: ${args.join(' ')}`);
  }
});

test('catbus：网络错误可重试，风控与参数错误不可重试', async () => {
  const { hub } = setup();
  const peer = { messageType: 'dm', id: 'user-1' };

  const risk = await hub.send('xianyu', 'xianyu-acc', peer, { text: 'risk' });
  const network = await hub.send('xianyu', 'xianyu-acc', peer, { text: 'network' });
  const bad = await hub.send('xianyu', 'xianyu-acc', peer, { text: 'bad' });

  assert.equal(risk.ok, false);
  assert.equal(risk.retryable, false);
  assert.equal(network.retryable, true);
  assert.equal(bad.retryable, false);
});

// ---- catbus 现行 Message 契约（conversation_id / from / created_at / media[]{id,type,url,...}）----
// 抖音已迁到 provider-douyin；这里用 xianyu 验证所有 catbus 平台共用的解析逻辑。

function setupContract(extra = {}) {
  const account = { ...makeAccount('xianyu'), script: FAKE_CONTRACT, ...extra };
  const provider = createCatbusProviders(
    { binPath: 'catbus', accounts: [account] },
    { fetchImpl: noNetworkFetch },
  ).find((item) => item.id === 'xianyu');
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runContract(hub) {
  const result = hub.startChannel('xianyu', 'xianyu-acc');
  assert.equal(result.ok, true);
  await result.promise;
}

test('catbus 现行契约：文本消息解析出会话、发送者与时间', async () => {
  const { hub, messages } = setupContract();
  await runContract(hub);

  const message = messages.find((item) => item.messageId === 'dy-1');
  assert.ok(message);
  assert.equal(message.channel, 'xianyu');
  assert.equal(message.sessionKey, 'xianyu:dm:0:1:uid-a:uid-a');
  assert.equal(message.sender.id, 'MS4wLjABAAAA-demo-sec-uid');
  assert.equal(message.sender.name, '抖音客户');
  assert.equal(message.messageStr, '在吗');
  assert.equal(message.timestamp, '2026-11-14T10:00:00.000Z');
});

test('catbus 现行契约：图片消息映射 width/height，忽略 null 元数据', async () => {
  const { hub, messages } = setupContract();
  await runContract(hub);

  const message = messages.find((item) => item.messageId === 'dy-2');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'image');
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.url, 'https://example.com/photo.jpg');
  assert.equal(message.segments[0].media.width, 720);
  assert.equal(message.segments[0].media.height, 1280);
  assert.equal(message.segments[0].media.durationMs, undefined);
});

test('catbus 现行契约：xianyu 视频降级 unsupported，不伪造 video 段', async () => {
  const { hub, messages } = setupContract();
  await runContract(hub);

  const message = messages.find((item) => item.messageId === 'dy-3');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].nativeType, 'video');
});

test('catbus 现行契约：卡片消息转 custom 段，文本作兜底', async () => {
  const { hub, messages } = setupContract();
  await runContract(hub);

  const message = messages.find((item) => item.messageId === 'dy-4');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'custom');
  assert.equal(message.segments[0].platform, 'xianyu');
  assert.equal(message.segments[0].schema, 'xianyu.card.v1');
  assert.equal(message.segments[0].fallbackText, '商品卡片');
});

test('catbus 现行契约：未知类型落 unsupported 段，仍然入库', async () => {
  const { hub, messages } = setupContract();
  await runContract(hub);

  const message = messages.find((item) => item.messageId === 'dy-5');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].nativeType, 'other');
});

test('catbus 现行契约：缺 id 的消息由 core 拒收', async () => {
  const { hub, messages } = setupContract();
  await runContract(hub);

  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 5);
  assert.ok(messages.every((item) => item.messageStr !== '没有消息 id'));
});

test('catbus 现行契约：配置 selfId 后把自己发出的回推消息标成 outbound', async () => {
  const { hub, messages } = setupContract({
    script: FAKE_SELF,
    selfId: '3430000000000000',
  });
  await runContract(hub);

  const self = messages.find((item) => item.messageId === 'self-1');
  const peer = messages.find((item) => item.messageId === 'peer-1');
  assert.equal(self.isSelf, true);
  assert.equal(self.direction, 'outbound');
  assert.equal(peer.isSelf, false);
  assert.equal(peer.direction, 'inbound');
});

test('catbus：native 媒体无法解析时明确报 MEDIA_UNRESOLVED，不静默发送文字', async () => {
  const { hub } = setup('xianyu');
  const result = await hub.send('xianyu', 'xianyu-acc', { messageType: 'dm', id: 'conv-native' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'native',
        native: { platform: 'xianyu', connectionId: 'conn-x', id: 'media-1' },
      },
    }],
    text: '',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
});
