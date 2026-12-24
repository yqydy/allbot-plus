// 渠道插件仓库：本地插件包包含自带依赖；安装/卸载同步目录；渠道账号列表只显示已安装渠道。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createChannelPluginStore } from '../adapter/src/channels/plugin-store.mjs';
import { createChannelService } from '../adapter/src/channels/service.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE_DIR = path.join(ROOT, 'channel-plugins', 'packages');

const silentLog = { info() {}, warn() {}, error() {} };

function tempRuntime() {
  return mkdtempSync(path.join(tmpdir(), 'channel-plugins-test-'));
}

test('本地插件仓库包含 21 个渠道插件，且随包携带各自依赖/脚本/exe', () => {
  assert.ok(existsSync(STORE_DIR), '缺少本地插件仓库：先运行 node scripts/build-channel-plugins.mjs');
  const store = createChannelPluginStore({ runtimeDir: path.join(tmpdir(), 'unused'), rootDir: ROOT, log: silentLog });
  const list = store.list();
  const available = list.plugins.filter((plugin) => plugin.available);
  assert.equal(available.length, 21, '应生成 21 个渠道插件（18 Web + http/openim/taobao_merchant）');
  for (const id of ['qqbot', 'wecom_kf', 'kook', 'wechat_ipad', 'douyin', 'xianyu', 'weibo_web']) {
    assert.ok(available.some((plugin) => plugin.id === id), `缺少插件 ${id}`);
  }
  // 每个插件包都带 channel-plugin.json / index.js / provider 闭包
  for (const plugin of available) {
    const dir = path.join(STORE_DIR, plugin.id);
    assert.ok(existsSync(path.join(dir, 'channel-plugin.json')));
    assert.ok(existsSync(path.join(dir, 'index.js')));
    assert.ok(existsSync(path.join(dir, 'packages', 'core', 'index.js')), `${plugin.id} 应自带 core 运行时闭包`);
  }
  // 自带依赖/exe/脚本抽查
  assert.ok(existsSync(path.join(STORE_DIR, 'douyin', 'scripts', 'douyin-bridge', 'index.mjs')));
  assert.ok(existsSync(path.join(STORE_DIR, 'douyin', 'scripts', 'douyin-bridge', 'node_modules', '@alemonjs', 'douyin')));
  assert.ok(existsSync(path.join(STORE_DIR, 'douyin', 'scripts', 'douyin-rpa', 'node_modules', 'playwright-core')));
  assert.ok(existsSync(path.join(STORE_DIR, 'wechat_ipad', 'vendor', 'wxipad', 'stay-windows-amd64.exe')));
  assert.ok(existsSync(path.join(STORE_DIR, 'xianyu', 'deps', 'catbus-cli', 'dist', 'cli', 'main.js')));
  assert.ok(existsSync(path.join(STORE_DIR, 'xianyu', 'scripts', 'taobao-login.mjs')));
  assert.ok(existsSync(path.join(STORE_DIR, 'weibo_web', 'scripts', 'weibo-web-login.mjs')));
});

