// 真实 HTTP 集成测试：Cookie、CSRF、验证码、限流与账号流程。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from '../../store-sqlite/index.js';
import { createCaptchaService } from '../../auth/src/captcha.js';
import { hashCsrfToken } from '../../auth/src/csrf.js';
import { hashToken } from '../../auth/src/tokens.js';
import { createFakeMailer } from '../../auth/tests/fake-mailer.mjs';
import { createAppServer } from '../index.js';

const FAST = { N: 1024, r: 8, p: 1, keylen: 64, maxmem: 8 * 1024 * 1024 };
const PASSWORD = 'password-123';

async function setup(config = {}) {
  const store = openStore();
  const mailer = createFakeMailer();
  const captcha = createCaptchaService({ codeFactory: () => '1234' });
  const server = createAppServer({
    store,
    mailer,
    captcha,
    config: { password: FAST, publicBaseUrl: 'http://127.0.0.1:8788', ...config },
  });
  const { port } = await server.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  const client = makeClient(base);
  return {
    store,
    mailer,
    server,
    client,
    base,
    async cleanup() {
      await server.close();
      store.close();
    },
  };
}

function makeClient(base) {
  const jar = {};
  function cookieHeader() {
    return Object.entries(jar).map(([name, value]) => `${name}=${value}`).join('; ');
  }
  async function request(method, path, { body, headers = {} } = {}) {
    const finalHeaders = { ...headers };
    if (body !== undefined) finalHeaders['content-type'] = finalHeaders['content-type'] ?? 'application/json';
    const cookies = cookieHeader();
    if (cookies) finalHeaders.cookie = cookies;

    const response = await fetch(`${base}${path}`, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });

    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const cookie of setCookies) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (/max-age=0/i.test(cookie)) delete jar[name];
      else jar[name] = value;
    }

    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      setCookies,
      text,
      json: text ? JSON.parse(text) : null,
    };
  }
  return { request, jar, csrf: () => jar.allbot_csrf };
}

function createDirectSession(ctx, email = 'other@example.com') {
  const created = ctx.store.createUser({ tenantId: 'default', email });
  assert.equal(created.ok, true);
  ctx.store.setUserStatus({ tenantId: 'default', userId: created.user.id, status: 'active' });

  const sessionToken = `direct-${randomUUID()}`;
  const csrfToken = `csrf-${randomUUID()}`;
  ctx.store.createSession({
    tenantId: 'default',
    userId: created.user.id,
    tokenHash: hashToken(sessionToken),
    csrfHash: hashCsrfToken(csrfToken),
    expiresAt: Date.now() + 60 * 60 * 1000,
  });

  const client = makeClient(ctx.base);
  client.jar.allbot_session = sessionToken;
  client.jar.allbot_csrf = csrfToken;
  return { user: created.user, client, csrfToken };
}

function tokenFrom(message) {
  const match = String(message?.text ?? '').match(/token=([^\s&]+)/);
  assert.ok(match, '邮件里应包含 token');
  return decodeURIComponent(match[1]);
}

async function registerUser(client, email = 'user@example.com', password = PASSWORD) {
  const registered = await client.request('POST', '/api/auth/register', { body: { email, password } });
  assert.equal(registered.status, 202);
}

async function loginRequest(client, email = 'user@example.com', password = PASSWORD, answer = '1234') {
  const captcha = await client.request('GET', '/api/auth/captcha');
  assert.equal(captcha.status, 200);
  return client.request('POST', '/api/auth/login', {
    body: { email, password, captchaId: captcha.json.captchaId, captchaAnswer: answer },
  });
}

test('http：健康检查返回 schemaVersion', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.client.request('GET', '/api/health');
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, schemaVersion: 6 });
  } finally {
    await ctx.cleanup();
  }
});

test('http：验证码接口返回 SVG 且禁止缓存', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.client.request('GET', '/api/auth/captcha');
    assert.equal(response.status, 200);
    assert.ok(response.json.captchaId);
    assert.ok(response.json.svg.includes('<line'));
    assert.ok(!response.json.svg.includes('<text'));
    assert.equal(response.headers.get('cache-control'), 'no-store');
  } finally {
    await ctx.cleanup();
  }
});

