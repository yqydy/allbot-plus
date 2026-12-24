// 令牌工具：长度、哈希与等时比较。
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateToken, hashToken, safeEqual } from '../src/tokens.js';
import { generateCsrfToken, hashCsrfToken, verifyCsrf } from '../src/csrf.js';

test('tokens：32 字节令牌是 43 位 base64url', () => {
  const token = generateToken();
  assert.equal(token.length, 43);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(token, generateToken());
});

test('tokens：哈希是稳定的 SHA-256 十六进制', () => {
  const token = 'fixed-token';
  assert.match(hashToken(token), /^[0-9a-f]{64}$/);
  assert.equal(hashToken(token), hashToken(token));
  assert.notEqual(hashToken(token), hashToken(`${token}-other`));
});

test('tokens：safeEqual 长度不同直接返回 false', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
});

test('csrf：cookie 与 header 一致才通过', () => {
  const token = generateCsrfToken();
  assert.equal(verifyCsrf({ cookieToken: token, headerToken: token }), true);
  assert.equal(verifyCsrf({ cookieToken: token, headerToken: generateCsrfToken() }), false);
  assert.equal(verifyCsrf({ cookieToken: '', headerToken: '' }), false);
  assert.equal(verifyCsrf({ cookieToken: token, headerToken: undefined }), false);
  assert.match(hashCsrfToken(token), /^[0-9a-f]{64}$/);
});
