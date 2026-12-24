// Plugin marketplace proxy.
//
// The kit's own marketplace install path (`/api/v1/plugins/install/marketplace`)
// stalls while downloading on this host, so the adapter owns the protocol:
// search/read the public Space HTTP API, download the .lbpkg with the adapter's
// Node fetch (retries + timeouts), then hand the bytes to the kit's
// `/install/local` and confirm the declared permissions.
//
// The route module only validates query/body and shapes the envelope.

import { randomBytes } from 'node:crypto';

import {
  LANG_BOT_VERSION,
  MarketplaceError,
  assertPluginIdentity,
  confirmPermissions,
  downloadPackage,
  forgetInstallSource,
  getInstalledPlugin,
  installSourceKey,
  installPackage,
  readInstallSources,
  spaceBaseUrl,
  uploadPackage,
  waitForTask,
} from './install.mjs';
import { ensureEmbeddingModel, ensureLlmModel, wirePipelineModel } from './models.mjs';

const SEARCH_CACHE_TTL_MS = 60_000;
const SEARCH_CACHE_MAX = 50;
const SPACE_TIMEOUT_MS = 15_000;
const SPACE_RETRIES = 2;
const README_TIMEOUT_MS = 8_000;

export const DEFAULT_BOOTSTRAP_PACKAGES = ['langbot-team/LangRAG', 'langbot-team/LocalAgent'];
export const DEMO_PIPELINE_NAME = 'shukeyun助手';
export const DEMO_BOT_NAME = 'shukeyun助手';
/** 同名资源已被用户占用时，示例改用这个名字（见 P2-02）。 */
export const DEMO_ALT_NAME = 'shukeyun助手（演示）';
const DEMO_SEED_MARKER = 'demo seed 创建';

const searchCache = new Map();
const enc = (value) => encodeURIComponent(String(value ?? ''));
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function i18nText(value) {
  if (typeof value === 'string') return value;
  if (!isObject(value)) return '';
  for (const key of ['zh_Hans', 'zh_Hant', 'en_US', 'ja_JP', 'es_ES', 'ru_RU', 'th_TH', 'vi_VN']) {
    if (typeof value[key] === 'string' && value[key]) return value[key];
  }
  for (const candidate of Object.values(value)) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return '';
}

function cacheGet(key) {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  searchCache.set(key, { at: Date.now(), value });
  if (searchCache.size > SEARCH_CACHE_MAX) {
    const oldest = searchCache.keys().next().value;
    if (oldest !== undefined) searchCache.delete(oldest);
  }
}

/** One Space JSON request with retries; errors use the marketplace contract. */
async function fetchSpaceJson(url, options = {}) {
  const {
    method = 'GET',
    body,
    timeoutMs = SPACE_TIMEOUT_MS,
    retries = SPACE_RETRIES,
    fetchImpl = fetch,
    code = 'MARKETPLACE_UNAVAILABLE',
    log,
  } = options;
  const attempts = Math.max(0, Number(retries) || 0) + 1;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        method,
        headers: body
          ? { accept: 'application/json', 'content-type': 'application/json' }
          : { accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text().catch(() => '');
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }

      if (response.status === 404) {
        throw new MarketplaceError(
          'MARKETPLACE_PLUGIN_NOT_FOUND',
          isObject(json) && typeof json.msg === 'string' && json.msg
            ? json.msg
            : '插件不存在于插件市场',
          { status: 404, detail: { url } },
        );
      }
      if (!response.ok) {
        lastError = new MarketplaceError(code, `插件市场返回 HTTP ${response.status}`, {
          status: 502,
          detail: { url, status: response.status, body: text.slice(0, 300) },
        });
        if (response.status < 500 && response.status !== 429) throw lastError;
      } else if (!isObject(json)) {
        lastError = new MarketplaceError(code, '插件市场返回了无法解析的响应', {
          status: 502,
          detail: { url, body: text.slice(0, 300) },
        });
      } else if (json.code !== 0) {
        lastError = new MarketplaceError(
          code,
          typeof json.msg === 'string' && json.msg ? json.msg : `插件市场错误 code=${String(json.code)}`,
          { status: 502, detail: { url, code: json.code } },
        );
      } else {
        return json;
      }
    } catch (error) {
      if (error instanceof MarketplaceError) {
        lastError = error;
        if (error.status === 404) throw error;
      } else {
        lastError = new MarketplaceError(code, `插件市场不可用：${error?.message ?? error}`, {
          status: 502,
          detail: { url, attempt },
          cause: error,
        });
      }
    }
    if (attempt < attempts) {
      log?.warn?.(`marketplace request retry ${url} attempt=${attempt}/${attempts}`);
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }

  throw lastError ?? new MarketplaceError(code, '插件市场不可用', { status: 502, detail: { url } });
}

