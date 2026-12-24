// 渠道运行环境清单：读取 docs/channel-environments.md 里的 `json channel-env` 机器块，
// 检测本机依赖，缺环境时自动执行清单声明的安装命令，并把解析到的路径回写 AllBot 配置。
//
// 设计约束：
// - 清单缺失 / 解析失败只会把渠道标成「环境未知」，绝不阻塞登录；
// - 只读调用 AllBot 自带脚本（修复 QQ/NapCat、bili-cli 等外部环境），不改三个源仓库；
// - 安装命令不打印/不记录密钥；输出只保留尾部供排障；
// - 每次 ensure 串行执行，避免同时点登录触发重复下载/写配置。

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MANIFEST_PATH = fileURLToPath(
  new URL('../../../docs/channel-environments.md', import.meta.url)
);
const DEFAULT_ALLBOT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const MAX_OUTPUT = 8000;
const CONFIG_RELATIVE = path.join('runtime', 'allbot.config.json');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Windows 环境变量大小写不敏感：统一用这个函数取值。 */
function envGet(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (key in env) return env[key];
  const lower = String(key).toLowerCase();
  for (const name of Object.keys(env)) {
    if (name.toLowerCase() === lower) return env[name];
  }
  return undefined;
}

export function parseChannelManifest(markdown) {
  const text = String(markdown ?? '');
  const match = /```json[ \t]+channel-env[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(text);
  if (!match) throw new Error('未找到 ```json channel-env 清单块');
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (error) {
    throw new Error(`channel-env 清单 JSON 解析失败：${error.message}`);
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.channels)) {
    throw new Error('channel-env 清单缺少 channels 对象');
  }
  return parsed;
}

function pathDirsFromEnv(env) {
  const raw = String(envGet(env, 'PATH') ?? '');
  return raw.split(path.delimiter).map(item => item.trim()).filter(Boolean);
}

function withExt(name, ext) {
  if (path.extname(name)) return name;
  return `${name}${ext}`;
}

/** 在 PATH（和清单指定的额外目录）中解析命令的真实路径。 */
export function resolveCommandPath(name, { env = process.env, extraDirs = [] } = {}) {
  const value = String(name ?? '').trim();
  if (!value) return null;
  const hasDir = path.isAbsolute(value) || value.includes('/') || value.includes('\\');
  const exts = process.platform === 'win32'
    ? ['.exe', '.cmd', '.bat', '.com', '']
    : [''];
  const dirs = hasDir
    ? ['']
    : [...extraDirs, ...pathDirsFromEnv(env)].filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = hasDir
        ? withExt(value, ext)
        : path.join(dir, withExt(value, ext));
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch {
        // 权限或竞态错误继续找下一个候选
      }
    }
  }
  return null;
}

function buildContext({ rootDir, runtimeDir, allbotRoot, extraDirs, env, uvToolBin }) {
  const vars = {
    CONSOLE_ROOT: rootDir,
    RUNTIME_DIR: runtimeDir,
    ALLBOT_ROOT: allbotRoot,
    UV_TOOL_BIN: uvToolBin || '',
  };
  const expandEnvVar = name => String(envGet(env, name) ?? '');
  return { vars, env, expandEnvVar, extraDirs };
}

function resolveTemplates(value, ctx) {
  if (typeof value !== 'string') return value;
  let text = value;
  text = text.replace(/%([A-Za-z0-9_]+)%/g, (_m, name) => ctx.expandEnvVar(name));
  text = text.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, name) => {
    if (Object.hasOwn(ctx.vars, name)) return ctx.vars[name];
    return ctx.expandEnvVar(name);
  });
  return text;
}

function resolveExtraDirList(list, ctx) {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => resolveTemplates(item, ctx))
    .map(item => String(item ?? '').trim())
    .filter(item => item !== '' && (path.isAbsolute(item) || item.includes('/') || item.includes('\\')));
}

function tailOutput(value, max = MAX_OUTPUT) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(text.length - max) : text;
}

