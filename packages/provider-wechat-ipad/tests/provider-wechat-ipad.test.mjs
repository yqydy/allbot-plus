// iPad 协议 provider 契约测试：假网关（真本地 HTTP + WS），不碰外网、不需要真实设备。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createWechatIpadProviders } from '../index.js';
import { planOutbound } from '../src/outbound.js';
import { createFakeGateway } from './fake-gateway.mjs';

const quiet = { warn() {}, error() {} };

function waitFor(predicate, { timeout = 3000, interval = 10 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('等待条件超时'));
      }
    }, interval);
    timer.unref?.();
  });
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function accountOf(fake, overrides = {}) {
  return {
    id: 'ipad-main',
    deviceKey: fake.state.deviceKey,
    gatewayBase: fake.origin,
    selfWxid: fake.state.selfWxid,
    reconnectDelaysMs: [10, 20],
    pullFallbackMs: 0,
    ...overrides,
  };
}

function frameOf(overrides = {}) {
  return {
    msg_id: '1001',
    new_msg_id: 2001,
    msg_type: 1,
    from_user_name: { str: 'wxid_friend' },
    to_user_name: { str: 'wxid_self' },
    content: { str: '你好' },
    create_time: 1763600000,
    ...overrides,
  };
}

async function startInbound({ fakeOptions = {}, account = {}, deps = {} } = {}) {
  const fake = await createFakeGateway(fakeOptions);
  const [provider] = createWechatIpadProviders(
    { accounts: [accountOf(fake, account)] },
    { logger: quiet, random: () => 0.5, ...deps },
  );
  const controller = new AbortController();
  const drafts = [];
  const started = provider.inbound.start('ipad-main', (draft) => drafts.push(draft), controller.signal);
  await fake.waitForClients(1);
  await delay(20);
  return { fake, provider, controller, drafts, started };
}

async function stopInbound(context) {
  context.controller.abort();
  await context.started;
  await context.fake.close();
}

test('provider 元数据：wechat_ipad 是高风险协议渠道', () => {
  const [provider] = createWechatIpadProviders({ accounts: [{ id: 'a', deviceKey: 'k' }] });

  assert.equal(provider.id, 'wechat_ipad');
  assert.equal(provider.label, '微信ipad');
  assert.equal(provider.platform, '微信');
  assert.equal(provider.way, 'protocol');
  assert.equal(provider.status, 'implemented');
  assert.equal(provider.risk, 'high');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
  assert.deepEqual(provider.capabilities.media, { inbound: ['image'], outbound: ['image'] });
  assert.deepEqual(provider.capabilities.segments.receive, ['text', 'mention', 'mention_all', 'image', 'custom', 'unsupported']);
  assert.deepEqual(provider.capabilities.segments.send, ['text', 'mention', 'mention_all', 'image', 'custom']);
  assert.deepEqual(provider.capabilities.custom, ['wechat-ipad.quote.v1']);
  assert.deepEqual(provider.capabilities.mentions, { users: true, all: true, requiresGroup: true });
  assert.deepEqual(provider.capabilities.reply, { quote: true, thread: false, passive: false });
});

test('provider：零账号也注册，便于页面绑定第一个账号', () => {
  const providers = createWechatIpadProviders({ accounts: [] });

  assert.equal(providers.length, 1);
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
  assert.equal(typeof providers[0].accounts.login.start, 'function');
});

test('accounts：describe 只展示 key 前 4 位，status 识别在线', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const description = provider.accounts.describe('ipad-main');
  assert.ok(description.detail.includes('test****'));
  assert.ok(!description.detail.includes(fake.state.deviceKey));

  const status = await provider.accounts.status('ipad-main');
  assert.equal(status.state, 'online');
  await fake.close();
});

