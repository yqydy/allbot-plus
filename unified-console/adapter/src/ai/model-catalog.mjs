// Model catalog + connectivity probe behind the settings page.
//
// The console knows two model registries:
//
// - `openai`   an OpenAI-compatible endpoint: `GET {baseUrl}/models` lists what
//              it serves and `POST {baseUrl}/chat/completions` produces text.
// - `pipeline` SkyBot's own registry (`GET /api/v1/provider/models/llm`), which
//              is what the six-feature console and the Runners already use.
//
// Both helpers accept the write-only apiKey from the caller (or fall back to
// the stored one) and never echo it back. Failures are thrown as
// `ModelCatalogError` with a stable `code` plus an HTTP `status`, so the route
// can answer without leaking upstream secrets or stack traces.

import { proxyJson } from '../http.mjs';

const LIST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 30_000;
const MAX_MODELS = 500;

export const MODEL_PROVIDERS = ['mock', 'openai', 'pipeline'];

export class ModelCatalogError extends Error {
  constructor(code, message, extra = {}) {
    super(message ?? code);
    this.name = 'ModelCatalogError';
    this.code = code;
    this.status = Number.isInteger(extra.status) ? extra.status : 502;
    this.upstreamStatus = Number.isInteger(extra.upstreamStatus) ? extra.upstreamStatus : null;
    this.upstreamMessage = extra.upstreamMessage ?? null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Trim a user-typed Base URL down to `scheme://host[:port][/path]`.
 * A pasted `/chat/completions` or `/models` suffix is removed so the same field
 * works for both endpoints; the protocol must be http(s).
 */
export function normalizeBaseUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ModelCatalogError('MODEL_BASE_URL_INVALID', `接口地址不是合法的 URL：${raw}`, {
      status: 400,
    });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ModelCatalogError('MODEL_BASE_URL_INVALID', `接口地址只支持 http/https：${raw}`, {
      status: 400,
    });
  }
  url.search = '';
  url.hash = '';
  const pathname = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '')
    .replace(/\/models$/, '');
  url.pathname = pathname || '/';
  return String(url).replace(/\/+$/, '');
}

/** `{baseUrl}/models`, or a 400 when no Base URL was configured. */
export function modelsEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) {
    throw new ModelCatalogError('MODEL_BASE_URL_REQUIRED', '请先填写接口地址 Base URL', {
      status: 400,
    });
  }
  return `${base}/models`;
}

/**
 * Flatten every shape an OpenAI-compatible `/models` body can take into
 * `{id, name, ownedBy}` entries, preserving upstream order and dropping
 * duplicates. Tolerates `{data:[{id}]}`, `{data:{models:[…]}}`,
 * `{models:['a','b']}`, a bare array and bare strings.
 */
export function extractModelEntries(payload) {
  const entries = [];
  const seen = new Set();

  const push = (value, depth = 0) => {
    if (value === null || value === undefined || depth > 6) return;
    if (typeof value === 'string') {
      const id = value.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      entries.push({ id, name: id, ownedBy: null });
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) push(item, depth + 1);
      return;
    }
    if (!isPlainObject(value)) return;

    const id = value.id ?? value.model ?? value.model_id ?? value.modelId ?? value.name;
    if (typeof id === 'string' && id.trim()) {
      const trimmed = id.trim();
      if (seen.has(trimmed)) return;
      seen.add(trimmed);
      const display = typeof value.display_name === 'string' && value.display_name.trim()
        ? value.display_name.trim()
        : trimmed;
      entries.push({
        id: trimmed,
        name: display,
        ownedBy: typeof value.owned_by === 'string' ? value.owned_by : null,
      });
      return;
    }
    for (const key of ['data', 'models', 'items', 'result', 'results']) {
      if (Object.hasOwn(value, key)) push(value[key], depth + 1);
    }
  };

  push(payload);
  return entries;
}

