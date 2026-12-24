// CSRF：双提交 token，会话里只存哈希。
import { generateToken, hashToken, safeEqual } from './tokens.js';

export function generateCsrfToken() {
  return generateToken(32);
}

export function hashCsrfToken(token) {
  return hashToken(token);
}

export function verifyCsrf({ cookieToken, headerToken }) {
  if (typeof cookieToken !== 'string' || typeof headerToken !== 'string') return false;
  if (cookieToken === '' || headerToken === '') return false;
  return safeEqual(cookieToken, headerToken);
}
