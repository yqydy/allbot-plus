// 认证配置默认值与合并校验。
import { DEFAULT_SCRYPT } from './password.js';

export const DEFAULT_AUTH_CONFIG = Object.freeze({
  tenantId: 'default',
  sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
  resetTokenTtlMs: 60 * 60 * 1000,
  resendCooldownMs: 60 * 1000,
  loginWindowMs: 15 * 60 * 1000,
  maxLoginFailures: 5,
  maxLoginFailuresPerIp: 20,
  minPasswordLength: 10,
  maxPasswordLength: 128,
  publicBaseUrl: 'http://127.0.0.1:8788',
  cookie: {
    secure: false,
    sessionName: 'allbot_session',
    csrfName: 'allbot_csrf',
  },
  captcha: {
    ttlMs: 5 * 60 * 1000,
    maxEntries: 1000,
    maxAttempts: 3,
  },
  password: { ...DEFAULT_SCRYPT },
});

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} 必须是正整数`);
  return value;
}

export function resolveAuthConfig(input = {}) {
  const source = input ?? {};
  const merged = {
    ...DEFAULT_AUTH_CONFIG,
    ...source,
    cookie: { ...DEFAULT_AUTH_CONFIG.cookie, ...(source.cookie ?? {}) },
    captcha: { ...DEFAULT_AUTH_CONFIG.captcha, ...(source.captcha ?? {}) },
    password: { ...DEFAULT_AUTH_CONFIG.password, ...(source.password ?? {}) },
  };

  positiveInt(merged.sessionTtlMs, 'auth.sessionTtlMs');
  positiveInt(merged.resetTokenTtlMs, 'auth.resetTokenTtlMs');
  positiveInt(merged.resendCooldownMs, 'auth.resendCooldownMs');
  positiveInt(merged.loginWindowMs, 'auth.loginWindowMs');
  positiveInt(merged.maxLoginFailures, 'auth.maxLoginFailures');
  positiveInt(merged.maxLoginFailuresPerIp, 'auth.maxLoginFailuresPerIp');
  positiveInt(merged.minPasswordLength, 'auth.minPasswordLength');
  positiveInt(merged.maxPasswordLength, 'auth.maxPasswordLength');
  if (merged.minPasswordLength > merged.maxPasswordLength) {
    throw new Error('auth.minPasswordLength 不能大于 auth.maxPasswordLength');
  }
  return merged;
}
