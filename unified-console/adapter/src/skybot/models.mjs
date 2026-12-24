// Embedding model bootstrap for the console.
//
// `ai.embedding` in runtime/console.json (an OpenAI-compatible endpoint, e.g.
// text-embedding-v4) is the only source: reuse or create that provider/model
// pair. There is no built-in local ONNX embedding model and no implicit model
// creation — an unconfigured console reports EMBEDDING_NOT_CONFIGURED.
//
// The kit validates that the provider's requester manifest declares
// `support_type: text-embedding`.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { getEmbeddingConfig } from '../ai/settings.mjs';
import { MarketplaceError, callKit } from './install.mjs';
import { applyDefaultSystemPromptIfGeneric } from './agent-prompts.mjs';

export const DEFAULT_LLM_REQUESTER = 'openai-chat-completions';
export const REMOTE_EMBEDDING_REQUESTER = 'openai-chat-completions';
export const DEFAULT_LLM_TEMPERATURE = 0.4;

export async function listProviders(skybot) {
  const result = await callKit(skybot, 'GET', '/api/v1/provider/providers', {
    timeoutMs: 15_000,
    code: 'SKYBOT_UNREACHABLE',
  });
  return Array.isArray(result.data?.providers) ? result.data.providers : [];
}

export async function listEmbeddingModels(skybot) {
  const result = await callKit(skybot, 'GET', '/api/v1/provider/models/embedding', {
    timeoutMs: 15_000,
    code: 'SKYBOT_UNREACHABLE',
  });
  return Array.isArray(result.data?.models) ? result.data.models : [];
}

export async function listLlmModels(skybot) {
  const result = await callKit(skybot, 'GET', '/api/v1/provider/models/llm', {
    timeoutMs: 15_000,
    code: 'SKYBOT_UNREACHABLE',
  });
  return Array.isArray(result.data?.models) ? result.data.models : [];
}

/**
 * Resolve the console's configured chat model without ever logging the key.
 *
 * Precedence: `CONSOLE_LLM_*` env overrides > `<runtime>/console.json`
 * (`ai.model` or `model`) > the adapter config `model` section. The key stays
 * server-side; callers only ever receive `apiKeySet`.
 */
export function readConsoleModelConfig(config = {}) {
  const runtimeDir = config?.runtimeDir ?? config?.paths?.runtimeDir ?? null;
  let fileModel = null;
  let source = null;
  if (runtimeDir) {
    const configPath = path.join(runtimeDir, 'console.json');
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      const candidate = parsed?.ai?.model ?? parsed?.model ?? null;
      if (candidate && typeof candidate === 'object') {
        fileModel = candidate;
        source = 'runtime/console.json';
      }
    } catch {
      // No readable console.json is normal on a fresh runtime.
    }
  }

  const env = process.env;
  const configModel = config?.model && typeof config.model === 'object' ? config.model : {};
  const baseUrl = env.CONSOLE_LLM_BASE_URL
    ?? fileModel?.baseUrl
    ?? fileModel?.base_url
    ?? configModel.baseUrl
    ?? '';
  const model = env.CONSOLE_LLM_MODEL
    ?? fileModel?.model
    ?? configModel.model
    ?? '';
  const apiKey = env.CONSOLE_LLM_API_KEY
    ?? fileModel?.apiKey
    ?? fileModel?.api_key
    ?? configModel.apiKey
    ?? '';
  const provider = env.CONSOLE_LLM_PROVIDER
    ?? fileModel?.provider
    ?? configModel.provider
    ?? null;
  const requester = env.CONSOLE_LLM_REQUESTER
    ?? fileModel?.requester
    ?? null;
  const providerName = env.CONSOLE_LLM_PROVIDER_NAME
    ?? fileModel?.providerName
    ?? fileModel?.provider_name
    ?? (provider && provider !== 'mock' ? provider : 'Console LLM');

  if (env.CONSOLE_LLM_BASE_URL) source = 'env';
  else if (baseUrl && !source && configModel.baseUrl) source = 'config';

  return {
    configured: Boolean(String(baseUrl).trim() && String(model).trim()),
    source,
    baseUrl: String(baseUrl).trim().replace(/\/+$/, ''),
    model: String(model).trim(),
    apiKey: typeof apiKey === 'string' ? apiKey : '',
    provider,
    requester: requester || DEFAULT_LLM_REQUESTER,
    providerName: String(providerName),
  };
}

