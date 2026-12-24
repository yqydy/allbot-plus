import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCipheriv } from 'node:crypto';
import { spawn as spawnProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createDouyinProviders, decryptDouyinImage } from '../index.js';
import { chooseSendAddress } from '../../../scripts/douyin-bridge/address.mjs';

const FAKE = fileURLToPath(new URL('./fake-douyin-bridge.mjs', import.meta.url));

function makeAccount() {
  return {
    id: 'douyin-main',
    selfId: '3430000000000000',
    accountsDir: 'temp/fake-douyin-accounts',
  };
}

// 入站媒体落盘会下载 URL；假平台测试默认拒绝网络，成功路径由专门用例注入 fetch。
const noNetworkFetch = async () => { throw new Error('测试不访问网络'); };

function setup(deps = {}) {
  const [provider] = createDouyinProviders({
    accounts: [makeAccount()],
    nodePath: process.execPath,
    bridgePath: FAKE,
  }, { sendRetryDelayMs: 1, fetchImpl: noNetworkFetch, ...deps });
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function runInbound(hub) {
  const result = hub.startChannel('douyin', 'douyin-main');
  assert.equal(result.ok, true);
  await result.promise;
}

test('douyin：bridge 文本消息解析为 AMS 草稿', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-1');
  assert.ok(message);
  assert.equal(message.channel, 'douyin');
  assert.equal(message.sessionKey, 'douyin:dm:0:1:peer:3430000000000000');
  assert.equal(message.sender.id, 'peer');
  assert.equal(message.sender.name, '抖音客户');
  assert.equal(message.messageStr, '您好');
  assert.equal(message.segments[0].type, 'text');
  assert.equal(message.direction, 'inbound');
});

test('douyin：图片下载失败时保留 URL 与宽高', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-2');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'image');
  assert.equal(message.segments[0].media.kind, 'url');
  assert.equal(message.segments[0].media.url, 'https://example.com/photo.jpg');
  assert.equal(message.segments[0].media.width, 720);
  assert.equal(message.segments[0].media.height, 1280);
  assert.equal(message.segments[0].media.size, 2048);
});

