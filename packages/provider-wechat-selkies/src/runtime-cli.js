// 微信 Selkies 运行环境 CLI 的命令逻辑。
// 脚本入口（scripts/wechat-selkies-runtime.mjs）只负责调用本模块并设置退出码；
// 参数解析、Docker 编排、runtime.env 与配置写回都放在这里，便于测试注入。
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_ACCOUNT_ID,
  DEFAULT_IMAGE,
  buildDockerRunArgs,
  buildRuntimeEnv,
  dataDirFile,
  defaultDataDir,
  normalizeRuntimeSpec,
} from './runtime-spec.js';
import {
  createDockerRunner,
  createRuntimeManager,
  detectDocker,
  startDockerDesktop,
} from './runtime.js';

const COMMANDS = new Set(['prepare', 'status', 'start', 'stop', 'logs', 'update', 'remove']);

// 数据目录标记：只有带该标记的目录才允许 --purge-data 删除，避免误删任意路径。
export const DATA_MARKER_FILE = '.allbot-wechat-selkies';
// 本包源码位于 <repo>/packages/provider-wechat-selkies/src，向上三级即仓库根。
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const BUILD_IMAGE_HINT = 'docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false '
  + '-t allbot-wechat-selkies:local <wechat-selkies源码目录>';
const SETUP_BUILD_HINT = 'npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>';

const VALUE_OPTIONS = new Map([
  ['image', 'image'],
  ['data-dir', 'dataDir'],
  ['container', 'containerName'],
  ['http-port', 'httpPort'],
  ['https-port', 'httpsPort'],
  ['export-port', 'exportPort'],
  ['password', 'password'],
  ['image-tar', 'imageTar'],
  ['build-context', 'buildContext'],
  ['registry', 'registry'],
  ['docker', 'docker'],
  ['config', 'config'],
  ['account', 'account'],
  ['tail', 'tail'],
  ['shm-size', 'shmSize'],
  ['restart', 'restartPolicy'],
]);

const FLAG_OPTIONS = new Map([
  ['no-export', 'noExport'],
  ['start-docker-desktop', 'startDockerDesktop'],
  ['dry-run', 'dryRun'],
  ['force', 'force'],
  ['recreate', 'recreate'],
  ['purge-data', 'purgeData'],
  ['confirm', 'confirm'],
  ['help', 'help'],
  ['h', 'help'],
]);

// 解析命令与选项。命令必须在最前；未知名、缺值都直接抛错。
export function parseRuntimeArgs(argv = []) {
  const list = Array.isArray(argv) ? argv : [];
  let command = null;
  // enableExport 只有显式 --no-export 才写入 false；未指定时留空，
  // 让 --config 里的 wechatSelkies.runtime.enableExport 生效。
  const options = {};

  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (typeof item !== 'string') throw new TypeError('参数必须是字符串');
    if (!item.startsWith('-')) {
      if (command) throw new Error(`多余的位置参数：${item}`);
      if (!COMMANDS.has(item)) throw new Error(`未知命令：${item}`);
      command = item;
      continue;
    }

    const raw = item.startsWith('--') ? item.slice(2) : item.slice(1);
    // 只按第一个 = 切分，允许值本身包含 =
    const eqIndex = raw.indexOf('=');
    const key = eqIndex >= 0 ? raw.slice(0, eqIndex) : raw;
    const inline = eqIndex >= 0 ? raw.slice(eqIndex + 1) : undefined;

    if (FLAG_OPTIONS.has(key)) {
      if (inline !== undefined) throw new Error(`--${key} 不接受值`);
      const field = FLAG_OPTIONS.get(key);
      options[field] = true;
      if (field === 'noExport') options.enableExport = false;
      continue;
    }

    if (!VALUE_OPTIONS.has(key)) throw new Error(`未知选项：${item}`);

    const field = VALUE_OPTIONS.get(key);
    let value = inline;
    if (value === undefined) {
      value = list[index + 1];
      if (value === undefined || (typeof value === 'string' && value.startsWith('-'))) {
        throw new Error(`--${key} 缺少值`);
      }
      index += 1;
    }
    options[field] = value;
  }

  for (const key of ['httpPort', 'httpsPort', 'exportPort', 'tail']) {
    if (options[key] !== undefined) options[key] = Number(options[key]);
  }

  return { command, options };
}

