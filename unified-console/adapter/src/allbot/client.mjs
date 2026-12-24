// AllBot 客户端：本地账号引导（注册/登录/图形验证码/CSRF/Cookie）、请求封装、SSE 订阅。
//
// 事实源：
//   AllBot packages/server/index.js（/api/auth/*、/api/inbox、/api/messages、/api/events）
//   AllBot packages/server/src/inbox.js（send 的 body：conversationId + text/segments）
//   AllBot packages/server/src/sse.js（SSE 帧：id / event: event / data: {eventType,...}）
//   AllBot packages/auth/index.js（login 强制 captchaId + captchaAnswer）
//
// 设计要点：
//   - 懒初始化：首次请求才 ensureSession，不阻塞 server 监听。
//   - 所有请求 5s 超时；GET 网络错误重试 1 次；401 自动重登一次后重试。
//   - SSE 用 AbortController 手动中止（不能带总超时，长连接会一直挂着）。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8788';
const DEFAULT_TIMEOUT_MS = 5000;
const HEALTH_TIMEOUT_MS = 3000;
const SSE_MIN_DELAY_MS = 2000;
const SSE_MAX_DELAY_MS = 30000;
const CREDENTIALS_FILENAME = 'allbot-credentials.json';
const CAPTCHA_ATTEMPTS = 3;

/**
 * 统一错误类型。兼容两种构造方式，避免其他 agent 的调用点被破坏：
 *   new AllBotError(code, message, status, {transport})        // 本模块
 *   new AllBotError(message, {code, status, transport, method}) // foundation 桩的写法
 */
export class AllBotError extends Error {
  constructor(messageOrCode = 'ALLBOT_ERROR', optionsOrMessage, statusArg, extra = {}) {
    const optionsStyle = optionsOrMessage !== null
      && typeof optionsOrMessage === 'object'
      && optionsOrMessage !== undefined;
    let message;
    let code;
    let status;
    let transport;
    let method;
    let details;
    let upstreamCode;

    if (optionsStyle || optionsOrMessage === undefined) {
      const options = optionsOrMessage ?? {};
      message = typeof messageOrCode === 'string' ? messageOrCode : options.code ?? 'ALLBOT_ERROR';
      code = options.code ?? 'ALLBOT_ERROR';
      status = Number.isInteger(options.status) ? options.status : 503;
      transport = Boolean(options.transport);
      method = options.method ?? null;
      details = options.details;
      upstreamCode = options.upstreamCode;
    } else {
      code = messageOrCode;
      message = optionsOrMessage ?? messageOrCode;
      status = Number.isInteger(statusArg) ? statusArg : 0;
      transport = Boolean(extra?.transport);
      method = extra?.method ?? null;
      details = extra?.details;
      upstreamCode = extra?.upstreamCode;
    }

    super(String(message ?? code));
    this.name = 'AllBotError';
    this.code = code;
    this.status = status;
    this.transport = transport;
    this.method = method;
    if (details !== undefined) this.details = details;
    if (upstreamCode !== undefined) this.upstreamCode = upstreamCode;
  }
}

function resolveBaseUrl(config = {}) {
  const explicit = config?.allbot?.baseUrl ?? config?.baseUrl ?? process.env.ALLBOT_BASE_URL;
  const value = typeof explicit === 'string' && explicit.trim() !== '' ? explicit.trim() : DEFAULT_BASE_URL;
  return value.replace(/\/+$/, '');
}

function resolveRuntimeDir(config = {}) {
  const explicit = config?.runtimeDir ?? config?.paths?.runtimeDir ?? process.env.CONSOLE_RUNTIME_DIR;
  return path.resolve(typeof explicit === 'string' && explicit.trim() !== ''
    ? explicit.trim()
    : path.join(process.cwd(), 'runtime'));
}

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows 下 chmod 语义有限，失败不视为错误。
  }
}

