// 图形数字验证码：4 位数字用七段几何绘制，答案只存在内存里。
import { randomInt, randomUUID } from 'node:crypto';
import { safeEqual } from './tokens.js';

const SEGMENTS = {
  a: [8, 4, 36, 4],
  b: [36, 6, 36, 30],
  c: [36, 34, 36, 58],
  d: [8, 60, 36, 60],
  e: [8, 34, 8, 58],
  f: [8, 6, 8, 30],
  g: [8, 32, 36, 32],
};

const DIGIT_SEGMENTS = {
  0: 'abcdef',
  1: 'bc',
  2: 'abged',
  3: 'abgcd',
  4: 'fgbc',
  5: 'afgcd',
  6: 'afgecd',
  7: 'abc',
  8: 'abcdefg',
  9: 'abcdfg',
};

const COLORS = ['#1a1a1a', '#262626', '#1a1a1a', '#262626'];

function randomCode() {
  return Array.from({ length: 4 }, () => randomInt(0, 10)).join('');
}

function segmentMarkup(digit, stroke, width) {
  const segments = DIGIT_SEGMENTS[digit] ?? '';
  return segments.split('').map((key) => {
    const [x1, y1, x2, y2] = SEGMENTS[key];
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round"/>`;
  }).join('');
}

function renderSvg(code) {
  const glyphs = code.split('').map((digit, index) => {
    const x = 18 + index * 48;
    const y = 10 + randomInt(-2, 3);
    const angle = randomInt(-9, 10);
    const stroke = COLORS[randomInt(0, COLORS.length)];
    const width = (2.6 + randomInt(0, 10) / 10).toFixed(1);
    return `<g transform="translate(${x},${y}) rotate(${angle} 22 32)">${segmentMarkup(Number(digit), stroke, width)}</g>`;
  }).join('');

  const noiseLines = Array.from({ length: 4 }, () => (
    `<line x1="${randomInt(4, 216)}" y1="${randomInt(4, 76)}" x2="${randomInt(4, 216)}" y2="${randomInt(4, 76)}" stroke="#1a1a1a" stroke-opacity="0.18" stroke-width="0.8"/>`
  )).join('');

  const dots = Array.from({ length: 18 }, () => (
    `<circle cx="${randomInt(4, 216)}" cy="${randomInt(4, 76)}" r="${(0.5 + randomInt(0, 8) / 10).toFixed(1)}" fill="#38bdf8" fill-opacity="0.3"/>`
  )).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 80" width="220" height="80" role="img" aria-label="数字验证码"><rect width="220" height="80" fill="#ffffff"/>${noiseLines}${dots}${glyphs}</svg>`;
}

export function createCaptchaService({
  now = Date.now,
  ttlMs = 5 * 60 * 1000,
  maxEntries = 1000,
  maxAttempts = 3,
  codeFactory = randomCode,
} = {}) {
  const entries = new Map();
  const currentTime = () => Number(now());

  function prune(at) {
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(id);
    }
  }

  function generate() {
    const at = currentTime();
    prune(at);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }

    const answer = codeFactory();
    if (!/^\d{4}$/.test(answer)) throw new Error('验证码答案必须是 4 位数字');
    const captchaId = randomUUID();
    const expiresAt = at + ttlMs;
    entries.set(captchaId, { answer, attempts: 0, expiresAt });
    return { captchaId, svg: renderSvg(answer), expiresAt };
  }

  function verify({ captchaId, answer } = {}) {
    const entry = entries.get(captchaId);
    if (!entry) return { ok: false, code: 'CAPTCHA_INVALID' };

    const at = currentTime();
    if (entry.expiresAt <= at) {
      entries.delete(captchaId);
      return { ok: false, code: 'CAPTCHA_EXPIRED' };
    }

    const normalized = String(answer ?? '').trim();
    if (safeEqual(normalized, entry.answer)) {
      entries.delete(captchaId);
      return { ok: true };
    }

    entry.attempts += 1;
    if (entry.attempts >= maxAttempts) entries.delete(captchaId);
    return { ok: false, code: 'CAPTCHA_INVALID' };
  }

  return { generate, verify, size: () => entries.size };
}
