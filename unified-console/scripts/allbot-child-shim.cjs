// Preloaded into the unified-console AllBot instance via NODE_OPTIONS.
// 1) 默认给非 shell 子进程加 windowsHide，避免每次账号状态检测 spawn douyin-bridge/bili/catbus
//    时在桌面上闪出命令行窗口（AllBot 原版由用户自己的终端启动，子进程继承控制台，不会弹窗）。
// 2) 把抖音 bridge 子进程的 stderr 与退出码追加到日志，排查长驻 listen 进程为何退出。
'use strict';

const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const moduleApi = require('node:module');

const LOG_FILE = String(process.env.CONSOLE_CHILD_SHIM_LOG || '').trim();
const LOG_ALL = process.env.CONSOLE_CHILD_SHIM_LOG_ALL === '1';
const SHIM_DIR = __dirname;
const FORCE_RPA_SCRIPT = path.join(SHIM_DIR, 'douyin-bridge-quote-force-rpa.mjs');
const QUOTE_UNAVAILABLE_SCRIPT = path.join(SHIM_DIR, 'douyin-rpa-unavailable.mjs');
const EDGE_RPA_DAEMON = path.join(SHIM_DIR, 'douyin-edge-rpa.mjs');
const SHELL_HOSTS = new Set([
  'powershell.exe', 'pwsh.exe', 'cmd.exe', 'cmd',
  'wt.exe', 'conhost.exe', 'bash.exe', 'wsl.exe',
]);

