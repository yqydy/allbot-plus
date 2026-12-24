#!/usr/bin/env node
// Stop processes recorded in runtime/pids/*.json (taskkill /T /F on Windows).
// Usage: node scripts/stop-all.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isRunning as embeddedPgRunning, stopEmbeddedPg } from './pg-embedded.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_DIR = path.resolve(String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim() || path.join(ROOT, 'runtime'));
const PIDS_DIR = path.join(RUNTIME_DIR, 'pids');
const STOP_ORDER = ['ui', 'adapter', 'allbot', 'douyin-rpa', 'skybot'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message = '') {
  console.log(message);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readRecords() {
  if (!existsSync(PIDS_DIR)) return [];
  const records = [];
  for (const file of readdirSync(PIDS_DIR).filter((name) => name.endsWith('.json'))) {
    const filePath = path.join(PIDS_DIR, file);
    try {
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Number.isInteger(data.pid) && data.pid > 0) {
        records.push({ ...data, pidFile: filePath });
      } else {
        log(`[WARN] 忽略无效 pid 文件：${file}`);
        unlinkSync(filePath);
      }
    } catch (error) {
      log(`[WARN] 无法解析 pid 文件 ${file}：${error.message}`);
    }
  }
  const rank = (name) => {
    const index = STOP_ORDER.indexOf(name);
    return index === -1 ? STOP_ORDER.length : index;
  };
  records.sort((a, b) => rank(a.name) - rank(b.name) || String(a.name).localeCompare(String(b.name)));
  return records;
}

async function stopRecord(record) {
  const { name, pid, pidFile: recordPath } = record;
  if (!isPidAlive(pid)) {
    log(`[CLEAN] ${name} pid ${pid} 已不在运行`);
    try {
      unlinkSync(recordPath);
    } catch {
      // Ignore.
    }
    return { name, ok: true, reason: 'not running' };
  }

  let killed = false;
  if (process.platform === 'win32') {
    // No pipes here: restricted sandboxes reject child processes whose stdio is
    // piped (EPERM), while file/ignore stdio works.
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killed = result.status === 0;
    if (!killed) {
      const detail = result.error?.message ?? `status=${result.status ?? 'n/a'}`;
      log(`[WARN] taskkill ${name} pid ${pid} 失败：${detail}`);
      if (!result.error) {
        // taskkill exists but refused (e.g. access denied): try a direct kill.
        try {
          process.kill(pid);
          killed = true;
        } catch (error) {
          log(`[WARN] kill ${name} pid ${pid} 失败：${error.message}`);
        }
      }
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
      killed = true;
    } catch (error) {
      log(`[WARN] kill ${name} pid ${pid} 失败：${error.message}`);
    }
  }

  if (killed) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!isPidAlive(pid)) break;
      await sleep(150);
    }
  }

  if (!isPidAlive(pid)) {
    try {
      unlinkSync(recordPath);
    } catch {
      // Ignore.
    }
    log(`[STOP] ${name} pid ${pid}`);
    return { name, ok: true };
  }

  log(`[FAIL] ${name} pid ${pid} 仍在运行`);
  return { name, ok: false };
}

async function main() {
  const records = readRecords();
  const results = [];
  for (const record of records) {
    results.push(await stopRecord(record));
  }

  // 嵌入式 PostgreSQL 由 pgserver 的内置二进制以子进程运行，不在 pids/ 里，
  // 这里显式停掉（数据在 runtime/pgdata，停机安全）。
  if (embeddedPgRunning()) {
    const stopped = stopEmbeddedPg({ log });
    log(stopped.ok ? '[STOP] embedded postgres (pgserver)' : `[FAIL] embedded postgres：${stopped.reason}`);
  }

  const failed = results.filter((result) => !result.ok);
  log('');
  log(`停止完成：${results.length - failed.length} OK，${failed.length} FAIL`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`stop-all failed: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