test('douyin：入站图片 URL 落盘为 uploadId', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'allbot-douyin-inbound-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
  const fetchImpl = async (url) => {
    if (String(url) === 'https://example.com/photo.jpg') {
      return {
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
        async arrayBuffer() { return Uint8Array.from(jpeg).buffer; },
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  try {
    const { hub, messages } = setup({ fetchImpl });
    await runInbound(hub);

    const message = messages.find((item) => item.messageId === 'dy-2');
    assert.ok(message);
    const media = message.segments[0].media;
    assert.equal(media.kind, 'uploadId');
    assert.match(media.uploadId, /^upl_/);
    assert.equal(media.mime, 'image/jpeg');
    assert.match(media.filename, /\.jpg$/);
    assert.equal(media.width, 720);
    assert.equal(media.height, 1280);
    assert.equal(existsSync(resolve(dir, `${media.uploadId}.bin`)), true);
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

function encryptDouyinImage(bytes, skeyHex) {
  const iv = Buffer.alloc(12, 7);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(skeyHex, 'hex'), iv);
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
}

function spawnEvents(events) {
  const calls = [];
  const script = [
    "const mode = process.env.FAKE_DOUYIN_MODE;",
    "const events = JSON.parse(process.env.FAKE_DOUYIN_EVENTS || '[]');",
    "if (mode === 'listen') { for (const event of events) process.stdout.write(`${JSON.stringify(event)}\\n`); process.exit(0); }",
    "process.stdout.write(`${JSON.stringify({ ok: true })}\\n`);",
    "process.exit(0);",
  ].join('\n');
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    return spawnProcess(process.execPath, ['-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        FAKE_DOUYIN_MODE: args.includes('listen') ? 'listen' : 'other',
        FAKE_DOUYIN_EVENTS: JSON.stringify(events),
      },
    });
  };
  return { calls, spawnImpl };
}

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

test('douyin：AES-256-GCM 图片解密与失败原因可读', () => {
  const skey = 'ab'.repeat(32);
  const encrypted = encryptDouyinImage(JPEG_MAGIC, skey);
  assert.deepEqual(decryptDouyinImage(encrypted, skey), JPEG_MAGIC);
  assert.throws(() => decryptDouyinImage(encrypted, 'not-a-skey'), /密钥（skey）缺失或格式不正确/);
  assert.throws(() => decryptDouyinImage(encrypted, 'cd'.repeat(32)), /解密失败/);
  assert.throws(() => decryptDouyinImage(Buffer.from('short'), skey), /数据不完整/);
});

test('douyin：入站图片按 skey 解密、按字节嗅探 MIME/扩展名且不泄漏 skey', async () => {
  const skey = 'ab'.repeat(32);
  const encrypted = encryptDouyinImage(JPEG_MAGIC, skey);
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => 'application/octet-stream' },
    async arrayBuffer() { return Uint8Array.from(encrypted).buffer; },
  });
  const dir = mkdtempSync(resolve(tmpdir(), 'allbot-douyin-decrypt-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  try {
    const { spawnImpl } = spawnEvents([
      { type: 'ready', uid: '3430000000000000' },
      {
        type: 'message',
        id: 'dy-image',
        conversationId: '0:1:peer:3430000000000000',
        conversationType: 1,
        senderUid: 'peer',
        senderName: '抖音客户',
        createTime: '1794625300',
        text: '[图片]',
        content: {
          kind: 'image',
          text: '[图片]',
          width: 10,
          height: 20,
          size: encrypted.length,
          imageUrl: 'https://example.com/encrypted.jpg',
          imageId: 'oid-1',
          imageSkey: skey,
        },
      },
    ]);
    const [provider] = createDouyinProviders(
      { accounts: [makeAccount()], bridgePath: FAKE },
      { spawnImpl, fetchImpl },
    );
    const hub = createHub();
    hub.register(provider);
    const messages = [];
    hub.onMessage((message) => messages.push(message));
    const started = hub.startChannel('douyin', 'douyin-main');
    assert.equal(started.ok, true);
    await started.promise;

    const message = messages.find((item) => item.messageId === 'dy-image');
    assert.ok(message);
    assert.equal(message.segments[0].type, 'image');
    const media = message.segments[0].media;
    assert.equal(media.kind, 'uploadId');
    assert.equal(media.mime, 'image/jpeg');
    assert.match(media.filename, /\.jpg$/);
    assert.deepEqual(readFileSync(resolve(dir, `${media.uploadId}.bin`)), JPEG_MAGIC);
    assert.equal(JSON.stringify(messages).includes(skey), false, 'skey 不得进入消息/日志/持久化字段');
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

const HEIC_MAGIC = Buffer.from([
  0, 0, 0, 24,
  ...Buffer.from('ftyp'), ...Buffer.from('heic'), ...Buffer.from('mif1'), ...Buffer.from('heic'),
  0, 0, 0, 0,
]);

test('douyin：HEIC 原图 + 备选 JPEG → 优先选浏览器可解码的 JPEG', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'allbot-douyin-heic-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const skey = 'ef'.repeat(32);
  const heicEncrypted = encryptDouyinImage(HEIC_MAGIC, skey);
  const jpegEncrypted = encryptDouyinImage(JPEG_MAGIC, skey);
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(new URL(String(url)).pathname);
    const bytes = String(url).endsWith('origin.heic') ? heicEncrypted : jpegEncrypted;
    return {
      ok: true,
      headers: { get: () => 'application/octet-stream' },
      async arrayBuffer() { return Uint8Array.from(bytes).buffer; },
    };
  };
  try {
    const { spawnImpl } = spawnEvents([
      { type: 'ready', uid: '3430000000000000' },
      {
        type: 'message',
        id: 'dy-image-candidates',
        conversationId: '0:1:peer:3430000000000000',
        conversationType: 1,
        senderUid: 'peer',
        senderName: '抖音客户',
        createTime: '1794625300',
        text: '[图片]',
        content: {
          kind: 'image',
          text: '[图片]',
          width: 1440,
          height: 3168,
          imageUrl: 'https://example.com/origin.heic',
          imageUrls: ['https://example.com/origin.heic', 'https://example.com/large.jpg'],
          imageId: 'oid-heic',
          imageSkey: skey,
        },
      },
    ]);
    const [provider] = createDouyinProviders(
      { accounts: [makeAccount()], bridgePath: FAKE },
      { spawnImpl, fetchImpl },
    );
    const hub = createHub();
    hub.register(provider);
    const messages = [];
    hub.onMessage((message) => messages.push(message));
    const started = hub.startChannel('douyin', 'douyin-main');
    assert.equal(started.ok, true);
    await started.promise;

    const message = messages.find((item) => item.messageId === 'dy-image-candidates');
    assert.ok(message);
    assert.equal(message.segments.length, 1);
    assert.equal(message.segments[0].type, 'image');
    const media = message.segments[0].media;
    assert.equal(media.kind, 'uploadId');
    assert.equal(media.mime, 'image/jpeg');
    assert.match(media.filename, /\.jpg$/);
    assert.deepEqual(readFileSync(resolve(dir, `${media.uploadId}.bin`)), JPEG_MAGIC);
    assert.deepEqual(fetched, ['/origin.heic', '/large.jpg'], '应依次尝试候选地址');
    assert.equal(JSON.stringify(messages).includes(skey), false);
    assert.equal(JSON.stringify(messages).includes('large.jpg'), false, '候选 URL 不进入消息/持久化字段');
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin：只有 HEIC 时保留原文件并给可读说明，不伪装成可显示图片', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'allbot-douyin-heic-only-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const skey = 'ef'.repeat(32);
  const heicEncrypted = encryptDouyinImage(HEIC_MAGIC, skey);
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => 'application/octet-stream' },
    async arrayBuffer() { return Uint8Array.from(heicEncrypted).buffer; },
  });
  try {
    const { spawnImpl } = spawnEvents([
      { type: 'ready', uid: '3430000000000000' },
      {
        type: 'message',
        id: 'dy-image-heic-only',
        conversationId: '0:1:peer:3430000000000000',
        conversationType: 1,
        senderUid: 'peer',
        senderName: '抖音客户',
        createTime: '1794625300',
        text: '[图片]',
        content: {
          kind: 'image',
          text: '[图片]',
          width: 1440,
          height: 3168,
          imageUrl: 'https://example.com/origin.heic',
          imageUrls: ['https://example.com/origin.heic'],
          imageId: 'oid-heic-only',
          imageSkey: skey,
        },
      },
    ]);
    const [provider] = createDouyinProviders(
      { accounts: [makeAccount()], bridgePath: FAKE },
      { spawnImpl, fetchImpl },
    );
    const hub = createHub();
    hub.register(provider);
    const messages = [];
    hub.onMessage((message) => messages.push(message));
    const started = hub.startChannel('douyin', 'douyin-main');
    assert.equal(started.ok, true);
    await started.promise;

    const message = messages.find((item) => item.messageId === 'dy-image-heic-only');
    assert.ok(message);
    assert.equal(message.segments.some((segment) => segment.type === 'image'), false,
      'HEIC 不得作为 image 段交给浏览器 <img> 解码');
    assert.equal(message.segments.length, 2);
    assert.equal(message.segments[0].type, 'unsupported');
    assert.match(message.segments[0].summary, /HEIC/);
    assert.match(message.segments[0].summary, /浏览器暂不支持/);
    const file = message.segments[1];
    assert.equal(file.type, 'file');
    assert.equal(file.media.kind, 'uploadId');
    assert.equal(file.media.mime, 'image/heic');
    assert.match(file.filename, /\.heic$/);
    assert.deepEqual(readFileSync(resolve(dir, `${file.media.uploadId}.bin`)), HEIC_MAGIC);
    assert.equal(JSON.stringify(messages).includes(skey), false);
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin：缺 skey 或解密失败时给出可读错误，不落盘伪图片', async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'allbot-douyin-decrypt-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const skey = 'ab'.repeat(32);
  const encrypted = encryptDouyinImage(JPEG_MAGIC, skey);
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => 'application/octet-stream' },
    async arrayBuffer() { return Uint8Array.from(encrypted).buffer; },
  });
  try {
    for (const [label, imageSkey, pattern] of [
      ['缺 skey', undefined, /缺少解密密钥（skey）/],
      ['错误 skey', 'cd'.repeat(32), /解密失败/],
    ]) {
      const { spawnImpl } = spawnEvents([
        { type: 'ready', uid: '3430000000000000' },
        {
          type: 'message',
          id: `dy-${label}`,
          conversationId: '0:1:peer:3430000000000000',
          conversationType: 1,
          senderUid: 'peer',
          senderName: '抖音客户',
          createTime: '1794625300',
          text: '[图片]',
          content: {
            kind: 'image',
            text: '[图片]',
            imageUrl: `https://example.com/${encodeURIComponent(label)}.jpg`,
            imageId: 'oid-2',
            ...(imageSkey ? { imageSkey } : {}),
          },
        },
      ]);
      const [provider] = createDouyinProviders(
        { accounts: [makeAccount()], bridgePath: FAKE },
        { spawnImpl, fetchImpl },
      );
      const hub = createHub();
      hub.register(provider);
      const messages = [];
      hub.onMessage((message) => messages.push(message));
      const started = hub.startChannel('douyin', 'douyin-main');
      assert.equal(started.ok, true);
      await started.promise;
      const message = messages.find((item) => item.messageId === `dy-${label}`);
      assert.ok(message, label);
      assert.equal(message.segments[0].type, 'unsupported', label);
      assert.equal(message.segments[0].nativeType, 'image', label);
      assert.match(message.segments[0].summary, pattern, label);
    }
    assert.deepEqual(readdirSync(dir), [], '不得把密文写成图片文件');
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin：视频没有可访问 URL，降级 unsupported', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-4');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].nativeType, 'video');
});

