#!/usr/bin/env node
// Embedded PostgreSQL 16 + pgvector, using the `pgserver` wheel's bundled binaries.
//
// Why this exists: the knowledge base only needs a small pgvector database, but
// Docker + `pgvector/pgvector:pg16` costs 647MB of image and a whole desktop
// runtime. `pgserver` (pip, 12.2MB wheel) ships PostgreSQL 16.2 plus the
// `vector` extension, so we can run the exact same backend as a plain child
// process with a fixed port and a data directory under `runtime/`.
//
// Binary resolution order (first hit wins):
//   1. CONSOLE_PG_BIN
//   2. <kit>/.venv/Lib/site-packages/pgserver/pginstall/bin
//   3. <kit>/.venv/lib/python3.*/site-packages/pgserver/pginstall/bin (posix layout)
//
// Usage:
//   node scripts/pg-embedded.mjs status|init|start|stop|ensure
// Env:
//   CONSOLE_RUNTIME_DIR       runtime root (default <console>/runtime); used when CONSOLE_PG_EMBEDDED_DIR is unset
//   CONSOLE_PG_EMBEDDED_DIR   data directory (default runtime/pgdata)
//   CONSOLE_PG_EMBEDDED_PORT  TCP port        (default 55433)
//   CONSOLE_PG_EMBEDDED_DB    database name   (default skybot)
//   CONSOLE_KIT_DIR           SkyBot kit directory (default ./skybot-kit)

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_DIR = path.resolve(String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim() || path.join(ROOT, 'runtime'));

export const PG_HOST = '127.0.0.1';
export const PG_PORT = Number(process.env.CONSOLE_PG_EMBEDDED_PORT) || 55433;
export const PG_DATABASE = String(process.env.CONSOLE_PG_EMBEDDED_DB ?? 'skybot');
export const PG_USER = 'postgres';
export const PGDATA = path.resolve(
  process.env.CONSOLE_PG_EMBEDDED_DIR ?? path.join(RUNTIME_DIR, 'pgdata'),
);

const LOG_FILE = path.join(ROOT, 'logs', 'pg-embedded.log');
const CMD_OUT = path.join(RUNTIME_DIR, 'temp', 'pg-embedded.cmd.out');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultLog(message = '') {
  console.log(message);
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // Logging must never break the bootstrap.
  }
}

/** Locate the pgserver `pginstall/bin` directory, or null. */
export function resolvePgBin() {
  const explicit = String(process.env.CONSOLE_PG_BIN ?? '').trim();
  if (explicit) return existsSync(explicit) ? explicit : null;

  const kitCandidates = [
    process.env.CONSOLE_KIT_DIR,
    path.join(ROOT, 'skybot-kit'),
  ].filter(Boolean);

  for (const kitDir of kitCandidates) {
    const venv = path.join(kitDir, '.venv');
    const win = path.join(venv, 'Lib', 'site-packages', 'pgserver', 'pginstall', 'bin');
    if (existsSync(win)) return win;
    const libDir = path.join(venv, 'lib');
    if (existsSync(libDir)) {
      for (const entry of readdirSync(libDir)) {
        const posix = path.join(libDir, entry, 'site-packages', 'pgserver', 'pginstall', 'bin');
        if (existsSync(posix)) return posix;
      }
    }
  }
  return null;
}

/**
 * Run one binary with stdout/stderr redirected to a file (restricted sandboxes
 * reject piped stdio), returning the exit status plus captured output.
 */
function exe(bin, name) {
  return path.join(bin, process.platform === 'win32' ? `${name}.exe` : name);
}

