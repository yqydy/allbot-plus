// 认证服务全流程：注册、登录（含验证码）、会话、改密与重置。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../store-sqlite/index.js';
import { createAuthService } from '../index.js';
import { createCaptchaService } from '../src/captcha.js';
import { hashToken } from '../src/tokens.js';
import { createFakeMailer } from './fake-mailer.mjs';

const FAST = { N: 1024, r: 8, p: 1, keylen: 64, maxmem: 8 * 1024 * 1024 };
const PASSWORD = 'password-123';

function setup(config = {}) {
  let nowMs = 1_000_000;
  const store = openStore({ now: () => nowMs });
  const mailer = createFakeMailer();
  const captcha = createCaptchaService({ now: () => nowMs, codeFactory: () => '1234' });
  const auth = createAuthService({
    store,
    mailer,
    captcha,
    now: () => nowMs,
    config: { password: FAST, publicBaseUrl: 'http://localhost:8788', ...config },
  });
  return {
    store,
    mailer,
    captcha,
    auth,
    now: () => nowMs,
    advance(ms) { nowMs += ms; },
    cleanup() { store.close(); },
  };
}

function tokenFrom(message) {
  const match = String(message?.text ?? '').match(/token=([^\s&]+)/);
  assert.ok(match, '邮件里应包含 token');
  return decodeURIComponent(match[1]);
}

function captchaFields(ctx, answer = '1234') {
  const { captchaId } = ctx.auth.createCaptcha();
  return { captchaId, captchaAnswer: answer };
}

async function registerUser(ctx, { email = 'user@example.com', password = PASSWORD } = {}) {
  const registered = await ctx.auth.register({ email, password });
  assert.equal(registered.ok, true);
  return registered;
}

async function login(ctx, { email = 'user@example.com', password = PASSWORD, ip = '1.1.1.1', answer = '1234' } = {}) {
  return ctx.auth.login({ email, password, ip, ...captchaFields(ctx, answer) });
}

test('注册：创建可登录用户且不发送验证邮件', async () => {
  const ctx = setup();
  try {
    const result = await ctx.auth.register({ email: 'User@Example.com', password: PASSWORD });
    assert.equal(result.ok, true);
    assert.ok(result.userId);
    const user = ctx.store.getUserByEmail({ tenantId: 'default', email: 'user@example.com' });
    assert.equal(user.status, 'active');
    assert.equal(user.emailVerifiedAt, null);
    assert.equal(ctx.mailer.messages.length, 0);
  } finally {
    ctx.cleanup();
  }
});

test('注册：已有账号后再次注册返回 409 且不发信', async () => {
  const ctx = setup();
  try {
    await ctx.auth.register({ email: 'user@example.com', password: PASSWORD });
    const before = ctx.mailer.messages.length;
    const second = await ctx.auth.register({ email: 'second@example.com', password: PASSWORD });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'INSTANCE_ALREADY_CLAIMED');
    assert.equal(second.status, 409);
    assert.equal(ctx.mailer.messages.length, before);
    assert.equal(ctx.store.stats().users, 1);
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 1);
  } finally {
    ctx.cleanup();
  }
});

test('注册：首个账号接管 default 身份', async () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 0);
    const first = await ctx.auth.register({ email: 'first@example.com', password: PASSWORD });
    assert.equal(first.ok, true);
    assert.equal(first.userId, 'default');
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 1);
    assert.equal(ctx.store.getUserById({ tenantId: 'default', userId: 'default' }).email, 'first@example.com');

    const second = await ctx.auth.register({ email: 'second@example.com', password: PASSWORD });
    assert.equal(second.code, 'INSTANCE_ALREADY_CLAIMED');
    assert.equal(ctx.store.stats().users, 1);
  } finally {
    ctx.cleanup();
  }
});

test('注册：非法邮箱与弱密码被拒绝', async () => {
  const ctx = setup();
  try {
    assert.equal((await ctx.auth.register({ email: 'not-an-email', password: PASSWORD })).code, 'INVALID_EMAIL');
    assert.equal((await ctx.auth.register({ email: 'a@b.com', password: 'short' })).code, 'WEAK_PASSWORD');
    assert.equal((await ctx.auth.register({ email: 'a@b.com', password: 'x'.repeat(200) })).code, 'WEAK_PASSWORD');
  } finally {
    ctx.cleanup();
  }
});

