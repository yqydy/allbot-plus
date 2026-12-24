// 真进程 E2E：真 CLI 子进程 + 假 bili-cli 子进程 + SQLite + Outbox。
// 链路：allbot listen → bili dm watch（假 CLI）→ JSONL/SQLite → allbot send → Outbox → bili dm send（假 CLI）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = join(ROOT, 'packages', 'cli', 'index.js');
const FAKE_CLI = fileURLToPath(new URL('./fake-bili-cli.mjs', import.meta.url));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 15000, context = () => '') {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error(`等待超时。${context()}`);
    await sleep(30);
  }
}

async function waitExit(child, timeout = 10000) {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未退出')), timeout);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function spawnListen(dir, configPath, dbPath) {
  const outPath = join(dir, 'listen.out');
  const errPath = join(dir, 'listen.err');
  const outFd = openSync(outPath, 'a');
  const errFd = openSync(errPath, 'a');
  const child = spawn(
    process.execPath,
    [CLI, 'listen', '--jsonl', '--config', configPath, '--db', dbPath],
    { cwd: ROOT, stdio: ['ignore', outFd, errFd] },
  );
  closeSync(outFd);
  closeSync(errFd);
  const lines = () => (existsSync(outPath) ? readFileSync(outPath, 'utf8').split(/\r?\n/).filter(Boolean) : []);
  const stderr = () => (existsSync(errPath) ? readFileSync(errPath, 'utf8') : '');
  return { child, lines, stderr };
}

test('bilibili：真 CLI 子进程 + 假 bili-cli 入站 → SQLite → Outbox 出站', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'bilibili-e2e-'));
  const configPath = join(dir, 'allbot.config.json');
  const dbPath = join(dir, 'allbot.db');
  const argsFile = join(dir, 'send-args.json');

  writeFileSync(configPath, JSON.stringify({
    bilibili: {
      binPath: process.execPath,
      cliPath: FAKE_CLI,
      accounts: [{
        id: 'bilibili-main',
        pollSeconds: 10,
        backlog: false,
        markRead: true,
        includeSelf: true,
      }],
    },
    storage: { path: dbPath },
  }));

  const previousEvents = process.env.FAKE_BILI_EVENTS;
  const previousArgsFile = process.env.FAKE_BILI_ARGS_FILE;
  process.env.FAKE_BILI_EVENTS = JSON.stringify([
    { event: 'ready', me: 100, push: false, poll_every: 20 },
    {
      event: 'message',
      uid: 456,
      name: '测试用户',
      from: 'them',
      type: 'text',
      text: '你好',
      time: '2026-11-14T10:00:00.000Z',
      seqno: 1,
    },
  ]);
  process.env.FAKE_BILI_ARGS_FILE = argsFile;

  const { child, lines, stderr } = spawnListen(dir, configPath, dbPath);
  try {
    await waitFor(
      () => lines().some((line) => line.includes('已启动 1 个渠道')),
      15000,
      () => `stderr: ${stderr()} lines: ${lines().join(' | ')}`,
    );

    await waitFor(
      () => lines().some((line) => line.startsWith('{') && JSON.parse(line).messageId === '456:1'),
      15000,
      () => `stderr: ${stderr()} lines: ${lines().join(' | ')}`,
    );
    const message = lines()
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .find((item) => item.messageId === '456:1');
    assert.equal(message.sessionKey, 'bilibili:dm:456');
    assert.equal(message.messageStr, '你好');
    assert.equal(message.sender.name, '测试用户');

    const send = spawn(
      process.execPath,
      [CLI, 'send', 'bilibili', 'bilibili-main', 'dm', '456', '收到', '--config', configPath, '--db', dbPath],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let sendOut = '';
    let sendErr = '';
    send.stdout.setEncoding('utf8');
    send.stderr.setEncoding('utf8');
    send.stdout.on('data', (chunk) => { sendOut += chunk; });
    send.stderr.on('data', (chunk) => { sendErr += chunk; });
    const code = await waitExit(send);
    assert.equal(code, 0, `send 退出码 ${code}：${sendErr}${sendOut}`);

    await waitFor(
      () => existsSync(argsFile),
      15000,
      () => `未收到 dm send 参数；stderr: ${stderr()} lines: ${lines().join(' | ')}`,
    );
    const record = JSON.parse(readFileSync(argsFile, 'utf8'));
    assert.equal(record.uid, '456');
    assert.equal(record.text, '收到');
    assert.equal(record.allowNew, false);
  } finally {
    child.kill('SIGTERM');
    await waitExit(child).catch(() => {});
    if (previousEvents === undefined) delete process.env.FAKE_BILI_EVENTS;
    else process.env.FAKE_BILI_EVENTS = previousEvents;
    if (previousArgsFile === undefined) delete process.env.FAKE_BILI_ARGS_FILE;
    else process.env.FAKE_BILI_ARGS_FILE = previousArgsFile;
    rmSync(dir, { recursive: true, force: true });
  }
});