test('页面绑定：表单提交探活通过后返回写回配置', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [] }, { logger: quiet, loginMode: 'form' });

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'form');
  assert.equal(flow.state, 'pending');
  assert.deepEqual(flow.fields.map((field) => field.name), ['deviceKey', 'gatewayBase', 'id']);
  assert.equal(JSON.stringify(flow).includes(fake.state.deviceKey), false);

  const result = await provider.accounts.login.submit(flow.flowId, {
    deviceKey: fake.state.deviceKey,
    gatewayBase: fake.origin,
  });
  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['wechatIpad', 'accounts']);
  const account = result.result.config.account;
  assert.equal(account.id, 'wechat-ipad-main');
  assert.equal(account.deviceKey, fake.state.deviceKey);
  assert.equal(account.gatewayBase, fake.origin);
  assert.equal(account.selfWxid, fake.state.selfWxid);
  await fake.close();
});

test('页面绑定：设备不在线时返回失败，不写账号', async () => {
  const fake = await createFakeGateway({ loginState: 'offline' });
  const [provider] = createWechatIpadProviders({ accounts: [] }, { logger: quiet, loginMode: 'form' });

  const flow = await provider.accounts.login.start({});
  const result = await provider.accounts.login.submit(flow.flowId, {
    deviceKey: fake.state.deviceKey,
    gatewayBase: fake.origin,
  });
  assert.equal(result.state, 'failed');
  assert.match(result.message, /设备未在线/);
  assert.equal(result.result, undefined);
  await fake.close();
});

test('页面绑定：首次绑定缺设备 key 时失败', async () => {
  const [provider] = createWechatIpadProviders({ accounts: [] }, { logger: quiet, loginMode: 'form' });
  const flow = await provider.accounts.login.start({});
  const result = await provider.accounts.login.submit(flow.flowId, {});
  assert.equal(result.state, 'failed');
  assert.match(result.message, /设备 key/);
});

test('页面绑定：重新登录留空沿用已保存的 key 与账号 ID', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders(
    { accounts: [accountOf(fake, { id: 'ipad-main' })] },
    { logger: quiet, loginMode: 'form' },
  );

  const flow = await provider.accounts.login.start({ accountId: 'ipad-main' });
  const result = await provider.accounts.login.submit(flow.flowId, {});
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'ipad-main');
  assert.equal(result.result.config.account.deviceKey, fake.state.deviceKey);
  assert.equal(result.result.config.account.gatewayBase, fake.origin);
  await fake.close();
});

test('扫码绑定：网关在线时直接出二维码，轮询成功后写回生成的 key', async () => {
  const fake = await createFakeGateway({ loginState: 'offline', adminKey: 'test-admin' });
  const [provider] = createWechatIpadProviders({ accounts: [] }, {
    logger: quiet,
    adminKey: 'test-admin',
    gatewayBase: fake.origin,
    autoStartGateway: false,
  });

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'qr');
  assert.equal(flow.state, 'pending');
  assert.match(flow.qr.image, /^data:image\/png;base64,/);
  assert.ok(fake.state.requests.some((request) => request.path === '/admin/GenAuthKey3' && request.key === 'test-admin'));
  assert.equal(fake.state.qrRequests.length, 1);
  assert.equal(fake.state.qrRequests[0].key, 'generated-test-key');
  assert.equal(JSON.stringify(flow).includes('test-admin'), false);

  // 同一个待扫码账号重试时复用 key，不再新增 license_key。
  const retry = await provider.accounts.login.start({});
  assert.equal(retry.kind, 'qr');
  assert.equal(fake.state.requests.filter((request) => request.path === '/admin/GenAuthKey3').length, 1);
  assert.equal(fake.state.qrRequests.length, 2);
  assert.equal(fake.state.qrRequests[1].key, 'generated-test-key');

  const waiting = await provider.accounts.login.poll(flow.flowId);
  assert.equal(waiting.state, 'pending');

  fake.state.loginState = 'online';
  const done = await provider.accounts.login.poll(flow.flowId);
  assert.equal(done.state, 'success');
  assert.deepEqual(done.result.config.path, ['wechatIpad', 'accounts']);
  assert.equal(done.result.config.account.id, 'wechat-ipad-main');
  assert.equal(done.result.config.account.deviceKey, 'generated-test-key');
  assert.equal(done.result.config.account.gatewayBase, fake.origin);
  await fake.close();
});

