// Response shaping for the SkyBot proxy.
//
// The kit speaks `{code, msg, data}`; the console speaks `{ok, code, msg, data}`
// with HTTP status carrying transport failures. This module owns that
// translation so every route stays a one-liner:
//
//   const result = await skybot.call('GET', '/api/v1/platform/bots');
//   sendResult(res, result, { data: listData(result, 'bots') });

import { sendJson } from '../http.mjs';

export const SKYBOT_UNREACHABLE = 'SKYBOT_UNREACHABLE';
export const UPSTREAM_TIMEOUT = 'UPSTREAM_TIMEOUT';

/** List reads: the UI polls these on page load. */
export const LIST_TIMEOUT_MS = 10000;
/** Single-resource reads/writes. */
export const MUTATION_TIMEOUT_MS = 15000;
/** Run/upload/start-stop: the kernel may block for a while. */
export const LONG_TIMEOUT_MS = 30000;
/** Agent debug run: retrieval (rewrite + rerank) and generation may take >30s. */
export const PIPELINE_RUN_TIMEOUT_MS = 120000;

/**
 * HTTP status for one client result.
 * - unreachable -> 503, timeout -> 504 (contract §4);
 * - kit business error (`200 + code!=0`) stays 200;
 * - a real upstream 4xx/5xx keeps its status (404 for a missing bot, ...).
 */
export function statusFor(result) {
  if (result?.ok) return 200;
  if (result?.code === SKYBOT_UNREACHABLE) return 503;
  if (result?.code === UPSTREAM_TIMEOUT) return 504;
  const status = Number(result?.status);
  if (Number.isInteger(status) && status >= 400) return status;
  return 200;
}

/**
 * Contract body for one client result.
 * `data`/`extra` only apply on success; failures keep the upstream code/msg.
 */
export function bodyFor(result, options = {}) {
  const { data, extra } = options;
  if (result?.ok) {
    return {
      ok: true,
      code: 0,
      msg: 'ok',
      data: data !== undefined ? data : (result.data ?? null),
      ...extra,
    };
  }
  const body = {
    ok: false,
    code: result?.code ?? 'SKYBOT_ERROR',
    msg: result?.msg ?? 'SkyBot 请求失败',
  };
  if (result?.data !== undefined && result.data !== null) body.data = result.data;
  return body;
}

export function render(result, options = {}) {
  return { status: statusFor(result), body: bodyFor(result, options) };
}

/**
 * Send one result with the contract envelope.
 * @returns {{status:number, body:object}}
 */
export function sendResult(res, result, options = {}) {
  const { status, body } = render(result, options);
  sendJson(res, status, body);
  return { status, body };
}

/**
 * Health payload for `GET /api/console/skybot/health`.
 * `pluginRuntimeConnected` mirrors `resources.runtimes.plugin_runtime_connected`
 * whether the client already mapped it or only kept the raw `/healthz` body.
 */
export function healthPayload(health, options = {}) {
  const raw = health?.raw;
  const runtimes = raw && typeof raw === 'object' && raw.resources && typeof raw.resources === 'object'
    ? raw.resources.runtimes ?? {}
    : {};
  const reachable = Boolean(health?.reachable ?? health?.ok ?? false);
  const payload = {
    reachable,
    latencyMs: Number.isFinite(health?.latencyMs) ? health.latencyMs : null,
    pluginRuntimeConnected: Boolean(
      health?.pluginRuntimeConnected ?? runtimes.plugin_runtime_connected,
    ),
    baseUrl: options.baseUrl ?? health?.baseUrl ?? null,
  };
  if (!reachable) payload.error = health?.error ?? 'SkyBot 未启动或不可达';
  return payload;
}

/**
 * Forward a request's query string upstream, dropping empty values and the
 * cache-buster. Arrays are preserved (the client repeats the key).
 */
export function forwardQuery(query, options = {}) {
  const dropped = new Set(['_', ...(options.drop ?? [])]);
  const output = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    if (dropped.has(key)) continue;
    if (value === undefined || value === null || value === '') continue;
    output[key] = value;
  }
  return output;
}

/** First array found at `data[key]`, or a bare array (list endpoints). */
export function listData(result, key) {
  const data = result?.data;
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray(data[key])) return data[key];
  return [];
}

/** `data[key]` when present, else the whole `data` object (detail endpoints). */
export function detailData(result, key) {
  const data = result?.data;
  if (data && typeof data === 'object' && !Array.isArray(data) && data[key] !== undefined) {
    return data[key];
  }
  return data ?? null;
}

/**
 * Interpret a schedule PUT body: pause/resume/archive are separate POST routes
 * upstream, everything else is a normal partial update.
 * @returns {{action: 'pause'|'resume'|'archive'|null, patch: object}}
 */
export function splitScheduleUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { action: null, patch: {} };
  }
  const patch = { ...body };
  let action = null;

  const explicit = typeof patch.action === 'string' ? patch.action.toLowerCase() : null;
  if (explicit === 'pause' || explicit === 'resume' || explicit === 'archive') action = explicit;
  else if (typeof patch.status === 'string') {
    if (patch.status === 'paused') action = 'pause';
    else if (patch.status === 'active') action = 'resume';
    else if (patch.status === 'archived') action = 'archive';
  } else if (typeof patch.paused === 'boolean') {
    action = patch.paused ? 'pause' : 'resume';
  } else if (patch.archived === true) {
    action = 'archive';
  }

  // These are console-side conveniences, never schedule fields: the kernel
  // rejects unknown keys with "unsupported schedule fields".
  delete patch.action;
  delete patch.status;
  delete patch.paused;
  delete patch.archived;
  return { action, patch };
}

/** Normalise `{query, topK, filters, retrievalSettings}` for the kit. */
export function retrievalBody(body) {
  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  const settings = { ...(body?.retrievalSettings ?? body?.retrieval_settings ?? {}) };
  const topK = body?.topK ?? body?.top_k;
  if (topK !== undefined && topK !== null && topK !== '') {
    const parsed = Number(topK);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      return { error: 'topK 必须是 1-100 的整数' };
    }
    settings.top_k = parsed;
  }
  const filters = body?.filters;
  if (filters && typeof filters === 'object' && !Array.isArray(filters)) settings.filters = filters;
  return { query, settings };
}
