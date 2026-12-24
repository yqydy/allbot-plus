// 登录流 kind 保持：AllBot 的 poll 响应常常不带 kind（服务端会默认成 external），
// 适配层必须保留 start 时的 kind；只要响应里带二维码，就按 qr 渲染。
import assert from 'node:assert/strict';
import test from 'node:test';

import { createChannelService } from '../adapter/src/channels/service.mjs';

const silentLog = { info() {}, warn() {}, error() {} };

function fakeAllbot({ startFlow, pollFlow }) {
  return {
    async get(pathname) {
      if (pathname.startsWith('/api/channels')) return { ok: true, channels: [] };
      if (pathname.includes('/login/')) return { ok: true, flow: pollFlow };
      if (pathname.startsWith('/api/accounts')) return { ok: true, channels: [] };
      return { ok: true };
    },
    async post(pathname) {
      if (pathname.endsWith('/login')) return { ok: true, flow: startFlow };
      return { ok: true };
    },
    async del() {
      return { ok: true };
    },
  };
}

test('OneBot：start 返回 qr，poll 返回 external（kind 丢失）时仍保持 qr', async () => {
  const flowId = 'onebot-flow-1';
  const allbot = fakeAllbot({
    startFlow: {
      flowId,
      channel: 'onebot',
      kind: 'qr',
      state: 'pending',
      instructions: '已请求以管理员身份启动协议端',
    },
    pollFlow: {
      flowId,
      channel: 'onebot',
      kind: 'external',
      state: 'pending',
      message: '正在等待 NapCat 生成二维码…',
    },
  });
  const service = createChannelService({ allbot, log: silentLog });
  const started = await service.startLogin('onebot');
  assert.equal(started.kind, 'qr');
  const polled = await service.pollLogin('onebot', flowId);
  assert.equal(polled.kind, 'qr');
  assert.equal(polled.status, 'pending');
});

test('poll 响应一旦带二维码，即使 kind=external 也返回 qr 并保留图片', async () => {
  const flowId = 'onebot-flow-2';
  const allbot = fakeAllbot({
    startFlow: { flowId, channel: 'onebot', kind: 'qr', state: 'pending' },
    pollFlow: {
      flowId,
      channel: 'onebot',
      kind: 'external',
      state: 'pending',
      qr: { image: 'data:image/png;base64,AAAA' },
      message: '请用手机 QQ 扫码登录',
    },
  });
  const service = createChannelService({ allbot, log: silentLog });
  await service.startLogin('onebot');
  const polled = await service.pollLogin('onebot', flowId);
  assert.equal(polled.kind, 'qr');
  assert.match(polled.qr.image, /^data:image\/png;base64,/);
});

test('没有 start 记录时，带二维码的 poll 响应也能识别为 qr', async () => {
  const flowId = 'xianyu-flow-1';
  const allbot = fakeAllbot({
    startFlow: { flowId, channel: 'xianyu', kind: 'external', state: 'pending' },
    pollFlow: {
      flowId,
      channel: 'xianyu',
      kind: 'external',
      state: 'pending',
      qr: { image: 'data:image/png;base64,BBBB' },
    },
  });
  const service = createChannelService({ allbot, log: silentLog });
  const polled = await service.pollLogin('xianyu', flowId);
  assert.equal(polled.kind, 'qr');
  assert.ok(polled.qr.image);
});