test('登录：历史待验证账号可用原密码登录并保留原用户 ID', async () => {
  const ctx = setup();
  try {
    const registered = await registerUser(ctx);
    ctx.store.setUserStatus({ userId: registered.userId, status: 'pending' });

    const wrong = await login(ctx, { password: 'wrong-password' });
    assert.equal(wrong.code, 'INVALID_CREDENTIALS');
    assert.equal(ctx.store.getUserById({ userId: registered.userId }).status, 'pending');

    const result = await login(ctx);
    assert.equal(result.ok, true);
    assert.equal(result.user.id, registered.userId);
    assert.equal(result.user.status, 'active');
    assert.equal(result.user.emailVerifiedAt, null);
    assert.equal(ctx.auth.validateSession({ sessionToken: result.sessionToken }).ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('登录：注册后直接登录，且会话只存哈希', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const result = await login(ctx);
    assert.equal(result.ok, true);
    assert.ok(result.sessionToken);
    assert.ok(result.csrfToken);
    assert.equal(result.user.email, 'user@example.com');
    const stored = ctx.store.getSessionByTokenHash({
      tenantId: 'default',
      tokenHash: hashToken(result.sessionToken),
    });
    assert.ok(stored);
    assert.notEqual(stored.session.id, result.sessionToken);
  } finally {
    ctx.cleanup();
  }
});

test('重置：过期 token 返回 EXPIRED_TOKEN', async () => {
  const ctx = setup({ resetTokenTtlMs: 1000 });
  try {
    await ctx.auth.register({ email: 'user@example.com', password: PASSWORD });
    await ctx.auth.forgotPassword({ email: 'user@example.com' });
    ctx.advance(1001);
    const result = await ctx.auth.resetPassword({ token: tokenFrom(ctx.mailer.last()), newPassword: 'reset-password-789' });
    assert.equal(result.code, 'EXPIRED_TOKEN');
  } finally {
    ctx.cleanup();
  }
});

test('重置：冷却期内重复请求不发新邮件', async () => {
  const ctx = setup();
  try {
    await ctx.auth.register({ email: 'user@example.com', password: PASSWORD });
    await ctx.auth.forgotPassword({ email: 'user@example.com' });
    await ctx.auth.forgotPassword({ email: 'user@example.com' });
    assert.equal(ctx.mailer.byPurpose('reset_password').length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('重置：重新发信会作废旧 token', async () => {
  const ctx = setup();
  try {
    await ctx.auth.register({ email: 'user@example.com', password: PASSWORD });
    await ctx.auth.forgotPassword({ email: 'user@example.com' });
    const oldToken = tokenFrom(ctx.mailer.last());
    ctx.advance(61_000);
    await ctx.auth.forgotPassword({ email: 'user@example.com' });
    const newToken = tokenFrom(ctx.mailer.last());
    assert.equal((await ctx.auth.resetPassword({ token: oldToken, newPassword: 'reset-password-789' })).code, 'INVALID_TOKEN');
    assert.equal((await ctx.auth.resetPassword({ token: newToken, newPassword: 'reset-password-789' })).ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('登录：错误密码与未知邮箱返回同一错误码并记录失败', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const wrong = await login(ctx, { password: 'wrong-password' });
    const unknown = await login(ctx, { email: 'nobody@example.com' });
    assert.equal(wrong.code, 'INVALID_CREDENTIALS');
    assert.equal(unknown.code, 'INVALID_CREDENTIALS');
    const counts = ctx.store.countRecentFailures({
      tenantId: 'default', email: 'user@example.com', ip: '1.1.1.1', since: ctx.now() - 60_000,
    });
    assert.equal(counts.byEmail.count, 1);
  } finally {
    ctx.cleanup();
  }
});

test('登录：短账号映射到 allbot.local 域名', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx, { email: 'admin@allbot.local' });
    const result = await login(ctx, { email: 'admin' });
    assert.equal(result.ok, true);
    assert.equal(result.user.email, 'admin@allbot.local');
  } finally {
    ctx.cleanup();
  }
});

test('登录：连续失败达到阈值后返回 429 语义', async () => {
  const ctx = setup({ maxLoginFailures: 3 });
  try {
    await registerUser(ctx);
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await login(ctx, { password: 'wrong-password' })).code, 'INVALID_CREDENTIALS');
    }
    const limited = await login(ctx);
    assert.equal(limited.code, 'RATE_LIMITED');
    assert.ok(limited.retryAfterSec >= 1);
  } finally {
    ctx.cleanup();
  }
});

test('登录：成功登录清空失败计数', async () => {
  const ctx = setup({ maxLoginFailures: 3 });
  try {
    await registerUser(ctx);
    await login(ctx, { password: 'wrong-password' });
    await login(ctx, { password: 'wrong-password' });
    assert.equal((await login(ctx)).ok, true);
    const counts = ctx.store.countRecentFailures({
      tenantId: 'default', email: 'user@example.com', ip: '1.1.1.1', since: ctx.now() - 60_000,
    });
    assert.equal(counts.byEmail.count, 0);
  } finally {
    ctx.cleanup();
  }
});

test('验证码：缺失字段返回 INVALID_INPUT', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const result = await ctx.auth.login({ email: 'user@example.com', password: PASSWORD, ip: '1.1.1.1' });
    assert.equal(result.code, 'INVALID_INPUT');
  } finally {
    ctx.cleanup();
  }
});