/** Normalise one Space plugin record to the console contract shape. */
export function normalizeMarketplacePlugin(raw) {
  const plugin = isObject(raw) ? raw : {};
  const author = typeof plugin.author === 'string' ? plugin.author : '';
  const name = typeof plugin.name === 'string' ? plugin.name : '';
  const icon = typeof plugin.icon === 'string' && plugin.icon ? plugin.icon : null;
  return {
    author,
    name,
    plugin_id: typeof plugin.plugin_id === 'string' ? plugin.plugin_id : `${author}/${name}`,
    label: plugin.label ?? null,
    labelText: i18nText(plugin.label) || name,
    description: plugin.description ?? null,
    descriptionText: i18nText(plugin.description),
    latest_version: plugin.latest_version ?? null,
    compatible_version: plugin.compatible_version ?? null,
    install_count: Number.isFinite(Number(plugin.install_count)) ? Number(plugin.install_count) : 0,
    like_count: Number.isFinite(Number(plugin.like_count)) ? Number(plugin.like_count) : 0,
    tags: Array.isArray(plugin.tags) ? plugin.tags.filter((tag) => typeof tag === 'string') : [],
    components: isObject(plugin.components) ? plugin.components : {},
    certification_status: plugin.certification_status ?? null,
    source: plugin.source ?? null,
    repository: plugin.repository ?? null,
    icon,
    icon_url: icon ? `${spaceBaseUrl()}/${icon.replace(/^\/+/, '')}` : null,
  };
}

/**
 * POST /api/v1/marketplace/plugins/search, cached for 60s.
 * @returns {Promise<{plugins:object[],total:number,page:number}>}
 */
export async function searchMarketplace(options = {}) {
  const {
    query = '',
    page = 1,
    pageSize = 20,
    tags = [],
    log,
    fetchImpl = fetch,
    useCache = true,
  } = options;

  const normalizedQuery = String(query ?? '').trim();
  const normalizedPage = Number.isInteger(page) && page > 0 ? page : 1;
  const normalizedPageSize = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : 20;
  const normalizedTags = Array.isArray(tags)
    ? tags.map((tag) => String(tag).trim()).filter(Boolean)
    : [];
  const cacheKey = JSON.stringify([normalizedQuery, normalizedPage, normalizedPageSize, normalizedTags]);
  if (useCache) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  const body = {
    query: normalizedQuery,
    page: normalizedPage,
    page_size: normalizedPageSize,
    langbot_version: LANG_BOT_VERSION,
  };
  if (normalizedTags.length) body.tags_filter = normalizedTags;

  const json = await fetchSpaceJson(`${spaceBaseUrl()}/api/v1/marketplace/plugins/search`, {
    method: 'POST',
    body,
    retries: SPACE_RETRIES,
    timeoutMs: SPACE_TIMEOUT_MS,
    log,
    fetchImpl,
  });
  const data = isObject(json.data) ? json.data : {};
  const plugins = Array.isArray(data.plugins)
    ? data.plugins.filter(isObject).map(normalizeMarketplacePlugin)
    : [];
  const total = Number.isInteger(data.total) ? data.total : plugins.length;
  const result = { plugins, total, page: normalizedPage };
  if (useCache) cacheSet(cacheKey, result);
  return result;
}