function quoteForDisplay(args) {
  return args.map(item => (/[\s"]/u.test(String(item)) ? JSON.stringify(String(item)) : String(item))).join(' ');
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try { child.kill(); } catch { /* 已退出 */ }
    }
  } else {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

/** 运行一个清单里的命令（不经过 shell 的 exe；Windows 的 .cmd/.bat 走 shell）。 */
export function runEnvironmentCommand(command, args, {
  cwd = process.cwd(),
  env = process.env,
  extraDirs = [],
  timeoutMs = 300000,
} = {}) {
  return new Promise(resolve => {
    const resolved = resolveCommandPath(command, { env, extraDirs })
      ?? (/\.(exe|cmd|bat|com)$/i.test(String(command)) ? String(command) : null);
    if (!resolved) {
      resolve({
        ok: false,
        code: null,
        output: '',
        error: `找不到命令：${command}`,
      });
      return;
    }
    const childEnv = { ...env };
    const currentPath = String(envGet(env, 'PATH') ?? '');
    const prefix = extraDirs.filter(Boolean);
    if (prefix.length) {
      childEnv.PATH = [...prefix, currentPath].filter(Boolean).join(path.delimiter);
    }
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
    let output = '';
    let settled = false;
    let timedOut = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, output: tailOutput(output) });
    };
    let child;
    try {
      child = spawn(resolved, args.map(item => String(item)), {
        cwd,
        env: childEnv,
        windowsHide: true,
        shell: useShell,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, code: null, output: '', error: error.message });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(1000, Number(timeoutMs) || 300000));
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { output = tailOutput(output + String(chunk)); });
    child.stderr?.on('data', chunk => { output = tailOutput(output + String(chunk)); });
    child.once('error', error => {
      finish({ ok: false, code: null, error: error.message });
    });
    child.once('close', (code, signal) => {
      if (timedOut) {
        finish({ ok: false, code, error: `命令超时（${Math.round(timeoutMs / 1000)} 秒）`, timedOut: true });
        return;
      }
      finish({
        ok: code === 0,
        code,
        signal,
        error: code === 0 ? undefined : `命令退出码 ${code ?? signal ?? '未知'}`,
      });
    });
  });
}

async function detectTcp(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const socket = connect({ host, port: Number(port) });
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(timeoutMs, () => finish(false));
  });
}

