// OneBot 环境准备：只写 onebot.launch，不预建账号（首次扫码成功后才由 AllBot 落账号）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ensureNapcatNetworkConfig,
  writeOnebotLaunch,
} from '../scripts/prepare-onebot-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '..', 'scripts', 'prepare-onebot-env.mjs');

test('writeOnebotLaunch 只写 onebot.launch，保留既有账号与其他配置', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'onebot-prep-'));
  try {
    const configFile = path.join(dir, 'allbot.config.json');
    writeFileSync(configFile, JSON.stringify({
      http: { accounts: [] },
      onebot: {
        accounts: [{ id: 'real-account', launch: { command: 'cmd.exe', args: ['/c', 'real.bat'] } }],
      },
    }, null, 2));
    const launch = { command: 'cmd.exe', args: ['/c', 'launcher.bat'], cwd: 'C:\\napcat', elevate: true };
    writeOnebotLaunch(configFile, launch);
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
    assert.deepEqual(config.onebot.launch, launch);
    assert.deepEqual(config.onebot.accounts.map(item => item.id), ['real-account']);
    assert.deepEqual(config.http, { accounts: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureNapcatNetworkConfig 写入默认 onebot11.json 并补齐已有账号的 HTTP/WS 配置', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'napcat-net-'));
  try {
    const configDir = path.join(dir, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      path.join(configDir, 'onebot11_123456.json'),
      JSON.stringify({
        network: {
          httpServers: [],
          httpSseServers: [],
          httpClients: [],
          websocketServers: [],
          websocketClients: [],
          plugins: [],
        },
        musicSignUrl: 'keep-me',
      }, null, 2)
    );
    ensureNapcatNetworkConfig(dir);
    const defaultConfig = JSON.parse(readFileSync(path.join(configDir, 'onebot11.json'), 'utf8'));
    const http = defaultConfig.network.httpServers.find(item => item.port === 3000);
    assert.ok(http && http.enable === true && http.host === '127.0.0.1');
    const ws = defaultConfig.network.websocketServers.find(item => item.port === 3001);
    assert.ok(ws && ws.enable === true && ws.host === '127.0.0.1');
    const accountConfig = JSON.parse(readFileSync(path.join(configDir, 'onebot11_123456.json'), 'utf8'));
    assert.equal(accountConfig.musicSignUrl, 'keep-me');
    assert.ok(accountConfig.network.httpServers.some(item => item.port === 3000 && item.enable));
    assert.ok(accountConfig.network.websocketServers.some(item => item.port === 3001 && item.enable));
    // 幂等：重复执行不重复追加
    ensureNapcatNetworkConfig(dir);
    const again = JSON.parse(readFileSync(path.join(configDir, 'onebot11_123456.json'), 'utf8'));
    assert.equal(again.network.httpServers.filter(item => item.port === 3000).length, 1);
    assert.equal(again.network.websocketServers.filter(item => item.port === 3001).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI 调用 AllBot prepare 脚本时使用临时配置，不把占位账号写进 runtime 配置', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'onebot-prep-cli-'));
  try {
    const allbotRoot = path.join(dir, 'allbot');
    const installDir = path.join(dir, 'napcat');
    mkdirSync(path.join(installDir, 'config'), { recursive: true });
    mkdirSync(path.join(allbotRoot, 'scripts'), { recursive: true });
    writeFileSync(
      path.join(allbotRoot, 'scripts', 'prepare-onebot-runtime.mjs'),
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        "const file = args[args.indexOf('--config') + 1];",
        "const cfg = JSON.parse(readFileSync(file, 'utf8') || '{}');",
        `cfg.onebot = { accounts: [{ id: 'qq-main', launch: { command: 'cmd.exe' } }], launch: { command: 'cmd.exe', args: ['/c', 'x.bat'], cwd: ${JSON.stringify(installDir)}, elevate: true } };`,
        "writeFileSync(file, JSON.stringify(cfg, null, 2));",
        "console.log('fake prepare ok');",
      ].join('\n')
    );
    const runtimeDir = path.join(dir, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });
    const runtimeConfig = path.join(runtimeDir, 'allbot.config.json');
    writeFileSync(runtimeConfig, JSON.stringify({
      onebot: { accounts: [{ id: 'existing', launch: { command: 'cmd.exe', args: ['/c', 'existing.bat'] } }] },
      wechatIpad: { accounts: [{ id: 'wechat-ipad-main' }] },
    }, null, 2));
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--config', runtimeConfig, '--allbot-root', allbotRoot],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const config = JSON.parse(readFileSync(runtimeConfig, 'utf8'));
    assert.equal(config.onebot.launch.command, 'cmd.exe');
    assert.deepEqual(config.onebot.launch.args, ['/c', 'x.bat']);
    assert.deepEqual(config.onebot.accounts.map(item => item.id), ['existing']);
    assert.equal(config.wechatIpad.accounts[0].id, 'wechat-ipad-main');
    assert.equal(existsSync(runtimeConfig), true);
    const napcatConfig = JSON.parse(readFileSync(path.join(installDir, 'config', 'onebot11.json'), 'utf8'));
    assert.ok(napcatConfig.network.httpServers.some(item => item.port === 3000 && item.enable));
    assert.ok(napcatConfig.network.websocketServers.some(item => item.port === 3001 && item.enable));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
