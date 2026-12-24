#!/usr/bin/env node
// Ensure the wxipad gateway is running before the unified console starts.
//
// 背景：AllBot 只在「登录流程」里自己拉起网关，统一控制台 `start-all.mjs` 以前
// 从不检查它。网关一停（本次事故：12-12 起就没在跑），wechat-ipad 出站就挂成
// outbox `unknown`（fetch failed），控制台却仍显示 ✓。
//
// 做法（幂等、可降级，失败只记日志不阻塞其他服务）：
//   1. 读 `runtime/allbot.config.json`（尊重 `CONSOLE_RUNTIME_DIR`，与 start-all
//      的 resolveRuntimeDir 同逻辑）；没有配 `wechatIpad.accounts` 就跳过；
//   2. 探测网关端口（127.0.0.1:8099，与 vendor/wxipad/assets/setting.json 一致）：
//      已监听 → `[SKIP]`，不与 AllBot 登录流里自己的 ensureGateway 冲突；
//   3. TCP 不可达 → 只读执行 AllBot 自带的
//      `node <AllBot 根>/scripts/wxipad-gateway.mjs start`（不改其源码；该脚本
//      内部会按需拉起 Redis 6379，并等 8099 就绪）；输出追加到
//      `logs/wxipad-gateway.log`；
//   4. 轮询 8099 最多 15s；失败只告警（不抛、不阻塞 start-all 的其他服务）。
//
// Usage: node scripts/ensure-wxipad-gateway.mjs
// 单独运行时 ok/skip 退出码 0、失败 1；start-all 只调用导出函数并忽略失败。

import { spawn } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** AllBot 源码目录（项目上一级）：只读调用其启动脚本，不改这里面的任何文件。 */
export const NEWS_DIR = path.resolve(ROOT, '..');
export const GATEWAY_HOST = '127.0.0.1';
export const GATEWAY_PORT = 8099;
export const READY_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 800;
const LOG_FILE = 'wxipad-gateway.log';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 与 start-all.mjs 的 resolveRuntimeDir 保持同一口径（该函数未导出）。 */
function resolveRuntimeDir() {
  const configured = String(process.env.CONSOLE_RUNTIME_DIR ?? '').trim();
  if (configured) return path.resolve(configured);
  return path.join(ROOT, 'runtime');
}

function portOpen(port = GATEWAY_PORT, host = GATEWAY_HOST, timeout = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeout, () => done(false));
  });
}

function tailLog(logPath, lines = 5) {
  try {
    const parts = readFileSync(logPath, 'utf8').trimEnd().split(/\r?\n/);
    return parts.slice(-lines).map((line) => line.slice(0, 300)).join(' | ');
  } catch {
    return '';
  }
}

/**
 * 确保 wxipad 网关在监听。永不抛「失败」异常：所有错误都转成
 * `{ ok: false, reason }` 并写日志，调用方（start-all）继续启动其他服务。
 *
 * @param {{
 *   runtimeDir?: string, logsDir?: string, newsDir?: string,
 *   log?: (message?: string) => void, readyTimeoutMs?: number,
 * }} [options]
 */
export async function ensureWxipadGateway(options = {}) {
  const {
    runtimeDir = resolveRuntimeDir(),
    logsDir = path.join(ROOT, 'logs'),
    newsDir = NEWS_DIR,
    log = (message = '') => console.log(message),
    readyTimeoutMs = READY_TIMEOUT_MS,
  } = options;

  const configPath = path.join(runtimeDir, 'allbot.config.json');
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    const reason = error?.code === 'ENOENT'
      ? '配置文件不存在'
      : (error?.message ?? String(error));
    log(`[SKIP] wxipad 网关：无法读取 ${configPath}（${reason}）`);
    return { ok: true, skipped: true, reason: 'config-unreadable' };
  }

  const accounts = Array.isArray(config?.wechatIpad?.accounts) ? config.wechatIpad.accounts : [];
  if (accounts.length === 0) {
    log('[SKIP] wxipad 网关：allbot.config.json 未配置 wechatIpad.accounts');
    return { ok: true, skipped: true, reason: 'no-accounts' };
  }

  const address = `${GATEWAY_HOST}:${GATEWAY_PORT}`;
  if (await portOpen()) {
    log(`[SKIP] wxipad 网关已在监听 ${address}`);
    return { ok: true, skipped: true, alreadyRunning: true };
  }

  const scriptPath = path.join(newsDir, 'scripts', 'wxipad-gateway.mjs');
  if (!existsSync(scriptPath)) {
    log(`[WARN] wxipad 网关：未找到 AllBot 启动脚本 ${scriptPath}，跳过自动启动`);
    return { ok: false, skipped: true, reason: 'script-missing' };
  }

  const logPath = path.join(logsDir, LOG_FILE);
  try {
    mkdirSync(logsDir, { recursive: true });
    appendFileSync(
      logPath,
      `\n[${new Date().toISOString()}] ensure-wxipad-gateway: ${process.execPath} ${scriptPath} start\n`,
      'utf8',
    );
  } catch (error) {
    log(`[WARN] wxipad 网关：无法写入日志 ${logPath}（${error?.message ?? error}），跳过自动启动`);
    return { ok: false, skipped: true, reason: 'log-unavailable' };
  }

  let child;
  let fd;
  try {
    fd = openSync(logPath, 'a');
    child = spawn(process.execPath, [scriptPath, 'start'], {
      cwd: newsDir,
      // 继承环境（含 CONSOLE_RUNTIME_DIR 等），不额外改 AllBot 脚本的行为。
      env: process.env,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
  } catch (error) {
    log(`[WARN] wxipad 网关启动失败：${error?.message ?? error}（日志 ${path.relative(ROOT, logPath)}）`);
    return { ok: false, reason: 'spawn-failed', logPath };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  let spawnError = null;
  let exited = null;
  child.on('error', (error) => {
    spawnError = error;
  });
  child.on('exit', (code, signal) => {
    exited = { code, signal };
  });

  const startedAt = Date.now();
  while (true) {
    if (await portOpen()) {
      const ms = Date.now() - startedAt;
      log(`[INIT] wxipad 网关已启动 http://${address}（${ms}ms，日志 ${path.relative(ROOT, logPath)}）`);
      return { ok: true, started: true, ms, logPath };
    }
    if (spawnError || exited || Date.now() - startedAt >= readyTimeoutMs) break;
    await sleep(300);
  }

  const detail = spawnError
    ? spawnError.message
    : exited
      ? `启动脚本已退出 code=${exited.code}${exited.signal ? ` signal=${exited.signal}` : ''}`
      : `等待 ${readyTimeoutMs}ms 后 ${address} 仍不可达`;
  const tail = tailLog(logPath);
  log(
    `[WARN] wxipad 网关启动失败：${detail}${tail ? `；日志：${tail}` : ''}`
    + `（见 ${path.relative(ROOT, logPath)}，不影响其他服务启动）`,
  );
  return { ok: false, reason: detail, logPath };
}

async function main() {
  const result = await ensureWxipadGateway();
  process.exitCode = result.ok ? 0 : 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
const isDirectRun = process.platform === 'win32'
  ? invokedPath.toLowerCase() === modulePath.toLowerCase()
  : invokedPath === modulePath;
if (isDirectRun) {
  main().catch((error) => {
    console.error(`ensure-wxipad-gateway failed: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