test('http：注册后可直接登录，移除注册邮箱验证接口', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    const user = ctx.store.getUserByEmail({ tenantId: 'default', email: 'user@example.com' });
    assert.equal(user.status, 'active');
    assert.equal(user.emailVerifiedAt, null);
    assert.equal(ctx.mailer.byPurpose('verify_email').length, 0);
    assert.equal((await loginRequest(ctx.client)).status, 200);
    for (const route of ['/api/auth/verify-email', '/api/auth/resend-verification']) {
      assert.equal((await ctx.client.request('POST', route, { body: {} })).status, 404);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('http：登录缺少验证码字段返回 400', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    const response = await ctx.client.request('POST', '/api/auth/login', {
      body: { email: 'user@example.com', password: PASSWORD },
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.code, 'INVALID_INPUT');
  } finally {
    await ctx.cleanup();
  }
});

test('http：验证码错误返回 400 且不下发会话', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    const response = await loginRequest(ctx.client, 'user@example.com', PASSWORD, '0000');
    assert.equal(response.status, 400);
    assert.equal(response.json.code, 'CAPTCHA_INVALID');
    assert.equal(ctx.client.jar.allbot_session, undefined);
  } finally {
    await ctx.cleanup();
  }
});

test('http：登录成功下发 HttpOnly 会话与可读 CSRF Cookie', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    const response = await loginRequest(ctx.client);
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.user.email, 'user@example.com');

    const sessionCookie = response.setCookies.find((cookie) => cookie.startsWith('allbot_session='));
    const csrfCookie = response.setCookies.find((cookie) => cookie.startsWith('allbot_csrf='));
    assert.ok(sessionCookie.includes('HttpOnly'));
    assert.ok(sessionCookie.includes('SameSite=Lax'));
    assert.ok(!csrfCookie.includes('HttpOnly'));
    assert.ok(csrfCookie.includes('SameSite=Lax'));
  } finally {
    await ctx.cleanup();
  }
});

test('http：me 需要有效会话', async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.client.request('GET', '/api/auth/me')).status, 401);
    await registerUser(ctx.client);
    assert.equal((await loginRequest(ctx.client)).status, 200);
    const me = await ctx.client.request('GET', '/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, 'user@example.com');
  } finally {
    await ctx.cleanup();
  }
});

test('http：登出缺少 CSRF 返回 403，带 CSRF 返回 204', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    await loginRequest(ctx.client);
    assert.equal((await ctx.client.request('POST', '/api/auth/logout')).status, 403);

    const logout = await ctx.client.request('POST', '/api/auth/logout', {
      headers: { 'x-csrf-token': ctx.client.csrf() },
    });
    assert.equal(logout.status, 204);
    assert.equal((await ctx.client.request('GET', '/api/auth/me')).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('http：会话列表与跨用户删除隔离', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client, 'owner@example.com');
    await loginRequest(ctx.client, 'owner@example.com');
    // 单用户实例不允许注册第二个账号；直接建会话验证跨用户撤销。
    const other = createDirectSession(ctx, 'other@example.com');

    const list = await ctx.client.request('GET', '/api/auth/sessions');
    assert.equal(list.status, 200);
    assert.equal(list.json.sessions.length, 1);
    const ownSessionId = list.json.sessions[0].id;

    const otherList = await other.client.request('GET', '/api/auth/sessions');
    assert.equal(otherList.status, 200);
    const foreignId = otherList.json.sessions[0].id;

    const cross = await ctx.client.request('DELETE', `/api/auth/sessions/${foreignId}`, {
      headers: { 'x-csrf-token': ctx.client.csrf() },
    });
    assert.equal(cross.status, 404);

    const own = await ctx.client.request('DELETE', `/api/auth/sessions/${ownSessionId}`, {
      headers: { 'x-csrf-token': ctx.client.csrf() },
    });
    assert.equal(own.status, 200);
    assert.equal((await ctx.client.request('GET', '/api/auth/me')).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('http：错误密码返回 401', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    const response = await loginRequest(ctx.client, 'user@example.com', 'wrong-password');
    assert.equal(response.status, 401);
    assert.equal(response.json.code, 'INVALID_CREDENTIALS');
  } finally {
    await ctx.cleanup();
  }
});

test('http：连续失败返回 429 与 Retry-After', async () => {
  const ctx = await setup({ maxLoginFailures: 2 });
  try {
    await registerUser(ctx.client);
    await loginRequest(ctx.client, 'user@example.com', 'wrong-password');
    await loginRequest(ctx.client, 'user@example.com', 'wrong-password');
    const limited = await loginRequest(ctx.client);
    assert.equal(limited.status, 429);
    assert.equal(limited.json.code, 'RATE_LIMITED');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
    await ctx.cleanup();
  }
});

test('http：找回密码后重置会撤销旧会话', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    await loginRequest(ctx.client);
    assert.equal((await ctx.client.request('POST', '/api/auth/forgot-password', {
      body: { email: 'user@example.com' },
    })).status, 202);

    const mail = ctx.mailer.byPurpose('reset_password').at(-1);
    const reset = await ctx.client.request('POST', '/api/auth/reset-password', {
      body: { token: tokenFrom(mail), password: 'reset-password-789' },
    });
    assert.equal(reset.status, 200);
    assert.equal((await ctx.client.request('GET', '/api/auth/me')).status, 401);

    const login = await loginRequest(ctx.client, 'user@example.com', 'reset-password-789');
    assert.equal(login.status, 200);
  } finally {
    await ctx.cleanup();
  }
});

