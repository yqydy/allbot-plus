// 渠道插件加载器：从已安装插件目录读取 `channel-plugin.json` 并动态加载 provider。
//
// 约定：
//   - 插件目录默认 <CONSOLE_RUNTIME_DIR>/channel-plugins（或 ALLBOT_CHANNEL_PLUGINS_DIR；
//     未设置时按 --db 所在目录/channel-plugins 推断）；
//   - 一个插件 = 一个渠道：清单 id 即渠道 id；configPath 指向 allbot.config.json 的配置切片；
//   - 插件包自带 provider 代码闭包（packages/ 下的相对依赖随包复制），加载时动态 import；
//     单个插件失败不影响其它插件和 AllBot 启动；
//   - 目录不存在时由上层决定回退旧静态装配（兼容测试/未初始化的旧工作区）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { defineProvider } from '../../core/index.js';

const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 解析已安装渠道插件目录（与适配层保持同一规则）。 */
export function resolveChannelPluginsDir({ env = process.env, dbPath = null, cwd = process.cwd() } = {}) {
  const explicit = String(env.ALLBOT_CHANNEL_PLUGINS_DIR ?? '').trim();
  if (explicit) return path.resolve(explicit);
  const runtimeDir = String(env.CONSOLE_RUNTIME_DIR ?? '').trim();
  if (runtimeDir) return path.join(path.resolve(runtimeDir), 'channel-plugins');
  if (dbPath) return path.join(path.dirname(path.resolve(dbPath)), 'channel-plugins');
  return path.join(path.resolve(cwd), 'channel-plugins');
}

