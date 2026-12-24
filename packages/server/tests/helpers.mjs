// 服务端测试共享工具：真实端口、Cookie 客户端、登录流程与假渠道。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../store-sqlite/index.js';
import { createCaptchaService } from '../../auth/src/captcha.js';
import { hashCsrfToken } from '../../auth/src/csrf.js';
import { hashToken } from '../../auth/src/tokens.js';
import { createFakeMailer } from '../../auth/tests/fake-mailer.mjs';
import { createAppServer } from '../index.js';

export const FAST = { N: 1024, r: 8, p: 1, keylen: 64, maxmem: 8 * 1024 * 1024 };
export const PASSWORD = 'password-123';
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

export function makeClient(base) {
  const jar = {};
  const cookieHeader = () => Object.entries(jar)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');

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

    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (/max-age=0/i.test(cookie)) delete jar[name];
      else jar[name] = value;
    }

    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  return {
    request,
    jar,
    cookieHeader,
    csrf: () => jar.allbot_csrf,
  };
}

export function fakeProvider({
  id = 'http',
  accounts = ['local'],
  status = 'implemented',
  outbound = true,
  outboundError = null,
  sendSegments = null,
  mediaFetch = null,
} = {}) {
  return {
    id,
    label: `${id} label`,
    platform: id,
    way: 'webhook',
    status,
    risk: 'low',
    login: { kind: 'none' },
    capabilities: {
      chatTypes: ['dm', 'group'],
      ...(sendSegments ? { segments: { receive: ['text'], send: sendSegments } } : {}),
    },
    accounts: { listAccountIds: () => [...accounts] },
    outbound: outbound
      ? {
        async sendText() {
          if (outboundError) return { ok: false, error: outboundError, retryable: false };
          return { ok: true };
        },
      }
      : undefined,
    ...(mediaFetch ? { media: { fetch: mediaFetch } } : {}),
  };
}

export async function startApp({
  config = {},
  providers = [fakeProvider()],
  hub = null,
  accounts = null,
  ssePollMs = 20,
  sseHeartbeatMs = 1000,
  tenantId = 'default',
  publicDir = null,
  directoryCacheTtlMs = undefined,
  directoryTimeoutMs = undefined,
} = {}) {
  const store = openStore();
  const mailer = createFakeMailer();
  const captcha = createCaptchaService({ codeFactory: () => '1234' });
  const mediaDir = mkdtempSync(join(ROOT, 'temp', 'media-test-'));
  const server = createAppServer({
    store,
    mailer,
    captcha,
    providers,
    hub,
    accounts,
    tenantId,
    publicDir,
    mediaDir,
    ssePollMs,
    sseHeartbeatMs,
    ...(directoryCacheTtlMs !== undefined ? { directoryCacheTtlMs } : {}),
    ...(directoryTimeoutMs !== undefined ? { directoryTimeoutMs } : {}),
    config: {
      password: FAST,
      publicBaseUrl: 'http://127.0.0.1:8788',
      ...config,
    },
  });
  const { port } = await server.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;

  return {
    store,
    mailer,
    server,
    base,
    client: makeClient(base),
    async cleanup() {
      await server.close();
      store.close();
      rmSync(mediaDir, { recursive: true, force: true });
    },
  };
}

export async function registerUser(client, email = 'user@example.com', password = PASSWORD) {
  const registered = await client.request('POST', '/api/auth/register', { body: { email, password } });
  assert.equal(registered.status, 202, registered.text);
}

export async function loginRequest(client, email = 'user@example.com', password = PASSWORD, answer = '1234') {
  const captcha = await client.request('GET', '/api/auth/captcha');
  assert.equal(captcha.status, 200);
  return client.request('POST', '/api/auth/login', {
    body: {
      email,
      password,
      captchaId: captcha.json.captchaId,
      captchaAnswer: answer,
    },
  });
}

export async function signIn(ctx, client = ctx.client, email = 'user@example.com', password = PASSWORD) {
  await registerUser(client, email, password);
  const login = await loginRequest(client, email, password);
  assert.equal(login.status, 200, login.text);
  return login;
}

// 单用户实例不允许注册第二个账号；需要测试资源隔离时，直接建用户和会话。
export function createDirectSession(ctx, { email = 'other@example.com', tenantId = 'default' } = {}) {
  const created = ctx.store.createUser({ tenantId, email, displayName: 'Other' });
  assert.equal(created.ok, true);
  ctx.store.setUserStatus({ tenantId, userId: created.user.id, status: 'active' });

  const sessionToken = `direct-${randomUUID()}`;
  const csrfToken = `csrf-${randomUUID()}`;
  ctx.store.createSession({
    tenantId,
    userId: created.user.id,
    tokenHash: hashToken(sessionToken),
    csrfHash: hashCsrfToken(csrfToken),
    expiresAt: Date.now() + 60 * 60 * 1000,
  });

  const client = makeClient(ctx.base);
  client.jar.allbot_session = sessionToken;
  client.jar.allbot_csrf = csrfToken;
  return { user: created.user, sessionToken, csrfToken, client };
}