test('扫码绑定：网关不可达时退回手填表单', async () => {
  const [provider] = createWechatIpadProviders({ accounts: [] }, {
    logger: quiet,
    gatewayBase: 'http://127.0.0.1:1',
    autoStartGateway: false,
  });

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'form');
  assert.match(flow.instructions, /二维码不可用/);
  assert.deepEqual(flow.fields.map((field) => field.name), ['deviceKey', 'gatewayBase', 'id']);
});

test('扫码绑定：重新登录直接扫码，不再申请新 key', async () => {
  const fake = await createFakeGateway({ loginState: 'offline' });
  const [provider] = createWechatIpadProviders(
    { accounts: [accountOf(fake, { id: 'ipad-main' })] },
    { logger: quiet, autoStartGateway: false },
  );

  const flow = await provider.accounts.login.start({ accountId: 'ipad-main' });
  assert.equal(flow.kind, 'qr');
  assert.equal(fake.state.requests.some((request) => request.path === '/admin/GenAuthKey3'), false);
  assert.equal(fake.state.qrRequests[0].key, fake.state.deviceKey);

  fake.state.loginState = 'online';
  const done = await provider.accounts.login.poll(flow.flowId);
  assert.equal(done.state, 'success');
  assert.equal(done.result.config.account.id, 'ipad-main');
  assert.equal(done.result.config.account.deviceKey, fake.state.deviceKey);
  await fake.close();
});

test('accounts：离线登录态与网关不可达分别映射', async () => {
  const offline = await createFakeGateway({ loginState: 'offline' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(offline)] }, { logger: quiet });
  assert.equal((await provider.accounts.status('ipad-main')).state, 'offline');
  await offline.close();

  const [dead] = createWechatIpadProviders({
    accounts: [{ id: 'x', deviceKey: 'k', gatewayBase: 'http://127.0.0.1:1' }],
  }, { logger: quiet });
  const status = await dead.accounts.status('x');
  assert.equal(status.state, 'unknown');
  assert.ok(status.detail.includes('网关不可达'));
});

test('入站：单聊用 push_content 补发送者昵称', async () => {
  const context = await startInbound();
  try {
    context.fake.push(frameOf({
      msg_id: '1011',
      content: { str: '您好' },
      push_content: '不瘦二十斤不改名 : 您好',
    }));
    await waitFor(() => context.drafts.length === 1);
    assert.equal(context.drafts[0].sender.name, '不瘦二十斤不改名');
    assert.deepEqual(context.drafts[0].segments, [{ type: 'text', text: '您好' }]);
  } finally {
    await stopInbound(context);
  }
});

