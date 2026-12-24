#!/usr/bin/env node
// 构建「每渠道一个插件」的本地插件仓库（unified-console/channel-plugins/packages/<channelId>/）。
//
// 设计：
//   - provider 源码不搬到别处：插件包内自带一份运行时闭包（provider + core/shared/contracts/...），
//     插件因此可以独立加载、卸载时整目录删除（含自带依赖/脚本/exe）；
//   - 渠道目录元数据来自 adapter catalog.mjs，环境清单元数据来自 docs/channel-environments.md；
//   - 可用依赖（douyin bridge/RPA、wxipad vendor、catbus-cli、weibo-web 登录脚本等）随包复制；
//     体积大的共享依赖（catbus-cli）先复制到 _deps 缓存，再以硬链接方式放进 4 个 catbus 插件包，节省磁盘；
//   - 产物是目录形式（不是 tgz），供 adapter 的渠道插件商店复制安装到 runtime/channel-plugins/。
//
// 用法：
//   node unified-console/scripts/build-channel-plugins.mjs
//   node unified-console/scripts/build-channel-plugins.mjs --only douyin,wechat_ipad
//   node unified-console/scripts/build-channel-plugins.mjs --clean

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CONSOLE_ROOT = path.join(ROOT, 'unified-console');
const STORE_ROOT = process.env.CONSOLE_CHANNEL_PLUGIN_STORE_DIR
  ? path.resolve(process.env.CONSOLE_CHANNEL_PLUGIN_STORE_DIR)
  : path.join(CONSOLE_ROOT, 'channel-plugins', 'packages');
const DEPS_CACHE = process.env.CONSOLE_CHANNEL_DEPS_CACHE_DIR
  ? path.resolve(process.env.CONSOLE_CHANNEL_DEPS_CACHE_DIR)
  : path.join(CONSOLE_ROOT, 'channel-plugins', '_deps');

// channelId → provider 包 / 工厂 / configPath / 额外随包资源
const CHANNEL_SPECS = [
  { id: 'qqbot', pkg: 'provider-qqbot', factory: 'createQqbotProviders', configPath: ['qqbot'] },
  { id: 'wecom_kf', pkg: 'provider-wecom-kf', factory: 'createWecomKfProviders', configPath: ['wecomKf'] },
  { id: 'wecom', pkg: 'provider-wecom', factory: 'createWecomProviders', configPath: ['wecom'] },
  { id: 'feishu', pkg: 'provider-feishu', factory: 'createFeishuProviders', configPath: ['feishu'] },
  { id: 'dingtalk', pkg: 'provider-dingtalk', factory: 'createDingtalkProviders', configPath: ['dingtalk'] },
  { id: 'onebot', pkg: 'provider-onebot', factory: 'createOnebotProviders', configPath: ['onebot'] },
  { id: 'xianyu', pkg: 'provider-catbus', factory: 'createCatbusProviders', configPath: ['catbus'], catbus: true },
  { id: 'taobao', pkg: 'provider-catbus', factory: 'createCatbusProviders', configPath: ['catbus'], catbus: true },
  { id: 'xhs', pkg: 'provider-catbus', factory: 'createCatbusProviders', configPath: ['catbus'], catbus: true },
  { id: 'jd', pkg: 'provider-catbus', factory: 'createCatbusProviders', configPath: ['catbus'], catbus: true },
  {
    id: 'douyin', pkg: 'provider-douyin', factory: 'createDouyinProviders', configPath: ['douyin'],
    extras: [
      ['scripts/douyin-bridge', 'scripts/douyin-bridge'],
      ['scripts/douyin-rpa', 'scripts/douyin-rpa'],
    ],
  },
  { id: 'http', pkg: 'provider-http', factory: 'createHttpProviders', configPath: ['http'], providerIdPrefixes: ['x-'] },
  { id: 'bilibili', pkg: 'provider-bilibili', factory: 'createBilibiliProviders', configPath: ['bilibili'] },
  { id: 'weibo', pkg: 'provider-weibo', factory: 'createWeiboProviders', configPath: ['weibo'] },
  {
    id: 'weibo_web', pkg: 'provider-weibo-web', factory: 'createWeiboWebProviders', configPath: ['weibo', 'web'],
    extras: [['scripts/weibo-web-login.mjs', 'scripts/weibo-web-login.mjs']],
  },
  {
    id: 'wechat_ipad', pkg: 'provider-wechat-ipad', factory: 'createWechatIpadProviders', configPath: ['wechatIpad'],
    extras: [['vendor/wxipad', 'vendor/wxipad']],
  },
  { id: 'wecom_aibot', pkg: 'provider-wecom-aibot', factory: 'createWecomAibotProviders', configPath: ['wecomAibot'] },
  { id: 'openim', pkg: 'provider-openim', factory: 'createOpenimProviders', configPath: ['openim'] },
  { id: 'kook', pkg: 'provider-kook', factory: 'createKookProviders', configPath: ['kook'] },
  { id: 'wechat_selkies', pkg: 'provider-wechat-selkies', factory: 'createWechatSelkiesProviders', configPath: ['wechatSelkies'] },
  { id: 'taobao_merchant', pkg: 'provider-taobao-merchant', factory: 'createTaobaoMerchantProviders', configPath: ['taobaoMerchant'] },
];