test('douyin：文件入站映射 native 媒体、文件名与大小', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-5');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'file');
  assert.equal(message.segments[0].filename, '报告.pdf');
  assert.equal(message.segments[0].media.kind, 'native');
  assert.equal(message.segments[0].media.native.id, 'tok_file_1');
  assert.equal(message.segments[0].media.native.connectionId, 'douyin|douyin-main');
  assert.equal(message.segments[0].media.size, 1234);
  assert.equal(message.segments[0].media.filename, '报告.pdf');
});

test('douyin：链接入站映射 link 段', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-6');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'link');
  assert.equal(message.segments[0].url, 'https://example.com/item/1');
  assert.equal(message.segments[0].title, '商品链接');
});

test('douyin：用户名片入站映射 custom 段', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-8');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'custom');
  assert.equal(message.segments[0].platform, 'douyin');
  assert.equal(message.segments[0].schema, 'douyin.userCard.v1');
  assert.deepEqual(message.segments[0].payload, { uid: 'peer', name: '抖音客户' });
  assert.equal(message.segments[0].fallbackText, '[用户名片]');
});

test('douyin：非 http(s) 链接降级 custom，保留原始文本兜底', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-9');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'custom');
  assert.equal(message.segments[0].schema, 'douyin.link.v1');
  assert.deepEqual(message.segments[0].payload, { url: 'ftp://example.com/item/1', title: null });
  assert.equal(message.segments[0].fallbackText, '分享标题');
});

test('douyin：音频入站降级 unsupported', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-7');
  assert.ok(message);
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.segments[0].nativeType, 'audio');
});

test('douyin：ready 里的 uid 用于识别自消息', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  const message = messages.find((item) => item.messageId === 'dy-3');
  assert.ok(message);
  assert.equal(message.isSelf, true);
  assert.equal(message.direction, 'outbound');
});

test('douyin：缺 messageId 交给 core 拒收', async () => {
  const { hub, messages } = setup();
  await runInbound(hub);

  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 9);
  assert.ok(messages.every((item) => item.messageStr !== '没有消息 id'));
});

test('douyin：能力声明与上游 source', () => {
  const [provider] = createDouyinProviders({ accounts: [makeAccount()], bridgePath: FAKE });
  assert.equal(provider.way, 'protocol');
  assert.equal(provider.risk, 'high');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
  assert.deepEqual(provider.capabilities.media.inbound, ['image', 'file']);
  assert.deepEqual(provider.capabilities.media.outbound, ['image', 'file']);
  assert.deepEqual(provider.capabilities.segments.receive, ['text', 'image', 'file', 'link', 'custom', 'unsupported']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'image', 'file', 'custom']);
  assert.deepEqual(provider.capabilities.custom, ['douyin.quote.v1']);
  assert.match(provider.source, /github\.com\/lemonade-lab\/alemonjs/);
});

