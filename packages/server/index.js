// AllBot HTTP 服务：认证 + 收件箱 + 统一发送 + SSE + 静态页面。
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createAuthService, createConsoleMailer } from '../auth/index.js';
import { SCHEMA_VERSION } from '../store-sqlite/index.js';
import { clearCookie, parseCookies, readJson, sendJson, serializeCookie } from './src/http.js';
export { createAccountManager } from './src/accounts.js';

import { createInboxService } from './src/inbox.js';
import { createMediaStore } from './src/media.js';
import { createSseHub } from './src/sse.js';
import { createStaticHandler } from './src/static.js';

// 入站 native 媒体单次最多回传 25 MB，避免一次预览把服务端内存拖垮。
const NATIVE_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

const MESSAGES = {
  INVALID_INPUT: '参数不完整或格式错误',
  INVALID_EMAIL: '邮箱格式不正确',
  WEAK_PASSWORD: '密码强度不足',
  INVALID_CREDENTIALS: '邮箱或密码错误',
  ACCOUNT_DISABLED: '账号已被禁用',
  INVALID_SESSION: '会话无效',
  SESSION_EXPIRED: '会话已过期',
  RATE_LIMITED: '尝试过于频繁，请稍后再试',
  INVALID_TOKEN: '链接无效',
  EXPIRED_TOKEN: '链接已过期',
  NOT_FOUND: '目标不存在',
  FORBIDDEN: '请求被拒绝',
  CAPTCHA_INVALID: '验证码错误',
  CAPTCHA_EXPIRED: '验证码已过期',
  PROVIDER_NOT_FOUND: '渠道不存在',
  CHANNEL_NOT_IMPLEMENTED: '渠道尚未实现',
  ACCOUNT_NOT_FOUND: '账号不存在',
  ACCOUNT_ALREADY_BOUND: '该账号已绑定其他用户',
  CONVERSATION_NOT_FOUND: '会话不存在',
  TEXT_REQUIRED: '消息内容不能为空',
  TEXT_TOO_LONG: '消息内容过长',
  OUTBOUND_UNAVAILABLE: '该渠道不支持主动发送',
  UNSUPPORTED_SEGMENT: '该渠道暂不支持此消息类型',
  UNSUPPORTED_CAPABILITY: '该渠道暂不支持所请求的操作',
  REPLY_CONTEXT_EXPIRED: '回复窗口已过期',
  IDEMPOTENCY_CONFLICT: '幂等键冲突',
  INSTANCE_ALREADY_CLAIMED: '本实例已有账号，请直接登录',
  INSTANCE_NOT_READY: '实例尚未初始化，请重启服务后再试',
  INVALID_MIME: '文件类型不合法',
  INVALID_DATA: '文件内容为空或格式错误',
  FILE_TOO_LARGE: '文件超过大小限制',
  LOGIN_UNSUPPORTED: '该渠道暂不支持页面内接入',
  LOGIN_START_FAILED: '登录流程启动失败',
  LOGIN_FLOW_NOT_FOUND: '登录流程不存在或已失效',
  LOGIN_POLL_FAILED: '登录状态查询失败',
  LOGIN_SUBMIT_UNSUPPORTED: '该登录方式不需要提交表单',
  LOGIN_SUBMIT_FAILED: '登录信息提交失败',
  LOGIN_RESULT_INVALID: '登录结果无效',
  LOGOUT_UNSUPPORTED: '该渠道暂不支持页面内解绑',
  TOO_MANY_LOGIN_FLOWS: '登录流程过多，请稍后再试',
};

const ALLOWED_METHODS = {
  '/api/health': ['GET'],
  '/api/auth/captcha': ['GET'],
  '/api/auth/instance': ['GET'],
  '/api/auth/csrf': ['GET'],
  '/api/auth/register': ['POST'],
  '/api/auth/login': ['POST'],
  '/api/auth/logout': ['POST'],
  '/api/auth/me': ['GET'],
  '/api/auth/sessions': ['GET'],
  '/api/auth/forgot-password': ['POST'],
  '/api/auth/reset-password': ['POST'],
  '/api/auth/change-password': ['POST'],
  '/api/inbox': ['GET'],
  '/api/channels': ['GET'],
  '/api/plugins': ['GET'],
  '/api/plugins/reload': ['POST'],
  '/api/messages': ['POST'],
  '/api/uploads': ['POST'],
  '/api/events': ['GET'],
};