/**
 * Create (or reuse) the OpenAI-compatible provider + chat model described by
 * the console config. Returns `{configured:false, code:'MODEL_NOT_CONFIGURED'}`
 * instead of throwing when no model is configured.
 */
export async function ensureLlmModel(options = {}) {
  const { skybot, config, log } = options;
  const modelConfig = readConsoleModelConfig(config);
  if (!modelConfig.configured) {
    return {
      configured: false,
      code: 'MODEL_NOT_CONFIGURED',
      message: '未配置对话模型：请在 runtime/console.json 的 ai.model 填写 '
        + '{baseUrl, model, apiKey}，或在系统设置中填写模型后重试',
      apiKeySet: false,
    };
  }

  const providers = await listProviders(skybot);
  let provider = providers.find(
    (item) => item?.requester === modelConfig.requester
      && String(item?.base_url ?? '').replace(/\/+$/, '') === modelConfig.baseUrl,
  ) ?? providers.find((item) => item?.name === modelConfig.providerName);

  if (!provider?.uuid) {
    const created = await callKit(skybot, 'POST', '/api/v1/provider/providers', {
      body: {
        name: modelConfig.providerName,
        requester: modelConfig.requester,
        base_url: modelConfig.baseUrl,
        api_keys: modelConfig.apiKey ? [modelConfig.apiKey] : [],
      },
      timeoutMs: 30_000,
      code: 'LLM_PROVIDER_FAILED',
    });
    const uuid = created.data?.uuid;
    if (typeof uuid !== 'string' || !uuid) {
      throw new MarketplaceError('LLM_PROVIDER_FAILED', '创建对话 provider 未返回 uuid', {
        status: 502,
        detail: { data: created.data ?? null },
      });
    }
    provider = {
      uuid,
      name: modelConfig.providerName,
      requester: modelConfig.requester,
      base_url: modelConfig.baseUrl,
    };
    log?.info?.(`llm provider created ${uuid} requester=${modelConfig.requester} base_url=${modelConfig.baseUrl}`);
  }

  const models = await listLlmModels(skybot);
  let model = models.find(
    (item) => item?.name === modelConfig.model
      && (item?.provider_uuid ?? item?.provider?.uuid) === provider.uuid,
  ) ?? models.find((item) => item?.name === modelConfig.model);

  if (!model?.uuid) {
    const created = await callKit(skybot, 'POST', '/api/v1/provider/models/llm', {
      body: {
        name: modelConfig.model,
        provider_uuid: provider.uuid,
        abilities: ['reasoning', 'vision', 'func_call'],
        extra_args: { temperature: DEFAULT_LLM_TEMPERATURE },
      },
      timeoutMs: 30_000,
      code: 'LLM_MODEL_FAILED',
    });
    const uuid = created.data?.uuid;
    if (typeof uuid !== 'string' || !uuid) {
      throw new MarketplaceError('LLM_MODEL_FAILED', '创建对话模型未返回 uuid', {
        status: 502,
        detail: { data: created.data ?? null },
      });
    }
    model = { uuid, name: modelConfig.model, provider_uuid: provider.uuid };
    log?.info?.(`llm model created ${uuid} name=${modelConfig.model}`);
  }

  return {
    configured: true,
    provider_uuid: provider.uuid,
    model_uuid: model.uuid,
    name: modelConfig.model,
    base_url: modelConfig.baseUrl,
    requester: modelConfig.requester,
    source: modelConfig.source,
    apiKeySet: Boolean(modelConfig.apiKey),
  };
}