function transportError(error, timeoutMs) {
  const timedOut = error?.code === 'UPSTREAM_TIMEOUT'
    || error?.name === 'TimeoutError'
    || error?.name === 'AbortError'
    || error?.cause?.name === 'TimeoutError';
  if (timedOut) {
    return new ModelCatalogError('MODEL_UPSTREAM_TIMEOUT', `模型服务响应超时（${timeoutMs}ms）`, {
      status: 504,
      upstreamMessage: error?.message ?? null,
    });
  }
  return new ModelCatalogError('MODEL_UPSTREAM_UNREACHABLE', `无法连接模型服务：${error?.message ?? error}`, {
    status: 502,
    upstreamMessage: error?.message ?? null,
  });
}

function httpError(response, action) {
  const payload = response?.json;
  const upstreamMessage = payload?.error?.message
    ?? payload?.message
    ?? payload?.msg
    ?? (response?.text ? String(response.text).slice(0, 200) : '')
    ?? '';
  const status = response?.status ?? 0;

  if (status === 401 || status === 403) {
    return new ModelCatalogError(
      'MODEL_UNAUTHORIZED',
      `模型服务拒绝访问（HTTP ${status}）：API Key 无效或没有权限${upstreamMessage ? `；${upstreamMessage}` : ''}`,
      { status: 401, upstreamStatus: status, upstreamMessage },
    );
  }
  if (status === 404 || status === 405 || status === 501) {
    return new ModelCatalogError(
      'MODEL_ENDPOINT_MISSING',
      `${action}失败：上游没有该接口（HTTP ${status}）。请确认 Base URL 是否包含正确的 /v1 前缀`,
      { status: 502, upstreamStatus: status, upstreamMessage },
    );
  }
  return new ModelCatalogError(
    `MODEL_UPSTREAM_HTTP_${status}`,
    `${action}失败（HTTP ${status}）${upstreamMessage ? `：${upstreamMessage}` : ''}`,
    { status: 502, upstreamStatus: status, upstreamMessage },
  );
}

function toCatalogError(error, timeoutMs) {
  if (error instanceof ModelCatalogError) return error;
  return transportError(error, timeoutMs);
}

function authHeaders(apiKey) {
  const key = String(apiKey ?? '').trim();
  const headers = { accept: 'application/json' };
  // Local OpenAI-compatible servers (ollama/vLLM) often run key-less; a missing
  // key is therefore not an error here, only a weaker probe.
  if (key) headers.authorization = `Bearer ${key}`;
  return headers;
}

/**
 * `GET {baseUrl}/models` → `{provider, baseUrl, endpoint, latencyMs, count, models, truncated}`.
 * Throws ModelCatalogError (400/401/502/504) on any failure.
 */
export async function listRemoteModels(options = {}) {
  const {
    baseUrl,
    apiKey,
    timeoutMs = LIST_TIMEOUT_MS,
    fetchJson = proxyJson,
  } = options;

  const endpoint = modelsEndpoint(baseUrl);
  const base = normalizeBaseUrl(baseUrl);

  let response;
  try {
    response = await fetchJson(endpoint, {
      method: 'GET',
      headers: authHeaders(apiKey),
      timeoutMs,
    });
  } catch (error) {
    throw toCatalogError(error, timeoutMs);
  }
  if (!response?.ok) throw httpError(response, '获取模型列表');

  const models = extractModelEntries(response.json);
  const truncated = models.length > MAX_MODELS;
  return {
    provider: 'openai',
    baseUrl: base,
    endpoint,
    latencyMs: Number.isFinite(response.latencyMs) ? response.latencyMs : null,
    count: models.length,
    truncated,
    models: truncated ? models.slice(0, MAX_MODELS) : models,
  };
}