function createOutput(stream) {
  if (!stream) return { line() {} };
  if (typeof stream === 'function') {
    return { line: (text = '') => stream(String(text)) };
  }
  if (typeof stream.write === 'function') {
    return { line: (text = '') => stream.write(`${String(text)}\n`) };
  }
  return { line() {} };
}

function readJsonFile(file) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8').trim();
  if (text === '') return {};
  return JSON.parse(text);
}

// 复用已有 runtime.env 里的密码，避免重复 prepare 时轮换密码。
export function readRuntimeEnvPassword(dataDir) {
  const file = dataDirFile(dataDir, 'runtime.env');
  if (!existsSync(file)) return null;
  try {
    const text = readFileSync(file, 'utf8');
    const match = text.match(/^PASSWORD=(.*)$/m);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

// 从配置中读取已有密码：优先账号级 runtime，其次顶层 wechatSelkies.runtime。
function readConfigPassword(configPath, accountId) {
  try {
    const config = readJsonFile(configPath);
    const section = config?.wechatSelkies;
    if (!section || typeof section !== 'object') return null;
    const accounts = Array.isArray(section.accounts) ? section.accounts : [];
    const account = (accountId ? accounts.find((item) => item?.id === accountId) : null) ?? accounts[0];
    return account?.runtime?.password ?? section.runtime?.password ?? null;
  } catch {
    return null;
  }
}

// 数据目录标记文件：记录容器名，作为 --purge-data 的删除凭证；权限 0600。
export function writeDataMarker(spec) {
  const file = dataDirFile(spec.dataDir, DATA_MARKER_FILE);
  const body = `${JSON.stringify({ containerName: spec.containerName })}\n`;
  writeFileSync(file, body, { mode: 0o600 });
  return file;
}

// 写入 runtime.env，权限 0600。密码只出现在文件内容里，不打印。
export function writeRuntimeEnvFile(spec) {
  const envVars = buildRuntimeEnv(spec);
  const body = `${Object.entries(envVars).map(([key, value]) => `${key}=${value}`).join('\n')}\n`;
  mkdirSync(spec.dataDir, { recursive: true });
  const file = dataDirFile(spec.dataDir, 'runtime.env');
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, body, { mode: 0o600 });
  renameSync(temp, file);
  // 数据目录由 prepare/start 创建时必须留标记，供 purge 安全校验。
  writeDataMarker(spec);
  return file;
}

// 从配置读取 wechatSelkies.runtime 作为 CLI 基础 spec。优先账号级 runtime，
// 其次顶层 runtime，最后第一个带 runtime 的账号。
// --config 未显式给出时也读取默认的 ./allbot.config.json；文件不存在则返回 null，按默认值执行。
function readConfigRuntime(configPath, accountId) {
  try {
    const config = readJsonFile(configPath);
    const section = config?.wechatSelkies;
    if (!section || typeof section !== 'object' || Array.isArray(section)) return null;
    const accounts = Array.isArray(section.accounts) ? section.accounts : [];
    if (accountId) {
      const match = accounts.find((item) => item?.id === accountId);
      if (match && typeof match.runtime === 'object' && match.runtime !== null) return match.runtime;
    }
    if (section.runtime && typeof section.runtime === 'object' && !Array.isArray(section.runtime)) {
      return section.runtime;
    }
    const first = accounts.find((item) => item?.runtime && typeof item.runtime === 'object');
    return first?.runtime ?? null;
  } catch {
    return null;
  }
}

function pickRuntimeConfig(spec) {
  return {
    image: spec.image,
    dataDir: spec.dataDir,
    containerName: spec.containerName,
    httpPort: spec.httpPort,
    httpsPort: spec.httpsPort,
    exportPort: spec.exportPort,
    enableExport: spec.enableExport,
    username: spec.username,
    password: spec.password,
    shmSize: spec.shmSize,
    restartPolicy: spec.restartPolicy,
  };
}

// 原子合并 wechatSelkies.runtime，保留配置中的其它键；文件权限 0600。
export function mergeRuntimeConfig(configPath, spec) {
  const current = readJsonFile(configPath);
  const section = current?.wechatSelkies && typeof current.wechatSelkies === 'object' && !Array.isArray(current.wechatSelkies)
    ? current.wechatSelkies
    : {};
  const next = {
    ...current,
    wechatSelkies: {
      ...section,
      runtime: pickRuntimeConfig(spec),
    },
  };
  mkdirSync(dirname(configPath), { recursive: true });
  const body = `${JSON.stringify(next, null, 2)}\n`;
  const temp = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, body, { mode: 0o600 });
  renameSync(temp, configPath);
  return next;
}