function run(bin, args, { log = defaultLog, label = '', timeoutMs = 120_000, cwd = ROOT } = {}) {
  try {
    mkdirSync(path.dirname(CMD_OUT), { recursive: true });
  } catch {
    // Ignore: the binary reports its own error below.
  }
  const fd = openSync(CMD_OUT, 'w');
  let result;
  try {
    result = spawnSync(bin, args, {
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      timeout: timeoutMs,
      cwd,
    });
  } finally {
    closeSync(fd);
  }
  let output = '';
  try {
    output = readFileSync(CMD_OUT, 'utf8').trim();
  } catch {
    // Ignore.
  }
  const timedOut = result.error?.code === 'ETIMEDOUT';
  if (label) {
    const head = output.split(/\r?\n/).slice(-1)[0] ?? '';
    log(`  ${label} -> ${timedOut ? 'timeout' : result.status}${head ? ` (${head.slice(0, 160)})` : ''}`);
  }
  return { status: result.status, output, timedOut, error: result.error };
}

export function isInitialized() {
  return existsSync(path.join(PGDATA, 'PG_VERSION'));
}

/** `pg_ctl status` → true when the cluster in PGDATA is running. */
export function isRunning({ bin = resolvePgBin(), log } = {}) {
  if (!bin || !isInitialized()) return false;
  const result = run(exe(bin, 'pg_ctl'), ['-D', PGDATA, 'status'], { log, timeoutMs: 20_000 });
  return result.status === 0;
}

function initdb(bin, log) {
  mkdirSync(PGDATA, { recursive: true });
  log(`[INIT] 初始化嵌入式 PostgreSQL 数据目录：${PGDATA}`);
  const result = run(exe(bin, 'initdb'), [
    '-D', PGDATA,
    '-U', PG_USER,
    '--auth=trust',
    '-E', 'UTF8',
    '--locale=C',
  ], { log, label: 'initdb', timeoutMs: 180_000 });
  if (result.status !== 0 || !isInitialized()) {
    throw Object.assign(new Error(`initdb 失败：${result.output || result.error?.message || result.status}`), {
      code: 'PG_INITDB_FAILED',
    });
  }
}

function startCluster(bin, log) {
  log(`[INIT] 启动嵌入式 PostgreSQL（${PG_HOST}:${PG_PORT}，数据 ${PGDATA}）`);
  const result = run(exe(bin, 'pg_ctl'), [
    '-D', PGDATA,
    '-l', path.join(PGDATA, 'server.log'),
    '-o', `-p ${PG_PORT}`,
    '-o', `-h ${PG_HOST}`,
    '-w',
    'start',
  ], { log, label: 'pg_ctl start', timeoutMs: 120_000 });
  if (result.status !== 0) {
    throw Object.assign(new Error(`pg_ctl start 失败：${result.output || result.error?.message || result.status}`), {
      code: 'PG_START_FAILED',
    });
  }
}

async function waitReady(bin, log, timeoutMs = 60_000) {
  const startedAt = Date.now();
  let last = '';
  while (Date.now() - startedAt < timeoutMs) {
    const result = run(exe(bin, 'pg_isready'), [
      '-h', PG_HOST, '-p', String(PG_PORT), '-U', PG_USER,
    ], { timeoutMs: 15_000 });
    if (result.status === 0) return true;
    last = result.output;
    await sleep(700);
  }
  log(`[WARN] pg_isready 超时：${last || 'no output'}`);
  return false;
}

function psql(bin, database, sql, { log, timeoutMs = 60_000 } = {}) {
  return run(exe(bin, 'psql'), [
    '-h', PG_HOST, '-p', String(PG_PORT), '-U', PG_USER, '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-tAc', sql,
  ], { log, timeoutMs });
}