// ---- 图形验证码解码 ------------------------------------------------------
// AllBot 的 /api/auth/login 强制校验 captchaId + 4 位数字答案，自动化登录没人可问。
// 验证码是确定性的七段数码管 SVG（packages/auth/src/captcha.js）：每段坐标就是
// SEGMENTS 模板坐标，按坐标反查线段集合即可 100% 还原数字，无需 OCR。
const CAPTCHA_SEGMENTS = {
  a: [8, 4, 36, 4],
  b: [36, 6, 36, 30],
  c: [36, 34, 36, 58],
  d: [8, 60, 36, 60],
  e: [8, 34, 8, 58],
  f: [8, 6, 8, 30],
  g: [8, 32, 36, 32],
};

const CAPTCHA_DIGIT_SEGMENTS = {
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

const CAPTCHA_LOOKUP = (() => {
  const map = new Map();
  for (const [digit, segments] of Object.entries(CAPTCHA_DIGIT_SEGMENTS)) {
    map.set([...segments].sort().join(''), digit);
  }
  return map;
})();

/** 从 AllBot 验证码 SVG 还原 4 位数字；失败抛 AllBotError('CAPTCHA_DECODE_FAILED')。 */
export function decodeCaptchaSvg(svg) {
  if (typeof svg !== 'string' || svg.trim() === '') {
    throw new AllBotError('CAPTCHA_DECODE_FAILED', 'AllBot 验证码内容为空', 502);
  }
  const byCoords = new Map();
  for (const [segment, box] of Object.entries(CAPTCHA_SEGMENTS)) {
    byCoords.set(box.join(','), segment);
  }

  const glyphs = [];
  const groupPattern = /<g\s+transform="translate\((-?\d+),\s*(-?\d+)\)[^"]*"[^>]*>([\s\S]*?)<\/g>/g;
  let group;
  while ((group = groupPattern.exec(svg)) !== null) {
    const x = Number(group[1]);
    const segments = new Set();
    const linePattern = /x1="(-?\d+(?:\.\d+)?)"\s+y1="(-?\d+(?:\.\d+)?)"\s+x2="(-?\d+(?:\.\d+)?)"\s+y2="(-?\d+(?:\.\d+)?)"/g;
    let line;
    while ((line = linePattern.exec(group[3])) !== null) {
      const key = [line[1], line[2], line[3], line[4]].map((value) => Number(value)).join(',');
      const segment = byCoords.get(key);
      if (segment) segments.add(segment);
    }
    const digit = CAPTCHA_LOOKUP.get([...segments].sort().join(''));
    if (digit !== undefined) glyphs.push({ x, digit });
  }

  glyphs.sort((left, right) => left.x - right.x);
  const code = glyphs.map((item) => item.digit).join('');
  if (!/^\d{4}$/.test(code)) {
    throw new AllBotError(
      'CAPTCHA_DECODE_FAILED',
      `无法识别 AllBot 验证码（识别结果：${code || '空'}）`,
      502,
    );
  }
  return code;
}

function randomPassword(length = 24) {
  // 去掉容易混淆的字符，避免人工抄写时出错；长度满足 minPasswordLength>=10。
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  let out = '';
  for (let index = 0; index < length; index += 1) {
    out += alphabet[bytes[index] % alphabet.length];
  }
  return out;
}

function splitSetCookieHeader(value) {
  if (typeof value !== 'string' || value.trim() === '') return [];
  // set-cookie 可能被折叠成一行：按逗号切分，但跳过 Expires 里的日期逗号。
  const parts = [];
  let current = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === ',' && !/^\s*[A-Za-z]{3},/.test(` ${value.slice(index + 1, index + 5)}`)) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') parts.push(current);
  return parts.map((item) => item.trim()).filter(Boolean);
}

function parseSetCookies(response) {
  let list = [];
  if (typeof response.headers.getSetCookie === 'function') {
    list = response.headers.getSetCookie();
  } else {
    list = splitSetCookieHeader(response.headers.get('set-cookie'));
  }
  const pairs = [];
  for (const item of list) {
    const first = String(item).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (name) pairs.push([name, value]);
  }
  return pairs;
}

