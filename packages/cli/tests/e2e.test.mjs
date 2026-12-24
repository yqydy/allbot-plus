import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStore } from '../../store-sqlite/index.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = join(ROOT, 'packages', 'cli', 'index.js');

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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function spawnWithConfig(config, dir, { dbPath = join(dir, 'allbot.db') } = {}) {
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, JSON.stringify(config));

  const child = spawn(
    process.execPath,
    [CLI, 'listen', '--jsonl', '--config', configPath, '--db', dbPath],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  const lines = [];
  let stderr = '';
  createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const jsonLines = () => lines
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));

  return { child, lines, jsonLines, stderr: () => stderr, configPath, dbPath };
}

function spawnListen(port, dir, options = {}) {
  return spawnWithConfig({
    http: {
      accounts: [{ id: 'local', port, path: '/inbound', token: '', replyUrl: '' }],
    },
  }, dir, options);
}

async function waitExit(child, timeout = 15000) {
  if (child.exitCode !== null) return child.exitCode;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未退出')), timeout);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function postWithRetry(url, body, attempts = 50) {
  let lastError = null;
  for (let index = 0; index < attempts; index += 1) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw lastError ?? new Error('POST 失败');
}

function makeTempDir() {
  return mkdtempSync(join(ROOT, 'temp', 'e2e-'));
}

test('e2e：真进程 listen 通过 HTTP 收消息并输出 JSONL', { timeout: 30000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const { child, lines, jsonLines, stderr } = spawnListen(port, dir);

  try {
    await waitFor(
      () => lines.some((line) => line.includes('已启动')),
      15000,
      () => `stderr: ${stderr()}`,
    );

    const body = { id: 'e2e-1', conversationId: 'c-1', text: 'hello' };
    await postWithRetry(`http://127.0.0.1:${port}/inbound`, body);

    await waitFor(
      () => jsonLines().some((message) => message.messageId === 'e2e-1'),
      15000,
      () => `stderr: ${stderr()} lines: ${lines.join(' | ')}`,
    );

    const message = jsonLines().find((item) => item.messageId === 'e2e-1');
    assert.equal(message.sessionKey, 'http:dm:c-1');
    assert.equal(message.messageStr, 'hello');

    // 同一条消息再发一次，应该被 core 去重，不再输出第二行。
    await postWithRetry(`http://127.0.0.1:${port}/inbound`, body);
    await sleep(250);
    assert.equal(jsonLines().filter((item) => item.messageId === 'e2e-1').length, 1);
  } finally {
    child.kill('SIGTERM');
    const code = await waitExit(child);
    assert.ok(code === 0 || code === null, `SIGTERM 退出码 ${code}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e：listen 收到 SIGINT 后退出', { timeout: 30000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const { child, lines, stderr } = spawnListen(port, dir);

  try {
    await waitFor(
      () => lines.some((line) => line.includes('已启动')),
      15000,
      () => `stderr: ${stderr()}`,
    );
    await sleep(100);

    child.kill('SIGINT');
    const code = await waitExit(child);
    assert.ok(code === 0 || code === null, `SIGINT 退出码 ${code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e：listen --db 把入站消息持久化到 SQLite', { timeout: 30000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const dbPath = join(dir, 'persist.db');
  const { child, lines, jsonLines, stderr } = spawnListen(port, dir, { dbPath });

  try {
    await waitFor(
      () => lines.some((line) => line.includes('已启动')),
      15000,
      () => `stderr: ${stderr()}`,
    );

    const body = { id: 'e2e-db-1', conversationId: 'c-db', text: 'persisted' };
    await postWithRetry(`http://127.0.0.1:${port}/inbound`, body);
    await waitFor(
      () => jsonLines().some((message) => message.messageId === 'e2e-db-1'),
      15000,
      () => `stderr: ${stderr()} lines: ${lines.join(' | ')}`,
    );

    child.kill('SIGTERM');
    const code = await waitExit(child);
    assert.ok(code === 0 || code === null, `SIGTERM 退出码 ${code}`);

    const store = openStore({ path: dbPath });
    try {
      const messages = store.listMessages({ tenantId: 'default' });
      assert.equal(messages.length, 1);
      assert.equal(messages[0].nativeId, 'e2e-db-1');
      assert.equal(messages[0].text, 'persisted');
    } finally {
      store.close();
    }
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await waitExit(child).catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