test('accounts：resolvePeerName 从网关联系人库取名（备注 > 昵称）', async () => {
  const fake = await createFakeGateway();
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ipad-contacts-'));
  const dbPath = join(dir, 'wechat.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE mod_contact_db (uuid TEXT, user_name TEXT, data TEXT)');
    const insert = db.prepare('INSERT INTO mod_contact_db (uuid, user_name, data) VALUES (?, ?, ?)');
    insert.run('u1', 'wxid_remark', JSON.stringify({ remark: { str: '备注名' }, nickName: { str: '昵称' } }));
    insert.run('u2', 'wxid_nick', JSON.stringify({ remark: { str: '' }, nickName: { str: '昵称二' } }));
    insert.run('u3', '123@chatroom', JSON.stringify({ nickName: { str: '测试群' } }));
  } finally {
    db.close();
  }

  const [provider] = createWechatIpadProviders(
    { accounts: [accountOf(fake, { gatewayDataDb: dbPath })] },
    { logger: quiet },
  );
  try {
    assert.equal(await provider.accounts.resolvePeerName('ipad-main', { kind: 'dm', nativeId: 'wxid_remark' }), '备注名');
    assert.equal(await provider.accounts.resolvePeerName('ipad-main', { kind: 'dm', nativeId: 'wxid_nick' }), '昵称二');
    assert.equal(await provider.accounts.resolvePeerName('ipad-main', { kind: 'group', nativeId: '123@chatroom' }), '测试群');
    assert.equal(await provider.accounts.resolvePeerName('ipad-main', { kind: 'dm', nativeId: 'wxid_missing' }), null);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入站：单聊文本帧转 AMS 草稿', async () => {
  const context = await startInbound();
  try {
    context.fake.push(frameOf());
    await waitFor(() => context.drafts.length === 1);
    const draft = context.drafts[0];

    assert.equal(draft.messageId, '1001:2001');
    assert.equal(draft.sessionId, 'wxid_friend');
    assert.equal(draft.messageType, 'dm');
    assert.equal(draft.direction, 'inbound');
    assert.equal(draft.isSelf, false);
    assert.deepEqual(draft.segments, [{ type: 'text', text: '你好' }]);
    assert.equal(draft.timestamp, new Date(1763600000 * 1000).toISOString());
  } finally {
    await stopInbound(context);
  }
});

test('入站：群聊按第一个 ":\n" 拆分发送者', async () => {
  const context = await startInbound();
  try {
    context.fake.push(frameOf({
      msg_id: '1002',
      from_user_name: { str: '123456@chatroom' },
      content: { str: 'wxid_member:\n群里的消息' },
    }));
    await waitFor(() => context.drafts.length === 1);
    const draft = context.drafts[0];

    assert.equal(draft.messageType, 'group');
    assert.equal(draft.sessionId, '123456@chatroom');
    assert.equal(draft.sender.id, 'wxid_member');
    assert.deepEqual(draft.segments, [{ type: 'text', text: '群里的消息' }]);
  } finally {
    await stopInbound(context);
  }
});

test('入站：默认忽略自己发送的消息，includeSelf 时记为 outbound', async () => {
  const ignored = await startInbound();
  try {
    ignored.fake.push(frameOf({
      msg_id: '1003',
      from_user_name: { str: 'wxid_self' },
      to_user_name: { str: 'wxid_friend' },
      content: { str: '我自己发的' },
    }));
    await delay(150);
    assert.equal(ignored.drafts.length, 0);
  } finally {
    await stopInbound(ignored);
  }

  const included = await startInbound({ account: { includeSelf: true } });
  try {
    included.fake.push(frameOf({
      msg_id: '1004',
      from_user_name: { str: 'wxid_self' },
      to_user_name: { str: 'wxid_friend' },
      content: { str: '我自己发的' },
    }));
    await waitFor(() => included.drafts.length === 1);
    const draft = included.drafts[0];
    assert.equal(draft.direction, 'outbound');
    assert.equal(draft.isSelf, true);
    assert.equal(draft.sessionId, 'wxid_friend');
  } finally {
    await stopInbound(included);
  }
});

test('入站：49 型文件类丢弃，引用消息保留原文与引用上下文', async () => {
  const context = await startInbound();
  try {
    context.fake.push(frameOf({
      msg_id: '1005',
      msg_type: 49,
      content: { str: '<msg><appmsg><title>文件</title><type>6</type></appmsg></msg>' },
    }));
    await delay(150);
    assert.equal(context.drafts.length, 0);

    context.fake.push(frameOf({
      msg_id: '1006',
      msg_type: 49,
      content: {
        str: '<msg><appmsg><title>收到</title><type>57</type>'
          + '<refermsg><displayname>张三</displayname><title>原文</title></refermsg>'
          + '</appmsg></msg>',
      },
    }));
    await waitFor(() => context.drafts.length === 1);
    const draft = context.drafts[0];

    assert.deepEqual(draft.segments[0], { type: 'text', text: '收到' });
    assert.equal(draft.segments[1].type, 'custom');
    assert.equal(draft.segments[1].schema, 'wechat-ipad.quote.v1');
    assert.deepEqual(draft.segments[1].payload, { quoteUser: '张三', quoteText: '原文' });
  } finally {
    await stopInbound(context);
  }
});