test('http：修改密码会清空 Cookie 并要求重新登录', async () => {
  const ctx = await setup();
  try {
    await registerUser(ctx.client);
    await loginRequest(ctx.client);
    const changed = await ctx.client.request('POST', '/api/auth/change-password', {
      headers: { 'x-csrf-token': ctx.client.csrf() },
      body: { currentPassword: PASSWORD, newPassword: 'new-password-456' },
    });
    assert.equal(changed.status, 200);
    assert.equal(ctx.client.jar.allbot_session, undefined);
    assert.equal((await ctx.client.request('GET', '/api/auth/me')).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('http：请求体过大返回 413', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.client.request('POST', '/api/auth/register', {
      body: { email: 'a@b.com', password: 'x'.repeat(70 * 1024) },
    });
    assert.equal(response.status, 413);
  } finally {
    await ctx.cleanup();
  }
});

test('http：畸形 JSON 返回 400', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.client.request('POST', '/api/auth/register', { body: '{' });
    assert.equal(response.status, 400);
  } finally {
    await ctx.cleanup();
  }
});

test('http：非 JSON Content-Type 返回 415', async () => {
  const ctx = await setup();
  try {
    const response = await ctx.client.request('POST', '/api/auth/register', {
      body: 'email=a@b.com',
      headers: { 'content-type': 'text/plain' },
    });
    assert.equal(response.status, 415);
  } finally {
    await ctx.cleanup();
  }
});

test('http：实例注册状态与单用户限制', async () => {
  const ctx = await setup();
  try {
    const before = await ctx.client.request('GET', '/api/auth/instance');
    assert.equal(before.status, 200);
    assert.equal(before.json.claimed, false);

    await registerUser(ctx.client, 'owner@example.com');
    const after = await ctx.client.request('GET', '/api/auth/instance');
    assert.equal(after.status, 200);
    assert.equal(after.json.claimed, true);

    const second = await ctx.client.request('POST', '/api/auth/register', {
      body: { email: 'second@example.com', password: PASSWORD },
    });
    assert.equal(second.status, 409);
    assert.equal(second.json.code, 'INSTANCE_ALREADY_CLAIMED');
  } finally {
    await ctx.cleanup();
  }
});

test('http：跨源写请求被拒绝，同源放行', async () => {
  const ctx = await setup();
  try {
    const evil = await ctx.client.request('POST', '/api/auth/register', {
      body: { email: 'a@example.com', password: PASSWORD },
      headers: { origin: 'http://evil.example' },
    });
    assert.equal(evil.status, 403);

    const same = await ctx.client.request('POST', '/api/auth/register', {
      body: { email: 'a@example.com', password: PASSWORD },
      headers: { origin: ctx.base },
    });
    assert.equal(same.status, 202);
  } finally {
    await ctx.cleanup();
  }
});

test('http：错误方法与未知路由', async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.client.request('GET', '/api/auth/login')).status, 405);
    assert.equal((await ctx.client.request('GET', '/api/nope')).status, 404);
  } finally {
    await ctx.cleanup();
  }
});
