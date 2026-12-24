// 内置 wxipad 网关的生命周期：探活、必要时拉起 Redis 与网关。
// 页面扫码绑定与 scripts/wxipad-gateway.mjs 共用这套逻辑；只启动本机进程，不代登录。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function probePort(port, { host = '127.0.0.1', timeout = 800 } = {}) {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeout, () => done(false));
  });
}

async function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probePort(port)) return true;
    await sleep(300);
  }
  return false;
}

function spawnDetached(command, args, cwd) {
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}

function readSetting(gatewayDir) {
  try {
    return JSON.parse(readFileSync(join(gatewayDir, 'assets', 'setting.json'), 'utf8'));
  } catch {
    return {};
  }
}

// 确保网关在监听；返回 { ok, alreadyRunning?, started?, gatewayPort, redisPort, error? }。
export async function ensureGateway({ gatewayDir, waitMs = 12000 } = {}) {
  const setting = readSetting(gatewayDir);
  const gatewayPort = Number(setting.port) || 8099;
  const redisPort = Number(setting.redisConfig?.Port) || 6379;

  if (await probePort(gatewayPort)) {
    return { ok: true, alreadyRunning: true, gatewayPort, redisPort };
  }

  const exe = join(gatewayDir, 'stay-windows-amd64.exe');
  if (!existsSync(exe)) {
    return { ok: false, error: '找不到内置网关程序', gatewayPort, redisPort };
  }

  if (!(await probePort(redisPort))) {
    const redisExe = join(gatewayDir, 'redis', 'redis-server.exe');
    if (!existsSync(redisExe)) {
      return { ok: false, error: 'Redis 未启动，且内置 redis-server.exe 缺失', gatewayPort, redisPort };
    }
    spawnDetached(redisExe, ['--port', String(redisPort), '--save', '', '--appendonly', 'no'], join(gatewayDir, 'redis'));
    if (!(await waitPort(redisPort, 8000))) {
      return { ok: false, error: 'Redis 启动失败', gatewayPort, redisPort };
    }
  }

  mkdirSync(join(gatewayDir, 'data'), { recursive: true });
  mkdirSync(join(gatewayDir, 'log'), { recursive: true });
  const db = join(gatewayDir, 'data', 'wechat.db');
  if (!existsSync(db)) writeFileSync(db, '');

  spawnDetached(exe, [], gatewayDir);
  if (!(await waitPort(gatewayPort, waitMs))) {
    return { ok: false, error: '网关启动超时', gatewayPort, redisPort };
  }
  return { ok: true, started: true, gatewayPort, redisPort };
}
