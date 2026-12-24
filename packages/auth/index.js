// 认证服务：注册、登录（含图形验证码）、会话、密码重置。
// 只依赖 node 内置模块与 store 的公开方法；邮件通过可替换的 mailer 发送。
import { createCaptchaService } from './src/captcha.js';
import { resolveAuthConfig } from './src/config.js';
import { generateCsrfToken, hashCsrfToken, verifyCsrf } from './src/csrf.js';
import { hashPassword, verifyPassword } from './src/password.js';
import { generateToken, hashToken, safeEqual } from './src/tokens.js';

const STATUS_BY_CODE = {
  INVALID_INPUT: 400,
  INVALID_EMAIL: 400,
  WEAK_PASSWORD: 400,
  CAPTCHA_INVALID: 400,
  CAPTCHA_EXPIRED: 400,
  INVALID_TOKEN: 400,
  EXPIRED_TOKEN: 400,
  INVALID_CREDENTIALS: 401,
  INVALID_SESSION: 401,
  SESSION_EXPIRED: 401,
  ACCOUNT_DISABLED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INSTANCE_ALREADY_CLAIMED: 409,
  INSTANCE_NOT_READY: 409,
  RATE_LIMITED: 429,
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOCAL_LOGIN_DOMAIN = 'allbot.local';
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

function fail(code, extra = {}) {
  return { ok: false, code, status: STATUS_BY_CODE[code] ?? 400, ...extra };
}

function normalizeEmail(value) {
  return String(value ?? '').trim().toLowerCase();
}

function isValidEmail(value) {
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

// 单实例允许用短账号登录：不含 @ 时映射到 <name>@allbot.local。
function normalizeLoginId(value) {
  const normalized = normalizeEmail(value);
  if (normalized === '' || normalized.includes('@')) return normalized;
  return `${normalized}@${LOCAL_LOGIN_DOMAIN}`;
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    tenantId: user.tenantId,
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt,
    createdAt: user.createdAt,
  };
}

function normalizeDisplayName(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed.slice(0, 80);
}

export function createAuthService({
  store,
  mailer,
  config = {},
  now = Date.now,
  captcha = null,
} = {}) {
  if (!store) throw new Error('createAuthService 需要 store');
  if (!mailer || typeof mailer.send !== 'function') throw new Error('createAuthService 需要 mailer.send');

  const cfg = resolveAuthConfig(config);
  const tenantId = cfg.tenantId;
  const currentTime = () => Number(now());
  const captchaService = captcha ?? createCaptchaService({
    now,
    ttlMs: cfg.captcha.ttlMs,
    maxEntries: cfg.captcha.maxEntries,
    maxAttempts: cfg.captcha.maxAttempts,
  });

  let dummyHashPromise = null;
  function dummyHash() {
    dummyHashPromise ??= hashPassword(generateToken(24), cfg.password);
    return dummyHashPromise;
  }

  function validateNewPassword(password) {
    if (typeof password !== 'string') return fail('WEAK_PASSWORD');
    if (password.length < cfg.minPasswordLength || password.length > cfg.maxPasswordLength) {
      return fail('WEAK_PASSWORD');
    }
    return null;
  }

  async function sendPasswordResetMail(user) {
    const token = generateToken();
    const ttl = cfg.resetTokenTtlMs;
    const purpose = 'reset_password';
    store.createEmailToken({
      tenantId,
      userId: user.id,
      purpose,
      tokenHash: hashToken(token),
      expiresAt: currentTime() + ttl,
    });

    const url = `${cfg.publicBaseUrl.replace(/\/$/, '')}/reset-password?token=${encodeURIComponent(token)}`;
    const subject = '重置你的 AllBot 密码';
    const text = `请在 ${Math.round(ttl / 60000)} 分钟内打开链接重置密码：\n${url}`;
    await mailer.send({ to: user.email, subject, text, purpose });
  }

  function canResend(user, purpose) {
    const latest = store.getLatestEmailToken({ tenantId, userId: user.id, purpose });
    return !latest || currentTime() - latest.createdAt >= cfg.resendCooldownMs;
  }

  async function register({ email, password, displayName = null, ip = '' } = {}) {
    const normalized = normalizeEmail(email);
    if (!isValidEmail(normalized)) return fail('INVALID_EMAIL');
    const weak = validateNewPassword(password);
    if (weak) return weak;

    // 单用户实例：首个账号接管 default 后，注册入口关闭。
    if (store.countAuthUsers({ tenantId }) > 0) return fail('INSTANCE_ALREADY_CLAIMED');

    // 已有邮箱也返回 ok，避免注册接口变成账号枚举器。
    if (store.getUserByEmail({ tenantId, email: normalized })) return { ok: true };

    const passwordHash = await hashPassword(password, cfg.password);
    const display = normalizeDisplayName(displayName);

    const claimed = store.claimDefaultUser({
      tenantId,
      email: normalized,
      displayName: display,
      passwordHash,
    });
    if (claimed.ok) return { ok: true, userId: claimed.user.id };
    if (claimed.reason === 'EMAIL_TAKEN') return { ok: true };
    if (claimed.reason === 'ALREADY_CLAIMED') return fail('INSTANCE_ALREADY_CLAIMED');
    return fail('INSTANCE_NOT_READY');
  }

  async function forgotPassword({ email } = {}) {
    const normalized = normalizeEmail(email);
    if (!isValidEmail(normalized)) return { ok: true };
    const user = store.getUserByEmail({ tenantId, email: normalized });
    if (!user || !user.passwordHash || user.status === 'disabled') return { ok: true };
    if (!canResend(user, 'reset_password')) return { ok: true };
    await sendPasswordResetMail(user);
    return { ok: true };
  }

  function rateLimitFailure(email, ip) {
    const at = currentTime();
    const windowStart = at - cfg.loginWindowMs;
    const counts = store.countRecentFailures({ tenantId, email, ip, since: windowStart });
    const retryAfter = (oldestAt) => Math.max(1, Math.ceil((oldestAt + cfg.loginWindowMs - at) / 1000));

    if (counts.byEmail.count >= cfg.maxLoginFailures) {
      return fail('RATE_LIMITED', { retryAfterSec: retryAfter(counts.byEmail.oldestAt) });
    }
    if (counts.byIp.count >= cfg.maxLoginFailuresPerIp) {
      return fail('RATE_LIMITED', { retryAfterSec: retryAfter(counts.byIp.oldestAt) });
    }
    return null;
  }

  function recordFailure(email, ip) {
    store.recordLoginAttempt({ tenantId, email, ip, success: false });
  }

  async function login({ email, password, captchaId, captchaAnswer, ip = '', userAgent = null } = {}) {
    if (typeof email !== 'string' || typeof password !== 'string'
      || typeof captchaId !== 'string' || captchaId === ''
      || typeof captchaAnswer !== 'string' || captchaAnswer === '') {
      return fail('INVALID_INPUT');
    }

    const normalized = normalizeLoginId(email);

    // 验证码放在最前：不解决验证码就触达不到限流写入与 scrypt。
    const captchaResult = captchaService.verify({ captchaId, answer: captchaAnswer });
    if (!captchaResult.ok) return fail(captchaResult.code);

    const limited = rateLimitFailure(normalized, ip);
    if (limited) return limited;

    if (!isValidEmail(normalized)) {
      recordFailure(normalized, ip);
      return fail('INVALID_CREDENTIALS');
    }

    const user = store.getUserByEmail({ tenantId, email: normalized });
    if (!user) {
      await verifyPassword(password, await dummyHash());
      recordFailure(normalized, ip);
      return fail('INVALID_CREDENTIALS');
    }

    const verified = user.passwordHash
      ? await verifyPassword(password, user.passwordHash)
      : await verifyPassword(password, await dummyHash());
    if (!verified.ok) {
      recordFailure(normalized, ip);
      return fail('INVALID_CREDENTIALS');
    }

    if (user.status === 'disabled') return fail('ACCOUNT_DISABLED');
    // 兼容旧版尚未完成邮箱验证的账号。只有校验密码后才将其激活。
    if (user.status === 'pending') {
      const activated = store.activatePendingUser({ tenantId, userId: user.id, passwordHash: user.passwordHash });
      if (!activated.ok) return fail('INVALID_CREDENTIALS');
    }

    if (verified.needsRehash) {
      store.setUserPassword({ tenantId, userId: user.id, passwordHash: await hashPassword(password, cfg.password) });
    }

    store.clearLoginFailures({ tenantId, email: normalized });
    store.recordLoginAttempt({ tenantId, email: normalized, ip, success: true });

    const sessionToken = generateToken();
    const csrfToken = generateCsrfToken();
    const expiresAt = currentTime() + cfg.sessionTtlMs;
    const created = store.createSession({
      tenantId,
      userId: user.id,
      tokenHash: hashToken(sessionToken),
      csrfHash: hashCsrfToken(csrfToken),
      expiresAt,
      ip,
      userAgent,
    });

    return {
      ok: true,
      sessionToken,
      sessionId: created.session.id,
      csrfToken,
      expiresAt,
      user: publicUser(store.getUserById({ tenantId, userId: user.id })),
    };
  }

  function validateSession({ sessionToken } = {}) {
    if (typeof sessionToken !== 'string' || sessionToken === '') return fail('INVALID_SESSION');
    const found = store.getSessionByTokenHash({ tenantId, tokenHash: hashToken(sessionToken) });
    if (!found) return fail('INVALID_SESSION');
    const { session, user } = found;
    if (session.revokedAt !== null) return fail('INVALID_SESSION');
    const at = currentTime();
    if (session.expiresAt <= at) return fail('SESSION_EXPIRED');
    if (user.status !== 'active') return fail('ACCOUNT_DISABLED');

    if (!session.lastSeenAt || at - session.lastSeenAt > TOUCH_INTERVAL_MS) {
      store.touchSession({ tenantId, sessionId: session.id, now: at });
      session.lastSeenAt = at;
    }

    return { ok: true, session, user: publicUser(user) };
  }

  function logout({ sessionToken } = {}) {
    const validated = validateSession({ sessionToken });
    if (!validated.ok) return { ok: true };
    store.revokeSession({
      tenantId,
      userId: validated.session.userId,
      sessionId: validated.session.id,
    });
    return { ok: true };
  }

  function listSessions({ sessionToken } = {}) {
    const validated = validateSession({ sessionToken });
    if (!validated.ok) return validated;
    return {
      ok: true,
      currentSessionId: validated.session.id,
      sessions: store.listSessions({ tenantId, userId: validated.session.userId, now: currentTime() }),
    };
  }

  function revokeSession({ sessionToken, sessionId } = {}) {
    const validated = validateSession({ sessionToken });
    if (!validated.ok) return validated;
    if (typeof sessionId !== 'string' || sessionId === '') return fail('INVALID_INPUT');
    const revoked = store.revokeSession({
      tenantId,
      userId: validated.session.userId,
      sessionId,
    });
    return revoked ? { ok: true } : fail('NOT_FOUND');
  }

  async function changePassword({ sessionToken, currentPassword, newPassword } = {}) {
    const validated = validateSession({ sessionToken });
    if (!validated.ok) return validated;
    const weak = validateNewPassword(newPassword);
    if (weak) return weak;
    if (typeof currentPassword !== 'string') return fail('INVALID_INPUT');

    const user = store.getUserById({ tenantId, userId: validated.session.userId });
    const verified = user?.passwordHash
      ? await verifyPassword(currentPassword, user.passwordHash)
      : { ok: false };
    if (!verified.ok) return fail('INVALID_CREDENTIALS');

    store.setUserPassword({ tenantId, userId: user.id, passwordHash: await hashPassword(newPassword, cfg.password) });
    store.revokeAllSessions({ tenantId, userId: user.id });
    return { ok: true, reauthRequired: true };
  }

  async function resetPassword({ token, newPassword } = {}) {
    if (typeof token !== 'string' || token === '') return fail('INVALID_TOKEN');
    const weak = validateNewPassword(newPassword);
    if (weak) return weak;

    const consumed = store.consumeEmailToken({
      tenantId,
      purpose: 'reset_password',
      tokenHash: hashToken(token),
    });
    if (!consumed.ok) {
      return fail(consumed.reason === 'EXPIRED_TOKEN' ? 'EXPIRED_TOKEN' : 'INVALID_TOKEN');
    }

    store.setUserPassword({
      tenantId,
      userId: consumed.userId,
      passwordHash: await hashPassword(newPassword, cfg.password),
    });
    // 邮箱验证已下线：重置密码只负责把旧版 pending 账号激活，不再写 email_verified_at，
    // 也不会顺手解禁 disabled 账号。
    const user = store.getUserById({ tenantId, userId: consumed.userId });
    if (user?.status === 'pending') {
      store.setUserStatus({ tenantId, userId: consumed.userId, status: 'active' });
    }
    store.revokeAllSessions({ tenantId, userId: consumed.userId });
    return { ok: true };
  }

  function rotateCsrf({ sessionToken } = {}) {
    const validated = validateSession({ sessionToken });
    if (!validated.ok) return validated;
    const csrfToken = generateCsrfToken();
    const updated = store.setSessionCsrf({
      tenantId,
      sessionId: validated.session.id,
      csrfHash: hashCsrfToken(csrfToken),
    });
    return updated ? { ok: true, csrfToken } : fail('INVALID_SESSION');
  }

  function checkCsrf({ session, headerToken, cookieToken } = {}) {
    if (!session || typeof session.csrfHash !== 'string') return false;
    if (!verifyCsrf({ cookieToken, headerToken })) return false;
    return safeEqual(hashCsrfToken(headerToken), session.csrfHash);
  }

  function createCaptcha() {
    return captchaService.generate();
  }

  return {
    config: cfg,
    createCaptcha,
    register,
    login,
    logout,
    validateSession,
    listSessions,
    revokeSession,
    changePassword,
    forgotPassword,
    resetPassword,
    rotateCsrf,
    checkCsrf,
  };
}

export { createCaptchaService } from './src/captcha.js';
export { DEFAULT_AUTH_CONFIG, resolveAuthConfig } from './src/config.js';
export { createConsoleMailer } from './src/mailer.js';
export { DEFAULT_SCRYPT, hashPassword, verifyPassword } from './src/password.js';
export { generateToken, hashToken, safeEqual } from './src/tokens.js';
export { generateCsrfToken, hashCsrfToken, verifyCsrf } from './src/csrf.js';