test('入站：图片落盘为 uploadId 媒体，不把 base64 写进消息段', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ipad-media-'));
  const context = await startInbound({ account: { mediaDir: dir } });
  try {
    context.fake.push(frameOf({
      msg_id: '1007',
      msg_type: 3,
      content: { str: '' },
      img_buf: { buffer: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=' },
    }));
    await waitFor(() => context.drafts.length === 1);

    const segment = context.drafts[0].segments[0];
    assert.equal(segment.type, 'image');
    assert.equal(segment.media.kind, 'uploadId');
    assert.equal(segment.media.mime, 'image/png');
    assert.ok(existsSync(join(dir, `${segment.media.uploadId}.bin`)), '图片应落盘');
  } finally {
    await stopInbound(context);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入站：帧里没有 img_buf 时按 msg_id 从 GetMsgBigImg 补下载图片', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ipad-media-'));
  const context = await startInbound({ account: { mediaDir: dir } });
  try {
    context.fake.push(frameOf({
      msg_id: '1007',
      msg_type: 3,
      content: { str: '' },
      img_buf: { len: 0 },
    }));
    await waitFor(() => context.drafts.length === 1);

    const request = context.fake.state.bigImageRequests[0];
    assert.equal(request.MsgId, 1007);
    assert.equal(request.TotalLen, 0);
    assert.equal(request.FromUserName, 'wxid_friend');
    assert.equal(request.ToUserName, 'wxid_self');

    const segment = context.drafts[0].segments[0];
    assert.equal(segment.type, 'image');
    assert.equal(segment.media.kind, 'uploadId');
    assert.ok(existsSync(join(dir, `${segment.media.uploadId}.bin`)), '下载后的图片应落盘');
  } finally {
    await stopInbound(context);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入站：优先用图片 XML 的 aeskey + CDN URL 直连下载', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ipad-media-'));
  const context = await startInbound({ account: { mediaDir: dir } });
  try {
    context.fake.push(frameOf({
      msg_id: '1010',
      msg_type: 3,
      content: {
        str: 'wxid_friend:\n<?xml version="1.0"?><msg><img aeskey="k1" cdnthumburl="http://cdn.example/x" length="5" /></msg>',
      },
      img_buf: { len: 0 },
    }));
    await waitFor(() => context.drafts.length === 1);

    assert.deepEqual(context.fake.state.cdnRequests[0], {
      AesKey: 'k1',
      FileURL: 'http://cdn.example/x',
      FileType: 2,
    });
    assert.equal(context.fake.state.bigImageRequests.length, 0);
    const segment = context.drafts[0].segments[0];
    assert.equal(segment.type, 'image');
    assert.equal(segment.media.kind, 'uploadId');
    assert.ok(existsSync(join(dir, `${segment.media.uploadId}.bin`)));
  } finally {
    await stopInbound(context);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入站：CDN 下载失败时回退 GetMsgBigImg', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ipad-media-'));
  const context = await startInbound({ account: { mediaDir: dir }, fakeOptions: { cdnResponse: 'fail' } });
  try {
    context.fake.push(frameOf({
      msg_id: '1011',
      msg_type: 3,
      content: {
        str: 'wxid_friend:\n<?xml version="1.0"?><msg><img aeskey="k1" cdnthumburl="http://cdn.example/x" length="5" /></msg>',
      },
      img_buf: { len: 0 },
    }));
    await waitFor(() => context.drafts.length === 1);

    assert.equal(context.fake.state.cdnRequests.length, 1);
    assert.equal(context.fake.state.bigImageRequests.length, 1);
    assert.equal(context.drafts[0].segments[0].media.kind, 'uploadId');
  } finally {
    await stopInbound(context);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入站：网关也取不到图片时才降级 [图片]', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-ipad-media-'));
  const context = await startInbound({
    account: { mediaDir: dir },
    fakeOptions: { bigImageResponse: 'fail' },
    deps: { imageRetry: { attempts: 1, retryDelayMs: 0 } },
  });
  try {
    context.fake.push(frameOf({ msg_id: '1009', msg_type: 3, content: { str: '' } }));
    await waitFor(() => context.drafts.length === 1);

    assert.deepEqual(context.drafts[0].segments, [{
      type: 'unsupported',
      nativeType: 'image',
      summary: '[图片]',
    }]);
  } finally {
    await stopInbound(context);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('入站：同一 msg_id + new_msg_id 只处理一次', async () => {
  const context = await startInbound();
  try {
    const frame = frameOf({ msg_id: '1008' });
    context.fake.push(frame);
    await waitFor(() => context.drafts.length === 1);
    context.fake.push(frame);
    await delay(150);
    assert.equal(context.drafts.length, 1);
  } finally {
    await stopInbound(context);
  }
});

test('入站：WS 握手带上 Origin / User-Agent / Referer 与设备 key', async () => {
  const context = await startInbound();
  try {
    const handshake = context.fake.state.wsRequests[0];
    assert.equal(handshake.path, '/ws/GetSyncMsg');
    assert.equal(handshake.key, context.fake.state.deviceKey);
    assert.equal(handshake.headers.origin, context.fake.origin);
    assert.equal(handshake.headers.referer, `${context.fake.origin}/`);
    assert.ok(handshake.headers['user-agent'].includes('Mozilla/5.0'));
  } finally {
    await stopInbound(context);
  }
});

test('入站：缺少 deviceKey 时启动直接失败', async () => {
  const [provider] = createWechatIpadProviders({ accounts: [{ id: 'a' }] }, { logger: quiet });
  await assert.rejects(
    () => provider.inbound.start('a', () => {}, new AbortController().signal),
    /deviceKey/,
  );
});

test('入站：断线后自动重连并继续收消息', async () => {
  const context = await startInbound();
  try {
    context.fake.push(frameOf({ msg_id: '1009' }));
    await waitFor(() => context.drafts.length === 1);

    context.fake.disconnectClients();
    await context.fake.waitForConnections(2);
    await delay(20);

    context.fake.push(frameOf({ msg_id: '1010' }));
    await waitFor(() => context.drafts.length === 2);
    assert.equal(context.drafts[1].messageId, '1010:2001');
  } finally {
    await stopInbound(context);
  }
});

test('入站：拉取兜底只处理水位之后的消息', async () => {
  const context = await startInbound({ account: { pullFallbackMs: 50 } });
  try {
    const nowSeconds = Math.floor(Date.now() / 1000);
    context.fake.setPullMessages([
      frameOf({ msg_id: '2001', new_msg_id: 1, content: { str: '历史消息' }, create_time: nowSeconds - 60 }),
      frameOf({ msg_id: '2002', new_msg_id: 2, content: { str: '兜底消息' }, create_time: nowSeconds + 5 }),
    ]);
    await waitFor(() => context.drafts.length === 1);
    assert.deepEqual(context.drafts[0].segments, [{ type: 'text', text: '兜底消息' }]);
  } finally {
    await stopInbound(context);
  }
});

test('入站：本机 wxid 未配置时通过 GetProfile 自动获取', async () => {
  const context = await startInbound({ account: { selfWxid: '' } });
  try {
    assert.ok(context.fake.state.requests.some((request) => request.path === '/user/GetProfile'));
    context.fake.push(frameOf({
      msg_id: '2003',
      from_user_name: { str: 'wxid_self' },
      to_user_name: { str: 'wxid_friend' },
    }));
    await delay(150);
    assert.equal(context.drafts.length, 0);
  } finally {
    await stopInbound(context);
  }
});

test('连接：收到网关 ping 时回 pong', async () => {
  const context = await startInbound();
  try {
    context.fake.pingClients();
    await waitFor(() => context.fake.state.pongs >= 1);
  } finally {
    await stopInbound(context);
  }
});

test('出站：文本发送成功取 newMsgId 作为平台消息 ID', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.send(
    'ipad-main',
    { id: 'wxid_friend', messageType: 'dm' },
    { segments: [{ type: 'text', text: '你好' }] },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '987654321');
  assert.deepEqual(fake.state.textSends[0], {
    MsgItem: [{ TextContent: '你好', ToUserName: 'wxid_friend' }],
  });
  await fake.close();
});