function failBody(result) {
  return {
    ok: false,
    code: result.code,
    ...(result.supportedVersions ? { supportedVersions: result.supportedVersions } : {}),
    message: MESSAGES[result.code] ?? '请求失败',
  };
}

export function createAppServer({
  store,
  config = {},
  mailer = null,
  captcha = null,
  now = Date.now,
  logger = null,
  hub = null,
  providers = null,
  accounts = null,
  channelPlugins = null,
  tenantId = null,
  publicDir = null,
  mediaDir = undefined,
  mediaStore = null,
  ssePollMs = 750,
  sseHeartbeatMs = 25000,
  directoryCacheTtlMs = 5 * 60 * 1000,
  directoryTimeoutMs = 8000,
} = {}) {
  if (!store) throw new Error('createAppServer 需要 store');

  const effectiveMailer = mailer ?? createConsoleMailer();
  const auth = createAuthService({ store, mailer: effectiveMailer, config, now, captcha });
  const { sessionName, csrfName, secure } = auth.config.cookie;
  const currentTime = () => Number(now());
  const effectiveTenantId = tenantId ?? auth.config.tenantId;
  const inbox = createInboxService({
    store,
    providers: providers ?? [],
    hub,
    tenantId: effectiveTenantId,
  });
  const providerMap = new Map((providers ?? []).map((provider) => [provider.id, provider]));
  // 成员目录缓存：平台接口慢且有限流，默认 5 分钟内复用；并发请求合并为一次。
  const directoryCache = new Map();
  const directoryInflight = new Map();

  function withDirectoryTimeout(promise) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('读取成员列表超时');
        error.code = 'DIRECTORY_TIMEOUT';
        reject(error);
      }, directoryTimeoutMs);
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function loadDirectoryCached(key, loader) {
    const cached = directoryCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
    const pending = directoryInflight.get(key);
    if (pending) return pending;
    const request = withDirectoryTimeout(loader())
      .then((value) => {
        directoryCache.set(key, { value, expiresAt: Date.now() + directoryCacheTtlMs });
        return value;
      })
      .finally(() => directoryInflight.delete(key));
    directoryInflight.set(key, request);
    return request;
  }

  const sse = createSseHub({
    store,
    tenantId: effectiveTenantId,
    pollMs: ssePollMs,
    heartbeatMs: sseHeartbeatMs,
    logger,
  });
  const staticHandler = createStaticHandler({
    publicDir: publicDir ?? fileURLToPath(new URL('./public/', import.meta.url)),
  });
  const media = mediaStore ?? createMediaStore({ dir: mediaDir });

  function parseLimit(value, fallback = 50) {
    if (value === null || value === undefined || value === '') return fallback;
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return null;
    return limit;
  }

  function cookiesOf(req) {
    return parseCookies(req.headers.cookie);
  }

  function sendError(res, result) {
    const headers = {};
    if (result.retryAfterSec) headers['retry-after'] = String(result.retryAfterSec);
    sendJson(res, result.status ?? 400, failBody(result), headers);
  }

  function assertJson(req) {
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!type.startsWith('application/json')) {
      const error = new Error('需要 application/json');
      error.status = 415;
      throw error;
    }
  }

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true;

    const allowed = new Set();
    try {
      allowed.add(new URL(auth.config.publicBaseUrl).origin);
    } catch {
      // publicBaseUrl 配置非法时忽略
    }
    if (req.headers.host) {
      // 同源请求：浏览器按实际访问的 host 发送 Origin（localhost / 127.0.0.1 都放行）。
      allowed.add(`http://${req.headers.host}`);
      allowed.add(`https://${req.headers.host}`);
    }
    return allowed.has(origin);
  }

  function requireSession(req) {
    return auth.validateSession({ sessionToken: cookiesOf(req)[sessionName] });
  }

  function requireCsrf(req, validated) {
    return auth.checkCsrf({
      session: validated.session,
      headerToken: req.headers['x-csrf-token'],
      cookieToken: cookiesOf(req)[csrfName],
    });
  }

  function issueCookies(result) {
    const maxAge = (result.expiresAt - currentTime()) / 1000;
    return [
      serializeCookie(sessionName, result.sessionToken, { maxAge, httpOnly: true, secure }),
      serializeCookie(csrfName, result.csrfToken, { maxAge, httpOnly: false, secure }),
    ];
  }

  function clearedCookies() {
    return [
      clearCookie(sessionName, { httpOnly: true, secure }),
      clearCookie(csrfName, { httpOnly: false, secure }),
    ];
  }

  async function handle(req, res, pathname, url) {
    const method = req.method;

    if (staticHandler.handle(req, res, pathname)) return;

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, schemaVersion: SCHEMA_VERSION });
    }

    if (method === 'GET' && pathname === '/api/auth/captcha') {
      return sendJson(res, 200, auth.createCaptcha());
    }

    if (method === 'GET' && pathname === '/api/auth/instance') {
      return sendJson(res, 200, {
        ok: true,
        claimed: store.countAuthUsers({ tenantId: auth.config.tenantId }) > 0,
      });
    }

    if (method === 'POST' && pathname === '/api/auth/register') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const body = await readJson(req);
      const result = await auth.register({ ...body, ip: req.socket.remoteAddress ?? '' });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 202, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const body = await readJson(req);
      const result = await auth.login({
        ...body,
        ip: req.socket.remoteAddress ?? '',
        userAgent: req.headers['user-agent'] ?? null,
      });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, {
        ok: true,
        user: result.user,
        csrfToken: result.csrfToken,
        expiresAt: result.expiresAt,
      }, { 'set-cookie': issueCookies(result) });
    }

    if (method === 'POST' && pathname === '/api/auth/forgot-password') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const body = await readJson(req);
      await auth.forgotPassword(body);
      return sendJson(res, 202, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/auth/reset-password') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const body = await readJson(req);
      const result = await auth.resetPassword({ token: body.token, newPassword: body.password });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, { ok: true }, { 'set-cookie': clearedCookies() });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const validated = requireSession(req);
      if (validated.ok) {
        if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
        auth.logout({ sessionToken: cookiesOf(req)[sessionName] });
      }
      res.writeHead(204, { 'cache-control': 'no-store', 'set-cookie': clearedCookies() });
      return res.end();
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      return sendJson(res, 200, {
        ok: true,
        user: validated.user,
        session: { id: validated.session.id, expiresAt: validated.session.expiresAt },
      });
    }

    if (method === 'GET' && pathname === '/api/auth/sessions') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const list = auth.listSessions({ sessionToken: cookiesOf(req)[sessionName] });
      if (!list.ok) return sendError(res, list);
      return sendJson(res, 200, {
        ok: true,
        currentSessionId: list.currentSessionId,
        sessions: list.sessions,
      });
    }

    if (method === 'GET' && pathname === '/api/auth/csrf') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const rotated = auth.rotateCsrf({ sessionToken: cookiesOf(req)[sessionName] });
      if (!rotated.ok) return sendError(res, rotated);
      const maxAge = (validated.session.expiresAt - currentTime()) / 1000;
      return sendJson(res, 200, { ok: true, csrfToken: rotated.csrfToken }, {
        'set-cookie': [serializeCookie(csrfName, rotated.csrfToken, { maxAge, httpOnly: false, secure })],
      });
    }

    const sessionMatch = pathname.match(/^\/api\/auth\/sessions\/([^/]+)$/);
    if (sessionMatch) {
      if (method !== 'DELETE') {
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '方法不允许' }, { allow: 'DELETE' });
      }
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const result = auth.revokeSession({
        sessionToken: cookiesOf(req)[sessionName],
        sessionId: decodeURIComponent(sessionMatch[1]),
      });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/auth/change-password') {
      assertJson(req);
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const body = await readJson(req);
      const result = await auth.changePassword({
        sessionToken: cookiesOf(req)[sessionName],
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
      });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, { ok: true, reauthRequired: true }, { 'set-cookie': clearedCookies() });
    }

    if (method === 'GET' && pathname === '/api/inbox') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const limit = parseLimit(url.searchParams.get('limit'), 50);
      if (limit === null) return sendError(res, { code: 'INVALID_INPUT', status: 400 });
      return sendJson(res, 200, {
        ok: true,
        conversations: inbox.inbox({ userId: validated.user.id, limit }),
        cursor: store.latestEventCursor({ tenantId: effectiveTenantId, userId: validated.user.id }),
      });
    }

    if (method === 'GET' && pathname === '/api/channels') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      return sendJson(res, 200, { ok: true, channels: inbox.channels() });
    }

    if (method === 'GET' && pathname === '/api/plugins') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!channelPlugins || typeof channelPlugins.list !== 'function') {
        return sendJson(res, 200, { ok: true, mode: 'legacy', plugins: [] });
      }
      const state = await channelPlugins.list();
      return sendJson(res, 200, { ok: true, ...(state ?? {}) });
    }

    if (method === 'POST' && pathname === '/api/plugins/reload') {
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      if (!channelPlugins || typeof channelPlugins.reload !== 'function') {
        return sendError(res, { code: 'NOT_FOUND', status: 404 });
      }
      let body = {};
      try { body = await readJson(req); } catch { body = {}; }
      const channelId = typeof body?.channelId === 'string' && body.channelId !== '' ? body.channelId : null;
      try {
        const state = await channelPlugins.reload({ channelId });
        return sendJson(res, 200, { ok: true, ...(state ?? {}) });
      } catch (error) {
        return sendError(res, {
          code: 'PLUGIN_RELOAD_FAILED',
          status: 500,
          message: String(error?.message ?? error),
        });
      }
    }

    if (method === 'GET' && pathname === '/api/accounts') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!accounts) return sendError(res, { code: 'NOT_FOUND', status: 404 });
      const channels = await accounts.list({ refresh: url.searchParams.get('refresh') === '1' });
      return sendJson(res, 200, { ok: true, channels });
    }

    const loginStartMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login$/);
    if (loginStartMatch && method === 'POST') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      if (!accounts) return sendError(res, { code: 'NOT_FOUND', status: 404 });
      const body = await readJson(req);
      const accountId = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : null;
      const result = await accounts.startLogin(decodeURIComponent(loginStartMatch[1]), { accountId });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 201, result);
    }

    const loginFlowMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login\/([^/]+)$/);
    if (loginFlowMatch && (method === 'GET' || method === 'DELETE')) {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (method === 'DELETE' && !requireCsrf(req, validated)) {
        return sendError(res, { code: 'FORBIDDEN', status: 403 });
      }
      if (!accounts) return sendError(res, { code: 'NOT_FOUND', status: 404 });
      const channelId = decodeURIComponent(loginFlowMatch[1]);
      const flowId = decodeURIComponent(loginFlowMatch[2]);
      const result = method === 'GET'
        ? await accounts.pollLogin(channelId, flowId)
        : await accounts.cancelLogin(channelId, flowId);
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, result);
    }

    const loginSubmitMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/login\/([^/]+)\/submit$/);
    if (loginSubmitMatch && method === 'POST') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      if (!accounts) return sendError(res, { code: 'NOT_FOUND', status: 404 });
      const body = await readJson(req);
      const result = await accounts.submitLogin(
        decodeURIComponent(loginSubmitMatch[1]),
        decodeURIComponent(loginSubmitMatch[2]),
        body.values ?? {},
      );
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, result);
    }

    const accountActionMatch = pathname.match(/^\/api\/accounts\/([^/]+)\/([^/]+)\/(status|logout|launch)$/);
    if (accountActionMatch && method === 'POST') {
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      if (!accounts) return sendError(res, { code: 'NOT_FOUND', status: 404 });
      const channelId = decodeURIComponent(accountActionMatch[1]);
      const accountId = decodeURIComponent(accountActionMatch[2]);
      const action = accountActionMatch[3];
      const result = action === 'status'
        ? await accounts.status(channelId, accountId, { refresh: true })
        : action === 'launch'
          ? await accounts.launch(channelId, accountId)
          : await accounts.logout(channelId, accountId);
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, result);
    }

    if (method === 'GET' && pathname === '/api/events') {
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);

      let afterCursor;
      const rawHeader = req.headers['last-event-id'];
      const headerCursor = typeof rawHeader === 'string' && rawHeader.trim() !== ''
        ? Number(rawHeader)
        : Number.NaN;
      if (Number.isInteger(headerCursor) && headerCursor >= 0) {
        // 重连时 Last-Event-ID 比 URL 里的初始游标更新，优先使用。
        afterCursor = headerCursor;
      } else {
        const rawAfter = url.searchParams.get('after');
        if (rawAfter !== null && rawAfter !== '') {
          const parsed = Number(rawAfter);
          if (!Number.isInteger(parsed) || parsed < 0) {
            return sendError(res, { code: 'INVALID_INPUT', status: 400 });
          }
          afterCursor = parsed;
        }
      }

      sse.attach(req, res, { userId: validated.user.id, afterCursor });
      return;
    }

    const renameMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/name$/);
    if (renameMatch && method === 'POST') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });

      const body = await readJson(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (name === '' || name.length > 120) return sendError(res, { code: 'INVALID_INPUT', status: 400 });

      const conversationId = decodeURIComponent(renameMatch[1]);
      const conversation = store.getConversationById({ tenantId: effectiveTenantId, conversationId });
      if (!conversation) return sendError(res, { code: 'CONVERSATION_NOT_FOUND', status: 404 });
      const connection = store.getConnection({ tenantId: effectiveTenantId, connectionId: conversation.connectionId });
      if (!connection || connection.userId !== validated.user.id) {
        return sendError(res, { code: 'CONVERSATION_NOT_FOUND', status: 404 });
      }
      const saved = store.setConversationPeerName({ tenantId: effectiveTenantId, conversationId, peerName: name });
      if (!saved.ok) return sendError(res, { code: 'CONVERSATION_NOT_FOUND', status: 404 });
      return sendJson(res, 200, { ok: true, conversationId, peerName: name });
    }

    const messagesMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (messagesMatch) {
      if (method !== 'GET') {
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '方法不允许' }, { allow: 'GET' });
      }
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const limit = parseLimit(url.searchParams.get('limit'), 50);
      if (limit === null) return sendError(res, { code: 'INVALID_INPUT', status: 400 });
      const result = inbox.conversation({
        userId: validated.user.id,
        conversationId: decodeURIComponent(messagesMatch[1]),
        limit,
      });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 200, {
        ok: true,
        conversation: result.conversation,
        connection: result.connection,
        messages: result.messages,
      });
    }

    const directoryMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/directory$/);
    if (directoryMatch) {
      if (method !== 'GET') {
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '方法不允许' }, { allow: 'GET' });
      }
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const conversationId = decodeURIComponent(directoryMatch[1]);
      const conversation = store.getConversationById({
        tenantId: effectiveTenantId,
        conversationId,
      });
      if (!conversation) return sendError(res, { code: 'CONVERSATION_NOT_FOUND', status: 404 });
      const connection = store.getConnection({
        tenantId: effectiveTenantId,
        connectionId: conversation.connectionId,
      });
      if (!connection || connection.userId !== validated.user.id) {
        return sendError(res, { code: 'CONVERSATION_NOT_FOUND', status: 404 });
      }
      const provider = providerMap.get(connection.providerId);
      let directory;
      if (!provider?.directory?.list) {
        directory = {
          users: [],
          roles: [],
          special: provider?.capabilities?.mentions?.all ? ['all'] : [],
          message: '该渠道暂不提供成员列表',
        };
      } else {
        try {
          const cacheKey = `${connection.id}|${conversation.id}`;
          directory = await loadDirectoryCached(cacheKey, () => provider.directory.list(connection.accountId, {
            id: conversation.nativeId,
            messageType: conversation.kind,
            threadId: conversation.threadId,
          }));
        } catch (error) {
          directory = {
            users: [],
            roles: [],
            special: [],
            error: error?.code === 'DIRECTORY_TIMEOUT' ? 'DIRECTORY_TIMEOUT' : 'DIRECTORY_UNAVAILABLE',
            message: error?.message ?? '读取成员列表失败',
          };
        }
      }
      directory = {
        users: [],
        roles: [],
        special: [],
        ...directory,
      };

      // 能力声明是 @ 选择器的唯一依据：provider 明确关闭时，目录返回再多成员也不展示，
      // 避免出现“选了人但平台不会真的 @”的假提及。
      const mentions = provider?.capabilities?.mentions;
      if (mentions) {
        if (!mentions.users) directory.users = [];
        directory.special = (directory.special ?? []).filter((item) => (
          (item === 'all' && mentions.all) || (item === 'here' && mentions.here)
        ));
        directory.enabled = Boolean(mentions.users || mentions.all || mentions.here);
      } else {
        directory.enabled = true;
      }

      // 没有官方成员接口（或接口返回空）时，用本群最近发言者兜底，至少能 @ 到见过的人。
      if (directory.enabled !== false
        && conversation.kind === 'group'
        && (directory.users?.length ?? 0) === 0) {
        try {
          const senders = store.listConversationSenders({
            tenantId: effectiveTenantId,
            conversationId,
          });
          if (senders.length > 0) {
            directory.users = senders.map((sender) => ({
              id: sender.senderId,
              name: sender.name || sender.senderId,
            }));
            directory.message = directory.message
              ? `${directory.message}；以下为本群最近发言成员`
              : '成员列表来自本群最近发言，可能不完整';
          }
        } catch {
          // 本地兜底失败时保留官方接口的结果。
        }
      }
      return sendJson(res, 200, { ok: true, ...directory });
    }

    if (method === 'POST' && pathname === '/api/uploads') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });

      const body = await readJson(req, 12 * 1024 * 1024);
      const saved = media.save(body);
      if (!saved.ok) {
        return sendError(res, {
          code: saved.code,
          status: saved.code === 'FILE_TOO_LARGE' ? 413 : 400,
        });
      }
      return sendJson(res, 201, {
        ok: true,
        upload: { ...saved.upload, url: `/api/media/${saved.upload.uploadId}` },
      });
    }

    const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)$/);
    if (mediaMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '方法不允许' }, { allow: 'GET, HEAD' });
      }
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const found = media.get(decodeURIComponent(mediaMatch[1]));
      if (!found) return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '文件不存在' });

      res.writeHead(200, {
        'content-type': found.meta.mime,
        'content-length': found.size,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      const stream = createReadStream(found.path);
      stream.on('error', () => res.destroy?.());
      stream.pipe(res);
      return;
    }

    // 入站 native 媒体：没有 URL，按需向 provider 取回字节后转给页面。
    const nativeMediaMatch = pathname.match(/^\/api\/messages\/([^/]+)\/media\/(\d+)$/);
    if (nativeMediaMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '方法不允许' }, { allow: 'GET, HEAD' });
      }
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      const message = store.getMessageById({
        tenantId: effectiveTenantId,
        messageId: decodeURIComponent(nativeMediaMatch[1]),
      });
      const conversation = message
        ? store.getConversationById({ tenantId: effectiveTenantId, conversationId: message.conversationId })
        : null;
      const connection = conversation
        ? store.getConnection({ tenantId: effectiveTenantId, connectionId: conversation.connectionId })
        : null;
      if (!message || !connection || connection.userId !== validated.user.id) {
        return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '消息不存在' });
      }
      const segment = Array.isArray(message.segments)
        ? message.segments[Number(nativeMediaMatch[2])]
        : null;
      const provider = providerMap.get(connection.providerId);
      if (segment?.media?.kind !== 'native' || typeof provider?.media?.fetch !== 'function') {
        return sendJson(res, 404, { ok: false, code: 'MEDIA_UNRESOLVED', message: '该媒体暂不支持预览' });
      }

      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(12000)
        : undefined;
      let fetched = null;
      try {
        fetched = await provider.media.fetch({
          accountId: connection.accountId,
          segment,
          message,
          conversation,
          signal,
        });
      } catch {
        fetched = null;
      }
      if (!fetched) {
        return sendJson(res, 404, { ok: false, code: 'MEDIA_UNRESOLVED', message: '媒体下载失败' });
      }

      let bytes = fetched.bytes ? Buffer.from(fetched.bytes) : null;
      let mime = fetched.mime;
      if (!bytes && fetched.url) {
        try {
          const url = new URL(String(fetched.url));
          if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('协议不允许');
          const response = await fetch(url, { ...(signal ? { signal } : {}) });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          mime = mime ?? response.headers.get('content-type') ?? 'application/octet-stream';
          bytes = Buffer.from(await response.arrayBuffer());
        } catch {
          return sendJson(res, 404, { ok: false, code: 'MEDIA_UNRESOLVED', message: '媒体下载失败' });
        }
      }
      if (!bytes) {
        return sendJson(res, 404, { ok: false, code: 'MEDIA_UNRESOLVED', message: '媒体下载失败' });
      }
      if (bytes.length > NATIVE_MEDIA_MAX_BYTES) {
        return sendJson(res, 413, { ok: false, code: 'FILE_TOO_LARGE', message: '媒体文件过大' });
      }

      res.writeHead(200, {
        'content-type': mime ?? 'application/octet-stream',
        'content-length': bytes.length,
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      res.end(bytes);
      return;
    }

    if (method === 'POST' && pathname === '/api/messages') {
      assertJson(req);
      if (!originAllowed(req)) return sendError(res, { code: 'FORBIDDEN', status: 403 });
      const validated = requireSession(req);
      if (!validated.ok) return sendError(res, validated);
      if (!requireCsrf(req, validated)) return sendError(res, { code: 'FORBIDDEN', status: 403 });

      const body = await readJson(req);
      const result = inbox.send({ user: validated.user, body });
      if (!result.ok) return sendError(res, result);
      return sendJson(res, 202, result);
    }

    const allow = ALLOWED_METHODS[pathname];
    if (allow) {
      return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '方法不允许' }, { allow: allow.join(', ') });
    }
    return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未知接口' });
  }

  const server = createServer(async (req, res) => {
    const started = Date.now();
    let pathname = '/';
    try {
      const url = new URL(req.url, 'http://localhost');
      pathname = url.pathname;
      await handle(req, res, pathname, url);
    } catch (error) {
      if (!res.headersSent) {
        const status = error.status ?? 500;
        sendJson(res, status, {
          ok: false,
          code: status === 500 ? 'INTERNAL' : status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'INVALID_INPUT',
          message: status === 500 ? '服务器内部错误' : error.message,
        });
      } else {
        res.end();
      }
    } finally {
      if (logger?.log) logger.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });

  function listen({ port = 8788, host = '127.0.0.1' } = {}) {
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.off('error', onError);
        const address = server.address();
        resolve({ port: address.port, host: address.address });
      });
    });
  }

  function close() {
    return new Promise((resolve) => {
      sse.closeAll();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  function updateProviders(nextProviders = []) {
    inbox.setProviders(nextProviders);
  }

  return {
    server,
    auth,
    listen,
    close,
    address: () => server.address(),
    sse,
    mediaStore: media,
    updateProviders,
  };
}
