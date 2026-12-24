// 运行配置规范化与 Docker 参数构造。
// 约定：密码只进入 runtime.env（buildRuntimeEnv），不进入 docker 参数，
// 避免密码出现在进程列表、命令日志或 describe/status 输出里。
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { posix as posixPath, win32 as win32Path } from 'node:path';

// 默认使用本地源码构建的镜像：Docker Hub 的 1.0.6/latest/edge 不含导出 API，
// 入站轮询无法工作；本地构建镜像已带 /scripts/wechat/wechat-export.sh。
export const DEFAULT_IMAGE = 'allbot-wechat-selkies:local';
export const DEFAULT_CONTAINER = 'allbot-wechat-selkies';
export const DEFAULT_USERNAME = 'abc';
export const DEFAULT_SHM_SIZE = '1g';
export const DEFAULT_RESTART_POLICY = 'unless-stopped';
export const DEFAULT_ACCOUNT_ID = 'main';
export const DEFAULT_PORTS = Object.freeze({ http: 39000, https: 39001, export: 39002 });
// 容器内端口；宿主机端口由 spec 决定，并只绑定 127.0.0.1。
export const CONTAINER_PORTS = Object.freeze({ http: 3000, https: 3001, export: 3003 });

// 判断数据目录是否使用 Windows 路径语义。测试会在 Windows 主机上模拟 Linux 配置，
// 因此不能直接依赖运行主机的 path 实现。
function isWindowsDataDir(dataDir) {
  const value = String(dataDir ?? '');
  return /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\');
}

// 数据目录内的文件路径。Windows 数据目录用 win32 语义，其它用 posix 语义。
export function dataDirFile(dataDir, name) {
  const pathImpl = isWindowsDataDir(dataDir) ? win32Path : posixPath;
  return pathImpl.join(String(dataDir), String(name));
}

// 默认数据目录（仓库外）：
// - Windows：%LOCALAPPDATA%\AllBot\runtime\wechat-selkies\<accountId>
// - Linux：${XDG_DATA_HOME:-~/.local/share}/allbot/runtime/wechat-selkies/<accountId>
// - macOS：~/Library/Application Support/AllBot/runtime/wechat-selkies/<accountId>
export function defaultDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  accountId = DEFAULT_ACCOUNT_ID,
} = {}) {
  const id = accountId || DEFAULT_ACCOUNT_ID;
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || win32Path.join(home, 'AppData', 'Local');
    return win32Path.join(base, 'AllBot', 'runtime', 'wechat-selkies', id);
  }
  if (platform === 'darwin') {
    return posixPath.join(home, 'Library', 'Application Support', 'AllBot', 'runtime', 'wechat-selkies', id);
  }
  const base = env.XDG_DATA_HOME || posixPath.join(home, '.local', 'share');
  return posixPath.join(base, 'allbot', 'runtime', 'wechat-selkies', id);
}

// 端口必须是 1..65535 的整数；字符串数字会被转换，其余一律抛错。
export function assertPort(port, name = 'port') {
  const value = typeof port === 'string' && port.trim() !== '' ? Number(port) : port;
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`${name} 必须是 1..65535 的整数，收到：${String(port)}`);
  }
  return value;
}

function defaultPuid(platform) {
  if (platform === 'win32') return 1000;
  try {
    return typeof process.getuid === 'function' ? process.getuid() : 1000;
  } catch {
    return 1000;
  }
}

function defaultPgid(platform) {
  if (platform === 'win32') return 100;
  try {
    return typeof process.getgid === 'function' ? process.getgid() : 100;
  } catch {
    return 100;
  }
}

function generatePassword(randomBytes) {
  return randomBytes(24).toString('base64url');
}

// 把调用方传入的原始配置补成完整 spec。password 缺失时用 24 字节随机数生成，
// 但调用方（prepare）应优先复用已有 runtime.env / 配置里的密码，避免重复准备时轮换。
export function normalizeRuntimeSpec(raw = {}, {
  platform = process.platform,
  env = process.env,
  home = homedir(),
  randomBytes = nodeRandomBytes,
} = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('runtime 配置必须是对象');
  }

  const accountId = raw.accountId ?? DEFAULT_ACCOUNT_ID;
  const password = typeof raw.password === 'string' && raw.password.length > 0
    ? raw.password
    : generatePassword(randomBytes);

  const spec = {
    image: raw.image ?? DEFAULT_IMAGE,
    dataDir: raw.dataDir ?? defaultDataDir({ platform, env, home, accountId }),
    containerName: raw.containerName ?? raw.container ?? DEFAULT_CONTAINER,
    httpPort: assertPort(raw.httpPort ?? DEFAULT_PORTS.http, 'httpPort'),
    httpsPort: assertPort(raw.httpsPort ?? DEFAULT_PORTS.https, 'httpsPort'),
    exportPort: assertPort(raw.exportPort ?? DEFAULT_PORTS.export, 'exportPort'),
    enableExport: raw.enableExport !== false,
    username: raw.username ?? DEFAULT_USERNAME,
    password,
    shmSize: raw.shmSize ?? DEFAULT_SHM_SIZE,
    restartPolicy: raw.restartPolicy ?? DEFAULT_RESTART_POLICY,
    // PUID/PGID 不在公开 spec 字段里，但 buildRuntimeEnv 需要；按平台固定推导。
    puid: raw.puid ?? defaultPuid(platform),
    pgid: raw.pgid ?? defaultPgid(platform),
  };

  return spec;
}

// 构造 `docker run` 的完整参数数组（含 `run`、`-d`，不含 `docker` 可执行文件本身）。
// 端口只绑 127.0.0.1；SYS_PTRACE 仅在启用导出 API 时添加。
export function buildDockerRunArgs(spec) {
  const args = [
    'run',
    '-d',
    '--name',
    spec.containerName,
    '--restart',
    spec.restartPolicy ?? DEFAULT_RESTART_POLICY,
    '--shm-size',
    spec.shmSize ?? DEFAULT_SHM_SIZE,
    '-p',
    `127.0.0.1:${spec.httpPort}:${CONTAINER_PORTS.http}`,
    '-p',
    `127.0.0.1:${spec.httpsPort}:${CONTAINER_PORTS.https}`,
    '-p',
    `127.0.0.1:${spec.exportPort}:${CONTAINER_PORTS.export}`,
    '-v',
    `${spec.dataDir}:/config`,
    '--env-file',
    dataDirFile(spec.dataDir, 'runtime.env'),
  ];

  if (spec.enableExport) {
    // 抓取微信数据库密钥需要 ptrace；只在导出启用时添加。
    args.push('--cap-add', 'SYS_PTRACE');
  }

  args.push(spec.image);
  return args;
}

// 容器环境变量。密码只在这里出现；调用方必须把内容写入 0600 的 runtime.env。
export function buildRuntimeEnv(spec) {
  return {
    PUID: String(spec.puid ?? 1000),
    PGID: String(spec.pgid ?? 100),
    TZ: 'Asia/Shanghai',
    LC_ALL: 'zh_CN.UTF-8',
    CUSTOM_USER: spec.username,
    PASSWORD: spec.password,
    AUTO_START_WECHAT: 'true',
    ENABLE_WECHAT_AUTO_LOGIN: 'true',
    ENABLE_WECHAT_EXPORT: spec.enableExport ? 'true' : 'false',
    WECHAT_EXPORT_PORT: String(CONTAINER_PORTS.export),
  };
}