test('douyin：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createDouyinProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'douyin');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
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
      child.stdout.emit('data', `${JSON.stringify({ ok: true, statusCode: 0, platformMessageId: 'sdk-msg-1' })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('douyin：首次绑定未配置 accountsDir 时使用默认用户目录', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [], bridgePath: FAKE },
    { spawnImpl },
  );

  const flow = await provider.accounts.login.start({ accountId: null });
  assert.notEqual(flow.state, 'failed');
  assert.equal(flow.kind, 'qr');

  const args = calls[0].args;
  const index = args.indexOf('--accounts-dir');
  assert.ok(index >= 0, args.join(' '));
  assert.match(args[index + 1], /\.allbot[\\/]douyin$/);
  provider.accounts.login.cancel(flow.flowId);
});

test('douyin：文本出站带 --conversation 与 --text', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:3430000000000000' }, { text: '你好' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sdk-msg-1');
  const args = calls[0].args;
  assert.equal(args[1], 'send');
  assert.equal(args[args.indexOf('--conversation') + 1], '0:1:peer:3430000000000000');
  assert.equal(args[args.indexOf('--text') + 1], '你好');
});

test('douyin：出站引用段不再走 bridge 字面文本，改由 RPA 原生引用发送', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = childStub();
    const envelope = args.includes('resolve-name')
      ? { ok: true, name: '抖音客户' }
      : { ok: true, statusCode: 0, platformMessageId: 'should-not-be-sent' };
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const dir = tempDir();
  const statePath = resolve(dir, 'rpa-daemon.json');
  writeFileSync(statePath, JSON.stringify({ port: 9999, token: 'test-token' }));
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, loggedIn: true }) };
    }
    if (url.endsWith('/send')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          method: 'rpa-web-daemon',
          nativeQuote: true,
          platformMessageId: 'rpa-quote-1',
          note: 'rpa_native_quote',
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, fetchImpl, rpaDaemonState: statePath, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:3430000000000000' }, {
    segments: [
      {
        type: 'custom',
        platform: 'douyin',
        schema: 'douyin.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });

  assert.equal(result.ok, true);
  assert.equal(result.nativeQuote, true);
  assert.equal(result.platformMessageId, 'rpa-quote-1');
  assert.equal(result.note, 'rpa_native_quote');
  // 绝不调用 bridge send 发字面引用文本
  assert.equal(calls.some((call) => call.args.includes('send') && !call.args.includes('resolve-name')), false);
  const sendCall = fetchCalls.find((call) => call.url.endsWith('/send'));
  const body = JSON.parse(sendCall.init.body);
  assert.equal(body.text, '「引用 张三」原文收到');
  assert.equal(body.quote, true);
  assert.equal(body.media, undefined);
  rmSync(dir, { recursive: true, force: true });
});

test('douyin：引用 RPA 失败时返回可读失败原因，不降级发送字面文本', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = childStub();
    const envelope = args.includes('resolve-name')
      ? { ok: true, name: '抖音客户' }
      : { ok: true, statusCode: 0 };
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const dir = tempDir();
  const statePath = resolve(dir, 'rpa-daemon.json');
  writeFileSync(statePath, JSON.stringify({ port: 9999, token: 'test-token' }));
  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, loggedIn: true }) };
    }
    return {
      ok: false,
      status: 502,
      json: async () => ({
        ok: false,
        code: 'QUOTE_TARGET_NOT_FOUND',
        error: '网页版找不到被引用的消息',
        outcomeKnown: false,
      }),
    };
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, fetchImpl, rpaDaemonState: statePath, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:3430000000000000' }, {
    segments: [
      {
        type: 'custom',
        platform: 'douyin',
        schema: 'douyin.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'QUOTE_TARGET_NOT_FOUND');
  assert.equal(result.nativeQuote, false);
  assert.equal(result.retryable, false);
  assert.equal(result.outcomeKnown, true);
  assert.match(result.error, /原生引用未发送/);
  assert.match(result.error, /找不到被引用的消息/);
  assert.equal(calls.some((call) => call.args.includes('send') && !call.args.includes('resolve-name')), false);
  rmSync(dir, { recursive: true, force: true });
});

test('douyin：引用请求在 RPA 不可用时明确失败且不调用 bridge', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = childStub();
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: true, name: '抖音客户' })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, rpaDaemonEnabled: false, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [
      {
        type: 'custom',
        platform: 'douyin',
        schema: 'douyin.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'RPA_UNAVAILABLE');
  assert.equal(result.outcomeKnown, true);
  assert.match(result.error, /原生引用未发送/);
  // 只调用过 resolve-name，没有任何 bridge send
  assert.equal(calls.some((call) => call.args.includes('send') && !call.args.includes('resolve-name')), false);
});

test('douyin：带图片的引用请求明确失败，不降级成字面文本', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [
      {
        type: 'custom',
        platform: 'douyin',
        schema: 'douyin.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
      { type: 'image', media: { kind: 'url', url: 'https://example.com/a.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
      { type: 'text', text: '收到' },
    ],
    text: '',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'QUOTE_MEDIA_UNSUPPORTED');
  assert.equal(result.outcomeKnown, true);
  assert.equal(calls.length, 0);
});

test('douyin：图片与文件出站带 --image / --file / --name', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:3430000000000000' }, {
    segments: [
      { type: 'image', media: { kind: 'url', url: 'https://example.com/a.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
      { type: 'file', media: { kind: 'url', url: 'https://example.com/doc.pdf', mime: 'application/pdf', size: 1, filename: 'doc.pdf' } },
    ],
    text: '',
  });

  assert.equal(result.ok, true);
  const args = calls[0].args;
  assert.equal(args[args.indexOf('--image') + 1], 'https://example.com/a.jpg');
  assert.equal(args[args.indexOf('--file') + 1], 'https://example.com/doc.pdf');
  assert.equal(args[args.indexOf('--name') + 1], 'doc.pdf');
});

test('douyin：data 来源写入临时文件发送，完成后清理', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    const child = childStub();
    const index = args.indexOf('--image');
    const file = index >= 0 ? args[index + 1] : null;
    calls.push({
      file,
      exists: file ? existsSync(file) : false,
      content: file && existsSync(file) ? readFileSync(file, 'utf8') : null,
    });
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: true, statusCode: 0, platformMessageId: 'm-data' })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl },
  );
  const hub = createHub();
  hub.register(provider);

  const data = Buffer.from('hello-image').toString('base64');
  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'data', data, mime: 'image/png', size: 11, width: 1, height: 1, filename: 'a.png' },
    }],
    text: '',
  });

  assert.equal(result.ok, true);
  assert.equal(calls[0].exists, true);
  assert.equal(calls[0].content, 'hello-image');
  assert.equal(existsSync(calls[0].file), false, '发送完成后应清理临时文件');
});

test('douyin：uploadId 来源解析为本地媒体路径', async () => {
  const dir = tempDir();
  const uploadId = 'upl_11111111-1111-4111-8111-111111111111';
  writeFileSync(resolve(dir, `${uploadId}.bin`), 'upload-bytes');
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  try {
    const { calls, spawnImpl } = fakeSpawn();
    const [provider] = createDouyinProviders(
      { accounts: [makeAccount()], bridgePath: FAKE },
      { spawnImpl },
    );
    const hub = createHub();
    hub.register(provider);

    const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
      segments: [{
        type: 'image',
        media: { kind: 'uploadId', uploadId, mime: 'image/png', size: 12, width: 1, height: 1 },
      }],
      text: '',
    });

    assert.equal(result.ok, true);
    const args = calls[0].args;
    assert.equal(args[args.indexOf('--image') + 1], resolve(dir, `${uploadId}.bin`));
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin：native 来源出站直接拒绝，不启动 bridge', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'native', native: { platform: 'douyin', connectionId: 'douyin|douyin-main', id: 'x' } },
    }],
    text: '',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
  assert.equal(result.retryable, false);
  assert.equal(calls.length, 0);
});

test('douyin：bridge 下载失败返回 MEDIA_UNRESOLVED 且不可重试', async () => {
  const { hub } = setup();
  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: 'https://example.com/unresolved.png', mime: 'image/png', size: 1, width: 1, height: 1 },
    }],
    text: '',
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
  assert.equal(result.retryable, false);
});

test('douyin：网络错误可重试，上游错误不可重试', async () => {
  const { hub } = setup();
  const peer = { messageType: 'dm', id: '0:1:peer:3430000000000000' };

  const network = await hub.send('douyin', 'douyin-main', peer, { text: 'network' });
  const risk = await hub.send('douyin', 'douyin-main', peer, { text: 'risk' });

  assert.equal(network.ok, false);
  assert.equal(network.retryable, true);
  assert.equal(risk.ok, false);
  assert.equal(risk.retryable, false);
});

test('douyin：非零 statusCode 透出 statusMsg 和状态码，不再只有退出码', async () => {
  const { hub } = setup();
  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: 'statusfail' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UPSTREAM');
  assert.equal(result.retryable, false);
  assert.equal(result.statusCode, 12345);
  assert.match(result.error, /发送被拒/);
  assert.match(result.error, /12345/);
});

test('douyin：statusMsg 为 OK 时仍透出 statusCode/checkCode', async () => {
  const { hub } = setup();
  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: 'statusok' });

  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 3);
  assert.match(result.error, /statusCode=3/);
  assert.match(result.error, /checkCode=10509/);
  assert.equal(result.retryable, false);
});

test('douyin：bridge 无输出时回退退出码并标记 UPSTREAM', async () => {
  const { hub } = setup();
  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: 'silent' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UPSTREAM');
  assert.match(result.error, /退出码 1/);
});

test('douyin：bridge 只有 stderr 时带上 stderr 原因', async () => {
  const { hub } = setup();
  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: 'stderr' });

  assert.equal(result.ok, false);
  assert.match(result.error, /会话地址解析失败/);
});

test('douyin：登录失效不重试，直接返回 AUTH_REQUIRED', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push(args);
    const child = childStub();
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', error: '登录态失效' })}\n`);
      child.emit('close', 1);
    });
    return child;
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: 'ok' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'AUTH_REQUIRED');
  assert.equal(result.retryable, false);
  assert.equal(calls.length, 1);
});

