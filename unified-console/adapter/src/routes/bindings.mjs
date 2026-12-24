// Binding rules + AI settings routes.
//
//   GET    /api/console/bindings
//   PUT    /api/console/bindings
//   DELETE /api/console/bindings/:id
//   PUT    /api/console/bindings/settings
//
// The model apiKey is write-only: reads expose `apiKeySet` instead.

import { sendError, sendJson } from '../http.mjs';
import {
  getMaskedAiSettings,
  updateAiSettings,
} from '../ai/settings.mjs';

export const name = 'bindings';

const MODES = new Set(['off', 'auto', 'suggest']);
const PROVIDERS = new Set(['mock', 'openai', 'pipeline']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bad(res, code, message) {
  return sendError(res, 400, code, message);
}

function settingsAccessor(ctx) {
  const provided = ctx?.ai?.settings;
  if (provided && typeof provided.get === 'function') {
    return {
      get: () => provided.get(),
      set: (patch) => (typeof provided.set === 'function'
        ? provided.set(patch)
        : updateAiSettings(ctx.config, patch)),
    };
  }
  return {
    get: () => getMaskedAiSettings(ctx?.config),
    set: (patch) => updateAiSettings(ctx?.config, patch),
  };
}

function normalizeKbIds(value) {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined && String(item).trim() !== '')
      .map((item) => String(item).trim());
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalizeKbIds(parsed);
    } catch {
      // Fall back to a comma-separated list.
    }
    return trimmed.split(',').map((item) => item.trim()).filter(Boolean);
  }
  return [String(value)];
}

function optionalString(value) {
  if (value === null || value === undefined || value === '') return null;
  return String(value);
}

/** Validate the PUT /bindings body into a store upsert patch. */
function validateRule(body) {
  if (!isPlainObject(body)) {
    return { error: ['INVALID_INPUT', '请求体必须是 JSON 对象'] };
  }
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
  if (!channelId) return { error: ['CHANNEL_REQUIRED', 'channelId 必填'] };

  const patch = { channelId };
  if (body.id !== undefined && body.id !== null && body.id !== '') patch.id = String(body.id);
  if (body.accountId !== undefined) patch.accountId = optionalString(body.accountId);

  if (body.mode !== undefined) {
    if (!MODES.has(body.mode)) return { error: ['INVALID_MODE', 'mode 可选 off|auto|suggest'] };
    patch.mode = body.mode;
  }
  if (body.provider !== undefined) {
    if (!PROVIDERS.has(body.provider)) {
      return { error: ['INVALID_PROVIDER', 'provider 可选 mock|openai|pipeline'] };
    }
    patch.provider = body.provider;
  }
  if (body.pipelineId !== undefined) patch.pipelineId = optionalString(body.pipelineId);
  if (body.botId !== undefined) patch.botId = optionalString(body.botId);
  if (body.kbIds !== undefined) patch.kbIds = normalizeKbIds(body.kbIds);
  if (body.systemPrompt !== undefined) patch.systemPrompt = optionalString(body.systemPrompt);
  if (body.minIntervalMs !== undefined) {
    const value = Number(body.minIntervalMs);
    if (!Number.isFinite(value) || value < 0) {
      return { error: ['INVALID_INTERVAL', 'minIntervalMs 必须是 ≥0 的数字'] };
    }
    patch.minIntervalMs = Math.trunc(value);
  }
  if (body.skipIfHumanReplied !== undefined) {
    patch.skipIfHumanReplied = Boolean(body.skipIfHumanReplied);
  }
  return { patch };
}

export function register({ route, config, store, ai }) {
  const settings = settingsAccessor({ config, ai });

  route('GET', '/api/console/bindings', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    return sendJson(res, 200, {
      ok: true,
      rules: store.listBindings(),
      settings: settings.get(),
    });
  });

  route('PUT', '/api/console/bindings', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    const { patch, error } = validateRule(req.body);
    if (error) return bad(res, error[0], error[1]);
    try {
      const rule = store.upsertBinding(patch);
      return sendJson(res, 200, { ok: true, rule });
    } catch (upsertError) {
      return bad(res, upsertError?.code ?? 'BINDING_WRITE_FAILED', upsertError?.message ?? '写入绑定规则失败');
    }
  });

  route('DELETE', '/api/console/bindings/:id', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    const id = req.params?.id;
    if (!id) return bad(res, 'INVALID_INPUT', '缺少规则 id');
    const deleted = store.deleteBinding(id);
    return sendJson(res, 200, { ok: true, deleted });
  });

  route('PUT', '/api/console/bindings/settings', async (req, res) => {
    const body = req.body;
    if (!isPlainObject(body)) return bad(res, 'INVALID_INPUT', '请求体必须是 JSON 对象');
    if (body.model === undefined && body.defaults === undefined) {
      return bad(res, 'INVALID_INPUT', '至少提供 model 或 defaults');
    }
    try {
      const updated = settings.set(body);
      return sendJson(res, 200, { ok: true, settings: updated });
    } catch (settingsError) {
      return bad(res, settingsError?.code ?? 'SETTINGS_WRITE_FAILED', settingsError?.message ?? '写入 AI 设置失败');
    }
  });
}

export default register;