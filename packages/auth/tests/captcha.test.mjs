// 图形验证码：生命周期、单次消费与 SVG 形态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCaptchaService } from '../src/captcha.js';

function setup(options = {}) {
  let nowMs = 1_000_000;
  const captcha = createCaptchaService({
    now: () => nowMs,
    codeFactory: () => '1234',
    ...options,
  });
  return { captcha, advance(ms) { nowMs += ms; } };
}

test('captcha：生成返回 id、SVG 与过期时间', () => {
  const { captcha } = setup();
  const first = captcha.generate();
  const second = captcha.generate();
  assert.match(first.captchaId, /^[0-9a-f-]{36}$/);
  assert.match(first.svg, /^<svg /);
  assert.ok(first.expiresAt > 0);
  assert.notEqual(first.captchaId, second.captchaId);
});

test('captcha：答对后立即消费', () => {
  const { captcha } = setup();
  const { captchaId } = captcha.generate();
  assert.deepEqual(captcha.verify({ captchaId, answer: '1234' }), { ok: true });
  assert.equal(captcha.size(), 0);
  assert.deepEqual(captcha.verify({ captchaId, answer: '1234' }), { ok: false, code: 'CAPTCHA_INVALID' });
});

test('captcha：答错不消费，允许重试', () => {
  const { captcha } = setup();
  const { captchaId } = captcha.generate();
  assert.deepEqual(captcha.verify({ captchaId, answer: '0000' }), { ok: false, code: 'CAPTCHA_INVALID' });
  assert.equal(captcha.size(), 1);
  assert.deepEqual(captcha.verify({ captchaId, answer: '1234' }), { ok: true });
});

test('captcha：连续答错 3 次后作废', () => {
  const { captcha } = setup();
  const { captchaId } = captcha.generate();
  captcha.verify({ captchaId, answer: '0000' });
  captcha.verify({ captchaId, answer: '1111' });
  assert.equal(captcha.size(), 1);
  captcha.verify({ captchaId, answer: '2222' });
  assert.equal(captcha.size(), 0);
  assert.deepEqual(captcha.verify({ captchaId, answer: '1234' }), { ok: false, code: 'CAPTCHA_INVALID' });
});

test('captcha：过期返回 CAPTCHA_EXPIRED', () => {
  const { captcha, advance } = setup({ ttlMs: 1000 });
  const { captchaId } = captcha.generate();
  advance(1001);
  assert.deepEqual(captcha.verify({ captchaId, answer: '1234' }), { ok: false, code: 'CAPTCHA_EXPIRED' });
  assert.equal(captcha.size(), 0);
});

test('captcha：容量满时淘汰最旧条目', () => {
  const { captcha } = setup({ maxEntries: 2 });
  const first = captcha.generate();
  const second = captcha.generate();
  const third = captcha.generate();
  assert.equal(captcha.size(), 2);
  assert.deepEqual(captcha.verify({ captchaId: first.captchaId, answer: '1234' }), { ok: false, code: 'CAPTCHA_INVALID' });
  assert.deepEqual(captcha.verify({ captchaId: second.captchaId, answer: '1234' }), { ok: true });
  assert.deepEqual(captcha.verify({ captchaId: third.captchaId, answer: '1234' }), { ok: true });
});

test('captcha：SVG 用几何绘制且不含明文答案', () => {
  const { captcha } = setup();
  const { svg } = captcha.generate();
  assert.ok(svg.includes('<line'));
  assert.ok(!svg.includes('<text'));
  assert.ok(!svg.includes('1234'));
  assert.ok(svg.includes('aria-label="数字验证码"'));
});