const RPA_SEND = fileURLToPath(new URL('../../../scripts/douyin-rpa/send.mjs', import.meta.url));

function rpaSpawn({ sdk, name = '抖音客户', rpa = { ok: true, method: 'rpa-web' } } = {}) {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    const child = childStub();
    let envelope;
    let code;
    if (args.includes('resolve-name')) {
      envelope = { ok: true, name };
      code = 0;
    } else if (args[0] === RPA_SEND) {
      envelope = rpa;
      code = rpa.ok ? 0 : 1;
    } else {
      envelope = sdk;
      code = sdk?.ok ? 0 : 1;
    }
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', code);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('douyin：平台风控拒绝时自动走网页版兜底', async () => {
  const { calls, spawnImpl } = rpaSpawn({
    sdk: { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 },
  });
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, rpaPath: RPA_SEND, sendRetryDelayMs: 1, rpaDaemonEnabled: false },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '你好' });

  assert.equal(result.ok, true);
  assert.equal(result.method, 'rpa-web');
  const rpaCall = calls.find((call) => call.args[0] === RPA_SEND);
  assert.ok(rpaCall, '应调用网页版兜底');
  assert.equal(rpaCall.args[rpaCall.args.indexOf('--peer-name') + 1], '抖音客户');
  assert.equal(rpaCall.args[rpaCall.args.indexOf('--text') + 1], '你好');
});

