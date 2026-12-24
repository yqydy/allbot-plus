#!/usr/bin/env node
// 启动/检查内置 wxipad 网关（vendor/wxipad）。
// 只做进程生命周期；微信登录仍由 iPad 扫码完成，AllBot 不代登录。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_DIR = resolve(process.env.WXIPAD_GATEWAY_DIR ?? join(ROOT, 'vendor', 'wxipad'));
const EXE = join(GATEWAY_DIR, 'stay-windows-amd64.exe');
const REDIS_EXE = join(GATEWAY_DIR, 'redis', 'redis-server.exe');
const DB = join(GATEWAY_DIR, 'data', 'wechat.db');
const PID_FILE = join(GATEWAY_DIR, 'data', 'gateway.pid');

function readSetting() {
  try {
    return JSON.parse(readFileSync(join(GATEWAY_DIR, 'assets', 'setting.json'), 'utf8'));
  } catch {
    return {};
  }
}

const setting = readSetting();
const GATEWAY_PORT = Number(setting.port) || 8099;
const REDIS_PORT = Number(setting.redisConfig?.Port) || 6379;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function portOpen(port, timeout = 800) {
  return new Promise((resolvePort) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const done = (value) => {
      socket.destroy();
      resolvePort(value);
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(timeout, () => done(false));
  });
}

async function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portOpen(port)) return true;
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

async function status() {
  const rows = [
    ['网关目录', GATEWAY_DIR],
    ['网关程序', existsSync(EXE) ? '存在' : '缺失'],
    ['状态库', existsSync(DB) ? '存在' : '缺失（启动时自动创建）'],
    [`Redis ${REDIS_PORT}`, await portOpen(REDIS_PORT) ? '可连接' : '未启动'],
    [`网关 ${GATEWAY_PORT}`, await portOpen(GATEWAY_PORT) ? '可连接' : '未启动'],
  ];
  for (const [name, value] of rows) console.log(`${name}: ${value}`);
}

async function start() {
  if (!existsSync(EXE)) {
    console.error(`找不到网关程序：${EXE}`);
    console.error('请确认 vendor/wxipad 完整，或设置 WXIPAD_GATEWAY_DIR 指向网关目录。');
    process.exit(1);
  }

  if (await portOpen(GATEWAY_PORT)) {
    console.log(`网关已在运行：http://127.0.0.1:${GATEWAY_PORT}`);
    await status();
    return;
  }

  if (!(await portOpen(REDIS_PORT))) {
    if (!existsSync(REDIS_EXE)) {
      console.error('Redis 未启动，且 vendor/wxipad/redis/redis-server.exe 不存在。');
      process.exit(1);
    }
    console.log('启动内置 Redis…');
    spawnDetached(REDIS_EXE, ['--port', String(REDIS_PORT), '--save', '', '--appendonly', 'no'], join(GATEWAY_DIR, 'redis'));
    if (!(await waitPort(REDIS_PORT, 8000))) {
      console.error(`Redis 启动失败：${REDIS_PORT} 仍不可连接。`);
      process.exit(1);
    }
  }

  mkdirSync(join(GATEWAY_DIR, 'data'), { recursive: true });
  mkdirSync(join(GATEWAY_DIR, 'log'), { recursive: true });
  if (!existsSync(DB)) writeFileSync(DB, '');

  console.log('启动网关…');
  const pid = spawnDetached(EXE, [], GATEWAY_DIR);
  writeFileSync(PID_FILE, String(pid));
  if (!(await waitPort(GATEWAY_PORT, 15000))) {
    console.error(`网关启动失败：${GATEWAY_PORT} 不可连接，查看 vendor/wxipad/log/。`);
    process.exit(1);
  }
  console.log(`网关已启动：http://127.0.0.1:${GATEWAY_PORT}`);
  console.log('下一步：给 iPad 微信扫码登录（设备 key 由网关授权）。');
}

async function stop() {
  if (!existsSync(PID_FILE)) {
    console.error('没有找到网关 pid 文件（可能不是本脚本启动的）。请用启动它的终端 Ctrl-C 停止。');
    process.exit(1);
  }
  const pid = Number(readFileSync(PID_FILE, 'utf8').trim());
  try {
    process.kill(pid);
    console.log(`已请求停止网关进程 ${pid}`);
  } catch (error) {
    console.error(`停止失败：${error.message}`);
  }
  rmSync(PID_FILE, { force: true });
  for (let index = 0; index < 20; index += 1) {
    if (!(await portOpen(GATEWAY_PORT))) {
      console.log(`网关 ${GATEWAY_PORT} 已停止`);
      return;
    }
    await sleep(300);
  }
  console.error(`网关 ${GATEWAY_PORT} 仍在监听，请检查进程。`);
  process.exit(1);
}

const command = process.argv[2] ?? 'start';
if (command === 'status') {
  await status();
} else if (command === 'start') {
  await start();
} else if (command === 'stop') {
  await stop();
} else {
  console.error('用法：node scripts/wxipad-gateway.mjs [start|status|stop]');
  process.exit(1);
}