function assertInside(baseDir, target, label) {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(target);
  const relative = path.relative(base, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} 越出插件目录：${target}`);
  }
  return resolved;
}

function validateManifest(manifest, dir) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('channel-plugin.json 不是对象');
  }
  if (Number(manifest.manifestVersion) !== 1) throw new Error('channel-plugin.json manifestVersion 非 1');
  if (String(manifest.type ?? 'channel') !== 'channel') throw new Error('channel-plugin.json type 非 channel');
  if (!PLUGIN_ID.test(String(manifest.id ?? ''))) throw new Error('channel-plugin.json id 非法');
  if (!PLUGIN_ID.test(String(manifest.version ?? ''))) throw new Error('channel-plugin.json version 缺失/非法');
  const entryRel = String(manifest.entry ?? 'index.js');
  const entry = assertInside(dir, path.join(dir, entryRel), 'entry');
  if (!existsSync(entry) || !statSync(entry).isFile()) throw new Error(`插件入口不存在：${entryRel}`);
  const configPath = manifest.configPath;
  if (!Array.isArray(configPath) || configPath.length === 0 || configPath.some((key) => typeof key !== 'string' || key === '')) {
    throw new Error('channel-plugin.json configPath 必须是非空字符串数组');
  }
  if (manifest.providerIds !== undefined
    && (!Array.isArray(manifest.providerIds) || manifest.providerIds.some((id) => typeof id !== 'string' || id === ''))) {
    throw new Error('channel-plugin.json providerIds 非法');
  }
  if (manifest.providerIdPrefixes !== undefined
    && (!Array.isArray(manifest.providerIdPrefixes)
      || manifest.providerIdPrefixes.length === 0
      || manifest.providerIdPrefixes.some((prefix) => typeof prefix !== 'string' || prefix === ''))) {
    throw new Error('channel-plugin.json providerIdPrefixes 非法');
  }
  return { ...manifest, entry: entryRel };
}

function walkPackages(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkPackages(full));
    else if (entry.isFile() && entry.name === 'channel-plugin.json') out.push(full);
  }
  return out;
}

/**
 * 读取已安装插件清单。返回 { exists, plugins: [{ id, dir, manifest, error? }] }。
 * 兼容“直接放插件子目录”的布局（<pluginsDir>/<id>/channel-plugin.json）。
 */
export function readInstalledChannelPlugins(pluginsDir) {
  if (!pluginsDir || !existsSync(pluginsDir)) return { exists: false, plugins: [], pluginsDir: pluginsDir ?? null };
  const plugins = [];
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const dir = path.join(pluginsDir, entry.name);
    const manifestPath = path.join(dir, 'channel-plugin.json');
    if (!existsSync(manifestPath)) continue;
    let raw = null;
    try {
      raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const manifest = validateManifest(raw, dir);
      plugins.push({ id: manifest.id, dir, manifest });
    } catch (error) {
      plugins.push({
        id: typeof raw?.id === 'string' ? raw.id : null,
        dir,
        manifest: null,
        error: error?.message ?? String(error),
      });
    }
  }
  plugins.sort((a, b) => String(a.id ?? a.dir).localeCompare(String(b.id ?? b.dir)));
  return { exists: true, plugins, pluginsDir };
}

export function resolveConfigSlice(config, configPath) {
  let current = config ?? {};
  for (const key of configPath ?? []) {
    if (current === null || current === undefined || typeof current !== 'object') return {};
    current = current[key];
  }
  return current ?? {};
}

/**
 * 加载已安装的渠道插件并返回 provider 列表。
 * @param {object} config AllBot 配置
 * @param {{ pluginsDir?: string, context?: object, logger?: object }} options
 * @returns {Promise<{ providers: object[], plugins: object[], exists: boolean, pluginsDir: string|null }>}
 */
export async function loadInstalledChannelProviders(config = {}, { pluginsDir = null, context = {}, logger = null } = {}) {
  const scan = readInstalledChannelPlugins(pluginsDir);
  const providers = [];
  const plugins = [];
  const seenProviderIds = new Map();

  for (const item of scan.plugins) {
    if (item.error || !item.manifest) {
      const message = item.error ?? '插件清单无效';
      logger?.error?.(`渠道插件加载失败 ${item.dir}：${message}`);
      plugins.push({ id: item.id, dir: item.dir, loaded: false, error: message, providers: [] });
      continue;
    }
    const { manifest, dir } = item;
    try {
      const entryPath = path.join(dir, manifest.entry);
      const entryUrl = `${pathToFileURL(entryPath).href}?loadedAt=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const module = await import(entryUrl);
      const exportName = String(manifest.export ?? 'createChannelProviders');
      const factory = module?.[exportName] ?? (exportName === 'default' ? module?.default : undefined);
      if (typeof factory !== 'function') throw new Error(`插件入口缺少导出函数 ${exportName}`);
      const slice = resolveConfigSlice(config, manifest.configPath);
      const produced = await factory(slice, context);
      if (!Array.isArray(produced)) throw new Error('插件入口必须返回 provider 数组');
      const allowedIds = new Set(Array.isArray(manifest.providerIds) && manifest.providerIds.length > 0
        ? manifest.providerIds
        : [manifest.id]);
      const allowedPrefixes = Array.isArray(manifest.providerIdPrefixes) ? manifest.providerIdPrefixes : [];
      const normalized = [];
      for (const candidate of produced) {
        if (!candidate || typeof candidate !== 'object') continue;
        const idAllowed = allowedIds.has(candidate.id)
          || allowedPrefixes.some((prefix) => String(candidate.id).startsWith(prefix));
        if (!idAllowed) {
          throw new Error(`插件返回了未声明的 provider：${candidate.id}（允许：${[...allowedIds].join(',')}）`);
        }
        if (seenProviderIds.has(candidate.id)) {
          throw new Error(`provider id 冲突：${candidate.id} 已由插件 ${seenProviderIds.get(candidate.id)} 提供`);
        }
        // 用宿主 core 重新校验/归一化一次，避免插件自带旧版契约造成脏对象进入 hub。
        const validated = defineProvider(candidate);
        normalized.push(validated);
      }
      for (const provider of normalized) seenProviderIds.set(provider.id, manifest.id);
      providers.push(...normalized);
      plugins.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        apiVersion: manifest.apiVersion,
        dir,
        loaded: true,
        providers: normalized.map((provider) => provider.id),
      });
    } catch (error) {
      const message = error?.message ?? String(error);
      logger?.error?.(`渠道插件 ${manifest.id} 加载失败：${message}`);
      plugins.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        dir,
        loaded: false,
        error: message,
        providers: [],
      });
    }
  }

  return { providers, plugins, exists: scan.exists, pluginsDir: scan.pluginsDir };
}

export default loadInstalledChannelProviders;