function buildSpec(options, { platform, env, home, randomBytes, configPath }) {
  const accountId = options.account ?? DEFAULT_ACCOUNT_ID;
  const dataDir = options.dataDir ? resolve(options.dataDir) : defaultDataDir({ platform, env, home, accountId });
  // 空字符串 / 纯空白密码视为未提供：配置样例里的 `password: ""` 不应遮蔽
  // 已有 runtime.env 的密码，否则重复 prepare/start 会轮换密码。
  const explicitPassword = typeof options.password === 'string' && options.password.trim() !== ''
    ? options.password
    : undefined;
  const existingPassword = explicitPassword
    ?? readRuntimeEnvPassword(dataDir)
    ?? readConfigPassword(configPath, options.account)
    ?? undefined;
  const baseImage = options.image ?? DEFAULT_IMAGE;
  // 本地构建时 `-t` 直接用传入/默认 tag，不叠加 registry 前缀（镜像不在 registry 上）。
  const image = options.registry && !options.buildContext
    ? `${String(options.registry).replace(/\/+$/, '')}/${baseImage}`
    : baseImage;

  return normalizeRuntimeSpec({
    image,
    dataDir,
    // 同时接受 containerName 与 container 别名（与 normalizeRuntimeSpec 一致）。
    containerName: options.containerName ?? options.container,
    httpPort: options.httpPort,
    httpsPort: options.httpsPort,
    exportPort: options.exportPort,
    enableExport: options.enableExport,
    password: existingPassword,
    shmSize: options.shmSize,
    restartPolicy: options.restartPolicy,
    accountId,
  }, { platform, env, home, randomBytes });
}

function describeDocker(docker) {
  if (!docker?.ok) return '未找到 docker 命令';
  if (!docker.daemonRunning) return `CLI ${docker.cliVersion ?? '未知版本'}，daemon 未运行`;
  return `ok（CLI ${docker.cliVersion ?? '未知版本'}）`;
}

function formatRuntimeError(result) {
  const code = result?.code ?? 'ERROR';
  const message = result?.error?.message ?? result?.detail ?? '未知错误';
  return `${code}：${message}`;
}

function printDryRun({ spec, options, out }) {
  out.line('[dry-run] 只打印计划，不执行 docker 命令、不写配置。');
  if (options.imageTar) {
    out.line(`docker load -i ${options.imageTar}`);
  } else if (options.buildContext) {
    out.line(`docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false -t ${spec.image} ${options.buildContext}`);
  } else {
    out.line('# 镜像缺失时不会自动拉取（发布镜像不含导出 API），请本地构建：');
    out.line(BUILD_IMAGE_HINT);
    out.line(`# 或：${SETUP_BUILD_HINT}`);
  }
  out.line(`mkdir -p ${spec.dataDir}`);
  out.line(`# 写入 ${dataDirFile(spec.dataDir, 'runtime.env')}（含随机密码，不打印内容）`);
  if (options.recreate) out.line(`docker rm -f ${spec.containerName}`);
  out.line(`docker ${buildDockerRunArgs(spec).join(' ')}`);
}

