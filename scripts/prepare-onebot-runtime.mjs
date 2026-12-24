// 一键准备 OneBot 运行时：检测本机 QQ、下载固定版本 NapCat、写入 launch 配置。
// QQ 与 NapCat 都是外部程序，只下载/解压到仓库外，不随源码分发。
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const NAPCAT_VERSION = 'v4.18.42';
export const NAPCAT_SHA256 = '02e5ff0f79916c1e04c81c1b4590056406fb4293f1f1300c955e71fd08b2829d';
// QQ 由腾讯自动更新，不在脚本里写死版本；这里只记录已验证组合，用于提示。
export const TESTED_QQ_VERSIONS = ['9.9.33-52230'];
export const DEFAULT_MIRROR = `https://github.com/lingyezhixing/NapCatQQ/releases/download/${NAPCAT_VERSION}/NapCat.Shell.zip`;
const QQ_DOWNLOAD_PAGE = 'https://im.qq.com/pcqq/index.shtml';

export function defaultInstallDir() {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'AllBot', 'runtime', `napcat-${NAPCAT_VERSION}`);
}

export function parseArgs(argv = []) {
  const out = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) {
      out._.push(item);
      continue;
    }
    const [key, inline] = item.slice(2).split('=');
    if (inline !== undefined) {
      out[key] = inline;
      continue;
    }
    if (['help', 'force', 'dry-run'].includes(key)) {
      out[key] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${key} 缺少值`);
    out[key] = value;
    index += 1;
  }
  return out;
}

export function parseRegUninstall(text) {
  const match = String(text ?? '').match(/UninstallString\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
  return match ? match[1].trim().replace(/^"|"$/g, '') : null;
}

export function compareQqVersion(left, right) {
  const parse = (value) => {
    const match = String(value ?? '').match(/^(\d+)\.(\d+)\.(\d+)-(\d+)$/);
    return match ? match.slice(1).map(Number) : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

// 读取 QQ 安装目录里的 versions/<版本>/resources/app/package.json，拿真实版本号。
export function describeQq(exe) {
  const root = dirname(exe);
  const versionsDir = join(root, 'versions');
  let version = null;
  if (existsSync(versionsDir)) {
    const candidates = readdirSync(versionsDir)
      .filter((name) => /^\d+\.\d+\.\d+-\d+$/.test(name))
      .sort(compareQqVersion)
      .reverse();
    for (const name of candidates) {
      const manifest = join(versionsDir, name, 'resources', 'app', 'package.json');
      if (!existsSync(manifest)) continue;
      try {
        version = JSON.parse(readFileSync(manifest, 'utf8')).version ?? name;
        break;
      } catch {
        // 损坏的 manifest 继续找下一个版本
      }
    }
  }
  if (!version) {
    const manifest = join(root, 'resources', 'app', 'package.json');
    if (existsSync(manifest)) {
      try {
        version = JSON.parse(readFileSync(manifest, 'utf8')).version ?? null;
      } catch {
        version = null;
      }
    }
  }
  return { exe, root, version, versionsDir: existsSync(versionsDir) ? versionsDir : null };
}

export function findQq({ qq = null } = {}) {
  if (qq) {
    const candidate = resolve(qq);
    const exe = candidate.toLowerCase().endsWith('.exe') ? candidate : join(candidate, 'QQ.exe');
    if (!existsSync(exe)) throw new Error(`指定的 QQ 不存在：${exe}`);
    return describeQq(exe);
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const registryKeys = [
      'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
      'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
      'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
    ];
    for (const key of registryKeys) {
      try {
        const output = execFileSync('reg', ['query', key, '/v', 'UninstallString'], {
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const uninstall = parseRegUninstall(output);
        if (uninstall) candidates.push(join(dirname(uninstall), 'QQ.exe'));
      } catch {
        // 注册表项不存在，继续找下一个位置
      }
    }
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) candidates.push(join(base, 'Tencent', 'QQNT', 'QQ.exe'));
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'Tencent', 'QQNT', 'QQ.exe'));
    }
    candidates.push('C:\\Program Files\\Tencent\\QQNT\\QQ.exe');
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return describeQq(candidate);
  }
  return null;
}

export function uinFromLaunch(launch) {
  const args = Array.isArray(launch?.args) ? launch.args : [];
  const index = args.indexOf('-q');
  return index >= 0 && args[index + 1] !== undefined ? String(args[index + 1]) : null;
}

export function buildLaunchSpec({ installDir, qqExe, uin = null, elevate = process.platform === 'win32' }) {
  const dir = resolve(installDir);
  // 官方 launcher.bat 会自己设置 NAPCAT_*、从注册表找 QQ 并启动；比直接拼参数稳定。
  const args = ['/c', join(dir, 'launcher.bat')];
  if (uin) args.push('-q', String(uin));
  return {
    command: 'cmd.exe',
    args,
    cwd: dir,
    ...(elevate ? { elevate: true } : {}),
  };
}

export function applyOnebotLaunch(config, {
  accountId = 'qq-main',
  launch,
  wsUrl = 'ws://127.0.0.1:3001',
  httpUrl = 'http://127.0.0.1:3000',
} = {}) {
  const next = structuredClone(config ?? {});
  if (!next.onebot || typeof next.onebot !== 'object' || Array.isArray(next.onebot)) next.onebot = {};
  if (!Array.isArray(next.onebot.accounts)) next.onebot.accounts = [];
  let account = next.onebot.accounts.find((item) => item?.id === accountId);
  if (!account) {
    account = { id: accountId };
    next.onebot.accounts.push(account);
  }
  account.wsUrl ??= wsUrl;
  account.httpUrl ??= httpUrl;
  account.launch = launch;
  return { config: next, account };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function downloadArchive({ mirror, dest }) {
  if (existsSync(dest)) {
    const buffer = readFileSync(dest);
    if (sha256(buffer) === NAPCAT_SHA256) {
      console.log(`复用已下载的安装包：${dest}`);
      return;
    }
    rmSync(dest, { force: true });
  }
  console.log(`下载 NapCat ${NAPCAT_VERSION}…`);
  const response = await fetch(mirror, { redirect: 'follow' });
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  const hash = sha256(buffer);
  if (hash !== NAPCAT_SHA256) {
    throw new Error(`SHA256 校验失败：期望 ${NAPCAT_SHA256}，实际 ${hash}`);
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, buffer);
  console.log(`安装包已校验：${dest}`);
}

function extractArchive(archive, target) {
  if (process.platform !== 'win32') {
    throw new Error('一键准备目前只支持 Windows；Linux 请按 NapCat 文档手动安装');
  }
  mkdirSync(target, { recursive: true });
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const script = `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(target)} -Force`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`解压失败（退出码 ${result.status}）`);
}

function verifyInstall(dir) {
  for (const name of ['NapCatWinBootMain.exe', 'NapCatWinBootHook.dll', 'napcat.mjs', 'qqnt.json']) {
    if (!existsSync(join(dir, name))) throw new Error(`安装目录缺少 ${name}：${dir}`);
  }
}

function readConfigFile(file) {
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, 'utf8');
  return raw.trim() === '' ? {} : JSON.parse(raw);
}

function writeConfigFile(file, config) {
  const body = `${JSON.stringify(config, null, 2)}\n`;
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, body, { mode: 0o600 });
  renameSync(temp, file);
}

function printHelp() {
  console.log(`用法：node scripts/prepare-onebot-runtime.mjs [选项]

  --qq <路径>          QQ.exe 或其安装目录；默认从注册表和常见目录查找
  --install-dir <目录> NapCat 安装目录，默认 %LOCALAPPDATA%\\AllBot\\runtime\\napcat-${NAPCAT_VERSION}
  --archive <zip>      使用本地 NapCat.Shell.zip，不联网下载
  --mirror <url>       覆盖下载地址
  --config <文件>      写入的配置，默认仓库根目录 allbot.config.json
  --account <id>       OneBot 账号 id，默认沿用配置里的第一个账号
  --uin <QQ号>         固定快速登录 QQ 号（写成 -q <uin>），默认沿用已有配置
  --force              安装目录已存在时重新下载并解压
  --dry-run            只检测并打印计划，不下载、不写配置
  --help               显示本帮助

