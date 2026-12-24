// 微信 iPad 声明的段类型契约测试：图片 URL 出站、custom 出站与卡片入站降级。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWechatIpadProviders } from '../index.js';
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
    msg_id: '3001',
    new_msg_id: 4001,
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

test('出站：图片 URL 下载后以 base64 + MsgType=2 发送', async () => {
  const fake = await createFakeGateway();
  const imageBytes = Buffer.from('jpeg-bytes');
  const fetchImpl = async (url, options) => {
    if (String(url) === 'https://cdn.example/a.jpg') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => imageBytes,
      };
    }
    return globalThis.fetch(url, options);
  };
  const [provider] = createWechatIpadProviders(
    { accounts: [accountOf(fake)] },
    { logger: quiet, fetchImpl },
  );

  const result = await provider.outbound.send(
    'ipad-main',
    { id: 'wxid_friend', messageType: 'dm' },
    {
      segments: [{
        type: 'image',
        media: { kind: 'url', url: 'https://cdn.example/a.jpg', mime: 'image/jpeg' },
      }],
    },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(fake.state.imageSends[0], {
    MsgItem: [{
      ImageContent: imageBytes.toString('base64'),
      MsgType: 2,
      ToUserName: 'wxid_friend',
    }],
  });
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

test('出站：引用段经 provider 发送时编码为引用块文本', async () => {
  const fake = await createFakeGateway();
  const [provider] = createWechatIpadProviders({ accounts: [accountOf(fake)] }, { logger: quiet });

  const result = await provider.outbound.send(
    'ipad-main',
    { id: 'wxid_friend' },
    { segments: [QUOTE, { type: 'text', text: '收到' }] },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(fake.state.textSends[0], {
    MsgItem: [{ TextContent: '「引用 张三」原文收到', ToUserName: 'wxid_friend' }],
  });
  await fake.close();
});

test('入站：49 型非引用卡片降级为 unsupported', async () => {
  const context = await startInbound();
  try {
    context.fake.push(frameOf({
      msg_id: '3002',
      msg_type: 49,
      content: { str: '<msg><appmsg><type>5</type></appmsg></msg>' },
    }));
    await waitFor(() => context.drafts.length === 1);

    assert.deepEqual(context.drafts[0].segments, [{
      type: 'unsupported',
      nativeType: 'appmsg',
      summary: '[卡片消息]',
    }]);
  } finally {
    await stopInbound(context);
  }
});
