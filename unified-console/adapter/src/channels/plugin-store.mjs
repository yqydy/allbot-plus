// 渠道插件仓库：扫描本地可安装插件包（channel-plugins/packages/<id>/），
// 负责安装/卸载到运行时插件目录（runtime/channel-plugins/<id>/）。
//
// - 安装 = 整目录复制（目录内自带 provider 代码闭包、脚本、node_modules、vendor/exe 等依赖）；
// - 卸载 = 先把已安装目录改名为 .uninstalling-*（退出“已安装”状态），由调用方通知 AllBot 停止/反注册，
//   成功后再整目录删除（依赖/脚本/exe 一并删除）；失败可回滚改名；
// - 同一磁盘卷上优先硬链接（大依赖零额外占用），跨卷回退普通复制；插件目录内文件对运行时可写但共享 inode，
//   替换插件时先写 staging 再原子换目录，避免半成品。
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function resolveInstalledPluginsDir({ runtimeDir, env = process.env } = {}) {
  const explicit = String(env.ALLBOT_CHANNEL_PLUGINS_DIR ?? '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(path.resolve(runtimeDir ?? process.cwd()), 'channel-plugins');
}

export function resolveChannelPluginStoreDir({ rootDir, env = process.env } = {}) {
  const explicit = String(env.CONSOLE_CHANNEL_PLUGIN_STORE_DIR ?? '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(path.resolve(rootDir ?? process.cwd()), 'channel-plugins', 'packages');
}

function readManifest(dir) {
  const manifestPath = path.join(dir, 'channel-plugin.json');
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('channel-plugin.json 不是对象');
  }
  if (Number(manifest.manifestVersion) !== 1) throw new Error('channel-plugin.json manifestVersion 非 1');
  if (String(manifest.type ?? 'channel') !== 'channel') throw new Error('channel-plugin.json type 非 channel');
  if (!PLUGIN_ID.test(String(manifest.id ?? ''))) throw new Error('channel-plugin.json id 非法');
  if (!manifest.version || typeof manifest.version !== 'string') throw new Error('channel-plugin.json version 缺失');
  const entryRel = String(manifest.entry ?? 'index.js');
  const entry = path.resolve(dir, entryRel);
  const rel = path.relative(path.resolve(dir), entry);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('entry 越出插件目录');
  if (!existsSync(entry) || !statSync(entry).isFile()) throw new Error(`插件入口不存在：${entryRel}`);
  if (!Array.isArray(manifest.configPath) || manifest.configPath.length === 0) {
    throw new Error('channel-plugin.json configPath 必须是非空数组');
  }
  return manifest;
}

function scanPluginDir(rootDir) {
  if (!existsSync(rootDir)) return { exists: false, plugins: [] };
  const plugins = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
    const dir = path.join(rootDir, entry.name);
    if (!existsSync(path.join(dir, 'channel-plugin.json'))) continue;
    try {
      const manifest = readManifest(dir);
      plugins.push({ id: manifest.id, dir, manifest });
    } catch (error) {
      plugins.push({ id: null, dir, manifest: null, error: error?.message ?? String(error) });
    }
  }
  plugins.sort((a, b) => String(a.id ?? a.dir).localeCompare(String(b.id ?? b.dir)));
  return { exists: true, plugins };
}

/**
 * 递归复制目录。默认复制文件内容（避免运行时写插件目录文件时反向改动仓库包）；
 * 仅 hardlinkRoots 指定的子树（如大型只读依赖 deps/catbus-cli）优先硬链接以节省空间。
 */
function copyTree(src, dest, { rel = '', hardlinkRoots = [] } = {}) {
  const stat = statSync(src);
  if (stat.isFile()) {
    mkdirSync(path.dirname(dest), { recursive: true });
    const useHardlink = hardlinkRoots.some((root) => rel === root || rel.startsWith(`${root}/`) || rel.startsWith(`${root}\\`));
    if (useHardlink) {
      try { linkSync(src, dest); return; } catch { /* 跨卷/不可硬链接回退复制 */ }
    }
    copyFileSync(src, dest);
    return;
  }
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
    const st = statSync(s);
    if (st.isDirectory()) copyTree(s, d, { rel: childRel, hardlinkRoots });
    else if (st.isFile()) {
      const useHardlink = hardlinkRoots.some((root) => childRel === root || childRel.startsWith(`${root}/`) || childRel.startsWith(`${root}\\`));
      if (useHardlink) {
        try { linkSync(s, d); continue; } catch { /* 回退 */ }
      }
      copyFileSync(s, d);
    }
  }
}