test('插件安装/卸载：文件同步写入与删除，catalogEntries 只含已安装插件', () => {
  const runtimeDir = tempRuntime();
  try {
    const store = createChannelPluginStore({ runtimeDir, rootDir: ROOT, log: silentLog });
    assert.equal(store.catalogEntries(), null, '插件目录不存在时回退旧静态目录');

    store.install('qqbot');
    store.install('kook');
    const installedQqbot = path.join(store.installedDir, 'qqbot');
    assert.ok(existsSync(path.join(installedQqbot, 'channel-plugin.json')));
    assert.ok(existsSync(path.join(installedQqbot, 'packages', 'provider-qqbot', 'index.js')));
    const catalog = store.catalogEntries();
    assert.deepEqual(catalog.map((channel) => channel.id).sort(), ['kook', 'qqbot']);

    const list = store.list();
    const qqbot = list.plugins.find((plugin) => plugin.id === 'qqbot');
    const kook = list.plugins.find((plugin) => plugin.id === 'kook');
    assert.equal(qqbot.installed, true);
    assert.equal(qqbot.installedVersion, '1.0.0');
    assert.equal(kook.installed, true);

    const handle = store.beginUninstall('qqbot');
    assert.equal(existsSync(path.join(installedQqbot, 'channel-plugin.json')), false, 'beginUninstall 后清单不可见 = 不再已安装');
    assert.deepEqual(store.catalogEntries().map((channel) => channel.id), ['kook']);
    store.finishUninstall(handle);
    assert.equal(existsSync(installedQqbot), false, 'finishUninstall 删除插件目录及其内容');
    assert.deepEqual(store.catalogEntries().map((channel) => channel.id), ['kook']);
    assert.equal(store.list().plugins.find((plugin) => plugin.id === 'qqbot').installed, false);
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('卸载自带依赖：含 vendor/exe 的插件整目录删除后不留文件', () => {
  const runtimeDir = tempRuntime();
  try {
    const store = createChannelPluginStore({ runtimeDir, rootDir: ROOT, log: silentLog });
    store.install('wechat_ipad');
    const exe = path.join(store.installedDir, 'wechat_ipad', 'vendor', 'wxipad', 'stay-windows-amd64.exe');
    assert.ok(existsSync(exe), '安装后插件目录内应带 wxipad 网关 exe');
    const handle = store.beginUninstall('wechat_ipad');
    assert.ok(existsSync(exe), 'beginUninstall 只禁用清单，依赖要等 reload 成功后再删');
    store.finishUninstall(handle);
    assert.equal(existsSync(path.join(store.installedDir, 'wechat_ipad')), false);
    assert.equal(existsSync(exe), false, '卸载后自带 exe 一并删除');
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('service.listChannels 只返回已安装插件对应的渠道，卸载后立即消失', async () => {
  const runtimeDir = tempRuntime();
  try {
    const store = createChannelPluginStore({ runtimeDir, rootDir: ROOT, log: silentLog });
    store.install('kook');
    store.install('qqbot');
    const fakeAllbot = {
      async get(target) {
        if (target === '/api/channels') {
          return {
            ok: true,
            channels: [
              { id: 'kook', label: 'KOOK', status: 'implemented', way: 'official', login: { kind: 'form' } },
              { id: 'qqbot', label: 'QQ 官方机器人', status: 'implemented', way: 'official', login: { kind: 'form' } },
            ],
          };
        }
        if (String(target).startsWith('/api/accounts')) {
          return {
            ok: true,
            channels: [
              { id: 'kook', accounts: [{ id: 'kook-main' }], canLogin: true, canLogout: true, statusSupported: false },
              { id: 'qqbot', accounts: [], canLogin: true, canLogout: true, statusSupported: false },
            ],
          };
        }
        return { ok: true };
      },
      async post() { return { ok: true }; },
      async del() { return { ok: true }; },
    };
    const service = createChannelService({ allbot: fakeAllbot, pluginStore: store, log: silentLog });
    const before = await service.listChannels();
    assert.deepEqual(before.channels.map((channel) => channel.id), ['kook', 'qqbot']);
    assert.equal(before.channels.length, 2, '未安装的其他 16 个渠道不会显示');

    const handle = store.beginUninstall('kook');
    store.finishUninstall(handle);
    const after = await service.listChannels();
    assert.deepEqual(after.channels.map((channel) => channel.id), ['qqbot']);
  } finally {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('渠道账号页接入渠道插件 API 与安装/卸载交互（静态契约）', () => {
  const page = readFileSync(
    path.join(ROOT, 'ui/app/javascript/dashboard/routes/console/pages/ChannelsPage.vue'),
    'utf8',
  );
  assert.match(page, /\/api\/console\/channel-plugins/);
  assert.match(page, /channel-plugins\/\$\{encodeURIComponent\(plugin\.id\)\}\/install/);
  assert.match(page, /channel-plugins\/\$\{encodeURIComponent\(plugin\.id\)\}\/uninstall/);
  assert.match(page, /title="渠道插件"/);
  assert.match(page, /confirmUninstallPlugin/);
  assert.match(page, /loadChannelPlugins/);
  assert.match(page, /PLUGINS_COLLAPSED_KEY/);
  assert.match(page, /pluginsCollapsed/);
  assert.match(page, /togglePluginsCollapsed/);
  assert.match(page, /:aria-expanded="!pluginsCollapsed"/);
  assert.match(page, /:body-visible="!pluginsCollapsed"/);
  const sectionCard = readFileSync(
    path.join(ROOT, 'ui/app/javascript/dashboard/routes/console/components/SectionCard.vue'),
    'utf8',
  );
  assert.match(sectionCard, /bodyVisible: \{ type: Boolean, default: true \}/);
});

test('适配层路由注册渠道插件列表/安装/卸载接口并转调 AllBot 重载', () => {
  const routes = readFileSync(path.join(ROOT, 'adapter/src/routes/channels.mjs'), 'utf8');
  assert.match(routes, /createChannelPluginStore/);
  assert.match(routes, /'\/api\/console\/channel-plugins'/);
  assert.match(routes, /'\/api\/console\/channel-plugins\/:id\/install'/);
  assert.match(routes, /'\/api\/console\/channel-plugins\/:id\/uninstall'/);
  assert.match(routes, /reloadPlugins/);
  assert.match(routes, /pluginStore,/);
  const service = readFileSync(path.join(ROOT, 'adapter/src/channels/service.mjs'), 'utf8');
  assert.match(service, /pluginStore\.catalogEntries\(\)/);
});
