// Model catalog + connectivity probe for the settings page.
//
//   POST /api/console/ai/models   {provider?, baseUrl?, apiKey?}
//   POST /api/console/ai/test     {provider?, baseUrl?, apiKey?, model?}
//
// Fields the request omits fall back to `runtime/console.json ai.model`, so the
// page can probe with the saved key. The apiKey stays write-only: responses
// carry `apiKeySet` / `apiKeySource` and never the value itself.

import { sendError, sendJson } from '../http.mjs';
import { getRawAiSettings } from '../ai/settings.mjs';
import { listModels, probeModel, ModelCatalogError } from '../ai/model-catalog.mjs';

export const name = 'model-catalog';

const PROVIDERS = new Set(['mock', 'openai', 'pipeline']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Merge the request body over the stored `ai.model` config. */
function resolveInput(config, body = {}) {
  const stored = getRawAiSettings(config).model ?? {};

  const provider = String(body.provider ?? stored.provider ?? 'openai').trim() || 'openai';
  if (!PROVIDERS.has(provider)) {
    throw new ModelCatalogError('INVALID_PROVIDER', `未知 provider：${provider}（可选 mock|openai|pipeline）`, {
      status: 400,
    });
  }

  const hasBaseUrl = Object.hasOwn(body, 'baseUrl');
  const baseUrl = String((hasBaseUrl ? body.baseUrl : stored.baseUrl) ?? '').trim();
  const hasModel = Object.hasOwn(body, 'model');
  const model = String((hasModel ? body.model : stored.model) ?? '').trim();

  // A key typed in the form wins over the stored one; an empty string means
  // "not provided" so saving it is still the only way to clear it.
  const typedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  const storedKey = typeof stored.apiKey === 'string' ? stored.apiKey : '';
  const apiKey = typedKey || storedKey;
  const apiKeySource = typedKey ? 'request' : (storedKey ? 'stored' : 'none');

  return { provider, baseUrl, model, apiKey, apiKeySource };
}

function fail(res, log, error) {
  const status = Number.isInteger(error?.status) ? error.status : 502;
  const code = error?.code ?? 'MODEL_CATALOG_FAILED';
  log?.warn?.(`model catalog ${code} status=${status}`);
  return sendError(res, status, code, error?.message ?? '模型服务调用失败');
}

export function register({ route, config, skybot, log }) {
  route('POST', '/api/console/ai/models', async (req, res) => {
    const body = isPlainObject(req.body) ? req.body : {};
    let input;
    try {
      input = resolveInput(config, body);
    } catch (error) {
      return fail(res, log, error);
    }

    try {
      const catalog = await listModels({ ...input, skybot });
      return sendJson(res, 200, {
        ok: true,
        provider: catalog.provider,
        baseUrl: catalog.baseUrl,
        endpoint: catalog.endpoint,
        latencyMs: catalog.latencyMs,
        count: catalog.count,
        truncated: catalog.truncated,
        models: catalog.models,
        apiKeySet: Boolean(input.apiKey),
        apiKeySource: input.apiKeySource,
      });
    } catch (error) {
      return fail(res, log, error);
    }
  });

  route('POST', '/api/console/ai/test', async (req, res) => {
    const body = isPlainObject(req.body) ? req.body : {};
    let input;
    try {
      input = resolveInput(config, body);
    } catch (error) {
      return fail(res, log, error);
    }

    try {
      const probe = await probeModel({ ...input, skybot });
      return sendJson(res, 200, {
        ok: true,
        provider: probe.provider,
        mode: probe.mode,
        baseUrl: probe.baseUrl ?? null,
        endpoint: probe.endpoint ?? null,
        model: probe.model ?? null,
        latencyMs: probe.latencyMs ?? null,
        modelCount: probe.modelCount ?? null,
        modelAvailable: probe.modelAvailable ?? null,
        message: probe.message ?? '连接正常',
        apiKeySet: Boolean(input.apiKey),
        apiKeySource: input.apiKeySource,
      });
    } catch (error) {
      return fail(res, log, error);
    }
  });
}

export default register;
