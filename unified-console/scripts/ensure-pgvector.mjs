#!/usr/bin/env node
// Optional embedded PostgreSQL + pgvector bootstrap for deployments that
// explicitly choose `vdb.use: pgvector` (cloud / shared PostgreSQL).
//
// Local deployments default to the SQLite vector backend (`vdb.use: sqlite`,
// see skybot-kit `pkg/vector/vdbs/sqlite_db.py`) and never start PostgreSQL.
// start-all only calls this script when the selected backend is pgvector and
// does not use a managed/shared PostgreSQL.
//
// What it does (all degradable, never blocks the other services):
//   1. probe Docker; when unavailable, warn and leave the config alone;
//   2. ensure the loopback-only `unified-pgvector` container is running
//      (pull the image from Docker Hub, falling back to the daocloud mirror this
//      host can reach when registry-1.docker.io is blocked);
//   3. wait until PostgreSQL answers `pg_isready`;
//   4. switch `vdb.use` from the local default (`sqlite`) to `pgvector` in
//      `runtime/skybot/data/config.yaml` (an explicit other backend is preserved).
//
// Usage: node scripts/ensure-pgvector.mjs
// Exit code 0 when pgvector is ready (or already explicitly configured),
// 1 when Docker/pgvector is unavailable. `start-all` only warns on failure.

import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PGDATA as EMBEDDED_PGDATA,
  PG_DATABASE as EMBEDDED_DATABASE,
  PG_HOST as EMBEDDED_HOST,
  PG_PORT as EMBEDDED_PORT,
  ensureEmbeddedPg,
} from './pg-embedded.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_DIR = path.resolve(String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim() || path.join(ROOT, 'runtime'));

export const CONTAINER_NAME = 'unified-pgvector';
export const IMAGE = 'pgvector/pgvector:pg16';
/** Docker Hub is unreachable from this host; the daocloud mirror serves the same image. */
export const MIRROR_IMAGE = 'docker.m.daocloud.io/pgvector/pgvector:pg16';
export const KB_HOST = '127.0.0.1';
export const KB_PORT = 55432;
export const KB_DATABASE = 'skybot';
export const KB_USER = 'postgres';
export const KB_PASSWORD = String(process.env.CONSOLE_PGVECTOR_PASSWORD ?? 'postgres');

/**
 * Vector backend engine:
 *   - `embedded` (default): PostgreSQL 16 + pgvector from the `pgserver` wheel,
 *     data under `runtime/pgdata`, no Docker.
 *   - `docker`: the legacy `unified-pgvector` container on 55432.
 */
export const VDB_ENGINE = String(process.env.CONSOLE_VDB_ENGINE ?? 'embedded').toLowerCase();
/** Ports this project manages; used to decide whether a config value may be rewritten. */
export const MANAGED_PORTS = new Set([String(KB_PORT), String(EMBEDDED_PORT)]);

const LOG_FILE = path.join(ROOT, 'logs', 'pgvector-bootstrap.log');
const CMD_OUT = path.join(RUNTIME_DIR, 'temp', 'pgvector-docker.out');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultLog(message = '') {
  console.log(message);
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // Logging must never fail the bootstrap.
  }
}

/**
 * Run one docker command without pipes (restricted sandboxes reject piped stdio;
 * this repo's scripts always redirect child output to files). Returns the exit
 * status plus whatever the command wrote to its combined stdout/stderr file.
 */