/** Model names from SkyBot's own LLM registry (what Runners/pipelines use). */
export async function listPipelineModels(options = {}) {
  const { skybot, timeoutMs = LIST_TIMEOUT_MS } = options;
  if (!skybot || typeof skybot.call !== 'function') {
    throw new ModelCatalogError('SKYBOT_UNAVAILABLE', 'SkyBot 客户端未初始化，无法读取处理器模型', {
      status: 503,
    });
  }
  let response;
  try {
    response = await skybot.call('GET', '/api/v1/provider/models/llm', { timeoutMs });
  } catch (error) {
    throw toCatalogError(error, timeoutMs);
  }
  if (!response?.ok) {
    throw new ModelCatalogError(
      'SKYBOT_MODELS_FAILED',
      `读取 SkyBot 模型失败：${response?.code ?? 'UNKNOWN'} ${response?.msg ?? ''}`.trim(),
      { status: response?.status === 504 ? 504 : 502, upstreamMessage: response?.msg ?? null },
    );
  }
  const list = Array.isArray(response.data?.models) ? response.data.models : [];
  const models = list.map((item) => ({
    id: String(item?.name ?? item?.uuid ?? ''),
    name: String(item?.name ?? item?.uuid ?? ''),
    uuid: item?.uuid ?? null,
    providerUuid: item?.provider_uuid ?? item?.provider?.uuid ?? null,
  })).filter((item) => item.id);
  return {
    provider: 'pipeline',
    baseUrl: null,
    endpoint: '/api/v1/provider/models/llm',
    latencyMs: Number.isFinite(response.latencyMs) ? response.latencyMs : null,
    count: models.length,
    truncated: false,
    models,
  };
}

/**
 * Dispatch a model-list request for the configured provider.
 * `mock` has no catalog; it answers 400 with an actionable message.
 */
export async function listModels(options = {}) {
  const provider = String(options.provider ?? 'openai').trim() || 'openai';
  if (provider === 'pipeline') return listPipelineModels(options);
  if (provider === 'mock') {
    throw new ModelCatalogError(
      'MODEL_PROVIDER_UNSUPPORTED',
      '「mock」是本地模拟提供方，没有可拉取的模型。请选择 openai（兼容接口）或 pipeline（SkyBot 处理器模型）',
      { status: 400 },
    );
  }
  if (provider !== 'openai') {
    throw new ModelCatalogError(
      'INVALID_PROVIDER',
      `未知 provider：${provider}（可选 mock|openai|pipeline）`,
      { status: 400 },
    );
  }
  return listRemoteModels(options);
}

/**
 * Verify a model configuration for real.
 *
 * 1. `GET /models` is the cheapest round trip; a success also reports whether
 *    the configured model name is actually served.
 * 2. When the endpoint has no `/models` (404/405/501) the probe falls back to a
 *    one-token `chat/completions` call with the configured model.
 * 3. `pipeline` answers from SkyBot's registry instead of the network.
 *
 * Resolves to `{ok:true, mode, …}`; throws ModelCatalogError otherwise.
 */
