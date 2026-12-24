// 密码哈希：格式、校验、参数与边界。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SCRYPT, hashPassword, verifyPassword } from '../src/password.js';

const FAST = { N: 1024, r: 8, p: 1, keylen: 64, maxmem: 8 * 1024 * 1024 };

test('password：默认参数编码进哈希串', async () => {
  const encoded = await hashPassword('correct horse battery');
  const [scheme, N, r, p, salt, hash] = encoded.split('$');
  assert.equal(scheme, 'scrypt');
  assert.equal(Number(N), DEFAULT_SCRYPT.N);
  assert.equal(Number(r), DEFAULT_SCRYPT.r);
  assert.equal(Number(p), DEFAULT_SCRYPT.p);
  assert.ok(salt.length > 0);
  assert.ok(hash.length > 0);
});

test('password：正确密码通过、错误密码失败', async () => {
  const encoded = await hashPassword('right-password', FAST);
  assert.equal((await verifyPassword('right-password', encoded)).ok, true);
  assert.equal((await verifyPassword('wrong-password', encoded)).ok, false);
});

test('password：相同密码每次生成不同盐与哈希', async () => {
  const a = await hashPassword('same-password', FAST);
  const b = await hashPassword('same-password', FAST);
  assert.notEqual(a, b);
  assert.equal((await verifyPassword('same-password', a)).ok, true);
  assert.equal((await verifyPassword('same-password', b)).ok, true);
});

test('password：使用较弱参数时提示需要重哈希', async () => {
  const encoded = await hashPassword('needs-rehash', FAST);
  const result = await verifyPassword('needs-rehash', encoded);
  assert.equal(result.ok, true);
  assert.equal(result.needsRehash, true);
});

test('password：畸形哈希串返回失败而不是抛错', async () => {
  for (const encoded of [null, '', 'plain', 'scrypt$1$2$3$bad', 'scrypt$abc$8$1$c2FsdA$aGFzaA']) {
    const result = await verifyPassword('anything', encoded);
    assert.equal(result.ok, false);
  }
});

test('password：超长密码与非法参数被拒绝', async () => {
  await assert.rejects(() => hashPassword('a'.repeat(1025)), /密码过长/);
  await assert.rejects(() => hashPassword('ok-password', { N: 3 }), /scrypt 参数非法/);
});