test('douyin：常驻 daemon 健康时直接走本地 HTTP，秒级返回', async () => {
  const dir = tempDir();
  const statePath = resolve(dir, 'rpa-daemon.json');
  writeFileSync(statePath, JSON.stringify({ port: 9999, token: 'test-token' }));

  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, loggedIn: true }) };
    }
    if (url.endsWith('/send')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, method: 'rpa-web-daemon' }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  const sdkCalls = [];
  const spawnImpl = (command, args) => {
    sdkCalls.push({ command, args });
    const child = childStub();
    const envelope = args.includes('resolve-name')
      ? { ok: true, name: '抖音客户' }
      : { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 };
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', envelope.ok ? 0 : 1);
    });
    return child;
  };

  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    {
      spawnImpl,
      fetchImpl,
      rpaDaemonEnabled: true,
      rpaDaemonState: statePath,
      sendRetryDelayMs: 1,
    },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '你好' });

  assert.equal(result.ok, true);
  assert.equal(result.method, 'rpa-web-daemon');
  const sendCall = fetchCalls.find((call) => call.url.endsWith('/send'));
  assert.ok(sendCall);
  assert.equal(sendCall.init.headers['x-rpa-token'], 'test-token');
  assert.deepEqual(JSON.parse(sendCall.init.body), { peerName: '抖音客户', text: '你好' });
  // 没有启动一次性浏览器
  assert.equal(sdkCalls.some((call) => call.args[0] === RPA_SEND), false);

  // 第二次发送：10509 冷却期间应跳过桌面 SDK，且昵称命中缓存，不再启动 bridge。
  const second = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '第二条' });
  assert.equal(second.ok, true);
  const sdkSendCalls = sdkCalls.filter((call) => call.args.includes('send') && !call.args.includes('resolve-name'));
  assert.equal(sdkSendCalls.length, 1, '第二次不应再调用桌面 SDK');
  const resolveCalls = sdkCalls.filter((call) => call.args.includes('resolve-name'));
  assert.equal(resolveCalls.length, 1, '第二次应命中昵称缓存');
  assert.equal(fetchCalls.filter((call) => call.url.endsWith('/send')).length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('douyin：带媒体且 daemon 不可用时返回明确错误，不启动一次性浏览器', async () => {
  const { calls, spawnImpl } = rpaSpawn({
    sdk: { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 },
  });
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, rpaPath: RPA_SEND, sendRetryDelayMs: 1, rpaDaemonEnabled: false },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [
      { type: 'text', text: '看' },
      { type: 'image', media: { kind: 'url', url: 'https://example.com/a.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
    ],
    text: '看',
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /daemon/);
  assert.equal(calls.some((call) => call.args[0] === RPA_SEND), false);
});

test('douyin：带图片时 daemon 收到 media 数组', async () => {
  const dir = tempDir();
  const statePath = resolve(dir, 'rpa-daemon.json');
  writeFileSync(statePath, JSON.stringify({ port: 9999, token: 'test-token' }));

  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, loggedIn: true }) };
    }
    if (url.endsWith('/send')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, method: 'rpa-web-daemon' }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  const spawnImpl = (command, args) => {
    const child = childStub();
    const envelope = args.includes('resolve-name')
      ? { ok: true, name: '抖音客户' }
      : { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 };
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', envelope.ok ? 0 : 1);
    });
    return child;
  };

  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    {
      spawnImpl,
      fetchImpl,
      rpaDaemonEnabled: true,
      rpaDaemonState: statePath,
      sendRetryDelayMs: 1,
    },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
    segments: [
      { type: 'text', text: '看' },
      { type: 'image', media: { kind: 'url', url: 'https://example.com/a.jpg', mime: 'image/jpeg', size: 1, width: 1, height: 1 } },
    ],
    text: '看',
  });

  assert.equal(result.ok, true);
  const sendCall = fetchCalls.find((call) => call.url.endsWith('/send'));
  const body = JSON.parse(sendCall.init.body);
  assert.equal(body.text, '看');
  assert.deepEqual(body.media, [{
    type: 'image',
    path: 'https://example.com/a.jpg',
    filename: 'image.jpg',
    mime: 'image/jpeg',
  }]);
  rmSync(dir, { recursive: true, force: true });
});

test('douyin：uploadId 出站保留上传记录里的原始文件名与 MIME', async () => {
  const dir = tempDir();
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const uploadId = 'upl_22222222-2222-4222-8222-222222222222';
  writeFileSync(resolve(dir, `${uploadId}.bin`), JPEG_MAGIC);
  writeFileSync(resolve(dir, `${uploadId}.json`), JSON.stringify({
    uploadId, filename: '手机照片.jpg', mime: 'image/jpeg', size: JPEG_MAGIC.length,
  }));
  const statePath = resolve(dir, 'rpa-daemon.json');
  writeFileSync(statePath, JSON.stringify({ port: 9999, token: 'test-token' }));
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, init });
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, loggedIn: true }) };
    }
    if (url.endsWith('/send')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, method: 'rpa-web-daemon' }) };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };
  const bridgeCalls = [];
  const spawnImpl = (command, args) => {
    bridgeCalls.push({ command, args });
    const child = childStub();
    const envelope = args.includes('resolve-name')
      ? { ok: true, name: '抖音客户' }
      : { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 };
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', envelope.ok ? 0 : 1);
    });
    return child;
  };
  try {
    const [provider] = createDouyinProviders(
      { accounts: [makeAccount()], bridgePath: FAKE },
      { spawnImpl, fetchImpl, rpaDaemonEnabled: true, rpaDaemonState: statePath, sendRetryDelayMs: 1 },
    );
    const hub = createHub();
    hub.register(provider);
    const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, {
      segments: [{
        type: 'image',
        media: {
          kind: 'uploadId', uploadId, mime: 'image/jpeg', size: JPEG_MAGIC.length, width: 1, height: 1,
        },
      }],
      text: '',
    });
    assert.equal(result.ok, true);
    const sendCall = fetchCalls.find((call) => call.url.endsWith('/send'));
    const body = JSON.parse(sendCall.init.body);
    assert.equal(body.media[0].filename, '手机照片.jpg');
    assert.equal(body.media[0].mime, 'image/jpeg');
    assert.equal(body.media[0].path, resolve(dir, `${uploadId}.bin`));
    const bridgeSend = bridgeCalls.find((call) => call.args.includes('send') && !call.args.includes('resolve-name'));
    assert.equal(bridgeSend.args[bridgeSend.args.indexOf('--image') + 1], resolve(dir, `${uploadId}.bin`));
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin：provider 声明 media.fetch，native 图片明确返回不可取回', async () => {
  const [provider] = createDouyinProviders({ accounts: [makeAccount()], bridgePath: FAKE });
  assert.equal(typeof provider.media?.fetch, 'function');
  assert.equal(await provider.media.fetch({ segment: { type: 'image', media: { kind: 'native' } } }), null);
});

test('douyin：daemon 结果不确定时标记 outcomeKnown=false', async () => {
  const dir = tempDir();
  const statePath = resolve(dir, 'rpa-daemon.json');
  writeFileSync(statePath, JSON.stringify({ port: 9999, token: 'test-token' }));

  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, loggedIn: true }) };
    }
    return {
      ok: false,
      status: 502,
      json: async () => ({ ok: false, code: 'SEND_NOT_CONFIRMED', error: '发送后页面未出现该消息', outcomeKnown: false }),
    };
  };
  const spawnImpl = (command, args) => {
    const child = childStub();
    const envelope = args.includes('resolve-name')
      ? { ok: true, name: '抖音客户' }
      : { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 };
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
      child.emit('close', envelope.ok ? 0 : 1);
    });
    return child;
  };

  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, fetchImpl, rpaDaemonEnabled: true, rpaDaemonState: statePath, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '你好' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SEND_NOT_CONFIRMED');
  assert.equal(result.outcomeKnown, false);
  rmSync(dir, { recursive: true, force: true });
});