/**
 * Bind a chat model to the pipeline's Runner config. Kit `PUT /pipelines/:uuid`
 * replaces whole config sections, so read the current config, change only
 * `config.ai.runner_config[<runner>].model.primary` (+ local `box-enabled`),
 * and PUT the full config back.
 */
export async function wirePipelineModel(options = {}) {
  const {
    skybot,
    pipelineUuid,
    modelUuid,
    boxEnabled = false,
    log,
  } = options;
  const detail = await callKit(skybot, 'GET', `/api/v1/pipelines/${encodeURIComponent(pipelineUuid)}`, {
    timeoutMs: 15_000,
    code: 'PIPELINE_MODEL_WIRING_FAILED',
  });
  const pipeline = detail.data?.pipeline;
  const config = pipeline?.config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new MarketplaceError('PIPELINE_MODEL_WIRING_FAILED', '处理器缺少可写的 config', {
      status: 502,
      detail: { pipeline_uuid: pipelineUuid },
    });
  }
  const ai = config.ai && typeof config.ai === 'object' && !Array.isArray(config.ai)
    ? { ...config.ai }
    : {};
  const runnerId = ai?.runner?.id;
  if (typeof runnerId !== 'string' || !runnerId) {
    return {
      wired: false,
      runner_id: null,
      message: '处理器尚未绑定 Runner，无法写入模型；请先安装 LocalAgent 后新建示例处理器',
    };
  }

  const runnerConfigs = ai.runner_config && typeof ai.runner_config === 'object'
    && !Array.isArray(ai.runner_config)
    ? { ...ai.runner_config }
    : {};
  const current = runnerConfigs[runnerId] && typeof runnerConfigs[runnerId] === 'object'
    ? { ...runnerConfigs[runnerId] }
    : {};
  const currentModel = current.model && typeof current.model === 'object'
    ? current.model
    : {};
  current.model = {
    ...currentModel,
    primary: modelUuid,
    fallbacks: Array.isArray(currentModel.fallbacks) ? currentModel.fallbacks : [],
    reasoning: currentModel.reasoning ?? {},
  };
  // Local mode: the sandbox backend is unavailable on this host, and the demo
  // pipeline does not need code execution.
  current['box-enabled'] = boxEnabled;
  // A freshly seeded pipeline carries the kit's generic prompt; give it the
  // console default while leaving a user-customized prompt untouched.
  current.prompt = applyDefaultSystemPromptIfGeneric(current.prompt);
  runnerConfigs[runnerId] = current;
  ai.runner_config = runnerConfigs;

  const result = await callKit(skybot, 'PUT', `/api/v1/pipelines/${encodeURIComponent(pipelineUuid)}`, {
    body: { config: { ...config, ai } },
    timeoutMs: 30_000,
    code: 'PIPELINE_MODEL_WIRING_FAILED',
  });
  log?.info?.(`pipeline ${pipelineUuid} model wired to ${modelUuid} runner=${runnerId}`);
  return {
    wired: true,
    runner_id: runnerId,
    model_primary: modelUuid,
    ignored_keys: result.data?.ignored_keys ?? [],
  };
}

/** Contract shape for `GET /api/console/skybot/embedding/models`. */
export function serializeEmbeddingModel(model) {
  return {
    uuid: model?.uuid ?? null,
    name: model?.name ?? null,
    provider_uuid: model?.provider_uuid ?? model?.provider?.uuid ?? null,
    provider_name: model?.provider?.name ?? null,
  };
}