test('出站：兼容 chat_send_ret_list 在 Data[0] 平铺的回包', async () => {
  const fake = await createFakeGateway({ sendResponse: 'alt' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.sendText('ipad-main', { id: 'wxid_friend' }, { text: 'ok' });
  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '111222333');
  await fake.close();
});

test('入站：19 位 new_msg_id 保留完整精度', async () => {
  const context = await startInbound();
  try {
    context.fake.pushText(
      '{"msg_id":1598000001,"new_msg_id":1740000000000000001,"msg_type":1,'
      + '"from_user_name":{"str":"wxid_friend"},"to_user_name":{"str":"wxid_self"},'
      + '"content":{"str":"您好"},"create_time":1763600000}',
    );
    await waitFor(() => context.drafts.length === 1);
    assert.equal(context.drafts[0].messageId, '1598000001:1740000000000000001');
  } finally {
    await stopInbound(context);
  }
});

test('出站：19 位 newMsgId 保留完整精度', async () => {
  const fake = await createFakeGateway({ sendResponse: 'big-int' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.sendText('ipad-main', { id: 'wxid_friend' }, { text: 'hi' });
  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '6750190682131145169');
  await fake.close();
});

test('出站：ret=4294967294 判为失败且不重试', async () => {
  const fake = await createFakeGateway({ sendResponse: 'ret-fail' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.sendText('ipad-main', { id: 'wxid_friend' }, { text: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.ret, 4294967294);
  assert.equal(result.retryable, false);
  assert.ok(result.error.includes('微信侧'));
  await fake.close();
});

test('出站：只有外层 Code=200 时视为未确认成功', async () => {
  const fake = await createFakeGateway({ sendResponse: 'unconfirmed' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.sendText('ipad-main', { id: 'wxid_friend' }, { text: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNCONFIRMED');
  assert.equal(result.outcomeKnown, false);
  await fake.close();
});

test('出站：网关 Code 非 200 时失败', async () => {
  const fake = await createFakeGateway({ sendResponse: 'code-fail' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.sendText('ipad-main', { id: 'wxid_friend' }, { text: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'GATEWAY_CODE');
  await fake.close();
});

test('出站：图片端点只回 imageId 时按已接收处理', async () => {
  const fake = await createFakeGateway({ imageResponse: 'image-id' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });
  const base64 = Buffer.from('fake-image-bytes').toString('base64');

  const result = await provider.outbound.send(
    'ipad-main',
    { id: 'wxid_friend', messageType: 'dm' },
    { segments: [{ type: 'image', media: { kind: 'data', data: base64, mime: 'image/jpeg' } }] },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'image-123');
  assert.equal(result.confirmed, false);
  await fake.close();
});

test('出站：图片以 base64 + MsgType=2 发送', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });
  const base64 = Buffer.from('fake-image-bytes').toString('base64');

  const result = await provider.outbound.send(
    'ipad-main',
    { id: 'wxid_friend', messageType: 'dm' },
    { segments: [{ type: 'image', media: { kind: 'data', data: base64, mime: 'image/jpeg' } }] },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(fake.state.imageSends[0], {
    MsgItem: [{ ImageContent: base64, MsgType: 2, ToUserName: 'wxid_friend' }],
  });
  await fake.close();
});

test('出站：不支持的段与空消息在发请求前拒绝', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const unsupported = await provider.outbound.send(
    'ipad-main',
    { id: 'wxid_friend' },
    { segments: [{ type: 'file', media: { kind: 'url', url: 'https://example.com/a.pdf' } }] },
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'UNSUPPORTED_SEGMENT');

  const empty = await provider.outbound.send('ipad-main', { id: 'wxid_friend' }, { segments: [] });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'EMPTY_MESSAGE');

  const location = await provider.outbound.send('ipad-main', { id: 'wxid_friend' }, {
    segments: [{ type: 'location', latitude: 1, longitude: 2 }],
  });
  assert.equal(location.ok, false);
  assert.equal(location.code, 'UNSUPPORTED_SEGMENT');

  assert.equal(fake.state.textSends.length, 0);
  await fake.close();
});

test('出站：引用回复走 SendAppMessage 的 refermsg 原生引用', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.send('ipad-main', { messageType: 'group', id: '123@chatroom' }, {
    segments: [{ type: 'text', text: '收到' }],
    replyTo: {
      messageId: 'm1',
      mode: 'quote',
      nativeMessageId: '2123388772:8853590254376484227',
      senderId: 'wxid_friend',
      senderName: '张三',
      quotedText: '原文内容（完整）',
      quotedAt: '2026-12-10T09:59:20.000Z',
      fallbackText: '> 张三: 原文内容',
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '424242');
  assert.equal(fake.state.textSends.length, 0);
  assert.equal(fake.state.appSends.length, 1);

  const item = fake.state.appSends[0].AppList[0];
  assert.equal(item.ToUserName, '123@chatroom');
  assert.equal(item.ContentType, 57);
  assert.ok(item.ContentXML.startsWith('<appmsg'), '只发内层 appmsg，由网关包 msg');
  assert.equal(item.ContentXML.includes('<msg>'), false);
  assert.ok(item.ContentXML.includes('<title>收到</title>'));
  assert.ok(item.ContentXML.includes('<svrid>8853590254376484227</svrid>'));
  assert.ok(item.ContentXML.includes('<fromusr>123@chatroom</fromusr>'));
  assert.ok(item.ContentXML.includes('<chatusr>wxid_friend</chatusr>'));
  assert.ok(item.ContentXML.includes('<displayname>张三</displayname>'));
  assert.ok(item.ContentXML.includes('<content>原文内容（完整）</content>'));
  assert.ok(item.ContentXML.includes('<createtime>1796896760</createtime>'));
  await fake.close();
});

test('出站：引用发送失败时如实返回失败，不静默降级', async () => {
  const fake = await createFakeGateway({ appResponse: 'fail' });
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.send('ipad-main', { id: 'wxid_friend' }, {
    segments: [{ type: 'text', text: 'hi' }],
    replyTo: { messageId: 'm1', mode: 'quote', fallbackText: '> 张三: 原文' },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PLATFORM_RET');
  assert.equal(fake.state.textSends.length, 0);
  await fake.close();
});

const QUOTE = Object.freeze({
  type: 'custom',
  platform: 'wechat_ipad',
  schema: 'wechat-ipad.quote.v1',
  description: '引用消息',
  payload: { quoteUser: '张三', quoteText: '原文' },
  fallbackText: '「引用 张三」原文',
});

test('出站：引用段编码为引用块文本', () => {
  const plan = planOutbound({ segments: [QUOTE, { type: 'text', text: '收到' }] });
  assert.equal(plan.error, undefined);
  assert.equal(plan.text, '「引用 张三」原文收到');
});

test('出站：只有引用段时不判空消息', () => {
  const plan = planOutbound({ segments: [QUOTE] });
  assert.equal(plan.error, undefined);
  assert.equal(plan.text, '「引用 张三」原文');
  assert.deepEqual(plan.images, []);
});