test('douyin：解析不到昵称时网页版兜底返回明确错误', async () => {
  const { spawnImpl } = rpaSpawn({
    sdk: { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 },
    name: null,
  });
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, rpaPath: RPA_SEND, sendRetryDelayMs: 1, rpaDaemonEnabled: false },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '你好' });

  assert.equal(result.ok, false);
  assert.match(result.error, /网页版兜底/);
  assert.match(result.error, /昵称/);
});

test('douyin：网页版兜底失败时保留原始原因', async () => {
  const { spawnImpl } = rpaSpawn({
    sdk: { ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 },
    rpa: { ok: false, code: 'PEER_NOT_FOUND', error: '网页版找不到会话' },
  });
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, rpaPath: RPA_SEND, sendRetryDelayMs: 1, rpaDaemonEnabled: false },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '你好' });

  assert.equal(result.ok, false);
  assert.match(result.error, /网页版兜底失败/);
  assert.match(result.error, /网页版找不到会话/);
});

test('douyin：非平台风控错误不触发网页版兜底', async () => {
  const { calls, spawnImpl } = rpaSpawn({
    sdk: { ok: false, code: 'NETWORK', error: 'ECONNRESET' },
  });
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, rpaPath: RPA_SEND, sendRetryDelayMs: 1, rpaDaemonEnabled: false },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: '你好' });

  assert.equal(result.ok, false);
  assert.equal(calls.some((call) => call.args[0] === RPA_SEND), false);
  assert.equal(calls.some((call) => call.args.includes('resolve-name')), false);
});

test('douyin：NETWORK 只短重试一次，第二次成功', async () => {
  let count = 0;
  const calls = [];
  const spawnImpl = (command, args) => {
    count += 1;
    calls.push(args);
    const child = childStub();
    const attempt = count;
    queueMicrotask(() => {
      if (attempt === 1) {
        child.stdout.emit('data', `${JSON.stringify({ ok: false, code: 'NETWORK', error: 'ECONNRESET' })}\n`);
        child.emit('close', 1);
        return;
      }
      child.stdout.emit('data', `${JSON.stringify({ ok: true, platformMessageId: 'retry-ok' })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, sendRetryDelayMs: 1 },
  );
  const hub = createHub();
  hub.register(provider);

  const result = await hub.send('douyin', 'douyin-main', { messageType: 'dm', id: '0:1:peer:1' }, { text: 'ok' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'retry-ok');
  assert.equal(calls.length, 2);
});

// ---- accounts：页面内在线状态 / 扫码登录 / 解绑 ----

function childStub() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function tempDir() {
  return mkdtempSync(resolve(tmpdir(), 'allbot-douyin-test-'));
}

test('douyin accounts：describe/configPath 不泄露凭据', () => {
  const [provider] = createDouyinProviders({ accounts: [makeAccount()], bridgePath: FAKE });
  assert.deepEqual(provider.accounts.describe('douyin-main'), {
    id: 'douyin-main',
    label: '3430000000000000',
    detail: 'selfId 3430000000000000',
  });
  assert.deepEqual(provider.accounts.configPath('douyin-main'), ['douyin', 'accounts']);
});

test('douyin accounts：status 在线/失效/离线/未知映射', async () => {
  const cases = [
    [{ ok: true, account: { uid: '3430000000000000' } }, 0, 'online'],
    [{ ok: false, code: 'AUTH_REQUIRED', error: 'expired' }, 1, 'expired'],
    [{ ok: false, code: 'NETWORK', error: 'ECONNRESET' }, 1, 'offline'],
    [{ ok: false, code: 'UPSTREAM', error: 'boom' }, 1, 'unknown'],
  ];
  for (const [envelope, code, expected] of cases) {
    const spawnImpl = () => {
      const child = childStub();
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify(envelope)}\n`);
        child.emit('close', code);
      });
      return child;
    };
    const [provider] = createDouyinProviders(
      { accounts: [makeAccount()], bridgePath: FAKE },
      { spawnImpl, statusTimeoutMs: 50 },
    );
    const result = await provider.accounts.status('douyin-main');
    assert.equal(result.state, expected, JSON.stringify(envelope));
  }
});

test('douyin bridge：发送地址优先用会话线程的 shortId/inboxType', () => {
  const address = chooseSendAddress({
    conversationId: '0:1:a:b',
    peerUid: 'a',
    thread: {
      threadId: '0:1:a:b',
      conversationShortId: 'short-thread',
      conversationType: 1,
      inboxType: 1,
      peer: { id: 'a' },
    },
    friend: { conversationId: '0:1:a:b', conversationShortId: 'short-friend', conversationType: 1 },
  });

  assert.deepEqual(address, {
    conversationId: '0:1:a:b',
    conversationShortId: 'short-thread',
    conversationType: 1,
    inboxType: 1,
  });
});

test('douyin bridge：没有线程时回退好友地址，inboxType 默认 0', () => {
  const address = chooseSendAddress({
    conversationId: '0:1:a:b',
    peerUid: 'a',
    friend: { conversationId: '0:1:a:b', conversationShortId: 'short-friend' },
  });

  assert.deepEqual(address, {
    conversationId: '0:1:a:b',
    conversationShortId: 'short-friend',
    conversationType: 1,
    inboxType: 0,
  });
});

test('douyin bridge：线程按 peer id 匹配，且无 shortId 时返回 null', () => {
  const matched = chooseSendAddress({
    conversationId: '0:1:a:b',
    peerUid: 'a',
    thread: { threadId: 'other', conversationShortId: 'short-thread', peer: { id: 'a' }, inboxType: 1 },
  });
  assert.equal(matched.conversationShortId, 'short-thread');
  assert.equal(matched.inboxType, 1);

  assert.equal(chooseSendAddress({ conversationId: '0:1:a:b', peerUid: 'a', thread: null, friend: null }), null);
});

test('douyin accounts：resolvePeerName 好友/陌生人/未知/失败都返回预期', async () => {
  const [provider] = createDouyinProviders({ accounts: [makeAccount()], bridgePath: FAKE });
  const resolve = (nativeId) => provider.accounts.resolvePeerName('douyin-main', { kind: 'dm', nativeId });

  assert.equal(await resolve('0:1:111111111111111:3430000000000000'), '好友甲');
  assert.equal(await resolve('0:1:222222222222222:3430000000000000'), '陌生人乙');
  assert.equal(await resolve('0:1:333333333333333:3430000000000000'), null);
  assert.equal(await resolve('0:1:444444444444444:3430000000000000'), null);
});

