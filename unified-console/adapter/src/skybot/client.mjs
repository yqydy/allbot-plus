// SkyBot kit client for the six console features (dashboard, bots, pipelines,
// knowledge, schedules, extensions).
//
// Every method resolves to a plain result object and never throws:
//
//   {ok:true,  code:0, msg:'ok', data, status:200, latencyMs}
//   {ok:false, code:'SKYBOT_UNREACHABLE'|'UPSTREAM_TIMEOUT'|'HTTP_<n>'|'<kit code>',
//    msg, data, status, latencyMs}
//
// The kit answers HTTP 200 with `{code,msg,data}` even for business failures.
// `code !== 0` is therefore reported as `ok:false` with `status:200`, which is
// the semantic the UI relies on (see the API contract §1.7).

import { proxyJson } from '../http.mjs';

export const DEFAULT_TIMEOUT_MS = 15000;
export const HEALTH_TIMEOUT_MS = 1500;
export const LONG_TIMEOUT_MS = 30000;

const OK_CODES = new Set([0, '0', 'ok', 'OK', 'success', 'SUCCESS']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Accept either the full adapter config (`{skybot:{baseUrl}}`) or the skybot
 * section itself (`{baseUrl}`).
 */
export function resolveBaseUrl(config) {
  const value = config?.skybot?.baseUrl ?? config?.baseUrl ?? 'http://127.0.0.1:8789';
  return String(value).replace(/\/+$/, '');
}

/**
 * Build `<baseUrl><path>?<query>`. Array values repeat the key, which is what
 * the kernel expects for `statuses` / `bot_ids` style filters.
 */
export function buildUrl(baseUrl, apiPath, query) {
  const suffix = String(apiPath ?? '').startsWith('/') ? String(apiPath) : `/${apiPath ?? ''}`;
  const url = new URL(`${baseUrl}${suffix}`);
  if (query && typeof query === 'object') {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }
  return url;
}

function messageOf(payload, fallback) {
  if (isPlainObject(payload)) {
    const value = payload.msg ?? payload.message ?? payload.error;
    if (typeof value === 'string' && value) return value;
    if (value !== undefined && value !== null) return String(value);
  }
  return fallback;
}

function transportFailure(error, { startedAt, timeoutMs }) {
  const timedOut =
    error?.code === 'UPSTREAM_TIMEOUT' ||
    error?.name === 'TimeoutError' ||
    error?.name === 'AbortError' ||
    error?.cause?.name === 'TimeoutError';
  return {
    ok: false,
    code: timedOut ? 'UPSTREAM_TIMEOUT' : 'SKYBOT_UNREACHABLE',
    msg: timedOut
      ? `SkyBot 响应超时（${timeoutMs}ms）`
      : `SkyBot 不可达：${error?.message ?? String(error)}`,
    data: null,
    status: timedOut ? 504 : 503,
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * Turn an upstream HTTP response into the client envelope.
 * @param {any} payload parsed JSON body (or null)
 * @param {{status:number, okStatus:boolean, latencyMs:number, raw?:boolean}} meta
 */
export function interpretPayload(payload, { status, okStatus, latencyMs, raw = false }) {
  const extra = raw ? { raw: payload } : {};

  if (!okStatus) {
    return {
      ok: false,
      code: isPlainObject(payload) && payload.code !== undefined && payload.code !== null
        ? payload.code
        : `HTTP_${status}`,
      msg: messageOf(payload, `上游返回 HTTP ${status}`),
      data: isPlainObject(payload) ? payload.data ?? null : null,
      status,
      latencyMs,
      ...extra,
    };
  }

  if (isPlainObject(payload) && Object.hasOwn(payload, 'code')) {
    const code = payload.code;
    if (OK_CODES.has(code)) {
      return {
        ok: true,
        code: 0,
        msg: messageOf(payload, 'ok'),
        data: payload.data ?? null,
        status,
        latencyMs,
        ...extra,
      };
    }
    return {
      ok: false,
      code: code ?? 'SKYBOT_ERROR',
      msg: messageOf(payload, `SkyBot 业务错误（code=${String(code)}）`),
      data: payload.data ?? null,
      status,
      latencyMs,
      ...extra,
    };
  }

  // No kit envelope (a bare array/object/string): pass it through as data.
  return { ok: true, code: 0, msg: 'ok', data: payload ?? null, status, latencyMs, ...extra };
}

/**
 * @param {object} config full adapter config or skybot section
 * @param {{defaultTimeoutMs?: number}} [options]
 */
export function createSkybotClient(config, options = {}) {
  const baseUrl = resolveBaseUrl(config);
  const defaultTimeoutMs = Number(options.defaultTimeoutMs) > 0
    ? Number(options.defaultTimeoutMs)
    : DEFAULT_TIMEOUT_MS;

  /**
   * @param {'GET'|'POST'|'PUT'|'DELETE'} method
   * @param {string} apiPath e.g. '/api/v1/platform/bots'
   * @param {{query?: object, body?: unknown, headers?: Record<string,string>, timeoutMs?: number, raw?: boolean}} [opts]
   */
  async function call(method, apiPath, opts = {}) {
    const {
      query,
      body,
      headers,
      timeoutMs = defaultTimeoutMs,
      raw = false,
    } = opts;
    const url = buildUrl(baseUrl, apiPath, query);
    const startedAt = Date.now();

    let response;
    try {
      response = await proxyJson(url, {
        method: String(method ?? 'GET').toUpperCase(),
        headers,
        body,
        timeoutMs,
      });
    } catch (error) {
      return transportFailure(error, { startedAt, timeoutMs });
    }

    return interpretPayload(response.json, {
      status: response.status,
      okStatus: response.ok,
      latencyMs: Date.now() - startedAt,
      raw,
    });
  }

  /**
   * POST a prebuilt multipart body. The client never sets content-type: fetch
   * adds the boundary for us.
   * @param {string} apiPath
   * @param {FormData} formData
   * @param {{timeoutMs?: number, headers?: Record<string,string>, method?: string, query?: object}} [opts]
   */
  async function upload(apiPath, formData, opts = {}) {
    if (typeof FormData === 'undefined' || !(formData instanceof FormData)) {
      throw new TypeError('upload(path, formData): formData must be a FormData instance');
    }
    const { timeoutMs = LONG_TIMEOUT_MS, headers = {}, method = 'POST', query } = opts;
    const url = buildUrl(baseUrl, apiPath, query);
    const startedAt = Date.now();

    let response;
    try {
      response = await fetch(url, {
        method: String(method).toUpperCase(),
        body: formData,
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return transportFailure(error, { startedAt, timeoutMs });
    }

    const text = await response.text().catch(() => '');
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    return interpretPayload(payload, {
      status: response.status,
      okStatus: response.ok,
      latencyMs: Date.now() - startedAt,
      raw: true,
    });
  }

  /**
   * GET /healthz with a 1.5s timeout. Never throws.
   * `pluginRuntimeConnected` mirrors `resources.runtimes.plugin_runtime_connected`.
   */
  async function health() {
    const startedAt = Date.now();
    try {
      const response = await fetch(`${baseUrl}/healthz`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      const text = await response.text().catch(() => '');
      let payload = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = null;
        }
      }
      const latencyMs = Date.now() - startedAt;
      const runtimes = isPlainObject(payload?.resources?.runtimes) ? payload.resources.runtimes : {};
      const reachable = response.ok;
      const result = {
        ok: reachable,
        reachable,
        status: response.status,
        latencyMs,
        baseUrl,
        pluginRuntimeConnected: Boolean(runtimes.plugin_runtime_connected),
        raw: payload,
      };
      if (!reachable) result.error = messageOf(payload, `健康检查返回 HTTP ${response.status}`);
      return result;
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return {
        ok: false,
        reachable: false,
        latencyMs: Date.now() - startedAt,
        baseUrl,
        pluginRuntimeConnected: false,
        raw: null,
        error: timedOut
          ? `SkyBot 健康检查超时（${HEALTH_TIMEOUT_MS}ms）`
          : `SkyBot 不可达：${error?.message ?? String(error)}`,
      };
    }
  }

  return {
    baseUrl,
    defaultTimeoutMs,
    call,
    upload,
    health,
    get: (apiPath, opts = {}) => call('GET', apiPath, opts),
    post: (apiPath, body, opts = {}) => call('POST', apiPath, { ...opts, body }),
    put: (apiPath, body, opts = {}) => call('PUT', apiPath, { ...opts, body }),
    del: (apiPath, opts = {}) => call('DELETE', apiPath, opts),
  };
}

export default createSkybotClient;