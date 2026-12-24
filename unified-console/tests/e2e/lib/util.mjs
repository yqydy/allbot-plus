// E2E 公共工具：HTTP 请求、日志、等待、对端捕获日志、结果汇总。
//
// 只做验收读写，不修改产品源码。所有输出落 output/ 与 logs/。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// tests/e2e/lib → 仓库根（三级上跳）
export const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

/**
 * 读本仓 `runtime/allbot.config.json` 的 http 入站参数。
 * 新式 `http.channels`（x- 前缀 + token）优先，legacy `http.accounts` 兼容。
 * token 只用于请求头，不写进报告/日志。
 */
export function readInboundConfig(filePath = path.join(ROOT, 'runtime', 'allbot.config.json')) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const httpConfig = parsed?.http;
    if (!httpConfig || typeof httpConfig !== 'object') return null;
    const channels = Array.isArray(httpConfig.channels) ? httpConfig.channels : [];
    for (const channel of channels) {
      const account = Array.isArray(channel?.accounts) ? channel.accounts[0] : null;
      if (!account) continue;
      return {
        channelId: String(channel.id ?? 'x-local'),
        accountId: String(account.id ?? 'local'),
        host: String(account.host ?? '127.0.0.1'),
        port: Number(account.port ?? 8790),
        path: String(account.path ?? '/inbound'),
        token: typeof account.token === 'string' ? account.token : '',
      };
    }
    const legacy = Array.isArray(httpConfig.accounts) ? httpConfig.accounts[0] : null;
    if (legacy) {
      return {
        channelId: 'http',
        accountId: String(legacy.id ?? 'local'),
        host: String(legacy.host ?? '127.0.0.1'),
        port: Number(legacy.port ?? 8790),
        path: String(legacy.path ?? '/inbound'),
        token: typeof legacy.token === 'string' ? legacy.token : '',
      };
    }
  } catch {
    // 配置不存在/未生成：走默认值，请求会返回 401/403 并在报告里显形。
  }
  return null;
}

export const INBOUND = readInboundConfig();
export const INBOUND_CHANNEL_ID = INBOUND?.channelId ?? 'x-local';
export const INBOUND_ACCOUNT_ID = INBOUND?.accountId ?? 'local';
export const INBOUND_PATH = INBOUND?.path ?? '/inbound';

/** 入站请求头：带 `x-allbot-token`（AllBot 新式 http.channels 强制鉴权）。 */
export function inboundHeaders(extra = {}) {
  return {
    ...(INBOUND?.token ? { 'x-allbot-token': INBOUND.token } : {}),
    ...extra,
  };
}

export const BASE = {
  allbot: process.env.E2E_ALLBOT || 'http://127.0.0.1:8787',
  kit: process.env.E2E_KIT || 'http://127.0.0.1:8789',
  adapter: process.env.E2E_ADAPTER || 'http://127.0.0.1:6180',
  ui: process.env.E2E_UI || 'http://127.0.0.1:6178',
  // http 渠道入站端口（AllBot 内置 http provider）
  inbound: process.env.E2E_INBOUND || `http://${INBOUND?.host ?? '127.0.0.1'}:${INBOUND?.port ?? 8790}`,
  cdpPort: Number(process.env.E2E_CDP_PORT || 9224),
  // lead 启动的对端捕获服务写入的 jsonl
  peerLog: process.env.E2E_PEER_LOG || path.join(ROOT, 'logs', 'peer-8791.jsonl'),
};

export const OUT = {
  screenshots: path.join(ROOT, 'output', 'screenshots'),
  reports: path.join(ROOT, 'output', 'test-reports'),
  logs: path.join(ROOT, 'logs'),
};

export function ensureDirs() {
  for (const dir of Object.values(OUT)) fs.mkdirSync(dir, { recursive: true });
}