const PLUGIN_VERSION = '1.0.0';
const PLUGIN_API_VERSION = '1.0';

function parseArgs(argv) {
  const args = { only: null, clean: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--only') {
      args.only = String(argv[i + 1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
      i += 1;
    } else if (argv[i] === '--clean') {
      args.clean = true;
    }
  }
  return args;
}

function walkFiles(dir, { skipDirs = new Set() } = {}) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      out.push(...walkFiles(path.join(dir, entry.name), { skipDirs }));
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/**
 * 复制目录树。hardlink=true 时优先硬链接（同卷，省空间/时间），失败回退普通复制。
 * followLinks=true 时跟随符号链接/联接点（读取实际内容）。
 */
function copyTree(src, dest, { hardlink = false, skipNames = new Set(), startIndex = 0 } = {}) {
  if (!existsSync(src)) return;
  const stat = statSync(src);
  if (stat.isFile()) {
    mkdirSync(path.dirname(dest), { recursive: true });
    if (hardlink) {
      try { linkSync(src, dest); return; } catch { /* 跨卷或不可硬链接 → 回退复制 */ }
    }
    copyFileSync(src, dest);
    return;
  }
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    const st = statSync(s);
    if (st.isDirectory()) {
      copyTree(s, d, { hardlink, skipNames, startIndex });
    } else if (st.isFile()) {
      if (hardlink) {
        try { linkSync(s, d); continue; } catch { /* 回退 */ }
      }
      copyFileSync(s, d);
    }
  }
}

