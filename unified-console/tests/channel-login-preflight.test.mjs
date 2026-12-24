// 登录前清理旧二维码：AllBot 的抖音 provider 只读 <accountsDir>/qrcode.png 且不校验时间，
// 旧文件会让界面秒显示上一轮的失效二维码，用户扫了它后 bridge 永远停在 last=new 并超时。
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  clearStaleLoginQr,
  resolveDouyinAccountsDir,
} from '../adapter/src/channels/login-preflight.mjs';
import { createChannelService } from '../adapter/src/channels/service.mjs';

function withTemp(fn) {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'console-preflight-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('resolveDouyinAccountsDir：账号级 → 全局 → 默认目录', withTemp(async root => {
  assert.equal(
    resolveDouyinAccountsDir({ douyin: { accounts: [{ id: 'a', accountsDir: 'C:/custom/a' }], accountsDir: 'C:/global' } }, 'a')
      .replace(/\\/g, '/'),
    'C:/custom/a'
  );
  assert.equal(
    resolveDouyinAccountsDir({ douyin: { accounts: [{ id: 'a' }], accountsDir: 'C:/global' } }, 'a')
      .replace(/\\/g, '/'),
    'C:/global'
  );
  assert.equal(
    resolveDouyinAccountsDir({}, null),
    path.join(os.homedir(), '.allbot', 'douyin')
  );
  assert.ok(root);
}));

test('clearStaleLoginQr：抖音登录前删除旧 qrcode.png，保留 device.json；其他渠道不动', withTemp(async root => {
  const runtimeDir = path.join(root, 'runtime');
  const accountsDir = path.join(root, 'douyin');
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(accountsDir, { recursive: true });
  writeFileSync(path.join(accountsDir, 'qrcode.png'), 'old-qr');
  writeFileSync(path.join(accountsDir, 'device.json'), '{"device":true}');
  writeFileSync(
    path.join(runtimeDir, 'allbot.config.json'),
    JSON.stringify({ douyin: { accountsDir } }, null, 2)
  );

  const cleared = clearStaleLoginQr({ channelId: 'douyin', runtimeDir });
  assert.equal(cleared.removed, true);
  assert.equal(existsSync(path.join(accountsDir, 'qrcode.png')), false);
  assert.equal(existsSync(path.join(accountsDir, 'device.json')), true);

  writeFileSync(path.join(accountsDir, 'qrcode.png'), 'new-qr');
  const other = clearStaleLoginQr({ channelId: 'onebot', runtimeDir });
  assert.equal(other.removed, false);
  assert.equal(existsSync(path.join(accountsDir, 'qrcode.png')), true);

  // 文件不存在时不报错
  rmSync(path.join(accountsDir, 'qrcode.png'), { force: true });
  const again = clearStaleLoginQr({ channelId: 'douyin', runtimeDir, accountId: 'none' });
  assert.equal(again.removed, false);
}));

test('startLogin：调用 AllBot 前先执行 loginPreflight（抖音旧二维码清理）', async () => {
  const events = [];
  const allbot = {
    async get() { return { ok: true, channels: [] }; },
    async post(pathname) {
      events.push(`allbot:${pathname}`);
      return {
        ok: true,
        flow: { flowId: 'f-douyin', channel: 'douyin', kind: 'qr', state: 'pending' },
      };
    },
    async del() { return { ok: true }; },
  };
  const service = createChannelService({
    allbot,
    log: { info() {}, warn() {}, error() {} },
    loginPreflight: async ({ channelId, accountId }) => {
      events.push(`preflight:${channelId}:${accountId ?? 'null'}`);
      return { removed: true };
    },
  });
  const flow = await service.startLogin('douyin');
  assert.equal(flow.kind, 'qr');
  assert.deepEqual(events.slice(0, 2), [
    'preflight:douyin:null',
    'allbot:/api/accounts/douyin/login',
  ]);
});