export function createAllBotClient(config = {}, store = null) {
  const baseUrl = resolveBaseUrl(config);
  const runtimeDir = resolveRuntimeDir(config);
  const credentialsPath = path.join(runtimeDir, CREDENTIALS_FILENAME);
  const consoleConfigPath = path.join(runtimeDir, 'console.json');

  const cookies = new Map();
  const subscriptions = new Set();
  let csrfToken = null;
  let identity = null;
  let sessionReady = false;
  let pendingSession = null;
  let lastLoginAt = null;
  let authFailedAt = null;
  let authFailedReason = null;

  function log(level, message, extra) {
    const logger = config?.logger;
    const fn = logger?.[level === 'warn' ? 'warn' : level === 'error' ? 'error' : 'info']
      ?? logger?.log;
    if (typeof fn === 'function') {
      try {
        fn.call(logger, `[allbot] ${message}`, extra ?? '');
        return;
      } catch {
        // 日志失败不影响主流程
      }
    }
    if (level === 'error') console.error(`[allbot] ${message}`, extra ?? '');
  }

  function cookieHeader() {
    return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  function storeCookies(response) {
    for (const [name, value] of parseSetCookies(response)) {
      if (value === '') cookies.delete(name);
      else cookies.set(name, value);
    }
  }

  function buildUrl(target, query) {
    const url = new URL(
      target.startsWith('http') ? target : `${baseUrl}${target.startsWith('/') ? target : `/${target}`}`,
    );
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    return url;
  }

  function toTransportError(error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return new AllBotError('UPSTREAM_TIMEOUT', 'AllBot 请求超时', 504, { transport: true });
    }
    return new AllBotError('ALLBOT_UNREACHABLE', `AllBot 不可达：${error?.message ?? error}`, 503, {
      transport: true,
      details: error?.message,
    });
  }

  async function send(method, target, {
    query,
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    authRetry = true,
    getRetry = true,
    skipEnsure = false,
    headers: extraHeaders,
    signal,
  } = {}) {
    if (!skipEnsure && method !== 'GET') {
      await ensureSession();
    }
    const url = buildUrl(target, query);
    const headers = {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(cookies.size > 0 ? { cookie: cookieHeader() } : {}),
      ...(method !== 'GET' && csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      'x-request-id': `adapter-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      ...(extraHeaders ?? {}),
    };

    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
    if (timer) timer.unref?.();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        redirect: 'manual',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      if (timer) clearTimeout(timer);
      if (method === 'GET' && getRetry) {
        return send(method, target, {
          query, body, timeoutMs, authRetry, getRetry: false, skipEnsure, headers: extraHeaders, signal,
        });
      }
      throw toTransportError(error);
    }
    if (timer) clearTimeout(timer);

    storeCookies(response);

    if (response.status === 401 && authRetry && !skipEnsure) {
      sessionReady = false;
      csrfToken = null;
      await response.text().catch(() => '');
      await ensureSession({ force: true });
      return send(method, target, {
        query, body, timeoutMs, authRetry: false, getRetry, skipEnsure, headers: extraHeaders, signal,
      });
    }

    const text = await response.text().catch(() => '');
    let parsed = null;
    if (text && text.trim() !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const code = typeof parsed?.code === 'string' && parsed.code !== ''
        ? parsed.code
        : `HTTP_${response.status}`;
      const message = typeof parsed?.message === 'string' && parsed.message !== ''
        ? parsed.message
        : (text.slice(0, 200) || `AllBot 返回 HTTP ${response.status}`);
      if (response.status === 401) {
        authFailedAt = new Date().toISOString();
        authFailedReason = code;
      }
      throw new AllBotError(code, message, response.status, { upstreamCode: parsed?.code });
    }

    if (parsed && parsed.ok === false) {
      throw new AllBotError(
        typeof parsed.code === 'string' && parsed.code !== '' ? parsed.code : 'ALLBOT_ERROR',
        typeof parsed.message === 'string' && parsed.message !== '' ? parsed.message : 'AllBot 请求失败',
        response.status,
        { upstreamCode: parsed.code },
      );
    }

    return { status: response.status, body: parsed, text };
  }

  function makeIdentity() {
    return {
      email: `console-${Date.now()}@local.invalid`,
      password: randomPassword(24),
      baseUrl,
      createdAt: new Date().toISOString(),
    };
  }

  function readCredentials() {
    const stored = readJsonFile(credentialsPath);
    if (!stored || typeof stored.email !== 'string' || typeof stored.password !== 'string') return null;
    if (stored.email.trim() === '' || stored.password === '') return null;
    return {
      email: stored.email.trim(),
      password: stored.password,
      baseUrl: typeof stored.baseUrl === 'string' && stored.baseUrl !== '' ? stored.baseUrl : baseUrl,
      source: 'runtime',
    };
  }

  function readConfiguredIdentity() {
    const conf = readJsonFile(consoleConfigPath);
    const allbot = conf?.allbot;
    if (!allbot || typeof allbot.email !== 'string' || typeof allbot.password !== 'string') return null;
    if (allbot.email.trim() === '' || allbot.password === '') return null;
    return { email: allbot.email.trim(), password: allbot.password, source: 'console' };
  }

  async function loginWith(candidate) {
    for (let attempt = 0; attempt < CAPTCHA_ATTEMPTS; attempt += 1) {
      let captchaId;
      let answer;
      try {
        const captcha = await send('GET', '/api/auth/captcha', { skipEnsure: true, authRetry: false });
        captchaId = captcha.body?.captchaId;
        answer = decodeCaptchaSvg(captcha.body?.svg);
      } catch (error) {
        log('warn', `获取验证码失败：${error?.code ?? error?.message}`);
        return false;
      }

      try {
        const result = await send('POST', '/api/auth/login', {
          body: {
            email: candidate.email,
            password: candidate.password,
            captchaId,
            captchaAnswer: answer,
          },
          skipEnsure: true,
          authRetry: false,
        });
        const payload = result.body ?? {};
        sessionReady = true;
        csrfToken = typeof payload.csrfToken === 'string' && payload.csrfToken !== ''
          ? payload.csrfToken
          : null;
        identity = { email: candidate.email, source: candidate.source ?? 'runtime', baseUrl };
        lastLoginAt = new Date().toISOString();
        authFailedAt = null;
        authFailedReason = null;
        return true;
      } catch (error) {
        if (error?.code === 'CAPTCHA_INVALID' || error?.code === 'CAPTCHA_EXPIRED') {
          log('warn', `验证码未被接受（${error.code}），重试第 ${attempt + 2} 次`);
          continue;
        }
        sessionReady = false;
        csrfToken = null;
        cookies.clear();
        log('warn', `登录失败（${candidate.source}）：${error?.code ?? error?.message}`);
        return false;
      }
    }
    return false;
  }

  async function ensureSession({ force = false } = {}) {
    if (sessionReady && !force) return;
    if (pendingSession) return pendingSession;
    pendingSession = (async () => {
      const stored = readCredentials();
      const configured = readConfiguredIdentity();
      const candidates = [];
      if (stored) candidates.push(stored);
      if (configured && (!stored || configured.email !== stored.email)) candidates.push(configured);

      for (const candidate of candidates) {
        if (await loginWith(candidate)) return;
      }

      let claimed = false;
      try {
        const instance = await send('GET', '/api/auth/instance', { skipEnsure: true, authRetry: false });
        claimed = instance.body?.claimed === true;
      } catch (error) {
        if (error?.transport) throw error;
        throw new AllBotError('ALLBOT_AUTH_FAILED', 'AllBot 实例状态未知，无法完成本地账号引导', 401, {
          upstreamCode: error?.code,
        });
      }

      if (!claimed) {
        const fresh = makeIdentity();
        try {
          await send('POST', '/api/auth/register', {
            body: { email: fresh.email, password: fresh.password },
            skipEnsure: true,
            authRetry: false,
          });
        } catch (error) {
          // 409 INSTANCE_ALREADY_CLAIMED / 并发注册失败：继续尝试登录，成功即视为可用。
          log('warn', `本地账号注册未成功：${error?.code ?? error?.message}`);
        }
        if (await loginWith({ ...fresh, source: 'generated' })) {
          writeJsonFile(credentialsPath, fresh);
          log('info', `已创建本地 AllBot 账号 ${fresh.email}`);
          return;
        }
      }

      authFailedAt = new Date().toISOString();
      authFailedReason = 'ALLBOT_AUTH_FAILED';
      throw new AllBotError(
        'ALLBOT_AUTH_FAILED',
        claimed && candidates.length === 0
          ? 'AllBot 实例已被其他账号占用，请在 runtime/console.json 填写 allbot.email/password'
          : '无法登录 AllBot',
        401,
      );
    })().finally(() => {
      pendingSession = null;
    });
    return pendingSession;
  }

  // ---- 公开请求方法 -------------------------------------------------------

  // 允许省略包装：get('/x', {a:1}) 等价 get('/x', {query:{a:1}})，post('/x', {...}) 等价 {body:{...}}。
  const OPTION_KEYS = new Set(['query', 'body', 'timeoutMs', 'authRetry', 'getRetry', 'skipEnsure', 'headers', 'signal']);
  function normalizeOptions(options, method) {
    if (!options || typeof options !== 'object') return {};
    const keys = Object.keys(options);
    if (keys.length === 0) return {};
    if (keys.some((key) => OPTION_KEYS.has(key))) return options;
    return method === 'GET' ? { query: options } : { body: options };
  }

  async function get(target, options = {}) {
    return (await send('GET', target, normalizeOptions(options, 'GET'))).body;
  }

  async function post(target, options = {}) {
    return (await send('POST', target, normalizeOptions(options, 'POST'))).body;
  }

  async function put(target, options = {}) {
    return (await send('PUT', target, normalizeOptions(options, 'PUT'))).body;
  }

  async function del(target, options = {}) {
    return (await send('DELETE', target, normalizeOptions(options, 'DELETE'))).body;
  }

  // ---- 原始媒体请求 -------------------------------------------------------

  /**
   * 原始 GET：媒体代理专用，返回**未消费**的响应。
   *
   * - 2xx：`body` 是 Web ReadableStream（调用方流式转发给浏览器，避免把大文件读进内存）；
   * - 非 2xx：`body` 读完的 Buffer（错误体很小，方便上层解析 `{code,message}`）。
   *
   * 登录/CSRF/cookie 逻辑完全复用 ensureSession；401 时重登一次再重试。
   * 不设总超时：媒体可能很大，连接建立超时只覆盖拿到响应头之前。
   */
  async function getRaw(target, { query, headers: extraHeaders, authRetry = true, connectTimeoutMs = 15000 } = {}) {
    await ensureSession();
    const url = buildUrl(target, query);
    const headers = {
      accept: '*/*',
      ...(cookies.size > 0 ? { cookie: cookieHeader() } : {}),
      'x-request-id': `adapter-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`,
      ...(extraHeaders ?? {}),
    };

    const controller = new AbortController();
    const timer = connectTimeoutMs > 0 ? setTimeout(() => controller.abort(), connectTimeoutMs) : null;
    if (timer) timer.unref?.();

    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      if (timer) clearTimeout(timer);
      throw toTransportError(error);
    }
    // 响应头已到：连接建立超时到此为止，后续流式读取不设截止时间。
    if (timer) clearTimeout(timer);

    storeCookies(response);

    if (response.status === 401 && authRetry) {
      sessionReady = false;
      csrfToken = null;
      await response.body?.cancel?.().catch(() => {});
      await ensureSession({ force: true });
      return getRaw(target, { query, headers: extraHeaders, authRetry: false, connectTimeoutMs });
    }

    if (!response.ok) {
      const buffer = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
      return { status: response.status, headers: response.headers, body: buffer, url: String(url) };
    }

    return { status: response.status, headers: response.headers, body: response.body, url: String(url) };
  }

  async function health() {
    const startedAt = Date.now();
    try {
      const result = await send('GET', '/api/health', {
        skipEnsure: true,
        authRetry: false,
        getRetry: false,
        timeoutMs: HEALTH_TIMEOUT_MS,
      });
      const body = result.body ?? {};
      return {
        ok: true,
        reachable: true,
        status: result.status,
        latencyMs: Date.now() - startedAt,
        json: body,
        ...(body.schemaVersion !== undefined ? { schemaVersion: body.schemaVersion } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        reachable: false,
        latencyMs: Date.now() - startedAt,
        error: error?.code ?? 'ALLBOT_UNREACHABLE',
        message: error?.message ?? 'AllBot 不可达',
      };
    }
  }

  // ---- 便捷领域方法 -------------------------------------------------------

  async function inbox({ limit = 50 } = {}) {
    return get('/api/inbox', { query: { limit } });
  }

  async function conversation(conversationId, { limit = 50 } = {}) {
    return get(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, { query: { limit } });
  }

  // AllBot 的发送入口是 POST /api/messages，body 支持 {conversationId, text} 或
  // {channel, accountId, peerId}；幂等字段名是 idempotencyKey（不是 clientMessageId）。
  // 这里原样透传 body 的全部字段（segments / replyTo / idempotencyKey /
  // fallbackPolicy / extensions / protocolVersion / expiresAt），由 outbound.mjs
  // 负责按 AMS 契约构造，客户端不做二次改写。
  async function sendMessage(body = {}) {
    const payload = { ...body };
    if (payload.clientMessageId !== undefined && payload.idempotencyKey === undefined) {
      payload.idempotencyKey = payload.clientMessageId;
    }
    delete payload.clientMessageId;
    return post('/api/messages', { body: payload });
  }

  /**
   * 上传出站媒体：POST /api/uploads（JSON `{filename, mime, data(base64)}`）。
   * 返回 `{ok, upload:{uploadId, url}}`；单文件 ≤ 8MB 由 AllBot 侧强制。
   * 8MB 的 base64 请求体 + 落盘可能超过默认 5s，这里单独放宽超时。
   */
  async function upload(body = {}, { timeoutMs = 20000 } = {}) {
    return post('/api/uploads', { body, timeoutMs });
  }

  async function channels() {
    return get('/api/channels');
  }

  async function accounts({ refresh = false } = {}) {
    return get('/api/accounts', { query: refresh ? { refresh: 1 } : {} });
  }

  /** 已加载渠道插件状态（AllBot 侧插件管理器）。 */
  async function listPlugins() {
    return get('/api/plugins');
  }

  /** 通知 AllBot 重新扫描已安装渠道插件并热替换 provider；channelId 为空表示全量。 */
  async function reloadPlugins({ channelId = null, timeoutMs = 30000 } = {}) {
    return post('/api/plugins/reload', {
      body: channelId ? { channelId } : {},
      timeoutMs,
    });
  }

  // ---- SSE 订阅 -----------------------------------------------------------

  function parseSseEvent(block) {
    const lines = block.split('\n');
    let eventName = 'message';
    let eventId = null;
    const dataLines = [];
    for (const line of lines) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') eventName = value;
      else if (field === 'data') dataLines.push(value);
      else if (field === 'id') eventId = value;
    }
    if (dataLines.length === 0) return null;
    const raw = dataLines.join('\n');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    return { event: eventName, data: parsed, eventId };
  }

  function subscribe(handler, { after } = {}) {
    let stopped = false;
    let connected = false;
    let delayMs = SSE_MIN_DELAY_MS;
    let controller = null;
    let retryTimer = null;
    let lastEventId = Number.isInteger(after) && after >= 0 ? after : null;

    const state = {
      stop() {
        if (stopped) return;
        stopped = true;
        connected = false;
        subscriptions.delete(state);
        if (retryTimer) clearTimeout(retryTimer);
        try {
          controller?.abort();
        } catch {
          // 已中止
        }
      },
      get connected() {
        return connected;
      },
      get lastEventId() {
        return lastEventId;
      },
    };
    subscriptions.add(state);

    const sleep = () => new Promise((resolve) => {
      retryTimer = setTimeout(resolve, delayMs);
      retryTimer.unref?.();
    });

    async function connectOnce() {
      await ensureSession();
      controller = new AbortController();
      const headers = {
        accept: 'text/event-stream',
        'cache-control': 'no-cache',
        ...(cookies.size > 0 ? { cookie: cookieHeader() } : {}),
        ...(lastEventId !== null ? { 'last-event-id': String(lastEventId) } : {}),
      };
      const queryString = lastEventId !== null ? `?after=${lastEventId}` : '';
      const response = await fetch(`${baseUrl}/api/events${queryString}`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.text().catch(() => '');
        if (response.status === 401) {
          sessionReady = false;
          csrfToken = null;
        }
        throw new AllBotError(`HTTP_${response.status}`, `SSE 握手失败：HTTP ${response.status}`, response.status);
      }
      if (!response.body) throw new AllBotError('SSE_UNAVAILABLE', 'AllBot 未返回事件流', 502);

      connected = true;
      delayMs = SSE_MIN_DELAY_MS;

      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        if (stopped) break;
        buffer += decoder.decode(chunk, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsed = parseSseEvent(block);
          if (parsed && parsed.data !== null) {
            const envelope = parsed.data;
            const eventName = typeof envelope?.eventType === 'string' && envelope.eventType !== ''
              ? envelope.eventType
              : parsed.event;
            const eventId = Number(envelope?.cursor ?? envelope?.eventId ?? parsed.eventId);
            if (Number.isInteger(eventId) && eventId >= 0) lastEventId = eventId;
            try {
              await handler({
                event: eventName,
                data: envelope,
                eventId: Number.isInteger(eventId) ? eventId : null,
                raw: parsed.data,
              });
            } catch (error) {
              log('error', `事件处理失败：${error?.message ?? error}`);
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      connected = false;
      if (controller?.signal.aborted && !stopped) throw new Error('aborted');
    }

    (async () => {
      while (!stopped) {
        try {
          await connectOnce();
        } catch (error) {
          connected = false;
          if (stopped) break;
          // 静默重试：断线 2s 起，指数退避到 30s。
          log('warn', `事件流断开，${Math.round(delayMs / 1000)}s 后重连：${error?.code ?? error?.message}`);
        }
        if (stopped) break;
        await sleep();
        delayMs = Math.min(delayMs * 2, SSE_MAX_DELAY_MS);
      }
    })();

    return state;
  }

  // 预热：后台登录，不阻塞调用方，也不因为失败抛出。
  function warm() {
    ensureSession().catch((error) => {
      log('warn', `预热登录失败：${error?.code ?? error?.message}`);
    });
  }

  const client = {
    baseUrl,
    runtimeDir,
    credentialsPath,
    store,
    get watching() {
      return [...subscriptions].some((item) => item.connected);
    },
    subscriptionCount() {
      return subscriptions.size;
    },
    async info() {
      return {
        baseUrl,
        email: identity?.email ?? readCredentials()?.email ?? null,
        identitySource: identity?.source ?? null,
        authenticated: sessionReady,
        lastLoginAt,
        authFailedAt,
        authFailedReason,
        watching: client.watching,
      };
    },
    health,
    ensureSession,
    warm,
    get,
    getRaw,
    post,
    put,
    del,
    subscribe,
    inbox,
    conversation,
    // send 也是内部发送实现的别名，保持与任务书一致的调用形式。
    send: sendMessage,
    sendMessage,
    upload,
    channels,
    accounts,
    listPlugins,
    reloadPlugins,
    decodeCaptcha: decodeCaptchaSvg,
    close() {
      for (const item of [...subscriptions]) item.stop();
    },
  };

  return client;
}

export { DEFAULT_BASE_URL as ALLBOT_DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS as ALLBOT_TIMEOUT_MS };
export default createAllBotClient;