function copyFileTo(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function fileSize(dir) {
  let total = 0;
  for (const file of walkFiles(dir)) {
    try { total += statSync(file).size; } catch { /* ignore */ }
  }
  return total;
}

/** 扫描 provider 包相对导入，得到需要随插件打包的 packages 闭包。 */
function collectPackageClosure(providerPkg) {
  const packagesRoot = path.join(ROOT, 'packages');
  const seen = new Set([providerPkg]);
  const queue = [providerPkg];
  while (queue.length > 0) {
    const pkg = queue.shift();
    const dir = path.join(packagesRoot, pkg);
    for (const file of walkFiles(dir, { skipDirs: new Set(['tests', 'node_modules']) })) {
      if (!/\.(?:js|mjs|cjs)$/.test(file)) continue;
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      const re = /(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
      for (const match of text.matchAll(re)) {
        const spec = match[1];
        if (!spec.startsWith('.')) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        const rel = path.relative(packagesRoot, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        const name = rel.split(path.sep)[0];
        if (!name || name === pkg) continue;
        if (!existsSync(path.join(packagesRoot, name))) continue;
        if (!seen.has(name)) {
          seen.add(name);
          queue.push(name);
        }
      }
    }
  }
  return [...seen];
}

function findCatbusCliDir() {
  const candidates = [
    process.env.CATBUS_CLI_DIR,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules', 'catbus-cli') : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'dist', 'cli', 'main.js'))) return candidate;
  }
  try {
    const root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', windowsHide: true }).trim();
    const candidate = root ? path.join(root, 'catbus-cli') : '';
    if (candidate && existsSync(path.join(candidate, 'dist', 'cli', 'main.js'))) return candidate;
  } catch { /* npm 不可用/非全局安装 */ }
  return null;
}

function ensureCatbusCache() {
  const target = path.join(DEPS_CACHE, 'catbus-cli');
  if (existsSync(path.join(target, 'dist', 'cli', 'main.js'))) return target;
  const source = findCatbusCliDir();
  if (!source) return null;
  rmSync(target, { recursive: true, force: true });
  mkdirSync(DEPS_CACHE, { recursive: true });
  console.log(`[channel-plugins] 缓存 catbus-cli → ${target}（一次性复制）`);
  copyTree(source, target, { hardlink: false });
  return target;
}

function buildWrapper(spec) {
  const commonDeps = `  const deps = {};
  if (context.logger) deps.logger = context.logger;
  if (context.store) deps.store = context.store;
  if (context.tenantId !== undefined) deps.tenantId = context.tenantId;
  if (context.userId !== undefined) deps.userId = context.userId;
  if (context.updateAccount !== undefined) deps.updateAccount = context.updateAccount;
`;
  if (spec.catbus) {
    return `// 自动生成：渠道插件入口（${spec.id}）。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createCatbusProviders } from './packages/provider-catbus/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCAL_CATBUS = join(HERE, 'deps', 'catbus-cli', 'dist', 'cli', 'main.js');

export function createChannelProviders(channelConfig, context = {}) {
  const config = { ...(channelConfig ?? {}) };
  if (!config.binPath && existsSync(LOCAL_CATBUS)) config.binPath = LOCAL_CATBUS;
${commonDeps}  const providers = createCatbusProviders(config, deps);
  return providers.filter((provider) => provider.id === '${spec.id}');
}
`;
  }
  return `// 自动生成：渠道插件入口（${spec.id}）。
import { ${spec.factory} } from './packages/${spec.pkg}/index.js';

export function createChannelProviders(channelConfig, context = {}) {
${commonDeps}  return ${spec.factory}(channelConfig ?? {}, deps);
}
`;
}

function loadCatalog() {
  return import(pathToFileURL(path.join(CONSOLE_ROOT, 'adapter', 'src', 'channels', 'catalog.mjs')).href);
}

async function loadEnvironments() {
  const { parseChannelManifest } = await import(
    pathToFileURL(path.join(CONSOLE_ROOT, 'adapter', 'src', 'channels', 'environments.mjs')).href
  );
  const markdown = readFileSync(path.join(CONSOLE_ROOT, 'docs', 'channel-environments.md'), 'utf8');
  return parseChannelManifest(markdown);
}

function fallbackCatalog(spec) {
  const fallback = {
    taobao_merchant: {
      id: 'taobao_merchant',
      label: '淘宝商家（经营事件）',
      platform: '淘宝',
      group: 'official',
      risk: 'low',
      webVisible: false,
      loginKind: 'form',
      fields: [],
      steps: [],
      notes: '淘宝开放平台经营事件同步（非私信渠道）。',
    },
  };
  return fallback[spec.id] ?? {
    id: spec.id,
    label: spec.id,
    platform: spec.id,
    group: 'official',
    risk: 'medium',
    webVisible: false,
    loginKind: 'form',
    fields: [],
    steps: [],
    notes: '',
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.clean) {
    rmSync(STORE_ROOT, { recursive: true, force: true });
  }
  mkdirSync(STORE_ROOT, { recursive: true });

  const catalogModule = await loadCatalog();
  const environments = await loadEnvironments();
  const catalogById = new Map((catalogModule.CHANNEL_CATALOG ?? []).map(entry => [entry.id, entry]));
  const tested = catalogModule.TESTED_CHANNEL_IDS ?? new Set();
  const links = catalogModule.CHANNEL_LINKS ?? {};

  const specs = args.only?.length
    ? CHANNEL_SPECS.filter(spec => args.only.includes(spec.id))
    : CHANNEL_SPECS;
  const unknown = args.only?.filter(id => !CHANNEL_SPECS.some(spec => spec.id === id)) ?? [];
  if (unknown.length) {
    console.error(`[channel-plugins] 未知渠道 id：${unknown.join(', ')}`);
    process.exitCode = 1;
  }

  let catbusCache = null;
  const results = [];
  for (const spec of specs) {
    const pkgDir = path.join(STORE_ROOT, spec.id);
    rmSync(pkgDir, { recursive: true, force: true });
    mkdirSync(pkgDir, { recursive: true });

    // 1) 渠道元数据（catalog + environments）
    const rawCatalog = catalogById.get(spec.id) ?? fallbackCatalog(spec);
    const catalog = {
      ...rawCatalog,
      tested: tested.has(spec.id),
      links: links[spec.id] ?? rawCatalog.links ?? [],
    };
    const envEntry = environments?.channels?.[spec.id] ?? null;
    const manifest = {
      manifestVersion: 1,
      type: 'channel',
      id: spec.id,
      name: catalog.label ?? spec.id,
      description: catalog.notes || `${catalog.label ?? spec.id} 渠道插件`,
      version: PLUGIN_VERSION,
      apiVersion: PLUGIN_API_VERSION,
      entry: 'index.js',
      export: 'createChannelProviders',
      configPath: spec.configPath,
      providerIds: [spec.id],
      ...(Array.isArray(spec.providerIdPrefixes) ? { providerIdPrefixes: spec.providerIdPrefixes } : {}),
      catalog,
      environments: Array.isArray(envEntry?.requires) ? envEntry.requires : [],
    };
    writeFileSync(path.join(pkgDir, 'channel-plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    writeFileSync(path.join(pkgDir, 'package.json'), `${JSON.stringify({
      name: `shukeyun-channel-${spec.id}`,
      version: PLUGIN_VERSION,
      private: true,
      type: 'module',
      description: manifest.description,
    }, null, 2)}\n`, 'utf8');

    // 2) 插件入口
    writeFileSync(path.join(pkgDir, 'index.js'), buildWrapper(spec), 'utf8');

    // 3) provider 代码闭包（packages/<pkg> + 传递依赖）
    const closure = collectPackageClosure(spec.pkg);
    for (const pkg of closure) {
      copyTree(
        path.join(ROOT, 'packages', pkg),
        path.join(pkgDir, 'packages', pkg),
        { skipNames: new Set(['tests', 'node_modules', 'docs']) },
      );
    }

    // 4) 额外随包依赖/脚本/exe
    for (const [srcRel, destRel] of spec.extras ?? []) {
      const src = path.join(ROOT, srcRel);
      if (!existsSync(src)) {
        console.warn(`[channel-plugins] ${spec.id}: 缺少 ${srcRel}，跳过`);
        continue;
      }
      copyTree(src, path.join(pkgDir, destRel), { skipNames: new Set(['.git']) });
    }

    if (spec.catbus) {
      const loginScript = path.join(ROOT, 'scripts', 'taobao-login.mjs');
      if (existsSync(loginScript)) {
        copyFileTo(loginScript, path.join(pkgDir, 'scripts', 'taobao-login.mjs'));
      }
      if (catbusCache === null) catbusCache = ensureCatbusCache();
      if (catbusCache) {
        copyTree(catbusCache, path.join(pkgDir, 'deps', 'catbus-cli'), { hardlink: true });
      } else {
        console.warn(`[channel-plugins] ${spec.id}: 未找到 catbus-cli，插件将回退使用系统 catbus 命令`);
      }
    }

    const size = fileSize(pkgDir);
    results.push({ id: spec.id, dir: pkgDir, sizeBytes: size });
    console.log(`[channel-plugins] ${spec.id}: ${(size / 1024 / 1024).toFixed(1)} MB → ${pkgDir}`);
  }

  const summaryPath = path.join(STORE_ROOT, 'index.json');
  writeFileSync(summaryPath, `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    store: STORE_ROOT,
    plugins: results.map(r => ({ id: r.id, dir: r.dir, sizeBytes: r.sizeBytes, version: PLUGIN_VERSION })),
  }, null, 2)}\n`, 'utf8');
  console.log(`[channel-plugins] 完成：${results.length} 个插件，索引 ${summaryPath}`);
}

main().catch((error) => {
  console.error('[channel-plugins] 构建失败：', error?.stack ?? error);
  process.exitCode = 1;
});