function printHelp(out) {
  out.line('用法：node scripts/wechat-selkies-runtime.mjs <命令> [选项]');
  out.line('');
  out.line('命令：');
  out.line('  prepare   检测 Docker、本地构建/加载镜像、创建数据目录/环境文件、启动容器并等待健康');
  out.line('  status    输出 docker / 镜像 / 容器 / 健康状态');
  out.line('  start     启动已存在的容器（幂等）');
  out.line('  stop      停止容器（幂等）');
  out.line('  logs      查看容器日志（默认 --tail 200）');
  out.line('  update    用当前镜像重建容器并保留数据；仅当提供 --build-context/--image-tar 时才重新构建/加载镜像');
  out.line('  remove    删除容器；--purge-data 需再加 --confirm 才会删除数据目录');
  out.line('');
  out.line('选项：');
  out.line(`  --image <ref>              镜像 tag，默认 ${DEFAULT_IMAGE}`);
  out.line('  --data-dir <path>          数据目录，默认仓库外平台目录');
  out.line('  --container <name>         容器名，默认 allbot-wechat-selkies');
  out.line('  --http-port <port>         桌面 HTTP 端口，默认 39000');
  out.line('  --https-port <port>        桌面 HTTPS 端口，默认 39001');
  out.line('  --export-port <port>       导出 API 端口，默认 39002');
  out.line('  --no-export                不启用导出 API（入站不可用，仅用于排障）');
  out.line('  --password <value>         不传则生成 24 字节随机密码');
  out.line('  --build-context <path>     从 wechat-selkies 源码本地构建镜像（推荐）');
  out.line('  --image-tar <path>         离线镜像，走 docker load（优先于构建）');
  out.line('  --registry <mirror>        覆盖镜像 tag 的 registry 前缀');
  out.line('  --docker <path>            docker 可执行文件，默认 docker');
  out.line('  --config <file>            写回的配置，默认 ./allbot.config.json');
  out.line('  --account <id>             账号 id，用于默认数据目录和配置读取');
  out.line('  --start-docker-desktop     Windows 上显式启动 Docker Desktop');
  out.line('  --dry-run                  只打印将执行的命令');
  out.line('  --force                    镜像已存在时也重新构建/加载');
  out.line('  --recreate                 配置变化时删除并重建容器（数据保留）');
  out.line('  --purge-data               remove 时删除数据目录');
  out.line('  --confirm                  purge-data 的二次确认');
  out.line('  --help                     显示本帮助');
}