test('douyin accounts：resolvePeerName 群聊/非法 id 直接 null，不启动 bridge', async () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push(args);
    const child = childStub();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl },
  );

  assert.equal(await provider.accounts.resolvePeerName('douyin-main', { kind: 'group', nativeId: 'group:1' }), null);
  assert.equal(await provider.accounts.resolvePeerName('douyin-main', { kind: 'dm', nativeId: 'bad' }), null);
  assert.equal(calls.length, 0);
});

test('douyin accounts：resolvePeerName 超时返回 null', async () => {
  const spawnImpl = () => childStub();
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, resolvePeerNameTimeoutMs: 30 },
  );

  const name = await provider.accounts.resolvePeerName('douyin-main', {
    kind: 'dm',
    nativeId: '0:1:555555555555555:3430000000000000',
  });
  assert.equal(name, null);
});

test('douyin accounts：status 超时返回 unknown', async () => {
  const spawnImpl = () => childStub();
  const [provider] = createDouyinProviders(
    { accounts: [makeAccount()], bridgePath: FAKE },
    { spawnImpl, statusTimeoutMs: 30 },
  );
  const result = await provider.accounts.status('douyin-main');
  assert.equal(result.state, 'unknown');
  assert.match(result.detail, /超时/);
});

test('douyin accounts：logout 只清理该 uid 的本地登录态', async () => {
  const dir = tempDir();
  const uid = '3430000000000000';
  mkdirSync(resolve(dir, uid), { recursive: true });
  writeFileSync(resolve(dir, uid, 'session.json'), '{}');
  writeFileSync(resolve(dir, 'device.json'), '{}');
  const [provider] = createDouyinProviders({
    accounts: [{ ...makeAccount(), accountsDir: dir }],
    bridgePath: FAKE,
  });

  await provider.accounts.logout('douyin-main');

  assert.equal(existsSync(resolve(dir, uid)), false);
  assert.equal(existsSync(resolve(dir, 'device.json')), true);
  rmSync(dir, { recursive: true, force: true });
});

function loginSpawn({ writeQr = true } = {}) {
  const children = [];
  const spawnImpl = (command, args) => {
    const child = childStub();
    children.push(child);
    if (writeQr) {
      const accountsDir = argValue(args, '--accounts-dir');
      mkdirSync(accountsDir, { recursive: true });
      writeFileSync(resolve(accountsDir, 'qrcode.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    }
    queueMicrotask(() => child.stderr.emit('data', '[douyin-bridge] QR_STATUS "new"\n'));
    return child;
  };
  return { children, spawnImpl };
}

test('douyin accounts：扫码登录返回 qr，轮询成功写回账号', async () => {
  const dir = tempDir();
  const { children, spawnImpl } = loginSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [{ ...makeAccount(), accountsDir: dir }], bridgePath: FAKE },
    { spawnImpl, loginQrTimeoutMs: 500 },
  );

  const flow = await provider.accounts.login.start({ accountId: null });
  assert.equal(flow.kind, 'qr');
  assert.match(flow.qr.image, /^data:image\/png;base64,/);

  children[0].stderr.emit('data', '[douyin-bridge] QR_STATUS "scanned"\n');
  children[0].stderr.emit('data', '[douyin-bridge] QR_STATUS "confirmed"\n');
  children[0].stdout.emit('data', `${JSON.stringify({ ok: true, command: 'login', account: { uid: '999' } })}\n`);
  children[0].emit('close', 0);

  const result = provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['douyin', 'accounts']);
  assert.equal(result.result.config.account.id, 'douyin-999');
  assert.equal(result.result.config.account.selfId, '999');
  assert.equal(result.result.config.account.accountsDir, dir);
  rmSync(dir, { recursive: true, force: true });
});

test('douyin accounts：重新登录复用已有账号 id', async () => {
  const dir = tempDir();
  const { children, spawnImpl } = loginSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [{ ...makeAccount(), accountsDir: dir }], bridgePath: FAKE },
    { spawnImpl, loginQrTimeoutMs: 500 },
  );

  const flow = await provider.accounts.login.start({ accountId: 'douyin-main' });
  children[0].stdout.emit('data', `${JSON.stringify({ ok: true, command: 'login', account: { uid: '3430000000000000' } })}\n`);
  children[0].emit('close', 0);

  const result = provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'douyin-main');
  assert.equal(result.result.config.account.selfId, '3430000000000000');
  rmSync(dir, { recursive: true, force: true });
});

test('douyin accounts：登录失败返回 failed', async () => {
  const dir = tempDir();
  const spawnImpl = () => {
    const child = childStub();
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', error: 'expired' })}\n`);
      child.emit('close', 1);
    });
    return child;
  };
  const [provider] = createDouyinProviders(
    { accounts: [{ ...makeAccount(), accountsDir: dir }], bridgePath: FAKE },
    { spawnImpl, loginQrTimeoutMs: 200 },
  );

  const flow = await provider.accounts.login.start({ accountId: 'douyin-main' });
  assert.equal(flow.state, 'failed');
  rmSync(dir, { recursive: true, force: true });
});

test('douyin accounts：取消登录会杀掉 bridge 进程', async () => {
  const dir = tempDir();
  const { children, spawnImpl } = loginSpawn();
  const [provider] = createDouyinProviders(
    { accounts: [{ ...makeAccount(), accountsDir: dir }], bridgePath: FAKE },
    { spawnImpl, loginQrTimeoutMs: 500 },
  );

  const flow = await provider.accounts.login.start({ accountId: 'douyin-main' });
  provider.accounts.login.cancel(flow.flowId);

  assert.equal(children[0].killed, true);
  assert.equal(provider.accounts.login.poll(flow.flowId).state, 'failed');
  rmSync(dir, { recursive: true, force: true });
});