function logLine(text) {
  if (!LOG_FILE) return;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${text}\n`, 'utf8');
  } catch {
    // 日志失败不影响业务
  }
}

function isDouyinBridge(args) {
  return Array.isArray(args) && args.some(item =>
    typeof item === 'string' && /douyin-bridge[\\/]index\.mjs$/i.test(item));
}

function shouldLog(args) {
  return LOG_ALL || isDouyinBridge(args);
}

function describe(command, args) {
  const parts = [command, ...(Array.isArray(args) ? args : [])]
    .filter(item => typeof item === 'string')
    .slice(0, 4)
    .join(' ');
  return parts.length > 220 ? `${parts.slice(0, 220)}…` : parts;
}

function attachLogging(child, command, args) {
  if (!child) return;
  const label = `pid=${child.pid ?? '?'} ${describe(command, args)}`;
  logLine(`start ${label}`);
  try {
    if (child.stderr) {
      child.stderr.on('data', chunk => {
        const text = String(chunk).replace(/\s+/g, ' ').trim();
        if (text) logLine(`stderr ${label} :: ${text.slice(0, 1200)}`);
      });
    }
  } catch {
    // stderr 可能已被调用方消费
  }
  child.once('exit', (code, signal) => {
    logLine(`exit code=${code} signal=${signal ?? '-'} ${label}`);
  });
  child.once('error', error => {
    logLine(`error ${label} :: ${error?.message ?? error}`);
  });
}

function shouldHide(command) {
  const base = path.basename(String(command ?? '')).toLowerCase();
  return base !== '' && !SHELL_HOSTS.has(base);
}

function isQuoteFallback(text) {
  return typeof text === 'string' && text.startsWith('「引用');
}

/** 引用任务由适配层发送前写入；没有任务时保持原流程，避免拦截普通消息。 */
function hasPendingQuoteJob(text) {
  if (!isQuoteFallback(text)) return false;
  const jobsDir = process.env.CONSOLE_QUOTE_JOBS_DIR
    || path.join(SHIM_DIR, '..', 'runtime', 'douyin-quote-jobs');
  try {
    for (const fileName of fs.readdirSync(jobsDir)) {
      if (!fileName.endsWith('.json')) continue;
      let job;
      try {
        job = JSON.parse(fs.readFileSync(path.join(jobsDir, fileName), 'utf8'));
      } catch {
        continue;
      }
      if (!job || job.channel !== 'douyin') continue;
      if (typeof job.bodyText !== 'string' || job.bodyText === '') continue;
      if (text.length <= job.bodyText.length || !text.endsWith(job.bodyText)) continue;
      const createdAt = Date.parse(String(job.createdAt ?? ''));
      if (Number.isFinite(createdAt) && Date.now() - createdAt > 5 * 60 * 1000) continue;
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function rewriteDouyinArgs(args) {
  if (!Array.isArray(args)) return args;
  const bridgeIndex = args.findIndex(item =>
    typeof item === 'string' && /douyin-bridge[\\/]index\.mjs$/i.test(item));
  if (bridgeIndex >= 0) {
    const command = String(args[bridgeIndex + 1] ?? '');
    if (command === 'send') {
      const textIndex = args.indexOf('--text');
      const text = textIndex >= 0 ? String(args[textIndex + 1] ?? '') : '';
      const hasMedia = args.includes('--image') || args.includes('--file');
      if (!hasMedia && hasPendingQuoteJob(text)) {
        logLine(`quote-dispatch: 抖音引用消息交给 RPA（textLen=${text.length}）`);
        return [FORCE_RPA_SCRIPT];
      }
    }
    return args;
  }
  // AllBot provider 想启动自带 Chrome RPA daemon 时，改为启动统一控制台的 Edge/Chrome RPA。
  if (args.some(item => typeof item === 'string'
    && /[\\/]scripts[\\/]douyin-rpa[\\/]daemon\.mjs$/i.test(item))) {
    if (fs.existsSync(EDGE_RPA_DAEMON)) {
      logLine('rpa-daemon: 由统一控制台 Edge/Chrome RPA 接管');
      return [EDGE_RPA_DAEMON];
    }
  }
  // provider 的一次性网页版兜底会发「引用 …」降级文本：引用任务存在时绝不静默降级。
  if (args.some(item => typeof item === 'string'
    && /[\\/]scripts[\\/]douyin-rpa[\\/]send\.mjs$/i.test(item))) {
    const textIndex = args.indexOf('--text');
    const text = textIndex >= 0 ? String(args[textIndex + 1] ?? '') : '';
    if (isQuoteFallback(text)) {
      logLine(`rpa-send: 拒绝抖音引用文本降级（textLen=${text.length}）`);
      return [QUOTE_UNAVAILABLE_SCRIPT];
    }
  }
  return args;
}

const originalSpawn = cp.spawn;
cp.spawn = function patchedSpawn(command, args, options) {
  const hasArgsArray = Array.isArray(args);
  const sourceOptions = hasArgsArray ? options : args;
  const opts = sourceOptions && typeof sourceOptions === 'object' ? { ...sourceOptions } : {};
  if (shouldHide(command) && opts.windowsHide === undefined) opts.windowsHide = true;
  const realArgs = rewriteDouyinArgs(hasArgsArray ? args : []);
  const child = hasArgsArray
    ? originalSpawn.call(this, command, realArgs, opts)
    : (sourceOptions !== undefined && typeof sourceOptions === 'object'
      ? originalSpawn.call(this, command, opts)
      : originalSpawn.call(this, command));
  try {
    if (shouldLog(realArgs)) attachLogging(child, command, realArgs);
  } catch {
    // 日志失败不影响返回
  }
  return child;
};

const originalSpawnSync = cp.spawnSync;
cp.spawnSync = function patchedSpawnSync(command, args, options) {
  const hasArgsArray = Array.isArray(args);
  const sourceOptions = hasArgsArray ? options : args;
  const opts = sourceOptions && typeof sourceOptions === 'object' ? { ...sourceOptions } : {};
  if (shouldHide(command) && opts.windowsHide === undefined) opts.windowsHide = true;
  return hasArgsArray
    ? originalSpawnSync.call(this, command, args, opts)
    : (sourceOptions !== undefined && typeof sourceOptions === 'object'
      ? originalSpawnSync.call(this, command, opts)
      : originalSpawnSync.call(this, command));
};

try {
  if (typeof moduleApi.syncBuiltinESMExports === 'function') {
    moduleApi.syncBuiltinESMExports();
  }
} catch {
  // 旧版 Node 没有该 API 时，CommonJS 调用方仍生效
}