test('验证码：答错不写入密码失败记录', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const result = await login(ctx, { answer: '0000' });
    assert.equal(result.code, 'CAPTCHA_INVALID');
    const counts = ctx.store.countRecentFailures({
      tenantId: 'default', email: 'user@example.com', ip: '1.1.1.1', since: ctx.now() - 60_000,
    });
    assert.equal(counts.byEmail.count, 0);
  } finally {
    ctx.cleanup();
  }
});

test('验证码：登录成功后已被消费', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const fields = captchaFields(ctx);
    assert.equal((await ctx.auth.login({ email: 'user@example.com', password: PASSWORD, ip: '1.1.1.1', ...fields })).ok, true);
    const reused = await ctx.auth.login({ email: 'user@example.com', password: PASSWORD, ip: '1.1.1.1', ...fields });
    assert.equal(reused.code, 'CAPTCHA_INVALID');
  } finally {
    ctx.cleanup();
  }
});

test('验证码：过期返回 CAPTCHA_EXPIRED', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const fields = captchaFields(ctx);
    ctx.advance(5 * 60 * 1000 + 1);
    const result = await ctx.auth.login({ email: 'user@example.com', password: PASSWORD, ip: '1.1.1.1', ...fields });
    assert.equal(result.code, 'CAPTCHA_EXPIRED');
  } finally {
    ctx.cleanup();
  }
});

test('会话：校验通过、过期与登出撤销', async () => {
  const ctx = setup({ sessionTtlMs: 1000 });
  try {
    await registerUser(ctx);
    const first = await login(ctx);
    const valid = ctx.auth.validateSession({ sessionToken: first.sessionToken });
    assert.equal(valid.ok, true);
    assert.equal(valid.user.email, 'user@example.com');

    ctx.advance(1001);
    assert.equal(ctx.auth.validateSession({ sessionToken: first.sessionToken }).code, 'SESSION_EXPIRED');

    const second = await login(ctx);
    assert.equal(ctx.auth.logout({ sessionToken: second.sessionToken }).ok, true);
    assert.equal(ctx.auth.validateSession({ sessionToken: second.sessionToken }).code, 'INVALID_SESSION');
  } finally {
    ctx.cleanup();
  }
});