function ensureDatabaseAndExtension(bin, log) {
  const exists = psql(bin, 'postgres', `select 1 from pg_database where datname='${PG_DATABASE}'`, { log });
  const present = (exists.output ?? '').trim() === '1';
  if (!present) {
    log(`[INIT] 创建数据库 ${PG_DATABASE}`);
    const created = run(exe(bin, 'createdb'), [
      '-h', PG_HOST, '-p', String(PG_PORT), '-U', PG_USER, PG_DATABASE,
    ], { log, label: 'createdb' });
    if (created.status !== 0) {
      throw Object.assign(new Error(`createdb 失败：${created.output || created.status}`), { code: 'PG_CREATEDB_FAILED' });
    }
  }
  const ext = psql(bin, PG_DATABASE, 'create extension if not exists vector', { log, timeoutMs: 120_000 });
  if (ext.status !== 0) {
    throw Object.assign(new Error(`创建 vector 扩展失败：${ext.output || ext.status}`), { code: 'PG_EXTENSION_FAILED' });
  }
  const version = psql(bin, PG_DATABASE, "select extversion from pg_extension where extname='vector'", { log });
  log(`[OK  ] pgvector 就绪：${PG_HOST}:${PG_PORT}/${PG_DATABASE}（extension ${(version.output ?? '').trim() || '?'}）`);
}

/** Make sure the embedded cluster is initialized, running and has pgvector. */
export async function ensureEmbeddedPg({ log = defaultLog } = {}) {
  const bin = resolvePgBin();
  if (!bin) {
    return {
      ok: false,
      reason: '未找到 pgserver 内置的 PostgreSQL 二进制：先 `uv pip install pgserver --python <kit>/.venv/Scripts/python.exe`，'
        + '或用 CONSOLE_PG_BIN 指向 pginstall/bin',
    };
  }
  try {
    if (!isInitialized()) initdb(bin, log);
    if (isRunning({ bin, log })) {
      // A cluster started on another port would not answer on PG_PORT.
      const ready = await waitReady(bin, log, 3_000);
      if (!ready) {
        log('[INIT] 已有集群但端口不匹配，重启到目标端口');
        stopEmbeddedPg({ log });
        startCluster(bin, log);
      } else {
        log(`[SKIP] 嵌入式 PostgreSQL 已在运行（${PG_HOST}:${PG_PORT}）`);
      }
    } else {
      startCluster(bin, log);
    }
    if (!(await waitReady(bin, log))) {
      return { ok: false, reason: `嵌入式 PostgreSQL 未在 60s 内就绪（端口 ${PG_PORT}）` };
    }
    ensureDatabaseAndExtension(bin, log);
    return { ok: true, host: PG_HOST, port: PG_PORT, database: PG_DATABASE, dataDir: PGDATA };
  } catch (error) {
    return { ok: false, reason: error?.message ?? String(error) };
  }
}

/** Stop the embedded cluster (no-op when it is not running). */
export function stopEmbeddedPg({ log = defaultLog } = {}) {
  const bin = resolvePgBin();
  if (!bin || !isInitialized()) return { ok: true, reason: '未初始化，无需停止' };
  if (!isRunning({ bin })) return { ok: true, reason: '未运行' };
  const result = run(exe(bin, 'pg_ctl'), [
    '-D', PGDATA, '-m', 'fast', '-w', 'stop',
  ], { log, label: 'pg_ctl stop', timeoutMs: 60_000 });
  return { ok: result.status === 0, reason: result.output || '' };
}

/** Small status summary for humans. */
export function embeddedStatus() {
  const bin = resolvePgBin();
  return {
    bin: bin ?? null,
    dataDir: PGDATA,
    initialized: isInitialized(),
    running: isRunning({ bin }),
    host: PG_HOST,
    port: PG_PORT,
    database: PG_DATABASE,
  };
}

async function main() {
  const action = String(process.argv[2] ?? 'status').toLowerCase();
  if (action === 'status') {
    console.log(JSON.stringify(embeddedStatus(), null, 2));
    return;
  }
  if (action === 'stop') {
    const result = stopEmbeddedPg();
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (action === 'init') {
    const bin = resolvePgBin();
    if (!bin) {
      console.error('[FAIL] 未找到 pgserver 的 PostgreSQL 二进制');
      process.exitCode = 1;
      return;
    }
    if (!isInitialized()) initdb(bin, defaultLog);
    console.log('initialized', PGDATA);
    return;
  }
  // start / ensure
  const result = await ensureEmbeddedPg();
  if (!result.ok) {
    console.error(`[WARN] ${result.reason}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`pg-embedded failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
