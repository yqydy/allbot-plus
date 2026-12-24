// AI settings: read/write the `ai` section of runtime/console.json.
//
// `console.json` is the only place model credentials live. Read APIs must never
// echo `apiKey`; they expose `apiKeySet` instead (see unified-console-api-contract
// §1.3). Providers read the raw model config straight from the file so a
// settings update takes effect without restarting the adapter.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MODEL_PROVIDERS = ['mock', 'openai', 'pipeline'];
export const EMBEDDING_PROVIDERS = ['openai'];
export const RULE_MODES = ['off', 'auto', 'suggest'];

export const DEFAULT_MODEL = {
  provider: 'mock',
  baseUrl: '',
  model: '',
  apiKey: '',
};

// Knowledge-base vectors. `openai` calls `{baseUrl}/embeddings`; an empty
// apiKey inherits `ai.model.apiKey` when both point at the same Base URL, so the
// gateway key is stored once.
export const DEFAULT_EMBEDDING = {
  provider: 'openai',
  providerName: '',
  requester: '',
  baseUrl: '',
  model: '',
  apiKey: '',
};
export const DEFAULT_AI_DEFAULTS = {
  mode: 'off',
  provider: 'mock',
  minIntervalMs: 1500,
  skipIfHumanReplied: true,
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Absolute path of runtime/console.json. */
export function consoleConfigPath(config) {
  if (config?.configPath) return config.configPath;
  const runtimeDir = config?.runtimeDir
    ?? config?.paths?.runtimeDir
    ?? path.join(config?.rootDir ?? process.cwd(), 'runtime');
  return path.join(runtimeDir, 'console.json');
}

/** Read console.json, returning `{}` when it is missing/invalid. */
export function readConsoleFile(config) {
  const filePath = consoleConfigPath(config);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Raw (unmasked) AI settings from console.json.
 * `config.model` is accepted as a fallback so an older config keeps working.
 */
export function getRawAiSettings(config) {
  const file = readConsoleFile(config);
  const ai = isPlainObject(file.ai) ? file.ai : {};
  const fileModel = isPlainObject(ai.model) ? ai.model : {};
  const configModel = isPlainObject(config?.model) ? config.model : {};
  const model = { ...DEFAULT_MODEL, ...configModel, ...fileModel };
  const fileEmbedding = isPlainObject(ai.embedding) ? ai.embedding : {};
  const embedding = { ...DEFAULT_EMBEDDING, ...fileEmbedding };
  const defaults = {
    ...DEFAULT_AI_DEFAULTS,
    ...(isPlainObject(ai.defaults) ? ai.defaults : {}),
  };
  return { model, embedding, defaults };
}

/** Settings shape returned by `GET/PUT /api/console/bindings`: no apiKey. */
export function getMaskedAiSettings(config) {
  const { model, embedding, defaults } = getRawAiSettings(config);
  return {
    model: {
      provider: model.provider ?? 'mock',
      baseUrl: model.baseUrl ?? '',
      model: model.model ?? '',
      apiKeySet: Boolean(model.apiKey),
    },
    embedding: {
      provider: embedding.provider ?? 'openai',
      providerName: embedding.providerName ?? '',
      requester: embedding.requester ?? '',
      baseUrl: embedding.baseUrl ?? '',
      model: embedding.model ?? '',
      apiKeySet: Boolean(effectiveEmbeddingKey(model, embedding)),
    },
    defaults,
  };
}

/** The model config used by the openai provider (includes apiKey). */
export function getProviderModel(config) {
  return getRawAiSettings(config).model;
}

/** Embedding apiKey: its own, else the chat model's when on the same gateway. */
export function effectiveEmbeddingKey(model, embedding) {
  const own = typeof embedding?.apiKey === 'string' ? embedding.apiKey.trim() : '';
  if (own) return own;
  const chatKey = typeof model?.apiKey === 'string' ? model.apiKey.trim() : '';
  const sameGateway = Boolean(embedding?.baseUrl)
    && String(embedding.baseUrl).replace(/\/+$/, '') === String(model?.baseUrl ?? '').replace(/\/+$/, '');
  return sameGateway ? chatKey : '';
}

/** Embedding config resolved for the knowledge base (includes the apiKey). */
export function getEmbeddingConfig(config) {
  const { model, embedding } = getRawAiSettings(config);
  return {
    ...embedding,
    apiKey: effectiveEmbeddingKey(model, embedding),
  };
}

function normalizeDefaults(patch = {}) {
  const defaults = {};
  if (patch.mode !== undefined) {
    if (!RULE_MODES.includes(patch.mode)) {
      throw Object.assign(new Error(`非法模式：${patch.mode}（可选 off|auto|suggest）`), {
        code: 'INVALID_MODE',
      });
    }
    defaults.mode = patch.mode;
  }
  if (patch.provider !== undefined) {
    if (!MODEL_PROVIDERS.includes(patch.provider)) {
      throw Object.assign(new Error(`非法 provider：${patch.provider}`), { code: 'INVALID_PROVIDER' });
    }
    defaults.provider = patch.provider;
  }
  if (patch.minIntervalMs !== undefined) {
    const value = Number(patch.minIntervalMs);
    if (!Number.isFinite(value) || value < 0) {
      throw Object.assign(new Error('minIntervalMs 必须是 ≥0 的数字'), { code: 'INVALID_INTERVAL' });
    }
    defaults.minIntervalMs = Math.trunc(value);
  }
  if (patch.skipIfHumanReplied !== undefined) {
    defaults.skipIfHumanReplied = Boolean(patch.skipIfHumanReplied);
  }
  return defaults;
}

function normalizeModel(patch = {}) {
  const model = {};
  if (patch.provider !== undefined) {
    if (!MODEL_PROVIDERS.includes(patch.provider)) {
      throw Object.assign(new Error(`非法 provider：${patch.provider}`), { code: 'INVALID_PROVIDER' });
    }
    model.provider = patch.provider;
  }
  for (const key of ['baseUrl', 'model']) {
    if (patch[key] !== undefined) model[key] = String(patch[key] ?? '');
  }
  // apiKey is write-only: an empty string clears it, undefined keeps the old one.
  if (patch.apiKey !== undefined) {
    if (patch.apiKey === null || patch.apiKey === '') model.apiKey = '';
    else model.apiKey = String(patch.apiKey);
  }
  return model;
}

function normalizeEmbedding(patch = {}) {
  const embedding = {};
  if (patch.provider !== undefined) {
    if (!EMBEDDING_PROVIDERS.includes(patch.provider)) {
      throw Object.assign(new Error(`非法 embedding provider：${patch.provider}（可选 openai）`), {
        code: 'INVALID_PROVIDER',
      });
    }
    embedding.provider = patch.provider;
  }
  for (const key of ['baseUrl', 'model', 'providerName', 'requester']) {
    if (patch[key] !== undefined) embedding[key] = String(patch[key] ?? '');
  }
  if (patch.apiKey !== undefined) {
    if (patch.apiKey === null || patch.apiKey === '') embedding.apiKey = '';
    else embedding.apiKey = String(patch.apiKey);
  }
  return embedding;
}

/**
 * Merge `{model, defaults}` into runtime/console.json.
 * Returns the masked settings (never the apiKey).
 */
export function updateAiSettings(config, patch = {}) {
  if (!isPlainObject(patch)) {
    throw Object.assign(new Error('设置必须是 JSON 对象'), { code: 'INVALID_INPUT' });
  }
  const modelPatch = normalizeModel(isPlainObject(patch.model) ? patch.model : {});
  const embeddingPatch = normalizeEmbedding(isPlainObject(patch.embedding) ? patch.embedding : {});
  const defaultsPatch = normalizeDefaults(isPlainObject(patch.defaults) ? patch.defaults : {});

  const filePath = consoleConfigPath(config);
  const file = readConsoleFile(config);
  const ai = isPlainObject(file.ai) ? { ...file.ai } : {};
  if (Object.keys(modelPatch).length > 0) {
    ai.model = { ...(isPlainObject(ai.model) ? ai.model : {}), ...modelPatch };
  }
  if (Object.keys(embeddingPatch).length > 0) {
    ai.embedding = { ...(isPlainObject(ai.embedding) ? ai.embedding : {}), ...embeddingPatch };
  }
  if (Object.keys(defaultsPatch).length > 0) {
    ai.defaults = { ...(isPlainObject(ai.defaults) ? ai.defaults : {}), ...defaultsPatch };
  }
  const next = { ...file, ai };

  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(next, null, 2)}\n`;
  writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tempPath, filePath);
  } catch {
    // Windows may refuse to rename over a file another handle keeps open.
    writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
  }
  return getMaskedAiSettings(config);
}

/** Effective defaults for a rule, merging settings defaults. */
export function effectiveDefaults(config) {
  return getRawAiSettings(config).defaults;
}
