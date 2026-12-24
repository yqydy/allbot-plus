// AllBot 渠道插件加载器：manifest 校验、动态加载、错误隔离、重复 provider 冲突、旧装配回退。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  loadInstalledChannelProviders,
  readInstalledChannelPlugins,
  resolveChannelPluginsDir,
} from '../src/channel-plugins.js';
import { loadActiveProviders } from '../index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const silentLog = { info() {}, warn() {}, error() {} };

function writePlugin(pluginsDir, { id = 'demo', providerId = id, manifestExtra = {}, source = null } = {}) {
  const dir = path.join(pluginsDir, id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    manifestVersion: 1,
    type: 'channel',
    id,
    name: `Demo ${id}`,
    version: '1.0.0',
    apiVersion: '1.0',
    entry: 'index.js',
    export: 'createChannelProviders',
    configPath: [id],
    providerIds: [providerId],
    ...manifestExtra,
  };
  writeFileSync(path.join(dir, 'channel-plugin.json'), JSON.stringify(manifest, null, 2));
  const code = source ?? `export function createChannelProviders(config, context = {}) {
    const provider = {
      id: ${JSON.stringify(providerId)},
      label: 'Demo ${providerId}',
      platform: 'Demo',
      way: 'official',
      status: 'implemented',
      risk: 'none',
      login: { kind: 'external' },
      capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
      access: { type: 'http', capabilities: ['http'] },
      accounts: {
        listAccountIds: () => (Array.isArray(config?.accounts) ? config.accounts.map((a) => a.id) : []),
        resolveAccount: (accountId) => ({ id: accountId, label: accountId }),
      },
      inbound: { start: async () => {} },
      outbound: { sendText: async () => ({ ok: true }) },
    };
    if (context.logger) provider.note = 'logger-passed';
    return [provider];
  }
`;
  writeFileSync(path.join(dir, 'index.js'), code);
  return dir;
}

test('resolveChannelPluginsDir：显式 env > CONSOLE_RUNTIME_DIR > dbPath 同目录 > cwd', () => {
  const dbPath = 'F:/data/rt/allbot.db';
  assert.equal(
    resolveChannelPluginsDir({ env: { ALLBOT_CHANNEL_PLUGINS_DIR: 'F:/plugins-x' }, dbPath }),
    path.resolve('F:/plugins-x'),
  );
  assert.equal(
    resolveChannelPluginsDir({ env: { CONSOLE_RUNTIME_DIR: 'F:/rt' }, dbPath }),
    path.resolve('F:/rt', 'channel-plugins'),
  );
  assert.equal(
    resolveChannelPluginsDir({ env: {}, dbPath }),
    path.resolve('F:/data/rt', 'channel-plugins'),
  );
  assert.equal(
    resolveChannelPluginsDir({ env: {}, cwd: 'F:/work' }),
    path.resolve('F:/work', 'channel-plugins'),
  );
});