function summaryOf(manifest, dir) {
  const catalog = manifest?.catalog ?? {};
  return {
    id: manifest?.id ?? null,
    name: manifest?.name ?? catalog.label ?? manifest?.id ?? null,
    description: manifest?.description ?? catalog.notes ?? '',
    version: manifest?.version ?? null,
    catalog: {
      label: catalog.label ?? manifest?.name ?? manifest?.id ?? '',
      group: catalog.group ?? 'official',
      risk: catalog.risk ?? 'medium',
      loginKind: catalog.loginKind ?? 'form',
      webVisible: catalog.webVisible !== false,
      tested: catalog.tested === true,
      icon: catalog.icon ?? null,
    },
    environments: Array.isArray(manifest?.environments) ? manifest.environments : [],
    dir,
  };
}

export function createChannelPluginStore({ runtimeDir, rootDir, env = process.env, log = console } = {}) {
  const installedDir = resolveInstalledPluginsDir({ runtimeDir, env });
  const storeDir = resolveChannelPluginStoreDir({ rootDir, env });

  function listAvailable() {
    return scanPluginDir(storeDir);
  }

  function listInstalled() {
    return scanPluginDir(installedDir);
  }

  function installedMap() {
    const scan = listInstalled();
    const map = new Map();
    for (const plugin of scan.plugins) {
      if (plugin.id && plugin.manifest) map.set(plugin.id, plugin);
    }
    return { exists: scan.exists, map };
  }

  /** 已安装渠道的目录元数据。插件目录不存在时返回 null（调用方回退旧静态目录，兼容旧工作区/测试）。 */
  function catalogEntries() {
    const scan = listInstalled();
    if (!scan.exists) return null;
    return scan.plugins
      .filter((plugin) => plugin.id && plugin.manifest)
      .map((plugin) => {
        const catalog = plugin.manifest.catalog;
        if (!catalog || typeof catalog !== 'object') return null;
        return {
          ...catalog,
          id: catalog.id ?? plugin.id,
          tested: catalog.tested === true,
        };
      })
      .filter(Boolean);
  }

  function installedIds() {
    const { exists, map } = installedMap();
    return exists ? new Set(map.keys()) : null;
  }

  function list() {
    const available = listAvailable();
    const installed = listInstalled();
    const installedById = new Map(installed.plugins.filter((p) => p.id && p.manifest).map((p) => [p.id, p]));
    const availableById = new Map(available.plugins.filter((p) => p.id && p.manifest).map((p) => [p.id, p]));
    const ids = [...new Set([...availableById.keys(), ...installedById.keys()])].sort();
    const plugins = ids.map((id) => {
      const inst = installedById.get(id);
      const avail = availableById.get(id);
      const manifest = inst?.manifest ?? avail?.manifest;
      const base = summaryOf(manifest, inst?.dir ?? avail?.dir ?? null);
      return {
        ...base,
        installed: Boolean(inst),
        available: Boolean(avail),
        installedVersion: inst?.manifest?.version ?? null,
        availableVersion: avail?.manifest?.version ?? null,
        updateAvailable: Boolean(
          inst && avail
          && String(inst.manifest.version) !== String(avail.manifest.version),
        ),
      };
    });
    // 列出无效插件目录（便于排障，不参与安装/展示）。
    const invalid = [
      ...available.plugins.filter((p) => p.error).map((p) => ({ source: 'store', dir: p.dir, error: p.error })),
      ...installed.plugins.filter((p) => p.error).map((p) => ({ source: 'installed', dir: p.dir, error: p.error })),
    ];
    return {
      ok: true,
      mode: installed.exists ? 'plugins' : 'legacy',
      plugins,
      invalid,
      storeDir,
      installedDir,
      storeExists: available.exists,
      installedDirExists: installed.exists,
    };
  }

  function assertId(id) {
    if (!PLUGIN_ID.test(String(id ?? ''))) {
      const error = new Error(`渠道插件 id 非法：${id}`);
      error.status = 400;
      error.code = 'INVALID_PLUGIN_ID';
      throw error;
    }
  }

  function install(id) {
    assertId(id);
    const available = listAvailable();
    const source = available.plugins.find((plugin) => plugin.id === id && plugin.manifest);
    if (!source) {
      const error = new Error(`插件仓库中没有渠道插件：${id}`);
      error.status = 404;
      error.code = 'PLUGIN_NOT_AVAILABLE';
      throw error;
    }
    mkdirSync(installedDir, { recursive: true });
    const target = path.join(installedDir, id);
    const staging = path.join(installedDir, `.staging-${id}-${randomUUID().slice(0, 8)}`);
    const backup = path.join(installedDir, `.old-${id}-${randomUUID().slice(0, 8)}`);
    rmSync(staging, { recursive: true, force: true });
    try {
      copyTree(source.dir, staging, { hardlinkRoots: ['deps'] });
      if (existsSync(target)) renameSync(target, backup);
      renameSync(staging, target);
      rmSync(backup, { recursive: true, force: true });
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      if (existsSync(backup) && !existsSync(target)) {
        try { renameSync(backup, target); } catch { /* best effort */ }
      }
      log?.warn?.(`渠道插件安装失败 ${id}：${error?.message ?? error}`);
      throw error;
    }
    return { ok: true, plugin: summaryOf(source.manifest, target) };
  }

  /**
   * 卸载第一步：把 channel-plugin.json 改名（清单不可见，插件退出“已安装”集合），
   * 返回句柄供 reload 成功后 finish（整目录删除）/ 失败 rollback。
   * 先只动清单文件而不是整个目录：仍在运行的 provider 子进程（如抖音 bridge）可能占用
   * 目录内文件，等 AllBot reload 停掉它们后再删目录更稳妥。
   */
  function beginUninstall(id) {
    assertId(id);
    const target = path.join(installedDir, id);
    if (!existsSync(target)) {
      const error = new Error(`渠道插件未安装：${id}`);
      error.status = 404;
      error.code = 'PLUGIN_NOT_INSTALLED';
      throw error;
    }
    const manifestPath = path.join(target, 'channel-plugin.json');
    if (!existsSync(manifestPath)) {
      const error = new Error(`渠道插件清单不存在（可能正在卸载）：${id}`);
      error.status = 409;
      error.code = 'PLUGIN_UNINSTALLING';
      throw error;
    }
    const disabledPath = path.join(target, `.channel-plugin.uninstalling-${randomUUID().slice(0, 8)}.json`);
    renameSync(manifestPath, disabledPath);
    return { ok: true, id, target, manifestPath, disabledPath };
  }

  function finishUninstall(handle) {
    if (!handle?.target) return;
    try {
      rmSync(handle.target, { recursive: true, force: true });
    } catch (error) {
      log?.warn?.(`渠道插件卸载清理失败 ${handle.target}：${error?.message ?? error}`);
      // 清理失败（如 Windows 文件占用）不回滚：清单已禁用，扫描器不会再把该目录当作已安装插件。
    }
  }

  function rollbackUninstall(handle) {
    if (!handle?.manifestPath || !handle?.disabledPath) return;
    if (!existsSync(handle.disabledPath) || existsSync(handle.manifestPath)) return;
    try {
      renameSync(handle.disabledPath, handle.manifestPath);
    } catch (error) {
      log?.warn?.(`渠道插件卸载回滚失败 ${handle.manifestPath}：${error?.message ?? error}`);
    }
  }

  return {
    installedDir,
    storeDir,
    list,
    listAvailable,
    listInstalled,
    catalogEntries,
    installedIds,
    install,
    beginUninstall,
    finishUninstall,
    rollbackUninstall,
  };
}

export default createChannelPluginStore;