/** Latest downloadable version from the detail payload, else the versions API. */
async function resolvePluginVersion(plugin, options = {}) {
  const { author, name, log, fetchImpl = fetch } = options;
  const direct = [plugin?.latest_version, plugin?.compatible_version]
    .find((version) => typeof version === 'string' && version);
  if (direct) return direct;

  const json = await fetchSpaceJson(
    `${spaceBaseUrl()}/api/v1/marketplace/plugins/${enc(author)}/${enc(name)}/versions`,
    { retries: 1, timeoutMs: SPACE_TIMEOUT_MS, log, fetchImpl },
  );
  const versions = Array.isArray(json.data?.versions) ? json.data.versions : [];
  const version = versions
    .map((entry) => (isObject(entry) ? entry.version : null))
    .find((value) => typeof value === 'string' && value);
  if (!version) {
    throw new MarketplaceError(
      'MARKETPLACE_UNAVAILABLE',
      `无法确定 ${author}/${name} 的可用版本`,
      { status: 502, detail: { author, name } },
    );
  }
  return version;
}

/** Marketplace detail + best-effort README. */
export async function getMarketplacePlugin(options = {}) {
  const {
    author,
    name,
    language = 'zh_Hans',
    includeReadme = true,
    log,
    fetchImpl = fetch,
  } = options;
  assertPluginIdentity(author, name);

  const detailUrl = new URL(
    `${spaceBaseUrl()}/api/v1/marketplace/plugins/${enc(author)}/${enc(name)}`,
  );
  detailUrl.searchParams.set('langbot_version', LANG_BOT_VERSION);
  const json = await fetchSpaceJson(detailUrl.toString(), {
    retries: 1,
    timeoutMs: SPACE_TIMEOUT_MS,
    log,
    fetchImpl,
  });
  const raw = isObject(json.data?.plugin) ? json.data.plugin : null;
  if (!raw) {
    throw new MarketplaceError('MARKETPLACE_UNAVAILABLE', '插件市场详情缺少 plugin 字段', {
      status: 502,
      detail: { author, name },
    });
  }
  const plugin = normalizeMarketplacePlugin(raw);
  if (!plugin.latest_version && !plugin.compatible_version) {
    plugin.latest_version = await resolvePluginVersion(plugin, { author, name, log, fetchImpl });
  }

  // The detail contract is `readme: string`; a failed Space fetch must degrade
  // to an empty string (the UI/tests treat length 0 as "README unavailable"),
  // never to `null`.
  let readme = '';
  if (includeReadme) {
    try {
      const readmeUrl = new URL(
        `${spaceBaseUrl()}/api/v1/marketplace/plugins/${enc(author)}/${enc(name)}/resources/README`,
      );
      readmeUrl.searchParams.set('language', language);
      const readmeJson = await fetchSpaceJson(readmeUrl.toString(), {
        retries: 0,
        timeoutMs: README_TIMEOUT_MS,
        log,
        fetchImpl,
      });
      if (typeof readmeJson.data?.readme === 'string') readme = readmeJson.data.readme;
    } catch (error) {
      log?.warn?.(`marketplace readme unavailable ${author}/${name}: ${error?.message ?? error}`);
    }
  }

  return { plugin, readme };
}

function pluginIdentity(plugin) {
  const metadata = isObject(plugin?.manifest?.manifest?.metadata) ? plugin.manifest.manifest.metadata : {};
  return {
    author: typeof plugin?.author === 'string' && plugin.author ? plugin.author : (metadata.author ?? ''),
    name: typeof plugin?.name === 'string' && plugin.name ? plugin.name : (metadata.name ?? ''),
    metadata,
  };
}

export function pluginComponents(plugin) {
  const components = Array.isArray(plugin?.components) ? plugin.components : [];
  return components
    .map((component) => {
      const manifest = component?.manifest?.manifest;
      return {
        kind: typeof manifest?.kind === 'string' ? manifest.kind : null,
        rel_path: component?.manifest?.rel_path ?? null,
      };
    })
    .filter((component) => component.kind || component.rel_path);
}

function pluginSource(plugin, recordedSource = null) {
  const installSource = typeof plugin?.install_source === 'string' ? plugin.install_source : '';
  const owner = plugin?.manifest?.owner;
  // 内核内置插件永远是 builtin，适配层的记录不能覆盖它。
  if (installSource === 'builtin' || owner === 'builtin') return 'builtin';
  // 适配层记录了真实安装入口（市场安装经 `/install/local`，kit 只会记 local）。
  if (recordedSource) return recordedSource;
  if (installSource === 'marketplace') return 'marketplace';
  if (installSource === 'github') return 'github';
  if (installSource === 'local') return 'local';
  return installSource || 'local';
}

