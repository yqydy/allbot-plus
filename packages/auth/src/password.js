// 密码哈希：scrypt + 随机盐，参数编码进哈希串，便于日后升级。
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);

export const DEFAULT_SCRYPT = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  keylen: 64,
  maxmem: 64 * 1024 * 1024,
});

const MAX_PASSWORD_BYTES = 1024;

function assertPassword(password) {
  if (typeof password !== 'string') throw new Error('password 必须是字符串');
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) throw new Error('密码过长');
}

function isValidParams({ N, r, p, keylen }) {
  return Number.isInteger(N) && N >= 2 && N <= 131072 && (N & (N - 1)) === 0
    && Number.isInteger(r) && r >= 1 && r <= 32
    && Number.isInteger(p) && p >= 1 && p <= 16
    && Number.isInteger(keylen) && keylen >= 16 && keylen <= 128;
}

function maxmemFor({ N, r }) {
  return Math.min(256 * 1024 * 1024, Math.max(64 * 1024 * 1024, 128 * N * r + 1024 * 1024));
}

export async function hashPassword(password, params = {}) {
  assertPassword(password);
  const merged = { ...DEFAULT_SCRYPT, ...params };
  if (!isValidParams(merged)) throw new Error('scrypt 参数非法');
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, merged.keylen, {
    N: merged.N,
    r: merged.r,
    p: merged.p,
    maxmem: merged.maxmem,
  });
  return `scrypt$${merged.N}$${merged.r}$${merged.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function parseHash(encoded) {
  if (typeof encoded !== 'string') return null;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const keylen = Buffer.from(parts[5] ?? '', 'base64url').length;
  if (!isValidParams({ N, r, p, keylen })) return null;
  const salt = Buffer.from(parts[4] ?? '', 'base64url');
  const hash = Buffer.from(parts[5] ?? '', 'base64url');
  if (salt.length < 8 || hash.length !== keylen) return null;
  return { N, r, p, keylen, salt, hash };
}

export async function verifyPassword(password, encoded) {
  const parsed = parseHash(encoded);
  if (!parsed) return { ok: false, needsRehash: false };
  if (typeof password !== 'string') return { ok: false, needsRehash: false };

  let candidate;
  try {
    candidate = await scrypt(password, parsed.salt, parsed.keylen, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: maxmemFor(parsed),
    });
  } catch {
    return { ok: false, needsRehash: false };
  }

  const ok = candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash);
  const needsRehash = ok && (
    parsed.N < DEFAULT_SCRYPT.N
    || parsed.r < DEFAULT_SCRYPT.r
    || parsed.p < DEFAULT_SCRYPT.p
    || parsed.keylen < DEFAULT_SCRYPT.keylen
  );
  return { ok, needsRehash };
}