// prepare：检测 Docker → 拉镜像 → 建数据目录/环境文件 → 启容器 → 等健康 → 写配置。
export async function prepare({ runtime, deps = {} } = {}) {
  const spec = deps.spec ?? runtime?.spec;
  const options = deps.options ?? {};
  const out = deps.out ?? createOutput(deps.stdout ?? process.stdout);
  const err = deps.err ?? createOutput(deps.stderr ?? process.stderr);
  const runner = deps.runner ?? runtime?.runner;
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;

  if (!runtime) {
    err.line('内部错误：缺少 runtime manager。');
    return 1;
  }

  if (options.dryRun) {
    printDryRun({ spec, options, out });
    return 0;
  }

  let docker;
  try {
    docker = await detectDocker({ runner });
  } catch (error) {
    err.line(`检测 Docker 失败：${error?.message ?? error}`);
    return 1;
  }

  if (!docker.ok) {
    err.line('DOCKER_NOT_FOUND：未找到 docker 命令。请先安装 Docker Desktop 或 Docker Engine。');
    err.line('下载入口：https://www.docker.com/products/docker-desktop/');
    return 1;
  }

  if (!docker.daemonRunning && options.startDockerDesktop) {
    if (platform !== 'win32') {
      err.line('--start-docker-desktop 仅支持 Windows。');
      return 1;
    }
    out.line('正在启动 Docker Desktop，最多等待 180 秒…');
    const started = await startDockerDesktop({ runner, platform, env, sleep, now });
    if (!started.ok) {
      err.line(`DOCKER_DAEMON_DOWN：启动 Docker Desktop 失败（${started.detail ?? '未知原因'}）。`);
      return 1;
    }
    docker = await detectDocker({ runner });
  }

  if (!docker.daemonRunning) {
    err.line('DOCKER_DAEMON_DOWN：Docker daemon 未运行，请先启动 Docker Desktop。');
    return 1;
  }

  out.line(`Docker CLI ${docker.cliVersion ?? '未知版本'}，daemon 已就绪。`);

  const prepareFilesystem = () => {
    mkdirSync(spec.dataDir, { recursive: true });
    writeRuntimeEnvFile(spec);
  };

  let result;
  try {
    result = await runtime.prepare({
      onLine: (line) => out.line(line),
      imageTar: options.imageTar,
      force: Boolean(options.force),
      recreate: Boolean(options.recreate),
      docker,
      prepareFilesystem,
    });
  } catch (error) {
    err.line(`准备运行环境失败：${error?.message ?? error}`);
    return 1;
  }

  if (!result.ok) {
    err.line(formatRuntimeError(result));
    if (result.code === 'IMAGE_MISSING' || result.code === 'EXPORT_API_MISSING') {
      err.line(`本地构建镜像：${BUILD_IMAGE_HINT}`);
      err.line(`或：${SETUP_BUILD_HINT}`);
      err.line('注意：Docker Hub 的 1.0.6/latest/edge 不含导出 API。');
    }
    if (result.code === 'RECREATE_REQUIRED') {
      err.line('容器配置已变化。确认保留数据后运行：npm run wechat-selkies-setup -- --recreate');
    }
    if (result.code === 'HEALTH_TIMEOUT') {
      err.line(`查看容器日志：docker logs --tail 200 ${spec.containerName}`);
    }
    return 1;
  }

  const configPath = deps.configPath ?? resolve(options.config ?? './allbot.config.json');
  try {
    mergeRuntimeConfig(configPath, spec);
  } catch (error) {
    err.line(`容器已启动，但写入配置失败：${error?.message ?? error}`);
    return 1;
  }

  out.line('');
  out.line(`容器：${spec.containerName}${result.alreadyRunning ? '（已在运行）' : ' 已启动'}`);
  out.line(`数据目录：${spec.dataDir}`);
  out.line(`桌面地址：https://127.0.0.1:${spec.httpsPort}`);
  out.line(`导出 API：${spec.enableExport ? `http://127.0.0.1:${spec.exportPort}` : '未启用'}`);
  out.line('下一步：打开桌面地址，用手机微信扫码登录。');
  out.line(`配置已写入：${configPath}`);
  return 0;
}

// status：快速输出 docker / 镜像 / 容器 / 健康四行。
export async function status({ runtime, deps = {} } = {}) {
  const out = deps.out ?? createOutput(deps.stdout ?? process.stdout);
  const err = deps.err ?? createOutput(deps.stderr ?? process.stderr);
  if (!runtime) {
    err.line('内部错误：缺少 runtime manager。');
    return 1;
  }
  const spec = deps.spec ?? runtime.spec;

  let result;
  try {
    result = await runtime.status();
  } catch (error) {
    err.line(`查询状态失败：${error?.message ?? error}`);
    return 1;
  }

  out.line(`docker: ${describeDocker(result.docker)}`);
  out.line(`image: ${result.image?.exists
    ? `${spec.image} 已存在${result.image.id ? `（${String(result.image.id).slice(0, 19)}）` : ''}`
    : `${spec.image} 不存在`}`);
  out.line(`container: ${result.container?.exists
    ? `${spec.containerName} ${result.container.running ? 'running' : (result.container.status ?? 'stopped')}`
    : `${spec.containerName} 不存在`}`);
  out.line(`health: ${result.health?.ok ? 'ok' : (result.health?.detail ?? '不可用')}`);
  return 0;
}

// start：快速启动（不拉镜像）。容器不存在但镜像已存在时会 docker run。
export async function start({ runtime, deps = {} } = {}) {
  const out = deps.out ?? createOutput(deps.stdout ?? process.stdout);
  const err = deps.err ?? createOutput(deps.stderr ?? process.stderr);
  if (!runtime) {
    err.line('内部错误：缺少 runtime manager。');
    return 1;
  }
  const spec = deps.spec ?? runtime.spec;

  try {
    mkdirSync(spec.dataDir, { recursive: true });
    writeRuntimeEnvFile(spec);
  } catch (error) {
    err.line(`写入 runtime.env 失败：${error?.message ?? error}`);
    return 1;
  }

  let result;
  try {
    result = await runtime.start();
  } catch (error) {
    err.line(`启动容器失败：${error?.message ?? error}`);
    return 1;
  }

  if (!result.ok) {
    err.line(formatRuntimeError(result));
    if (result.code === 'IMAGE_MISSING') {
      err.line(`请先运行 ${SETUP_BUILD_HINT} 本地构建镜像，或加载含导出 API 的镜像。`);
    }
    if (result.code === 'DOCKER_DAEMON_DOWN') err.line('请先启动 Docker Desktop。');
    return 1;
  }

  if (result.alreadyRunning) out.line('容器已在运行。');
  else if (result.created) out.line(`容器已创建并启动：${spec.containerName}`);
  else out.line(`容器已启动：${spec.containerName}`);

  if (result.created && deps.configPath) {
    try {
      mergeRuntimeConfig(deps.configPath, spec);
    } catch (error) {
      err.line(`写入配置失败：${error?.message ?? error}`);
    }
  }
  return 0;
}

// stop：幂等。
export async function stop({ runtime, deps = {} } = {}) {
  const out = deps.out ?? createOutput(deps.stdout ?? process.stdout);
  const err = deps.err ?? createOutput(deps.stderr ?? process.stderr);
  if (!runtime) {
    err.line('内部错误：缺少 runtime manager。');
    return 1;
  }

  let result;
  try {
    result = await runtime.stop();
  } catch (error) {
    err.line(`停止容器失败：${error?.message ?? error}`);
    return 1;
  }

  if (!result.ok) {
    err.line(formatRuntimeError(result));
    return 1;
  }
  out.line(result.alreadyStopped ? '容器未运行。' : '容器已停止。');
  return 0;
}

// logs：docker logs --tail <n>。
export async function logs({ runtime, deps = {} } = {}) {
  const out = deps.out ?? createOutput(deps.stdout ?? process.stdout);
  const err = deps.err ?? createOutput(deps.stderr ?? process.stderr);
  if (!runtime) {
    err.line('内部错误：缺少 runtime manager。');
    return 1;
  }
  const options = deps.options ?? {};
  const runner = deps.runner ?? runtime.runner;
  const spec = deps.spec ?? runtime.spec;
  const tail = Number.isInteger(options.tail) && options.tail > 0 ? options.tail : 200;

  let result;
  try {
    result = await runner.stream(['logs', '--tail', String(tail), spec.containerName], {
      onLine: (line) => out.line(line),
    });
  } catch (error) {
    err.line(`读取容器日志失败：${error?.message ?? error}`);
    return 1;
  }
  if (!result?.ok) {
    err.line('读取容器日志失败。');
    return 1;
  }
  return 0;
}

// update：拉新镜像 + 重建容器，保留数据目录。
export async function update({ runtime, deps = {} } = {}) {
  const options = deps.options ?? {};
  return prepare({
    runtime,
    deps: {
      ...deps,
      options: { ...options, force: true, recreate: true },
    },
  });
}

function isSamePath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// purge 前的安全校验：拒绝根目录/用户主目录/当前目录/仓库根，且必须带 prepare/start 写的标记。
function purgeBlockReason(dataDir, { home, cwd }) {
  const target = resolve(dataDir);
  if (parse(target).root === target) return '目标是文件系统根目录';
  if (home && isSamePath(target, home)) return '目标是用户主目录';
  if (cwd && isSamePath(target, cwd)) return '目标是当前工作目录';
  if (isSamePath(target, REPO_ROOT)) return '目标是仓库根目录';
  if (!existsSync(dataDirFile(target, DATA_MARKER_FILE))) {
    return `数据目录缺少标记 ${DATA_MARKER_FILE}（只删除由 prepare/start 创建的数据目录）`;
  }
  return null;
}

// remove：删除容器；--purge-data 必须再加 --confirm，否则拒绝删除数据。
export async function remove({ runtime, deps = {} } = {}) {
  const out = deps.out ?? createOutput(deps.stdout ?? process.stdout);
  const err = deps.err ?? createOutput(deps.stderr ?? process.stderr);
  if (!runtime) {
    err.line('内部错误：缺少 runtime manager。');
    return 1;
  }
  const options = deps.options ?? {};
  const spec = deps.spec ?? runtime.spec;

  // 数据删除不可恢复：二次确认缺失时整条命令直接拒绝，容器也不动。
  if (options.purgeData && !options.confirm) {
    err.line(`拒绝删除数据目录：--purge-data 需要再加 --confirm 二次确认。数据目录：${spec.dataDir}`);
    return 2;
  }

  // 删除数据前先做范围校验；校验不过时容器也不能先删。
  if (options.purgeData) {
    const reason = purgeBlockReason(spec.dataDir, {
      home: deps.home ?? homedir(),
      cwd: deps.cwd ?? process.cwd(),
    });
    if (reason) {
      err.line(`拒绝删除数据目录：${reason}。数据目录：${spec.dataDir}`);
      return 2;
    }
  }

  const removed = await runtime.remove({ force: true });
  if (!removed.ok) {
    err.line(`删除容器失败：${removed.error?.message ?? '未知错误'}`);
    return 1;
  }
  out.line(removed.alreadyRemoved ? '容器不存在。' : '容器已删除。');

  if (options.purgeData) {
    rmSync(spec.dataDir, { recursive: true, force: true });
    out.line(`数据目录已删除：${spec.dataDir}`);
  } else {
    out.line(`数据目录保留：${spec.dataDir}`);
  }
  return 0;
}

// CLI 入口：解析参数、构造 spec/runner/manager，再分发到具体命令。
export async function runRuntimeCommand({ argv = process.argv.slice(2), deps = {} } = {}) {
  const rawDeps = deps ?? {};
  const stdout = rawDeps.stdout ?? process.stdout;
  const stderr = rawDeps.stderr ?? process.stderr;
  const out = createOutput(stdout);
  const err = createOutput(stderr);

  let parsed;
  try {
    parsed = parseRuntimeArgs(argv);
  } catch (error) {
    err.line(`参数错误：${error?.message ?? error}`);
    return 2;
  }

  const { command, options } = parsed;
  if (options.help) {
    printHelp(out);
    return 0;
  }
  if (!command) {
    printHelp(out);
    return 2;
  }

  const platform = rawDeps.platform ?? process.platform;
  const env = rawDeps.env ?? process.env;
  const home = rawDeps.home ?? homedir();
  const randomBytes = rawDeps.randomBytes ?? nodeRandomBytes;
  const now = rawDeps.now ?? Date.now;
  const sleep = rawDeps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const fetchImpl = rawDeps.fetchImpl ?? globalThis.fetch;
  // --config 默认 ./allbot.config.json（相对当前目录），与其它 CLI 命令一致。
  // 文件不存在时 readConfigRuntime 返回 null，按默认 spec 执行。
  const configPath = resolve(options.config ?? rawDeps.config ?? './allbot.config.json');
  // 配置 runtime 作为 base spec；命令行显式选项覆盖它。
  const configRuntime = readConfigRuntime(configPath, options.account);
  const effectiveOptions = configRuntime ? { ...configRuntime, ...options } : options;

  let spec;
  try {
    spec = buildSpec(effectiveOptions, { platform, env, home, randomBytes, configPath });
  } catch (error) {
    err.line(`配置错误：${error?.message ?? error}`);
    return 2;
  }

  const runner = rawDeps.runner ?? createDockerRunner({ docker: effectiveOptions.docker ?? 'docker' });
  const buildContext = effectiveOptions.buildContext ? resolve(effectiveOptions.buildContext) : undefined;
  const runtime = createRuntimeManager({
    spec,
    runner,
    fetchImpl,
    logger: rawDeps.logger,
    sleep,
    platform,
    env,
    now,
    buildContext,
  });

  const effectiveDeps = {
    ...rawDeps,
    spec,
    options: effectiveOptions,
    configPath,
    runner,
    runtime,
    fetchImpl,
    randomBytes,
    now,
    sleep,
    platform,
    env,
    home,
    stdout,
    stderr,
    out,
    err,
  };

  const handlers = { prepare, status, start, stop, logs, update, remove };
  const handler = handlers[command];
  try {
    return await handler({ runtime, deps: effectiveDeps });
  } catch (error) {
    err.line(`执行失败：${error?.message ?? error}`);
    return 1;
  }
}