/** Reuse or create the OpenAI-compatible embedding provider. */
export async function ensureRemoteEmbeddingProvider(options = {}) {
  const { skybot, log, baseUrl, apiKey, providerName, requester } = options;
  const providers = await listProviders(skybot);
  const wanted = String(baseUrl ?? '').replace(/\/+$/, '');
  const existing = providers.find(
    (item) => item?.requester === requester
      && String(item?.base_url ?? '').replace(/\/+$/, '') === wanted,
  ) ?? providers.find((item) => item?.name === providerName);
  if (existing?.uuid) {
    return { uuid: existing.uuid, name: existing.name ?? providerName, created: false };
  }

  const created = await callKit(skybot, 'POST', '/api/v1/provider/providers', {
    body: {
      name: providerName,
      requester,
      base_url: baseUrl,
      api_keys: apiKey ? [apiKey] : [],
    },
    timeoutMs: 30_000,
    code: 'EMBEDDING_PROVIDER_FAILED',
  });
  const uuid = created.data?.uuid;
  if (typeof uuid !== 'string' || !uuid) {
    throw new MarketplaceError('EMBEDDING_PROVIDER_FAILED', '创建嵌入 provider 未返回 uuid', {
      status: 502,
      detail: { data: created.data ?? null },
    });
  }
  log?.info?.(`embedding provider created ${uuid} (${requester} ${baseUrl})`);
  return { uuid, name: providerName, created: true };
}

/** Reuse or create the embedding model under `providerUuid`. */
async function ensureEmbeddingModelRecord(options = {}) {
  const { skybot, log, providerUuid, name } = options;
  const models = await listEmbeddingModels(skybot);
  const existing = models.find(
    (model) => model?.uuid
      && model?.name === name
      && (model?.provider_uuid ?? model?.provider?.uuid) === providerUuid,
  ) ?? models.find((model) => model?.uuid && model?.name === name);
  if (existing?.uuid) {
    return {
      provider_uuid: existing.provider_uuid ?? existing.provider?.uuid ?? providerUuid,
      model_uuid: existing.uuid,
      name: existing.name ?? name,
      created: false,
    };
  }

  const result = await callKit(skybot, 'POST', '/api/v1/provider/models/embedding', {
    body: { name, provider_uuid: providerUuid },
    timeoutMs: 30_000,
    code: 'EMBEDDING_MODEL_FAILED',
  });
  const uuid = result.data?.uuid;
  if (typeof uuid !== 'string' || !uuid) {
    throw new MarketplaceError('EMBEDDING_MODEL_FAILED', '创建嵌入模型未返回 uuid', {
      status: 502,
      detail: { data: result.data ?? null },
    });
  }
  log?.info?.(`embedding model created ${uuid} (${name})`);
  return { provider_uuid: providerUuid, model_uuid: uuid, name, created: true };
}

/**
 * Ensure the knowledge base has an embedding model.
 *
 * `ai.embedding` in runtime/console.json is the only source:
 *
 * - `provider: openai` + `baseUrl/model` → reuse or create that provider/model.
 * - anything else → `{configured:false}`, so callers report "未配置词向量模型"
 *   instead of silently creating a model.
 */
export async function ensureEmbeddingModel(options = {}) {
  const {
    skybot,
    log,
    config,
  } = options;

  const configured = getEmbeddingConfig(config);
  const remoteModel = String(configured.model ?? '').trim();
  const remoteBaseUrl = String(configured.baseUrl ?? '').trim();
  const provider = String(configured.provider ?? 'openai').trim() || 'openai';

  if (provider === 'openai' && remoteModel && remoteBaseUrl) {
    const provider = await ensureRemoteEmbeddingProvider({
      skybot,
      log,
      baseUrl: remoteBaseUrl,
      apiKey: configured.apiKey,
      requester: configured.requester || REMOTE_EMBEDDING_REQUESTER,
      providerName: configured.providerName || 'Console Embedding',
    });
    const model = await ensureEmbeddingModelRecord({
      skybot,
      log,
      providerUuid: provider.uuid,
      name: remoteModel,
    });
    return { ...model, configured: true, source: 'console.json', base_url: remoteBaseUrl };
  }

  return {
    configured: false,
    code: 'EMBEDDING_NOT_CONFIGURED',
    message: '未配置词向量模型：请在「系统设置 → 词向量模型（Embedding）」填写 Base URL 与模型名'
      + `（例如 text-embedding-v4），当前 provider=${provider}`,
  };
}