test('loadInstalledChannelProviders：读取 manifest、按 configPath 传入配置、返回宿主校验后的 provider', async () => {
  const pluginsDir = mkdtempSync(path.join(tmpdir(), 'allbot-plugins-'));
  try {
    writePlugin(pluginsDir, { id: 'alpha' });
    const scan = readInstalledChannelPlugins(pluginsDir);
    assert.equal(scan.exists, true);
    assert.deepEqual(scan.plugins.map((plugin) => plugin.id), ['alpha']);

    const result = await loadInstalledChannelProviders(
      { alpha: { accounts: [{ id: 'acct-1' }] } },
      { pluginsDir, context: { logger: silentLog }, logger: silentLog },
    );
    assert.equal(result.exists, true);
    assert.equal(result.providers.length, 1);
    assert.equal(result.providers[0].id, 'alpha');
    assert.equal(result.providers[0].note, 'logger-passed');
    assert.deepEqual(result.providers[0].accounts.listAccountIds(), ['acct-1']);
    assert.equal(result.plugins[0].loaded, true);
    assert.deepEqual(result.plugins[0].providers, ['alpha']);
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test('loadInstalledChannelProviders：坏插件/入口错误隔离，不影响其它插件；重复 provider 冲突被拒绝', async () => {
  const pluginsDir = mkdtempSync(path.join(tmpdir(), 'allbot-plugins-'));
  try {
    writePlugin(pluginsDir, { id: 'good' });

    // 1) manifest 指向不存在的入口
    const brokenDir = path.join(pluginsDir, 'broken');
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(path.join(brokenDir, 'channel-plugin.json'), JSON.stringify({
      manifestVersion: 1,
      type: 'channel',
      id: 'broken',
      name: 'Broken',
      version: '1.0.0',
      apiVersion: '1.0',
      entry: 'missing.js',
      configPath: ['broken'],
      providerIds: ['broken'],
    }));

    // 2) 与 good 返回同一个 provider id → 冲突（id 排序在 good 之后，确保 good 先加载）
    writePlugin(pluginsDir, { id: 'zconflict', providerId: 'good' });

    const result = await loadInstalledChannelProviders({}, { pluginsDir, logger: silentLog });
    assert.deepEqual(result.providers.map((provider) => provider.id), ['good']);
    const byId = new Map(result.plugins.map((plugin) => [plugin.id, plugin]));
    assert.equal(byId.get('good').loaded, true);
    assert.equal(byId.get('broken').loaded, false);
    assert.match(byId.get('broken').error, /入口不存在/);
    assert.equal(byId.get('zconflict').loaded, false);
    assert.match(byId.get('zconflict').error, /provider id 冲突/);
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test('manifest 校验：缺 configPath / 非法 type / entry 越界都拒绝', async () => {
  const pluginsDir = mkdtempSync(path.join(tmpdir(), 'allbot-plugins-'));
  try {
    writePlugin(pluginsDir, { id: 'nocfg', manifestExtra: { configPath: [] } });
    writePlugin(pluginsDir, { id: 'badtype', manifestExtra: { type: 'other' } });
    writePlugin(pluginsDir, { id: 'escape', manifestExtra: { entry: '../escape.js' } });
    const scan = readInstalledChannelPlugins(pluginsDir);
    assert.equal(scan.plugins.length, 3);
    assert.equal(scan.plugins.every((plugin) => plugin.error), true);
    const result = await loadInstalledChannelProviders({}, { pluginsDir, logger: silentLog });
    assert.equal(result.providers.length, 0);
    assert.equal(result.plugins.every((plugin) => plugin.loaded === false), true);
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test('loadActiveProviders：插件目录存在时只加载已安装插件；目录不存在时回退旧静态装配', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'allbot-plugins-'));
  try {
    const pluginsDir = path.join(runtimeDir, 'channel-plugins');
    mkdirSync(pluginsDir, { recursive: true });
    // 目录存在但为空：严格插件模式，不返回任何渠道 provider（planned 目前为空）
    const empty = await loadActiveProviders({}, { pluginsDir, logger: silentLog });
    assert.equal(empty.mode, 'plugins');
    assert.equal(empty.providers.length, 0);

    writePlugin(pluginsDir, { id: 'demo' });
    const installed = await loadActiveProviders({ demo: { accounts: [] } }, { pluginsDir, logger: silentLog });
    assert.equal(installed.mode, 'plugins');
    assert.deepEqual(installed.providers.map((provider) => provider.id), ['demo']);

    const missingDir = path.join(runtimeDir, 'no-such-dir');
    const legacy = await loadActiveProviders({}, { pluginsDir: missingDir, logger: silentLog });
    assert.equal(legacy.mode, 'legacy');
    assert.ok(legacy.providers.length >= 18, '旧静态装配应仍提供全部渠道（兼容旧工作区/测试）');
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('AllBot 服务端注册 /api/plugins 与 /api/plugins/reload，CLI serve 接线 channelPlugins', () => {
  const server = readFileSync(path.join(ROOT, 'packages/server/index.js'), 'utf8');
  assert.match(server, /'\/api\/plugins': \['GET'\]/);
  assert.match(server, /'\/api\/plugins\/reload': \['POST'\]/);
  assert.match(server, /channelPlugins/);
  const cli = readFileSync(path.join(ROOT, 'packages/cli/index.js'), 'utf8');
  assert.match(cli, /channelPlugins: \{/);
  assert.match(cli, /loadActiveProviders\(/);
  assert.match(cli, /reloadProviders/);
});