QQ 必须通过腾讯官方安装包安装（${QQ_DOWNLOAD_PAGE}）；NapCat 由本脚本下载并校验。`);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return 0;
  }

  const configFile = resolve(options.config ?? join(ROOT, 'allbot.config.json'));
  const installDir = resolve(options['install-dir'] ?? defaultInstallDir());
  const qq = findQq({ qq: options.qq ?? null });
  if (!qq) {
    console.error('未找到 QQ。请先安装腾讯官方 QQ：');
    console.error(`  ${QQ_DOWNLOAD_PAGE}`);
    return 2;
  }
  console.log(`QQ：${qq.version ?? '未知版本'}（${qq.exe}）`);
  if (qq.version && !TESTED_QQ_VERSIONS.includes(qq.version)) {
    console.warn(
      `注意：QQ ${qq.version} 不在已验证组合中（NapCat ${NAPCAT_VERSION} 已验证 ${TESTED_QQ_VERSIONS.join('、')}）。`
      + '脚本仍会继续；若协议端启动失败，请升级 QQ 或 NapCat。',
    );
  }

  const config = readConfigFile(configFile);
  const existing = config.onebot?.accounts?.find((item) => item?.id === (options.account ?? config.onebot?.accounts?.[0]?.id));
  const accountId = options.account ?? existing?.id ?? config.onebot?.accounts?.[0]?.id ?? 'qq-main';
  const uin = options.uin ?? uinFromLaunch(existing?.launch);
  const launch = buildLaunchSpec({ installDir, qqExe: qq.exe, uin });

  console.log(`NapCat：${NAPCAT_VERSION} -> ${installDir}`);
  console.log(`配置：${configFile}（账号 ${accountId}${uin ? `，快速登录 ${uin}` : ''}）`);
  if (options['dry-run']) {
    console.log(JSON.stringify({ launch }, null, 2));
    return 0;
  }

  const installed = existsSync(join(installDir, 'NapCatWinBootMain.exe'));
  if (!installed || options.force) {
    const archive = options.archive
      ? resolve(options.archive)
      : join(ROOT, 'temp', 'napcat-upgrade', `NapCat.Shell-${NAPCAT_VERSION}.zip`);
    if (options.archive) {
      const hash = sha256(readFileSync(archive));
      if (hash !== NAPCAT_SHA256) throw new Error(`本地安装包 SHA256 不匹配：${hash}`);
    } else {
      await downloadArchive({ mirror: options.mirror ?? DEFAULT_MIRROR, dest: archive });
    }
    extractArchive(archive, installDir);
  } else {
    console.log('安装目录已存在，跳过下载（--force 可重新解压）');
  }
  verifyInstall(installDir);

  const merged = applyOnebotLaunch(config, { accountId, launch });
  // 顶层 launch 让“还没有账号”时也能一键启动；账号级 launch 仍优先。
  merged.config.onebot.launch ??= launch;
  writeConfigFile(configFile, merged.config);
  console.log('已写入 launch 配置。下一步：打开 Web「渠道账号」，点「启动协议端」，UAC 点「是」，再用手机 QQ 扫码。');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`准备失败：${error.message}`);
    process.exitCode = 1;
  });
}
