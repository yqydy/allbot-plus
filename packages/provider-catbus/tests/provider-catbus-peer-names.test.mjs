import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCatbusProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-catbus-peer-name.mjs', import.meta.url));

function makeProvider(platform, deps = {}) {
  const account = {
    id: `${platform}-main`,
    platform,
    account: 'default',
    binPath: process.execPath,
    script: FAKE,
    credentialPath: join(tmpdir(), 'allbot-test-no-catbus-credential.json'),
    selfId: 'self-1',
    label: '本账号',
  };
  return createCatbusProviders({ binPath: 'catbus', accounts: [account] }, deps)
    .find((item) => item.id === account.platform);
}

test('catbus 补名：四平台 dm 返回对方昵称', async () => {
  const expected = {
    xianyu: '闲鱼历史昵称',
    taobao: '淘宝历史昵称',
    xhs: '小红书用户',
    jd: '京东历史昵称',
  };
  for (const [platform, nickname] of Object.entries(expected)) {
    const provider = makeProvider(platform);
    assert.equal(typeof provider.accounts.resolvePeerName, 'function', platform);
    const name = await provider.accounts.resolvePeerName(`${platform}-main`, {
      kind: 'dm',
      nativeId: platform === 'xhs' ? 'user-1' : 'conv-1',
    });
    assert.equal(name, nickname, platform);
  }
});

test('catbus 补名：xhs 群聊返回 null', async () => {
  let spawned = 0;
  const provider = makeProvider('xhs', {
    spawnImpl() {
      spawned += 1;
      throw new Error('group should not spawn');
    },
  });
  const name = await provider.accounts.resolvePeerName('xhs-main', {
    kind: 'group',
    nativeId: 'group:abc',
  });
  assert.equal(name, null);
  assert.equal(spawned, 0);
});

test('catbus 补名：空结果返回 null', async () => {
  const xianyu = makeProvider('xianyu');
  assert.equal(await xianyu.accounts.resolvePeerName('xianyu-main', { kind: 'dm', nativeId: 'empty' }), null);
  const xhs = makeProvider('xhs');
  assert.equal(await xhs.accounts.resolvePeerName('xhs-main', { kind: 'dm', nativeId: 'empty' }), null);
});

test('catbus 补名：命令失败返回 null，不抛错', async () => {
  const xianyu = makeProvider('xianyu');
  assert.equal(await xianyu.accounts.resolvePeerName('xianyu-main', { kind: 'dm', nativeId: 'fail' }), null);
  const xhs = makeProvider('xhs');
  assert.equal(await xhs.accounts.resolvePeerName('xhs-main', { kind: 'dm', nativeId: 'fail' }), null);
});

test('catbus 补名：5 秒超时返回 null', async () => {
  const provider = makeProvider('xianyu');
  const started = Date.now();
  const name = await provider.accounts.resolvePeerName('xianyu-main', { kind: 'dm', nativeId: 'slow' });
  const elapsed = Date.now() - started;
  assert.equal(name, null);
  assert.ok(elapsed < 6000, `elapsed ${elapsed}`);
});
