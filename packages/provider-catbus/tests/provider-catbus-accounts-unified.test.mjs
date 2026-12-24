import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createCatbusProviders } from '../index.js';

const PLATFORMS = ['xianyu', 'xhs', 'taobao', 'jd'];

function fakeSpawn() {
  return (command, args) => {
    const platform = args[1] ?? args[0];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    queueMicrotask(() => {
      // 四个平台都走 catbus 的会话过期错误码。
      child.stdout.emit('data', `${JSON.stringify({
        ok: false,
        error: { code: 'FAIL_SYS_SESSION_EXPIRED', message: 'Session expired' },
      })}\n`);
      child.emit('close', 3);
    });
    return child;
  };
}

test('catbus accounts：四平台统一分派并把 FAIL_SYS_SESSION_EXPIRED 映射为 expired', async () => {
  const providers = createCatbusProviders(
    {
      binPath: 'catbus',
      accounts: PLATFORMS.map((platform) => ({
        id: `${platform}-main`,
        platform,
        account: 'default',
        script: 'fake-catbus',
      })),
    },
    { spawnImpl: fakeSpawn() },
  );

  for (const platform of PLATFORMS) {
    const provider = providers.find((item) => item.id === platform);
    assert.ok(provider, `missing provider ${platform}`);
    assert.deepEqual(provider.accounts.configPath(`${platform}-main`), ['catbus', 'accounts']);
    const status = await provider.accounts.status(`${platform}-main`);
    assert.equal(status.state, 'expired', `${platform} state`);
  }
});

test('catbus accounts：四平台都提供 status/describe/configPath/logout/login', () => {
  const providers = createCatbusProviders({
    binPath: 'catbus',
    accounts: PLATFORMS.map((platform) => ({
      id: `${platform}-main`,
      platform,
      account: 'default',
    })),
  });
  for (const platform of PLATFORMS) {
    const provider = providers.find((item) => item.id === platform);
    assert.equal(typeof provider.accounts.status, 'function');
    assert.equal(typeof provider.accounts.describe, 'function');
    assert.equal(typeof provider.accounts.configPath, 'function');
    assert.equal(typeof provider.accounts.logout, 'function');
    assert.equal(typeof provider.accounts.login?.start, 'function');
    assert.equal(typeof provider.accounts.login?.poll, 'function');
  }
});