export function stamp(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function isoDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 简单文件+控制台双写日志。 */
export function createLogger(filePath) {
  const lines = [];
  const write = (level, message) => {
    const line = `[${new Date().toISOString()}] ${level} ${message}`;
    lines.push(line);
    // eslint-disable-next-line no-console
    console.log(line);
  };
  const log = {
    info: (m) => write('INFO ', m),
    warn: (m) => write('WARN ', m),
    error: (m) => write('ERROR', m),
    step: (m) => write('STEP ', m),
    lines,
    flush() {
      if (!filePath) return;
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.appendFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
    },
  };
  return log;
}

/**
 * 一次 HTTP 请求。永不抛异常（网络错误也返回 {status:0, error}）。
 * 响应体同时给出 text 与解析后的 json。
 */
export async function request(method, url, options = {}) {
  const { body, headers = {}, timeoutMs = 30000, redirect = 'follow' } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const hasJsonBody = body !== undefined;
    const res = await fetch(url, {
      method,
      headers: {
        ...(hasJsonBody ? { 'content-type': 'application/json; charset=utf-8' } : {}),
        ...headers,
      },
      body: hasJsonBody
        ? (typeof body === 'string' ? body : JSON.stringify(body))
        : undefined,
      signal: controller.signal,
      redirect,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return {
      status: res.status,
      ok: res.ok,
      headers: Object.fromEntries(res.headers.entries()),
      text,
      json,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      status: 0,
      ok: false,
      headers: {},
      text: '',
      json: null,
      error: error?.name === 'AbortError' ? `timeout(${timeoutMs}ms)` : String(error?.message ?? error),
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export const get = (url, options) => request('GET', url, options);
export const post = (url, body, options) => request('POST', url, { ...options, body });
export const put = (url, body, options) => request('PUT', url, { ...options, body });
export const del = (url, options) => request('DELETE', url, options);

export const adapter = (p, options) => get(BASE.adapter + p, options);
export const adapterPost = (p, body, options) => post(BASE.adapter + p, body, options);
export const adapterPut = (p, body, options) => put(BASE.adapter + p, body, options);
export const adapterDel = (p, options) => del(BASE.adapter + p, options);

/** 读取对端捕获日志（jsonl），按需返回最近 N 条。 */
export function readPeerLog() {
  if (!fs.existsSync(BASE.peerLog)) return [];
  const raw = fs.readFileSync(BASE.peerLog, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      let body = entry.body;
      if (typeof body === 'string') {
        try {
          body = JSON.parse(body);
        } catch {
          // 保留原始字符串
        }
      }
      out.push({ at: entry.at, method: entry.method, url: entry.url, body });
    } catch {
      // 跳过不完整行
    }
  }
  return out;
}

/** 对端日志里匹配 /reply 的出站文本。 */
export function peerTexts(filter = {}) {
  return readPeerLog()
    .filter((e) => !filter.url || e.url === filter.url)
    .filter((e) => {
      if (!filter.conversationId) return true;
      return String(e.body?.conversationId ?? '') === String(filter.conversationId);
    })
    .map((e) => ({
      at: e.at,
      conversationId: e.body?.conversationId,
      text: String(e.body?.text ?? e.body?.content ?? ''),
    }));
}

/**
 * 轮询等待。fn 返回真值即成功；返回 {ok,value,elapsedMs,attempts}，从不抛错。
 */
export async function waitFor(fn, { timeoutMs = 15000, intervalMs = 500, label = 'condition' } = {}) {
  const startedAt = Date.now();
  let attempts = 0;
  let last;
  for (;;) {
    attempts += 1;
    try {
      last = await fn();
    } catch (error) {
      last = undefined;
    }
    if (last) {
      return { ok: true, value: last, elapsedMs: Date.now() - startedAt, attempts };
    }
    if (Date.now() - startedAt >= timeoutMs) {
      return { ok: false, value: last, elapsedMs: Date.now() - startedAt, attempts, label };
    }
    await sleep(intervalMs);
  }
}

/** 一次性等待「不出现」：在 ms 内保持静默才通过。 */
export async function expectQuiet(fn, { ms = 15000, intervalMs = 1000 } = {}) {
  const startedAt = Date.now();
  const hits = [];
  while (Date.now() - startedAt < ms) {
    try {
      const hit = await fn();
      if (hit) hits.push(hit);
    } catch {
      // 忽略
    }
    await sleep(intervalMs);
  }
  return { quiet: hits.length === 0, hits, elapsedMs: Date.now() - startedAt };
}

export function truncate(text, max = 240) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 采集 git 元信息（只读）。 */
export function gitInfo(cwd = ROOT) {
  try {
    const run = (args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    return { branch: run(['rev-parse', '--abbrev-ref', 'HEAD']), commit: run(['rev-parse', 'HEAD']) };
  } catch {
    return { branch: null, commit: null };
  }
}