test('会话：列表包含当前会话，可撤销其他会话', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const first = await login(ctx, { ip: '1.1.1.1' });
    const second = await login(ctx, { ip: '2.2.2.2' });

    const list = ctx.auth.listSessions({ sessionToken: second.sessionToken });
    assert.equal(list.ok, true);
    assert.equal(list.currentSessionId, second.sessionId);
    assert.equal(list.sessions.length, 2);

    const revoked = ctx.auth.revokeSession({ sessionToken: second.sessionToken, sessionId: first.sessionId });
    assert.equal(revoked.ok, true);
    assert.equal(ctx.auth.validateSession({ sessionToken: first.sessionToken }).code, 'INVALID_SESSION');
    assert.equal(ctx.auth.validateSession({ sessionToken: second.sessionToken }).ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('改密：撤销全部会话，旧密码失效', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const session = await login(ctx);
    const changed = await ctx.auth.changePassword({
      sessionToken: session.sessionToken,
      currentPassword: PASSWORD,
      newPassword: 'new-password-456',
    });
    assert.equal(changed.ok, true);
    assert.equal(changed.reauthRequired, true);
    assert.equal(ctx.auth.validateSession({ sessionToken: session.sessionToken }).code, 'INVALID_SESSION');
    assert.equal((await login(ctx, { password: PASSWORD })).code, 'INVALID_CREDENTIALS');
    assert.equal((await login(ctx, { password: 'new-password-456' })).ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('重置：邮件 token 可用、单次、并撤销会话', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const session = await login(ctx);
    await ctx.auth.forgotPassword({ email: 'user@example.com' });
    const mail = ctx.mailer.byPurpose('reset_password').at(-1);
    assert.ok(mail);
    const token = tokenFrom(mail);

    const reset = await ctx.auth.resetPassword({ token, newPassword: 'reset-password-789' });
    assert.equal(reset.ok, true);
    assert.equal(ctx.auth.validateSession({ sessionToken: session.sessionToken }).code, 'INVALID_SESSION');
    assert.equal((await ctx.auth.resetPassword({ token, newPassword: 'another-password' })).code, 'INVALID_TOKEN');
    assert.equal((await login(ctx, { password: 'reset-password-789' })).ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('找密：未知邮箱与已知邮箱都返回 ok，只有已知邮箱发信', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const before = ctx.mailer.byPurpose('reset_password').length;
    assert.equal((await ctx.auth.forgotPassword({ email: 'nobody@example.com' })).ok, true);
    assert.equal(ctx.mailer.byPurpose('reset_password').length, before);
    assert.equal((await ctx.auth.forgotPassword({ email: 'user@example.com' })).ok, true);
    assert.equal(ctx.mailer.byPurpose('reset_password').length, before + 1);
  } finally {
    ctx.cleanup();
  }
});

test('安全：禁用账号在密码正确后返回 ACCOUNT_DISABLED', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const user = ctx.store.getUserByEmail({ tenantId: 'default', email: 'user@example.com' });
    ctx.store.setUserStatus({ tenantId: 'default', userId: user.id, status: 'disabled' });
    assert.equal((await login(ctx)).code, 'ACCOUNT_DISABLED');
  } finally {
    ctx.cleanup();
  }
});

test('CSRF：三处一致才通过，轮换后旧 token 失效', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const session = await login(ctx);
    const valid = ctx.auth.validateSession({ sessionToken: session.sessionToken });
    assert.equal(ctx.auth.checkCsrf({
      session: valid.session,
      headerToken: session.csrfToken,
      cookieToken: session.csrfToken,
    }), true);
    assert.equal(ctx.auth.checkCsrf({
      session: valid.session,
      headerToken: session.csrfToken,
      cookieToken: 'other',
    }), false);

    const rotated = ctx.auth.rotateCsrf({ sessionToken: session.sessionToken });
    assert.equal(rotated.ok, true);
    const after = ctx.auth.validateSession({ sessionToken: session.sessionToken });
    assert.equal(ctx.auth.checkCsrf({
      session: after.session,
      headerToken: session.csrfToken,
      cookieToken: session.csrfToken,
    }), false);
    assert.equal(ctx.auth.checkCsrf({
      session: after.session,
      headerToken: rotated.csrfToken,
      cookieToken: rotated.csrfToken,
    }), true);
  } finally {
    ctx.cleanup();
  }
});

test('安全：邮件内容不包含明文密码', async () => {
  const ctx = setup();
  try {
    await registerUser(ctx);
    const serialized = JSON.stringify(ctx.mailer.messages);
    assert.ok(!serialized.includes(PASSWORD));
    assert.ok(!serialized.includes('wrong-password'));
  } finally {
    ctx.cleanup();
  }
});