/** Contract shape for one installed plugin / extension entry. */
function installedView(plugin, recordedSource = null) {
  const { author, name, metadata } = pluginIdentity(plugin);
  return {
    author,
    name,
    label: metadata.label ?? null,
    labelText: i18nText(metadata.label) || name,
    description: metadata.description ?? null,
    descriptionText: i18nText(metadata.description),
    version: metadata.version ?? null,
    enabled: plugin?.enabled === true,
    status: plugin?.status ?? null,
    source: pluginSource(plugin, recordedSource),
    install_source: plugin?.install_source ?? null,
    debug: plugin?.debug === true,
    components: pluginComponents(plugin),
    permission_status: plugin?.permission_status ?? null,
    type: 'plugin',
  };
}

/**
 * Merge kit `/api/v1/plugins` and `/api/v1/extensions`.
 * Plugin entries are de-duplicated by identity; extension-only entries keep
 * their own `type` and `source: 'extension'`.
 */
export async function listInstalledPlugins(options = {}) {
  const { skybot, log, runtimeDir = null } = options;
  const sources = await readInstallSources(runtimeDir);
  const recordedSourceOf = (author, name) => {
    const entry = sources[installSourceKey(author, name)];
    return typeof entry?.source === 'string' ? entry.source : null;
  };
  const pluginsResult = await skybot.call('GET', '/api/v1/plugins', { timeoutMs: 15_000 });
  if (!pluginsResult?.ok) {
    throw new MarketplaceError(
      pluginsResult?.code === 'SKYBOT_UNREACHABLE' ? 'SKYBOT_UNREACHABLE' : 'SKYBOT_ERROR',
      pluginsResult?.msg ?? '读取已安装插件失败',
      { status: pluginsResult?.status === 503 ? 503 : 502 },
    );
  }

  const plugins = Array.isArray(pluginsResult.data?.plugins) ? pluginsResult.data.plugins : [];
  const merged = [];
  const seen = new Set();
  for (const plugin of plugins) {
    if (!isObject(plugin)) continue;
    const { author, name } = pluginIdentity(plugin);
    const view = installedView(plugin, recordedSourceOf(author, name));
    if (!view.name) continue;
    const key = `${view.author}/${view.name}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(view);
  }

  const extensionsResult = await skybot.call('GET', '/api/v1/extensions', { timeoutMs: 15_000 });
  if (extensionsResult?.ok) {
    const extensions = Array.isArray(extensionsResult.data?.extensions)
      ? extensionsResult.data.extensions
      : [];
    for (const extension of extensions) {
      if (!isObject(extension)) continue;
      if (extension.type === 'plugin' && isObject(extension.plugin)) {
        const { author, name } = pluginIdentity(extension.plugin);
        const view = installedView(extension.plugin, recordedSourceOf(author, name));
        if (!view.name) continue;
        const key = `${view.author}/${view.name}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(view);
        continue;
      }
      const name = typeof extension.name === 'string'
        ? extension.name
        : (isObject(extension.plugin) ? pluginIdentity(extension.plugin).name : '');
      if (!name) continue;
      const author = typeof extension.author === 'string'
        ? extension.author
        : (isObject(extension.plugin) ? pluginIdentity(extension.plugin).author : '');
      const key = `${extension.type ?? 'extension'}:${author}/${name}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({
        author,
        name,
        label: null,
        labelText: name,
        description: null,
        descriptionText: '',
        version: null,
        enabled: extension.enabled === true,
        status: extension.status ?? null,
        source: 'extension',
        install_source: null,
        debug: false,
        components: [],
        permission_status: null,
        type: extension.type ?? 'extension',
      });
    }
  } else {
    log?.warn?.(`marketplace installed: /extensions unavailable (${extensionsResult?.msg ?? 'unknown'})`);
  }

  merged.sort((left, right) => {
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
    return String(left.name).localeCompare(String(right.name));
  });
  return merged;
}

/** Resolve the version to install for one plugin (marketplace detail first). */
export async function resolveInstallVersion(options = {}) {
  const { author, name, version, log, fetchImpl = fetch } = options;
  if (typeof version === 'string' && version) return version;
  const detail = await getMarketplacePlugin({
    author,
    name,
    includeReadme: false,
    log,
    fetchImpl,
  });
  return resolvePluginVersion(detail.plugin, { author, name, log, fetchImpl });
}

/**
 * POST /uninstall: kit DELETE then wait for the removal task.
 */
export async function uninstallMarketplace(options = {}) {
  const {
    skybot,
    author,
    name,
    deleteData = false,
    log,
    timeoutMs = 120_000,
    runtimeDir = null,
  } = options;
  assertPluginIdentity(author, name);
  const result = await skybot.call('DELETE', `/api/v1/plugins/${enc(author)}/${enc(name)}`, {
    query: { delete_data: deleteData ? 'true' : 'false' },
    timeoutMs: 30_000,
  });
  if (!result?.ok) {
    throw new MarketplaceError(
      'UNINSTALL_FAILED',
      result?.msg ?? '卸载插件失败',
      { status: Number.isInteger(result?.status) && result.status >= 400 ? result.status : 502 },
    );
  }
  const taskId = result.data?.task_id ?? null;
  if (taskId !== null && taskId !== undefined) {
    try {
      await waitForTask(skybot, taskId, { timeoutMs, log });
    } catch (error) {
      throw new MarketplaceError('UNINSTALL_FAILED', `卸载任务失败：${error?.message ?? error}`, {
        status: error?.status ?? 502,
        detail: error?.detail ?? null,
        cause: error,
      });
    }
  }
  log?.info?.(`marketplace uninstalled ${author}/${name} delete_data=${deleteData}`);
  await forgetInstallSource(runtimeDir, author, name, log);
  return { author, name, deleted: true, taskId: taskId ?? null };
}

// ---------------------------------------------------------------------------
// Demo seed (example pipeline + bot)
// ---------------------------------------------------------------------------

async function listPipelines(skybot) {
  const result = await callKitPublic(skybot, 'GET', '/api/v1/pipelines', { timeoutMs: 15_000 });
  return Array.isArray(result.data?.pipelines) ? result.data.pipelines : [];
}

async function listBots(skybot) {
  const result = await callKitPublic(skybot, 'GET', '/api/v1/platform/bots', { timeoutMs: 15_000 });
  return Array.isArray(result.data?.bots) ? result.data.bots : [];
}

// Small local wrapper so demo helpers do not import the whole install module
// surface into their call sites.
async function callKitPublic(skybot, method, apiPath, options = {}) {
  const result = await skybot.call(method, apiPath, options);
  if (result?.ok) return result;
  throw new MarketplaceError(
    result?.code === 'SKYBOT_UNREACHABLE' ? 'SKYBOT_UNREACHABLE' : 'DEMO_SEED_FAILED',
    result?.msg ?? 'SkyBot 请求失败',
    { status: result?.status === 503 ? 503 : 502, detail: { upstream_code: result?.code ?? null } },
  );
}

/** demo seed 写入的稳定标记：description 文案（兼容旧数据）或 metadata.demo。 */
function isDemoSeedItem(item) {
  const description = typeof item?.description === 'string' ? item.description : '';
  if (description.includes(DEMO_SEED_MARKER)) return true;
  return isObject(item?.metadata) && item.metadata.demo === true;
}

/**
 * 找到 demo seed 创建的资源；同名但非 seed 的资源记为 conflict。
 * 有 conflict 时绝不改写用户资源，示例改用 DEMO_ALT_NAME。
 */
function findDemoSeedItem(items, name, { filter = () => true } = {}) {
  const sameName = (Array.isArray(items) ? items : []).filter(
    (item) => item?.name === name && filter(item),
  );
  const seeded = sameName.find(isDemoSeedItem) ?? null;
  if (seeded) return { item: seeded, conflict: null };
  const alt = (Array.isArray(items) ? items : []).find(
    (item) => item?.name === DEMO_ALT_NAME && isDemoSeedItem(item) && filter(item),
  ) ?? null;
  return { item: alt, conflict: sameName[0] ?? null };
}

/**
 * Idempotent demo seed: one pipeline named `DEMO_PIPELINE_NAME` and one
 * web_page_bot. Returns the existing pair when already present. A user-owned
 * resource that happens to share the name is never rewritten: the seed
 * switches to DEMO_ALT_NAME instead (P2-02).
 *
 * The single-tenant console keeps only the kit's built-in pipeline, so when no
 * name match exists the seed adopts the `is_default` pipeline instead of
 * creating a second one.
 */
export async function seedDemo(options = {}) {
  const { skybot, config, log } = options;
  const warnings = [];

  const pipelines = await listPipelines(skybot);
  const pipelineMatch = findDemoSeedItem(pipelines, DEMO_PIPELINE_NAME);
  const builtinPipeline = (Array.isArray(pipelines) ? pipelines : [])
    .find((item) => item?.is_default === true) ?? null;
  let pipeline = pipelineMatch.item ?? builtinPipeline;
  const pipelineName = pipeline
    ? (pipeline.name ?? DEMO_PIPELINE_NAME)
    : (pipelineMatch.conflict ? DEMO_ALT_NAME : DEMO_PIPELINE_NAME);
  if (pipelineMatch.conflict) {
    warnings.push(
      `已存在同名处理器「${DEMO_PIPELINE_NAME}」但不是 demo seed 创建的，已跳过改写；`
      + `示例处理器使用「${pipelineName}」`,
    );
  }
  if (pipeline?.uuid) {
    log?.info?.(`demo seed: pipeline exists ${pipeline.uuid}`);
  } else {
    const created = await callKitPublic(skybot, 'POST', '/api/v1/pipelines', {
      body: {
        name: pipelineName,
        description: '统一控制台示例处理器（demo seed 创建）',
      },
      timeoutMs: 60_000,
    });
    const uuid = created.data?.uuid;
    if (typeof uuid !== 'string' || !uuid) {
      throw new MarketplaceError('DEMO_SEED_FAILED', '创建示例处理器未返回 uuid', {
        status: 502,
        detail: { data: created.data ?? null },
      });
    }
    pipeline = { uuid, name: pipelineName };
    log?.info?.(`demo seed: pipeline created ${uuid}`);
  }

  // Runner diagnostics: a pipeline without a runner id cannot answer a message.
  let runnerId = null;
  try {
    const detail = await callKitPublic(skybot, 'GET', `/api/v1/pipelines/${enc(pipeline.uuid)}`, {
      timeoutMs: 15_000,
    });
    runnerId = detail.data?.pipeline?.config?.ai?.runner?.id ?? null;
  } catch (error) {
    warnings.push(`读取示例处理器配置失败：${error?.message ?? error}`);
  }
  if (!runnerId) {
    warnings.push('示例处理器没有绑定 Runner（请安装 LocalAgent 后重建示例处理器或新建处理器）');
  }

  // Chat model wiring: the Runner needs `model.primary`; without a configured
  // model the kit fails with a bare "Agent runner execution failed", so seed
  // always reports a readable reason first.
  let model = null;
  let runner = { id: runnerId ?? null, model_primary: null, wired: false };
  try {
    model = await ensureLlmModel({ skybot, config, log });
  } catch (error) {
    model = {
      configured: false,
      code: error?.code ?? 'MODEL_BOOTSTRAP_FAILED',
      message: `对话模型初始化失败：${error?.message ?? error}`,
    };
    warnings.push(model.message);
  }
  if (model?.configured && runnerId) {
    try {
      const wired = await wirePipelineModel({
        skybot,
        pipelineUuid: pipeline.uuid,
        modelUuid: model.model_uuid,
        boxEnabled: false,
        log,
      });
      runner = {
        id: runnerId,
        model_primary: wired.model_primary ?? null,
        wired: wired.wired === true,
      };
      if (wired.wired !== true) warnings.push(wired.message ?? '示例处理器绑定模型失败');
    } catch (error) {
      warnings.push(`示例处理器绑定模型失败：${error?.message ?? error}`);
      runner = { id: runnerId, model_primary: null, wired: false };
    }
  } else if (!model?.configured) {
    warnings.push('未配置对话模型：示例处理器可创建，但 pipeline run 会提示未配置模型');
  }

  const bots = await listBots(skybot);
  const botMatch = findDemoSeedItem(bots, DEMO_BOT_NAME, {
    filter: (item) => item?.adapter === 'web_page_bot',
  });
  let bot = botMatch.item;
  const botName = bot
    ? (bot.name ?? DEMO_BOT_NAME)
    : (botMatch.conflict ? DEMO_ALT_NAME : DEMO_BOT_NAME);
  if (botMatch.conflict) {
    warnings.push(
      `已存在同名机器人「${DEMO_BOT_NAME}」但不是 demo seed 创建的，已跳过；示例机器人使用「${botName}」`,
    );
  }
  if (bot?.uuid) {
    if (bot.enable !== true) {
      await callKitPublic(skybot, 'PUT', `/api/v1/platform/bots/${enc(bot.uuid)}`, {
        body: { enable: true },
        timeoutMs: 60_000,
      });
      bot = { ...bot, enable: true };
    }
    log?.info?.(`demo seed: bot exists ${bot.uuid} enable=${bot.enable}`);
  } else {
    const adapterConfig = {
      title: botName,
      bubble_icon: 'logo',
      language: 'zh_Hans',
      token: randomBytes(24).toString('hex'),
    };
    let created = null;
    let firstError = null;
    try {
      created = await callKitPublic(skybot, 'POST', '/api/v1/platform/bots', {
        body: {
          name: botName,
          description: '统一控制台示例机器人（demo seed 创建）',
          adapter: 'web_page_bot',
          adapter_config: adapterConfig,
          enable: true,
        },
        timeoutMs: 60_000,
      });
    } catch (error) {
      firstError = error;
      // Older/newer web_page_bot schemas may reject the token field; retry
      // without it rather than failing the whole seed.
      const { token, ...withoutToken } = adapterConfig;
      try {
        created = await callKitPublic(skybot, 'POST', '/api/v1/platform/bots', {
          body: {
            name: botName,
            description: '统一控制台示例机器人（demo seed 创建）',
            adapter: 'web_page_bot',
            adapter_config: withoutToken,
            enable: true,
          },
          timeoutMs: 60_000,
        });
        warnings.push('web_page_bot 拒绝了 token 字段，示例机器人未写入 token');
      } catch {
        throw firstError;
      }
    }
    const uuid = created?.data?.uuid;
    if (typeof uuid !== 'string' || !uuid) {
      throw new MarketplaceError('DEMO_SEED_FAILED', '创建示例机器人未返回 uuid', {
        status: 502,
        detail: { data: created?.data ?? null },
      });
    }
    bot = { uuid, name: botName, enable: true };
    log?.info?.(`demo seed: bot created ${uuid}`);
  }

  const botEnabled = bot.enable === true || bot.enabled === true;
  if (!botEnabled) warnings.push('示例机器人未启用');

  return {
    pipeline: { uuid: pipeline.uuid, name: pipeline.name ?? DEMO_PIPELINE_NAME },
    bot: { uuid: bot.uuid, name: bot.name ?? DEMO_BOT_NAME, enabled: botEnabled },
    model,
    runner,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

function splitPackageId(value) {
  const text = String(value ?? '').trim();
  const index = text.indexOf('/');
  if (index <= 0 || index === text.length - 1) {
    throw new MarketplaceError('INVALID_BODY', `插件包标识不合法：${text}`, { status: 400 });
  }
  return { author: text.slice(0, index), name: text.slice(index + 1) };
}

/**
 * Install the preset packages, create the embedding model and seed the demo
 * resources. Individual step failures are reported in `steps`, not thrown.
 */
export async function bootstrapMarketplace(options = {}) {
  const {
    skybot,
    config,
    runtimeDir,
    log,
    packages = DEFAULT_BOOTSTRAP_PACKAGES,
    withEmbedding = true,
    withDemo = true,
  } = options;

  const health = typeof skybot.health === 'function' ? await skybot.health() : null;
  if (health && !health.reachable) {
    throw new MarketplaceError(
      'SKYBOT_UNREACHABLE',
      health.error ?? 'SkyBot 不可达',
      { status: 503 },
    );
  }

  const steps = [];
  const installed = [];
  const warnings = [];
  let embedding = null;
  let demo = null;

  // 已安装并启用的包直接跳过：resolveInstallVersion 会走市场网络，installPackage
  // 还要下载与确认权限，重复执行一次要好几秒，用户看到「安装中」会以为又装了一遍。
  let currentPlugins = null;
  try {
    currentPlugins = await listInstalledPlugins({ skybot, runtimeDir });
  } catch (error) {
    log?.warn?.(`bootstrap: 读取已安装插件失败，无法跳过：${error?.message ?? error}`);
  }

  const packageIds = Array.isArray(packages) && packages.length ? packages : DEFAULT_BOOTSTRAP_PACKAGES;
  for (const packageId of packageIds) {
    const stepName = `install:${packageId}`;
    try {
      const { author, name } = splitPackageId(packageId);
      const existing = (Array.isArray(currentPlugins) ? currentPlugins : []).find(
        (item) => String(item?.author) === author && String(item?.name) === name,
      );
      if (existing && existing.enabled !== false) {
        steps.push({
          step: stepName,
          ok: true,
          skipped: true,
          message: `${author}/${name} 已安装并启用，跳过`,
        });
        installed.push({
          author,
          name,
          version: existing.version ?? null,
          enabled: true,
          skipped: true,
        });
        continue;
      }

      const version = await resolveInstallVersion({ author, name, log });
      const result = await installPackage({
        skybot,
        author,
        name,
        version,
        runtimeDir,
        log,
        autoConfirmPermissions: true,
      });
      const ok = result.enabled === true;
      steps.push({
        step: stepName,
        ok,
        message: ok
          ? `${author}/${name}@${result.version} 已安装并启用`
          : `${author}/${name}@${result.version} 安装完成但未启用`,
      });
      if (ok) installed.push({ author, name, version: result.version, enabled: true });
      else warnings.push(`${packageId} 安装完成但未启用`);
      for (const warning of result.warnings ?? []) {
        if (warning !== 'already_installed') warnings.push(`${packageId}: ${warning}`);
      }
    } catch (error) {
      steps.push({ step: stepName, ok: false, message: error?.message ?? String(error) });
      warnings.push(`${packageId}: ${error?.message ?? error}`);
    }
  }

  if (withEmbedding) {
    try {
      const ensured = await ensureEmbeddingModel({ skybot, log, config });
      if (ensured.configured === false) {
// 没配置就不建模型：嵌入模型只能来自 console.json 的 ai.embedding 配置。
        steps.push({
          step: 'embedding',
          ok: false,
          message: ensured.message ?? '未配置词向量模型',
        });
        warnings.push(`嵌入模型：${ensured.message ?? ensured.code}`);
      } else {
        embedding = ensured;
        steps.push({
          step: `embedding:${embedding.name}`,
          ok: true,
          message: `嵌入模型 ${embedding.model_uuid} 就绪（provider ${embedding.provider_uuid}）`,
        });
      }
    } catch (error) {
      steps.push({
        step: 'embedding',
        ok: false,
        message: error?.message ?? String(error),
      });
      warnings.push(`嵌入模型：${error?.message ?? error}`);
    }
  }

  if (withDemo) {
    try {
      demo = await seedDemo({ skybot, config, log });
      steps.push({
        step: 'demo:seed',
        ok: true,
        message: `示例处理器 ${demo.pipeline.uuid}、示例机器人 ${demo.bot.uuid}`,
      });
      warnings.push(...(demo.warnings ?? []));
    } catch (error) {
      steps.push({ step: 'demo:seed', ok: false, message: error?.message ?? String(error) });
      warnings.push(`示例资源：${error?.message ?? error}`);
    }
  }

  return { steps, installed, embedding, demo, warnings };
}

// Re-export low-level helpers so the route module has one import source.
export {
  MarketplaceError,
  confirmPermissions,
  downloadPackage,
  getInstalledPlugin,
  installPackage,
  uploadPackage,
};