export async function probeModel(options = {}) {
  const {
    provider = 'openai',
    baseUrl,
    apiKey,
    model,
    timeoutMs = PROBE_TIMEOUT_MS,
    fetchJson = proxyJson,
  } = options;

  const providerName = String(provider ?? 'openai').trim() || 'openai';
  const modelName = String(model ?? '').trim();

  if (providerName === 'mock') {
    return {
      ok: true,
      provider: 'mock',
      mode: 'mock',
      model: modelName || null,
      latencyMs: 0,
      modelCount: null,
      modelAvailable: null,
      message: '「mock」是本地模拟提供方，不访问外部服务，无需连接测试',
    };
  }

  if (providerName === 'pipeline') {
    const catalog = await listPipelineModels({ skybot: options.skybot, timeoutMs });
    const available = modelName ? catalog.models.some((item) => item.id === modelName) : null;
    if (modelName && available !== true) {
      throw new ModelCatalogError(
        'MODEL_NOT_IN_REGISTRY',
        `SkyBot 中没有名为「${modelName}」的对话模型（当前 ${catalog.count} 个）`,
        { status: 400 },
      );
    }
    return {
      ok: true,
      provider: 'pipeline',
      mode: 'registry',
      model: modelName || null,
      latencyMs: catalog.latencyMs,
      modelCount: catalog.count,
      modelAvailable: available,
      message: `SkyBot 已连接，登记了 ${catalog.count} 个对话模型`,
    };
  }

  if (providerName !== 'openai') {
    throw new ModelCatalogError(
      'INVALID_PROVIDER',
      `未知 provider：${providerName}（可选 mock|openai|pipeline）`,
      { status: 400 },
    );
  }

  const base = normalizeBaseUrl(baseUrl);
  if (!base) {
    throw new ModelCatalogError('MODEL_BASE_URL_REQUIRED', '请先填写接口地址 Base URL', {
      status: 400,
    });
  }
  const headers = authHeaders(apiKey);

  let listResponse = null;
  let listError = null;
  try {
    const response = await fetchJson(`${base}/models`, {
      method: 'GET',
      headers,
      timeoutMs,
    });
    if (response?.ok) listResponse = response;
    else listError = httpError(response, '读取模型列表');
  } catch (error) {
    listError = toCatalogError(error, timeoutMs);
  }

  if (listResponse) {
    const models = extractModelEntries(listResponse.json);
    const available = modelName ? models.some((item) => item.id === modelName) : null;
    return {
      ok: true,
      provider: 'openai',
      mode: 'models',
      baseUrl: base,
      endpoint: `${base}/models`,
      model: modelName || null,
      latencyMs: Number.isFinite(listResponse.latencyMs) ? listResponse.latencyMs : null,
      modelCount: models.length,
      modelAvailable: available,
      message: buildModelsMessage(models.length, modelName, available),
    };
  }

  // A rejected key or an unreachable host fails identically on the chat
  // endpoint, so stop here instead of paying for a second round trip and
  // reporting the same failure twice.
  if (
    listError?.code === 'MODEL_UNAUTHORIZED'
    || listError?.code === 'MODEL_UPSTREAM_UNREACHABLE'
    || listError?.code === 'MODEL_UPSTREAM_TIMEOUT'
  ) {
    throw listError;
  }
  if (!modelName) throw listError ?? new ModelCatalogError('MODEL_LIST_FAILED', '读取模型列表失败');

  const body = {
    model: modelName,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    temperature: 0,
    stream: false,
  };
  let chatResponse;
  try {
    chatResponse = await fetchJson(`${base}/chat/completions`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body,
      timeoutMs,
    });
  } catch (error) {
    const transportFailure = toCatalogError(error, timeoutMs);
    throw new ModelCatalogError(
      transportFailure.code,
      `${transportFailure.message}（已回退到对话接口探测：${listError?.code ?? 'MODEL_LIST_FAILED'}）`,
      { status: transportFailure.status, upstreamMessage: transportFailure.upstreamMessage },
    );
  }
  if (!chatResponse?.ok) throw httpError(chatResponse, '测试模型连接');

  return {
    ok: true,
    provider: 'openai',
    mode: 'chat',
    baseUrl: base,
    endpoint: `${base}/chat/completions`,
    model: modelName,
    latencyMs: Number.isFinite(chatResponse.latencyMs) ? chatResponse.latencyMs : null,
    modelCount: null,
    modelAvailable: true,
    message: `上游没有 /models 接口（${listError?.upstreamStatus ?? '?'}），已用一次最小对话请求验证「${modelName}」可用`,
  };
}

function buildModelsMessage(count, modelName, available) {
  if (count === 0) return '上游连接正常，但没有返回任何模型';
  if (!modelName) return `上游连接正常，返回 ${count} 个模型；请选择或填写模型名称`;
  if (available === true) return `连接正常，上游返回 ${count} 个模型，其中包含「${modelName}」`;
  if (available === false) return `连接正常，上游返回 ${count} 个模型，但列表中没有「${modelName}」`;
  return `连接正常，上游返回 ${count} 个模型`;
}