function detectQq(env) {
  const keys = [
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQ',
  ];
  for (const key of keys) {
    try {
      const output = spawnSync('reg', ['query', key, '/v', 'UninstallString'], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      if (output.status !== 0) continue;
      const match = /UninstallString\s+REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(output.stdout ?? '');
      if (!match) continue;
      const uninstall = match[1].trim().replace(/^"|"$/g, '');
      const exe = path.join(path.dirname(uninstall), 'QQ.exe');
      if (existsSync(exe)) return true;
    } catch {
      // 注册表项不存在继续下一个
    }
  }
  const candidates = [];
  for (const base of [envGet(env, 'ProgramFiles'), envGet(env, 'ProgramFiles(x86)')]) {
    if (base) candidates.push(path.join(base, 'Tencent', 'QQNT', 'QQ.exe'));
  }
  const local = envGet(env, 'LOCALAPPDATA');
  if (local) candidates.push(path.join(local, 'Programs', 'Tencent', 'QQNT', 'QQ.exe'));
  candidates.push('C:\\Program Files\\Tencent\\QQNT\\QQ.exe');
  return candidates.some(candidate => existsSync(candidate));
}

function readJsonFile(file) {
  try {
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, 'utf8');
    if (raw.trim() === '') return {};
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function valueAtPath(object, dotted) {
  let cursor = object;
  for (const part of String(dotted ?? '').split('.').filter(Boolean)) {
    if (cursor === null || cursor === undefined) return undefined;
    if (typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

function isConfiguredValue(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function setConfigPath(file, dotted, value) {
  const config = readJsonFile(file) ?? {};
  const parts = String(dotted ?? '').split('.').filter(Boolean);
  if (parts.length === 0) throw new Error('配置路径为空');
  let cursor = config;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(cursor[part])) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

/**
 * @param {{rootDir?: string, runtimeDir?: string, allbotRoot?: string,
 *   manifestPath?: string, env?: NodeJS.ProcessEnv, log?: Function,
 *   restartAllbot?: Function, extraPathDirs?: string[]}} options
 */
export function createChannelEnvironmentService(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
  const env = options.env ?? process.env;
  const configuredRuntimeDir = String(envGet(env, 'CONSOLE_RUNTIME_DIR') ?? '').trim();
  const runtimeDir = path.resolve(
    options.runtimeDir
    ?? (configuredRuntimeDir || path.join(rootDir, 'runtime'))
  );
  const configuredAllbotRoot = String(envGet(env, 'CONSOLE_ALLBOT_ROOT') ?? '').trim();
  const allbotRoot = path.resolve(
    options.allbotRoot
    ?? (configuredAllbotRoot || DEFAULT_ALLBOT_ROOT)
  );
  const manifestPath = path.resolve(
    options.manifestPath ?? path.join(rootDir, 'docs', 'channel-environments.md')
  );
  const log = typeof options.log === 'function' ? options.log : () => {};
  const restartAllbot = typeof options.restartAllbot === 'function' ? options.restartAllbot : null;
  const configuredExtraDirs = Array.isArray(options.extraPathDirs)
    ? options.extraPathDirs.map(item => path.resolve(item))
    : [];

  let manifest = null;
  let manifestError = null;
  try {
    const raw = readFileSync(manifestPath, 'utf8');
    manifest = parseChannelManifest(raw);
  } catch (error) {
    manifestError = error?.message ?? String(error);
  }

  let uvToolBin;
  let uvToolBinResolved = false;
  async function resolveUvToolBin() {
    if (uvToolBinResolved) return uvToolBin;
    uvToolBinResolved = true;
    const configured = String(envGet(env, 'UV_TOOL_BIN_DIR') ?? '').trim();
    if (configured) {
      uvToolBin = path.resolve(configured);
      return uvToolBin;
    }
    const uvPath = resolveCommandPath('uv', { env });
    if (uvPath) {
      const result = await runEnvironmentCommand(uvPath, ['tool', 'dir', '--bin'], {
        env,
        timeoutMs: 15000,
      });
      const lines = String(result.output ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const candidate = lines[lines.length - 1] ?? '';
      if (result.ok && candidate && path.isAbsolute(candidate)) {
        uvToolBin = candidate;
        return uvToolBin;
      }
    }
    const fallback = path.join(os.homedir(), '.local', 'bin');
    uvToolBin = existsSync(fallback) ? fallback : '';
    return uvToolBin;
  }

  async function resolveExtraDirs() {
    const uvBin = await resolveUvToolBin();
    const dirs = [
      ...configuredExtraDirs,
      ...(uvBin ? [uvBin] : []),
    ].filter(Boolean);
    return [...new Set(dirs)];
  }

  async function makeContext() {
    const extraDirs = await resolveExtraDirs();
    const uvBin = await resolveUvToolBin();
    return {
      ...buildContext({ rootDir, runtimeDir, allbotRoot, extraDirs, env, uvToolBin: uvBin }),
      extraDirs,
    };
  }

  async function detect(detectSpec, ctx) {
    const spec = isPlainObject(detectSpec) ? detectSpec : {};
    const type = String(spec.type ?? '');
    if (type === 'command') {
      const names = Array.isArray(spec.names) && spec.names.length ? spec.names : [];
      const extraDirs = [...ctx.extraDirs, ...resolveExtraDirList(spec.extraDirs, ctx)];
      return names.some(name => Boolean(resolveCommandPath(resolveTemplates(name, ctx), { env, extraDirs })));
    }
    if (type === 'file') {
      const file = resolveTemplates(String(spec.path ?? ''), ctx);
      return file !== '' && existsSync(path.resolve(file));
    }
    if (type === 'file-any') {
      const list = Array.isArray(spec.paths) ? spec.paths : [];
      return list.some(item => {
        const file = resolveTemplates(String(item ?? ''), ctx);
        return file !== '' && existsSync(path.resolve(file));
      });
    }
    if (type === 'config') {
      const configFile = path.join(runtimeDir, 'allbot.config.json');
      const config = readJsonFile(configFile);
      if (!config) return false;
      return isConfiguredValue(valueAtPath(config, spec.path));
    }
    if (type === 'qq') return detectQq(env);
    if (type === 'tcp') {
      const host = resolveTemplates(String(spec.host ?? '127.0.0.1'), ctx);
      const port = Number(spec.port);
      if (!Number.isFinite(port) || port <= 0) return false;
      return detectTcp(host, port, Number(spec.timeoutMs) || 1500);
    }
    if (type === 'docker') {
      const dockerPath = resolveCommandPath('docker', { env });
      if (!dockerPath) return false;
      const result = await runEnvironmentCommand(dockerPath, ['info', '--format', '{{.ServerVersion}}'], {
        env,
        timeoutMs: 6000,
      });
      return Boolean(result.ok);
    }
    if (type === 'always') return true;
    return false;
  }

  function requirementFrom(raw, presentById) {
    const id = String(raw?.id ?? '').trim() || 'requirement';
    const needs = Array.isArray(raw?.needs) ? raw.needs.map(String) : [];
    const manual = isPlainObject(raw?.manual)
      ? {
          ...(typeof raw.manual.reason === 'string' && raw.manual.reason.trim()
            ? { reason: raw.manual.reason.trim() }
            : {}),
          ...(typeof raw.manual.url === 'string' && /^https?:\/\//i.test(raw.manual.url)
            ? { url: raw.manual.url }
            : {}),
        }
      : null;
    return {
      id,
      label: String(raw?.label ?? id),
      needs,
      manual: manual && Object.keys(manual).length ? manual : null,
      install: isPlainObject(raw?.install) ? raw.install : null,
      detect: raw?.detect,
    };
  }

  async function inspect(channelId) {
    if (manifest === null) {
      return {
        channelId,
        known: false,
        ok: true,
        login: null,
        summary: '',
        notQrReason: '',
        requirements: [],
        missing: [],
        autoPreparable: false,
        manifestError: manifestError ?? '清单未加载',
      };
    }
    const entry = manifest.channels[channelId];
    if (!isPlainObject(entry)) {
      return {
        channelId,
        known: false,
        ok: true,
        login: null,
        summary: '',
        notQrReason: '',
        requirements: [],
        missing: [],
        autoPreparable: false,
      };
    }
    const ctx = await makeContext();
    const rawRequirements = Array.isArray(entry.requires) ? entry.requires : [];
    const evaluated = [];
    for (const raw of rawRequirements) {
      const requirement = requirementFrom(raw, {});
      const present = await detect(requirement.detect, ctx);
      evaluated.push({ ...requirement, present });
    }
    const presentById = new Map(evaluated.map(item => [item.id, item.present]));
    const requirements = evaluated.map(item => {
      const needsPresent = item.needs.every(id => presentById.get(id) === true);
      const rawInstall = isPlainObject(item.install) ? item.install : null;
      const installable = Boolean(rawInstall) && needsPresent;
      return {
        id: item.id,
        label: item.label,
        present: item.present,
        needs: item.needs,
        manual: item.manual,
        installable,
        ...(rawInstall
          ? {
              install: {
                ...(rawInstall.type ? { type: rawInstall.type } : {}),
                ...(rawInstall.timeoutMs ? { timeoutMs: rawInstall.timeoutMs } : {}),
                ...(rawInstall.changesAllbotConfig ? { changesAllbotConfig: true } : {}),
              },
            }
          : {}),
      };
    });
    const missing = requirements.filter(item => !item.present).map(item => ({
      id: item.id,
      label: item.label,
      reason: item.manual?.reason ?? `缺少 ${item.label}`,
      ...(item.manual?.url ? { url: item.manual.url } : {}),
      installable: item.installable,
      needs: item.needs,
    }));
    return {
      channelId,
      known: true,
      ok: missing.length === 0,
      login: typeof entry.login === 'string' ? entry.login : null,
      summary: typeof entry.summary === 'string' ? entry.summary : '',
      notQrReason: typeof entry.notQrReason === 'string' ? entry.notQrReason : '',
      requirements,
      missing,
      autoPreparable: missing.some(item => item.installable),
    };
  }

  const locks = new Map();
  function withLock(key, task) {
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tracked = run.finally(() => {
      if (locks.get(key) === tracked) locks.delete(key);
    });
    locks.set(key, tracked);
    return run;
  }

  async function executeInstall(channelId, requirement, ctx) {
    const install = requirement.install;
    if (!isPlainObject(install)) {
      return { ok: false, error: '该依赖没有自动安装命令' };
    }
    if (install.type && install.type !== 'command') {
      return { ok: false, error: `不支持的安装类型：${install.type}` };
    }
    const command = resolveTemplates(String(install.command ?? ''), ctx);
    const args = Array.isArray(install.args)
      ? install.args.map(item => resolveTemplates(String(item ?? ''), ctx))
      : [];
    if (!command) return { ok: false, error: '安装命令为空' };
    const cwd = install.cwd ? path.resolve(resolveTemplates(String(install.cwd), ctx)) : rootDir;
    const extraDirs = [...ctx.extraDirs, ...resolveExtraDirList(install.extraDirs, ctx)];
    const childEnv = { ...env };
    if (!envGet(childEnv, 'CONSOLE_RUNTIME_DIR')) {
      childEnv.CONSOLE_RUNTIME_DIR = runtimeDir;
    }
    if (!envGet(childEnv, 'CONSOLE_ROOT')) childEnv.CONSOLE_ROOT = rootDir;
    log(`安装环境 ${channelId}/${requirement.id}：${command} ${quoteForDisplay(args)}`);
    const result = await runEnvironmentCommand(command, args, {
      cwd,
      env: childEnv,
      extraDirs,
      timeoutMs: Number(install.timeoutMs) || 300000,
    });
    if (!result.ok) {
      return {
        ok: false,
        error: result.error ?? '安装命令失败',
        output: result.output,
      };
    }
    let restartRequired = Boolean(install.changesAllbotConfig);
    let configWritten;
    if (isPlainObject(install.writeConfig)) {
      const write = install.writeConfig;
      const writeDirs = [...extraDirs, ...resolveExtraDirList(write.extraDirs, ctx)];
      const targetPath = resolveCommandPath(resolveTemplates(String(write.command ?? ''), ctx), {
        env: childEnv,
        extraDirs: writeDirs,
      });
      if (!targetPath) {
        return {
          ok: false,
          error: `安装完成但找不到命令 ${write.command}，无法写入配置 ${write.path}`,
          output: result.output,
        };
      }
      try {
        setConfigPath(path.join(runtimeDir, 'allbot.config.json'), String(write.path), targetPath);
        configWritten = { path: String(write.path), value: targetPath };
        restartRequired = true;
      } catch (error) {
        return {
          ok: false,
          error: `写入 AllBot 配置失败：${error.message}`,
          output: result.output,
        };
      }
    }
    return { ok: true, output: result.output, restartRequired, configWritten };
  }

  async function ensure(channelId, {
    autoInstall = true,
    restartAfterChanges = false,
  } = {}) {
    if (manifest === null) {
      return {
        ok: true,
        skipped: true,
        inspection: await inspect(channelId),
        steps: [],
        restartRequired: false,
        restarted: false,
        changed: false,
      };
    }
    const entry = manifest.channels[channelId];
    if (!isPlainObject(entry)) {
      return {
        ok: true,
        skipped: true,
        inspection: await inspect(channelId),
        steps: [],
        restartRequired: false,
        restarted: false,
        changed: false,
      };
    }
    return withLock(channelId, async () => {
      const steps = [];
      let restartRequired = false;
      let changed = false;
      let report = await inspect(channelId);
      if (autoInstall) {
        const maxPasses = Math.max(2, (Array.isArray(entry.requires) ? entry.requires.length : 0) * 2 + 1);
        for (let pass = 0; pass < maxPasses; pass += 1) {
          if (report.ok) break;
          const target = report.requirements.find(item => !item.present && item.installable);
          if (!target) break;
          const raw = (Array.isArray(entry.requires) ? entry.requires : [])
            .find(item => String(item?.id ?? '').trim() === target.id);
          const requirement = requirementFrom(raw, {});
          const ctx = await makeContext();
          const result = await executeInstall(channelId, requirement, ctx);
          steps.push({
            id: target.id,
            label: target.label,
            ok: Boolean(result.ok),
            ...(result.ok ? { message: '已自动安装' } : { message: result.error ?? '安装失败' }),
            ...(result.output ? { output: result.output } : {}),
          });
          if (!result.ok) break;
          changed = true;
          if (result.restartRequired) restartRequired = true;
          report = await inspect(channelId);
        }
      }
      let restarted = false;
      if (restartAfterChanges && restartRequired && restartAllbot) {
        try {
          const outcome = await restartAllbot();
          restarted = outcome?.ok !== false;
          if (!restarted) log(`重启 AllBot 失败：${outcome?.error ?? '未知原因'}`);
        } catch (error) {
          log(`重启 AllBot 失败：${error?.message ?? error}`);
        }
      }
      return {
        ok: report.ok,
        skipped: false,
        inspection: report,
        steps,
        restartRequired,
        restarted,
        changed,
      };
    });
  }

  async function list() {
    const ids = manifest ? Object.keys(manifest.channels) : [];
    return Promise.all(ids.map(id => inspect(id)));
  }

  return {
    rootDir,
    runtimeDir,
    allbotRoot,
    manifestPath,
    get manifest() { return manifest; },
    get manifestError() { return manifestError; },
    entries() { return manifest ? Object.keys(manifest.channels) : []; },
    inspect,
    list,
    ensure,
    extraPathDirs: resolveExtraDirs,
  };
}

export default createChannelEnvironmentService;