function docker(args, log, { timeoutMs = 180_000 } = {}) {
  try {
    mkdirSync(path.dirname(CMD_OUT), { recursive: true });
  } catch {
    // Ignore: docker will fail with its own message if the temp dir is unusable.
  }
  const fd = openSync(CMD_OUT, 'w');
  let result;
  try {
    result = spawnSync('docker', args, {
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      timeout: timeoutMs,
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
  const status = result.status;
  const firstLine = output.split(/\r?\n/)[0] ?? '';
  const timedOut = result.error?.code === 'ETIMEDOUT';
  log(`[DOCKER] docker ${args.join(' ')} -> ${timedOut ? 'timeout' : status ?? 'error'}${firstLine ? ` (${firstLine.slice(0, 200)})` : ''}`);
  return { status, output, timedOut, error: result.error };
}

function dockerAvailable(log) {
  const result = docker(['version', '--format', '{{.Server.Version}}'], log, { timeoutMs: 20_000 });
  if (result.status !== 0) {
    log(`[WARN] Docker 不可用：${result.output || result.error?.message || 'docker version 失败'}`);
    return false;
  }
  return true;
}

function containerStatus(log) {
  const result = docker(['inspect', '-f', '{{.State.Status}}', CONTAINER_NAME], log, { timeoutMs: 20_000 });
  if (result.status !== 0) return null;
  return result.output.split(/\r?\n/)[0]?.trim() || null;
}

function imageExists(image, log) {
  return docker(['image', 'inspect', image], log, { timeoutMs: 20_000 }).status === 0;
}

function ensureImage(log) {
  if (imageExists(IMAGE, log)) return true;
  log(`[INIT] 拉取 ${IMAGE}（Docker Hub）…`);
  if (docker(['pull', IMAGE], log).status === 0) return true;
  log(`[WARN] Docker Hub 拉取失败，改用镜像源 ${MIRROR_IMAGE}`);
  if (docker(['pull', MIRROR_IMAGE], log).status !== 0) {
    log('[FAIL] 镜像拉取失败（Docker Hub 与镜像源均不可用）');
    return false;
  }
  const tag = docker(['tag', MIRROR_IMAGE, IMAGE], log);
  if (tag.status !== 0) {
    log('[FAIL] 镜像 tag 失败');
    return false;
  }
  return imageExists(IMAGE, log);
}

async function waitForReady(log, timeoutMs = 90_000) {
  const startedAt = Date.now();
  let last = '';
  while (Date.now() - startedAt < timeoutMs) {
    const result = docker(
      ['exec', CONTAINER_NAME, 'pg_isready', '-U', KB_USER, '-h', '127.0.0.1', '-p', '5432'],
      log,
      { timeoutMs: 15_000 },
    );
    if (result.status === 0) return true;
    last = result.output;
    await sleep(1_000);
  }
  log(`[WARN] pg_isready 超时：${last || 'no output'}`);
  return false;
}

/**
 * Ensure the container exists, is running and PostgreSQL accepts connections.
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
export async function ensurePgvector({ log = defaultLog } = {}) {
  if (VDB_ENGINE === 'embedded') {
    const result = await ensureEmbeddedPg({ log });
    if (!result.ok) return { ok: false, engine: 'embedded', reason: result.reason };
    return { ok: true, engine: 'embedded', host: EMBEDDED_HOST, port: EMBEDDED_PORT, database: EMBEDDED_DATABASE };
  }
  if (VDB_ENGINE !== 'docker') {
    return { ok: false, reason: `未知 CONSOLE_VDB_ENGINE=${VDB_ENGINE}（可选 embedded|docker）` };
  }

  if (!dockerAvailable(log)) {
    return {
      ok: false,
      reason: 'Docker Desktop 未运行或 docker 不在 PATH；知识库需要 pgvector（Docker）',
    };
  }

  let state = containerStatus(log);
  if (!state) {
    if (!ensureImage(log)) {
      return { ok: false, reason: `无法获取镜像 ${IMAGE}（Docker Hub 与镜像源均失败）` };
    }
    log(`[INIT] 启动容器 ${CONTAINER_NAME}（${KB_HOST}:${KB_PORT} → 5432，库 ${KB_DATABASE}）`);
    const run = docker([
      'run',
      '-d',
      '--name',
      CONTAINER_NAME,
      '--restart',
      'unless-stopped',
      '-e',
      `POSTGRES_PASSWORD=${KB_PASSWORD}`,
      '-e',
      `POSTGRES_DB=${KB_DATABASE}`,
      '-p',
      `${KB_HOST}:${KB_PORT}:5432`,
      IMAGE,
    ], log);
    if (run.status !== 0) {
      return { ok: false, reason: `docker run 失败：${run.output || run.error?.message || 'unknown'}` };
    }
    state = 'running';
  } else if (state !== 'running') {
    log(`[INIT] 容器 ${CONTAINER_NAME} 当前 ${state}，启动它…`);
    if (docker(['start', CONTAINER_NAME], log).status !== 0) {
      return { ok: false, reason: `docker start ${CONTAINER_NAME} 失败（端口 ${KB_PORT} 可能被占用）` };
    }
  } else {
    log(`[SKIP] 容器 ${CONTAINER_NAME} 已在运行`);
  }

  if (!(await waitForReady(log))) {
    return { ok: false, reason: `${CONTAINER_NAME} 未在 90s 内就绪（pg_isready 失败）` };
  }
  log(`[OK  ] pgvector 就绪：${KB_HOST}:${KB_PORT}/${KB_DATABASE}`);
  return { ok: true, engine: 'docker', host: KB_HOST, port: KB_PORT, database: KB_DATABASE };
}

function yamlScalar(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_.-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "''")}'`;
}

function unquoteYaml(value) {
  const text = String(value).trim();
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
  return text;
}

function pgDefaults(port) {
  return {
    host: KB_HOST,
    port: String(port),
    database: KB_DATABASE,
    user: KB_USER,
    password: KB_PASSWORD,
    use_business_database: 'false',
  };
}

/** Read the `vdb.pgvector` sub-block: `{start, end, values}` or null. */
function readPgvectorBlock(lines, vdbIndex, sectionEnd) {
  let start = -1;
  for (let index = vdbIndex + 1; index < sectionEnd; index += 1) {
    if (/^    pgvector:\s*$/.test(lines[index])) {
      start = index;
      break;
    }
  }
  if (start === -1) return null;
  let end = sectionEnd;
  for (let index = start + 1; index < sectionEnd; index += 1) {
    if (/^    [^\s]/.test(lines[index])) {
      end = index;
      break;
    }
  }
  const values = {};
  for (let index = start + 1; index < end; index += 1) {
    const match = /^        ([A-Za-z0-9_]+):\s*(.*)$/.exec(lines[index]);
    if (match) values[match[1]] = unquoteYaml(match[2]);
  }
  return { start, end, values };
}

/**
 * Read the vector backend selection from config.yaml without a YAML library.
 * Missing files (fresh clone, before the kit writes its template) yield use=null.
 */
export function readVdbSettings(configPath) {
  if (!existsSync(configPath)) {
    return { exists: false, use: null, useBusinessDatabase: false, hasConnectionString: false };
  }
  const lines = readFileSync(configPath, 'utf8').split(/\r?\n/);
  const vdbIndex = lines.findIndex((line) => /^vdb:\s*$/.test(line));
  if (vdbIndex === -1) {
    return { exists: true, use: null, useBusinessDatabase: false, hasConnectionString: false };
  }
  let sectionEnd = lines.length;
  for (let index = vdbIndex + 1; index < lines.length; index += 1) {
    if (/^[^\s]/.test(lines[index])) {
      sectionEnd = index;
      break;
    }
  }
  let useValue = null;
  for (let index = vdbIndex + 1; index < sectionEnd; index += 1) {
    const match = /^    use:\s*(.*)$/.exec(lines[index]);
    if (match) {
      useValue = unquoteYaml(match[1]) || null;
      break;
    }
  }
  const block = readPgvectorBlock(lines, vdbIndex, sectionEnd);
  const values = block?.values ?? {};
  return {
    exists: true,
    use: useValue,
    useBusinessDatabase: String(values.use_business_database ?? '').trim().toLowerCase() === 'true',
    hasConnectionString: Boolean(String(values.connection_string ?? '').trim()),
  };
}

/**
 * Decide which vector backend start-all should use.
 *
 * Local default is SQLite; PostgreSQL is only started when pgvector is the
 * selected backend and it is not a managed/shared PostgreSQL configuration.
 * A value in CONSOLE_VDB_BACKEND overrides the config file selection.
 */
export function resolveVdbMode({ requested = '', configPath } = {}) {
  const current = readVdbSettings(configPath);
  const backend = String(requested ?? '').trim().toLowerCase() || current.use || 'sqlite';
  const managedPgvector = backend === 'pgvector'
    && (current.useBusinessDatabase || current.hasConnectionString);
  return {
    backend,
    current,
    managedPgvector,
    startEmbeddedPg: backend === 'pgvector' && !managedPgvector,
  };
}

/**
 * Point `vdb.use` at pgvector and align the managed container parameters.
 * Only the local default (`sqlite`, or a legacy `chroma`) or a missing key is
 * rewritten; any other explicit backend (qdrant/seekdb/milvus/...) is left
 * untouched. Callers only invoke this when pgvector is the requested backend.
 *
 * @returns {{changed: boolean, reason?: string, from?: string|null, backupPath?: string}}
 */
export function enforcePgvectorConfig(
  configPath,
  { log = defaultLog, backupDir, port = (VDB_ENGINE === 'docker' ? KB_PORT : EMBEDDED_PORT) } = {},
) {
  if (!existsSync(configPath)) {
    return { changed: false, reason: 'config.yaml 尚不存在（kit 首次启动后会生成）' };
  }
  const raw = readFileSync(configPath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const vdbIndex = lines.findIndex((line) => /^vdb:\s*$/.test(line));
  if (vdbIndex === -1) return { changed: false, reason: 'config.yaml 未找到 vdb 段' };

  let sectionEnd = lines.length;
  for (let index = vdbIndex + 1; index < lines.length; index += 1) {
    if (/^[^\s]/.test(lines[index])) {
      sectionEnd = index;
      break;
    }
  }

  const childIndent = '    ';
  const keyIndent = '        ';
  let useIndex = -1;
  let useValue = null;
  for (let index = vdbIndex + 1; index < sectionEnd; index += 1) {
    const match = /^    use:\s*(.*)$/.exec(lines[index]);
    if (match) {
      useIndex = index;
      useValue = unquoteYaml(match[1]);
      break;
    }
  }

  if (useValue === 'pgvector') {
    // Already pgvector: only realign host/port when the current port belongs to
    // this project (docker 55432 / embedded 55433); a custom port is user data.
    const block = readPgvectorBlock(lines, vdbIndex, sectionEnd);
    const currentPort = block?.values?.port;
    if (currentPort && !MANAGED_PORTS.has(currentPort)) {
      return { changed: false, reason: `vdb.pgvector.port=${currentPort} 为用户自定义值，保持不动` };
    }
  } else if (useValue && useValue !== 'sqlite' && useValue !== 'chroma') {
    return {
      changed: false,
      reason: `vdb.use=${useValue} 为用户显式配置，保持不动（知识库不会使用脚本管理的 pgvector）`,
    };
  }

  const next = [...lines];
  if (useIndex === -1) {
    // Insert `use:` right after the `vdb:` line, matching the kit template shape.
    next.splice(vdbIndex + 1, 0, `${childIndent}use: pgvector`);
  } else {
    next[useIndex] = `${childIndent}use: pgvector`;
  }

  // Re-locate the pgvector block after the possible insertion.
  const shiftedEnd = next.length;
  let pgStart = -1;
  for (let index = vdbIndex + 1; index < shiftedEnd; index += 1) {
    if (/^    [^\s]/.test(next[index]) && /^    pgvector:\s*$/.test(next[index])) {
      pgStart = index;
      break;
    }
  }
  if (pgStart === -1) {
    return { changed: false, reason: 'config.yaml 的 vdb 段缺少 pgvector 块（模板异常），未修改' };
  }
  let pgEnd = shiftedEnd;
  for (let index = pgStart + 1; index < shiftedEnd; index += 1) {
    if (/^    [^\s]/.test(next[index])) {
      pgEnd = index;
      break;
    }
  }

  for (const [key, value] of Object.entries(pgDefaults(port))) {
    const pattern = new RegExp(`^        ${key}:`);
    const lineIndex = next.findIndex((line, index) => index > pgStart && index < pgEnd && pattern.test(line));
    if (lineIndex === -1) {
      next.splice(pgEnd, 0, `${keyIndent}${key}: ${yamlScalar(value)}`);
    } else {
      next[lineIndex] = `${keyIndent}${key}: ${yamlScalar(value)}`;
    }
    // pgEnd shifts when a line was inserted.
    pgEnd = next.findIndex((line, index) => index > pgStart && /^    [^\s]/.test(line));
    if (pgEnd === -1) pgEnd = next.length;
  }

  const result = next.join(eol);
  if (result === raw) {
    return { changed: false, reason: 'vdb.use 已是 pgvector，参数无需调整' };
  }

  const stamp = new Date().toISOString().replace(/[:T]/g, '-').replace(/\..+$/, '');
  const targetBackupDir = backupDir ?? path.join(RUNTIME_DIR, 'backups');
  let backupPath;
  try {
    mkdirSync(targetBackupDir, { recursive: true });
    backupPath = path.join(targetBackupDir, `config.yaml.bak-${stamp}`);
    copyFileSync(configPath, backupPath);
  } catch (error) {
    log(`[WARN] 无法备份 config.yaml：${error?.message ?? error}`);
  }

  const tempPath = `${configPath}.tmp-${process.pid}`;
  writeFileSync(tempPath, result, 'utf8');
  renameSync(tempPath, configPath);
  log(`[INIT] 知识库向量后端 ${useValue ?? '(未设置)'} → pgvector/${VDB_ENGINE}（host=${KB_HOST} port=${port} db=${KB_DATABASE}）`);
  if (backupPath) log(`[INIT] 已备份原 config：${backupPath}`);
  return { changed: true, from: useValue, backupPath };
}

async function main() {
  const result = await ensurePgvector();
  if (!result.ok) {
    console.error(`[WARN] ${result.reason}`);
    process.exitCode = 1;
    return;
  }
  const configPath = path.join(RUNTIME_DIR, 'skybot', 'data', 'config.yaml');
  const applied = enforcePgvectorConfig(configPath, { port: result.port ?? KB_PORT });
  if (!applied.changed && applied.reason) defaultLog(`[SKIP] ${applied.reason}`);
  process.exitCode = 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`ensure-pgvector failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
