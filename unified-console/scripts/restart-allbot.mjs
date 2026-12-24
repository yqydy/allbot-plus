#!/usr/bin/env node
// 只重启 AllBot（用于渠道环境安装后让 onebot.launch / bilibili.binPath 等配置生效）。
// 其它健康服务由 start-all 自动跳过；日志写 logs/restart-allbot.log。

import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_DIR = path.resolve(
  process.env.CONSOLE_RUNTIME_DIR || path.join(ROOT, 'runtime')
);
const LOG_FILE = path.join(ROOT, 'logs', 'restart-allbot.log');
const PORT = Number(process.env.CONSOLE_ALLBOT_PORT) || 8787;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
  } catch {
    // 日志失败不影响重启
  }
  console.log(line);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, timeoutMs, intervalMs = 400) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  return false;
}

async function allbotHealthy() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      signal: AbortSignal.timeout(2500),
    });
    await response.text().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  const pidFile = path.join(RUNTIME_DIR, 'pids', 'allbot.json');
  let pid = null;
  try {
    if (existsSync(pidFile)) {
      pid = Number(JSON.parse(readFileSync(pidFile, 'utf8')).pid);
    }
  } catch {
    pid = null;
  }

  if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) {
    log(`停止 AllBot（pid ${pid}）`);
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
    }
    const stopped = await waitFor(() => !pidAlive(pid), 15000);
    if (!stopped) {
      log('AllBot 进程未在 15 秒内退出，放弃重启');
      return 1;
    }
  } else {
    log('AllBot 当前未运行（或 pid 记录已失效），直接启动');
  }
  try { unlinkSync(pidFile); } catch { /* 忽略 */ }

  log('通过 start-all.mjs --no-ui 重启缺失服务（其它健康服务会跳过）');
  const outcome = await new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'start-all.mjs'), '--no-ui'], {
      cwd: ROOT,
      env: { ...process.env, CONSOLE_RUNTIME_DIR: RUNTIME_DIR },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, output });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish({ code: null, timedOut: true });
    }, 300000);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { output += String(chunk); });
    child.stderr?.on('data', chunk => { output += String(chunk); });
    child.once('error', error => finish({ code: null, error: error.message }));
    child.once('close', code => finish({ code }));
  });

  const lines = String(outcome.output ?? '').split(/\r?\n/).filter(Boolean);
  for (const line of lines.slice(-80)) log(`start-all: ${line}`);
  if (outcome.timedOut) {
    log('start-all 超时（300 秒）');
    return 1;
  }
  if (outcome.error) {
    log(`start-all 启动失败：${outcome.error}`);
    return 1;
  }
  if (outcome.code !== 0) {
    log(`start-all 退出码 ${outcome.code}`);
    return 1;
  }
  const up = await waitFor(allbotHealthy, 30000, 500);
  if (!up) {
    log('AllBot 健康检查未通过');
    return 1;
  }
  log('AllBot 已重启并就绪');
  return 0;
}

main()
  .then(code => { process.exitCode = code; })
  .catch(error => {
    log(`重启失败：${error?.message ?? error}`);
    process.exitCode = 1;
  });
