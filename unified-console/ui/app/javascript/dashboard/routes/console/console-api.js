// Unified console API client.
//
// Console pages never call an upstream port directly: every request is
// same-origin (`/api/...`) and travels through the Vite proxy to the local
// adapter. The adapter reports failures as `{ok:false, code, message}`, while
// the Chatwoot compatibility layer uses `{error}`; both shapes are normalized
// into ApiError so pages can render a readable Chinese message.
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { brandText } from './branding.js';

export const REQUEST_TIMEOUT_MS = 20000;
// Polling slows down while the tab is hidden; browsers throttle timers anyway,
// but being explicit keeps adapter load predictable.
const HIDDEN_POLL_INTERVAL_MS = 10000;

export class ApiError extends Error {
  constructor(status, code, message, payload = null) {
    super(brandText(message) || '请求失败');
    this.name = 'ApiError';
    this.status = Number.isFinite(status) ? status : 0;
    this.code = code || 'UNKNOWN_ERROR';
    this.payload = payload;
  }
}

function buildUrl(path, query) {
  if (!query) return path;
  const search = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    search.append(
      key,
      typeof value === 'object' ? JSON.stringify(value) : String(value)
    );
  });
  const suffix = search.toString();
  if (!suffix) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${suffix}`;
}

function messageFromPayload(payload, status) {
  if (payload && typeof payload === 'object') {
    return (
      payload.message ||
      payload.msg ||
      payload.error ||
      `请求失败（HTTP ${status}）`
    );
  }
  return `请求失败（HTTP ${status}）`;
}

function codeFromPayload(payload, status) {
  if (payload && typeof payload === 'object') {
    if (
      payload.code !== undefined &&
      payload.code !== null &&
      payload.code !== 0
    ) {
      return String(payload.code);
    }
    if (typeof payload.error === 'string') return payload.error;
  }
  return `HTTP_${status}`;
}

async function readPayload(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}

async function request(method, path, options = {}) {
  const {
    body,
    query,
    timeoutMs = REQUEST_TIMEOUT_MS,
    headers = {},
  } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(buildUrl(path, query), {
      method,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    const payload = await readPayload(response);

    if (!response.ok) {
      throw new ApiError(
        response.status,
        codeFromPayload(payload, response.status),
        messageFromPayload(payload, response.status),
        payload
      );
    }

    // A 2xx with `{ok:false}` still means the adapter rejected the request.
    if (payload && typeof payload === 'object' && payload.ok === false) {
      throw new ApiError(
        response.status,
        codeFromPayload(payload, response.status),
        messageFromPayload(payload, response.status),
        payload
      );
    }

    return payload;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error?.name === 'AbortError') {
      throw new ApiError(
        0,
        'REQUEST_TIMEOUT',
        `请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查适配层与上游服务是否在线`
      );
    }
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      `无法连接适配层：${error?.message ?? '网络错误'}。请确认已运行 node scripts/start-all.mjs`
    );
  } finally {
    clearTimeout(timer);
  }
}

// Accepts `/bots`, `skybot/bots` or a full `/api/console/skybot/bots` path so
// callers can paste either the upstream table entry or the adapter path.
function normalizeSkybotPath(path) {
  let normalized = String(path || '');
  const prefixes = [
    '/api/console/skybot',
    '/skybot',
    'skybot',
  ];
  const prefix = prefixes.find(item => normalized.startsWith(item));
  if (prefix) normalized = normalized.slice(prefix.length);
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  return normalized;
}

export const api = {
  get: (path, options) => request('GET', path, options),
  post: (path, options) => request('POST', path, options),
  put: (path, options) => request('PUT', path, options),
  del: (path, options) => request('DELETE', path, options),

  // SkyBot six-feature proxy: unwraps kit's `{code,msg,data}` envelope and
  // throws on `code!=0` (the kit answers 200 even for business errors).
  async skybot(method, path, options = {}) {
    const url = `/api/console/skybot${normalizeSkybotPath(path)}`;
    const payload = await request(
      String(method || 'GET').toUpperCase(),
      url,
      options
    );
    if (payload && typeof payload === 'object') {
      if (payload.code !== undefined && payload.code !== 0) {
        throw new ApiError(
          200,
          String(payload.code),
          payload.msg || payload.message || 'shukeyun 调用失败',
          payload
        );
      }
      if ('data' in payload) return payload.data;
    }
    return payload;
  },
};

// 账号状态轻接口（设计 §4.1，T1 产出）：只读 AllBot `/api/accounts`，自带 15s
// 缓存；`refresh=true` 才透传 `?refresh=1` 触发重新探测。超时压到 10s，短于页面
// 20s 轮询间隔，避免两次请求叠在一起。上游不可达时后端返回 503，调用方必须保留
// 上一次成功快照，不能把状态清空。
export function getAccountStatus({ refresh = false } = {}) {
  return api.get('/api/console/channels/accounts/status', {
    query: refresh ? { refresh: 1 } : undefined,
    timeoutMs: 10000,
  });
}

export function describeError(error) {
  if (!error) return '';
  if (error instanceof ApiError) {
    return error.code
      ? `${brandText(error.message)}（${brandText(error.code)}）`
      : brandText(error.message);
  }
  return brandText(error.message || String(error));
}

// Seconds (Chatwoot/AllBot), milliseconds or ISO strings -> local `YYYY-MM-DD HH:mm`.
export function formatTime(input) {
  if (input === null || input === undefined || input === '') return '—';

  let timestamp;
  if (typeof input === 'number') {
    timestamp = input < 1e12 ? input * 1000 : input;
  } else {
    const parsed = Date.parse(input);
    if (Number.isNaN(parsed)) return String(input);
    timestamp = parsed;
  }

  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';

  const pad = value => String(value).padStart(2, '0');
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  ].join(' ');
}

export function truncate(text, length = 80) {
  const value = text === null || text === undefined ? '' : String(text);
  const limit = Math.max(1, Number(length) || 80);
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

// Composition helper used by every console page.
//
// - runs immediately on mount and then on `intervalMs`
// - drops to 10s while the document is hidden
// - refreshes right away when the tab becomes visible again
// - clears its timer and listener on unmount
export function usePolling(fn, intervalMs = 5000) {
  const data = ref(null);
  const loading = ref(false);
  const error = ref(null);

  let timer = null;
  let stopped = false;
  let inFlight = false;

  const interval = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return Math.max(intervalMs, HIDDEN_POLL_INTERVAL_MS);
    }
    return intervalMs;
  };

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = () => {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(tick, interval());
  };

  async function tick() {
    if (stopped) return;
    if (inFlight) {
      schedule();
      return;
    }

    inFlight = true;
    loading.value = true;
    try {
      data.value = await fn();
      error.value = null;
    } catch (caught) {
      error.value = caught;
    } finally {
      inFlight = false;
      loading.value = false;
      schedule();
    }
  }

  const handleVisibilityChange = () => {
    if (stopped) return;
    clearTimer();
    tick();
  };

  onMounted(() => {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    tick();
  });

  onBeforeUnmount(() => {
    stopped = true;
    clearTimer();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  });

  return { data, refresh: tick, loading, error };
}
