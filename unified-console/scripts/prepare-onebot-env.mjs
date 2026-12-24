#!/usr/bin/env node
// OneBot 运行环境准备：调用 AllBot 自带的 prepare-onebot-runtime.mjs 安装 NapCat，
// 但只把生成的 onebot.launch 写回本控制台的 runtime 配置，不预先创建占位账号。
// 占位账号会让渠道页在首次扫码前就显示「账号登录失效」，并在登录成功后产生第二个账号；
// 首次扫码成功后由 AllBot 自己把账号加进配置。

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const HTTP_SERVER_TEMPLATE = {
  name: 'allbot-http',
  enable: true,
  host: '127.0.0.1',
  port: 3000,
  enableCors: true,
  enableWebsocket: false,
  messagePostFormat: 'array',
  token: '',
  debug: false,
};

const WS_SERVER_TEMPLATE = {
  name: 'allbot-ws',
  enable: true,
  host: '127.0.0.1',
  port: 3001,
  messagePostFormat: 'array',
  reportSelfMessage: false,
  token: '',
  enableForcePushEvent: true,
  debug: false,
  heartInterval: 30000,
};

function defaultNetwork() {
  return {
    httpServers: [],
    httpSseServers: [],
    httpClients: [],
    websocketServers: [],
    websocketClients: [],
    plugins: [],
  };
}

function defaultOnebotConfig() {
  return {
    network: defaultNetwork(),
    musicSignUrl: '',
    enableLocalFile2Url: false,
    parseMultMsg: false,
    imageDownloadProxy: '',
    timeout: {
      baseTimeout: 10000,
      uploadSpeedKBps: 256,
      downloadSpeedKBps: 256,
      maxTimeout: 1800000,
    },
  };
}

function ensureServer(list, template, port) {
  const index = list.findIndex(item => item && Number(item.port) === Number(port));
  if (index >= 0) {
    const current = isPlainObject(list[index]) ? list[index] : {};
    current.enable = true;
    if (!current.host) current.host = template.host;
    for (const [key, value] of Object.entries(template)) {
      if (current[key] === undefined) current[key] = value;
    }
    list[index] = current;
    return;
  }
  list.push({ ...template, port: Number(port) });
}

/**
 * 新装 NapCat 默认 onebot11 配置里的 httpServers / websocketServers 是空的，
 * 扫码后 AllBot 探测 http://127.0.0.1:3000 永远失败、登录状态停在「等待扫码」。
 * 这里写入默认 onebot11.json 并补齐已有账号的 onebot11_<uin>.json。
 */
export function ensureNapcatNetworkConfig(installDir, {
  httpPort = 3000,
  wsPort = 3001,
  log = () => {},
} = {}) {
  if (!installDir) return [];
  const configDir = path.join(String(installDir), 'config');
  mkdirSync(configDir, { recursive: true });
  let names = [];
  try {
    names = readdirSync(configDir).filter(name => /^onebot11(?:_[^/\\]+)?\.json$/i.test(name));
  } catch {
    names = [];
  }
  const targets = new Set(names);
  if (!targets.has('onebot11.json')) targets.add('onebot11.json');
  const written = [];
  for (const name of targets) {
    const file = path.join(configDir, name);
    let config = null;
    try {
      config = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : defaultOnebotConfig();
    } catch (error) {
      log(`跳过损坏的 NapCat 配置 ${name}：${error.message}`);
      continue;
    }
    if (!isPlainObject(config)) config = defaultOnebotConfig();
    if (!isPlainObject(config.network)) config.network = defaultNetwork();
    for (const key of [
      'httpServers', 'httpSseServers', 'httpClients',
      'websocketServers', 'websocketClients', 'plugins',
    ]) {
      if (!Array.isArray(config.network[key])) config.network[key] = [];
    }
    ensureServer(config.network.httpServers, HTTP_SERVER_TEMPLATE, httpPort);
    ensureServer(config.network.websocketServers, WS_SERVER_TEMPLATE, wsPort);
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    written.push(file);
  }
  log(`已确保 NapCat 网络配置（HTTP ${httpPort} / WebSocket ${wsPort}）：${written.length} 个文件`);
  return written;
}

export function writeOnebotLaunch(configFile, launch) {
  let config = {};
  try {
    if (existsSync(configFile)) {
      const raw = readFileSync(configFile, 'utf8');
      if (raw.trim() !== '') config = JSON.parse(raw);
    }
  } catch (error) {
    throw new Error(`读取 AllBot 配置失败：${error.message}`);
  }
  if (!isPlainObject(config)) config = {};
  if (!isPlainObject(config.onebot)) config.onebot = {};
  config.onebot.launch = launch;
  const temp = `${configFile}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  renameSync(temp, configFile);
  return config;
}

export function prepareOnebotEnv({
  configFile,
  allbotRoot,
  nodePath = process.execPath,
  log = console.log,
  error = console.error,
}) {
  const script = path.join(allbotRoot, 'scripts', 'prepare-onebot-runtime.mjs');
  if (!existsSync(script)) {
    throw new Error(`找不到 AllBot 准备脚本：${script}`);
  }
  const tempConfig = path.join(
    os.tmpdir(),
    `unified-console-onebot-prepare-${process.pid}-${Date.now()}.json`
  );
  try {
    writeFileSync(tempConfig, '{}\n', 'utf8');
    const result = spawnSync(nodePath, [script, '--config', tempConfig], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.stdout) log(String(result.stdout).trimEnd());
    if (result.stderr) error(String(result.stderr).trimEnd());
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`prepare-onebot-runtime 退出码 ${result.status ?? '未知'}`);
    }
    const prepared = JSON.parse(readFileSync(tempConfig, 'utf8'));
    const launch = prepared?.onebot?.launch;
    if (!isPlainObject(launch) || typeof launch.command !== 'string' || launch.command === '') {
      throw new Error('prepare-onebot-runtime 未生成有效的 onebot.launch');
    }
    writeOnebotLaunch(configFile, launch);
    if (typeof launch.cwd === 'string' && launch.cwd !== '') {
      ensureNapcatNetworkConfig(launch.cwd, { log });
    }
    log(`已将 onebot.launch 写入 ${configFile}（不预建账号，首次扫码成功后由 AllBot 自动创建）`);
    return launch;
  } finally {
    rmSync(tempConfig, { force: true });
  }
}

function parseArgs(argv) {
  const out = { config: null, allbotRoot: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--config') {
      out.config = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--config=')) out.config = arg.slice('--config='.length);
    else if (arg === '--allbot-root') {
      out.allbotRoot = argv[index + 1] ?? null;
      index += 1;
    } else if (arg.startsWith('--allbot-root=')) {
      out.allbotRoot = arg.slice('--allbot-root='.length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log('用法：node scripts/prepare-onebot-env.mjs --config <runtime/allbot.config.json> [--allbot-root <AllBot目录>]');
    return 0;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const runtimeRoot = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  const defaultRuntimeDir = runtimeRoot ? path.resolve(runtimeRoot) : path.join(root, 'runtime');
  const configFile = path.resolve(args.config ?? path.join(defaultRuntimeDir, 'allbot.config.json'));
  const allbotRoot = path.resolve(
    args.allbotRoot || process.env.CONSOLE_ALLBOT_ROOT || path.resolve(root, '..')
  );
  prepareOnebotEnv({ configFile, allbotRoot });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`OneBot 环境准备失败：${error?.message ?? error}`);
    process.exitCode = 1;
  }
}

export { main as runPrepareOnebotEnvCli };
