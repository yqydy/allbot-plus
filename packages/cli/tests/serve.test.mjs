// serve 真进程：启动认证服务、健康检查与信号退出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../../store-sqlite/index.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = join(ROOT, 'packages', 'cli', 'index.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 5000, context = () => '') {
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

function makeTempDir() {
  return mkdtempSync(join(ROOT, 'temp', 'serve-'));
}

function spawnServe(port, dir, { config = null, dbPath = join(dir, 'auth.db') } = {}) {
  const args = [CLI, 'serve', '--db', dbPath, '--port', String(port)];
  if (config) {
    const configPath = join(dir, 'allbot.config.json');
    writeFileSync(configPath, JSON.stringify(config), 'utf8');
    args.push('--config', configPath);
  }
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return { child, dbPath, stdout: () => stdout, stderr: () => stderr };
}

function waitExit(child, timeout = 5000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未退出')), timeout);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('listen：同一库已有 serve 时拒绝启动，避免双 worker 互踢', { timeout: 20000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const { child, dbPath, stdout, stderr } = spawnServe(port, dir);
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );

    const listen = spawn(process.execPath, [CLI, 'listen', '--db', dbPath], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let listenErr = '';
    listen.stderr.setEncoding('utf8');
    listen.stderr.on('data', (chunk) => { listenErr += chunk; });
    const code = await waitExit(listen, 10000);
    assert.equal(code, 1);
    assert.match(listenErr, /数据库已被进程/);
  } finally {
    child.kill('SIGTERM');
    await waitExit(child).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve：真进程启动后健康检查可用', { timeout: 20000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const { child, stdout, stderr } = spawnServe(port, dir);
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );

    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, schemaVersion: 6 });

    const captcha = await fetch(`http://127.0.0.1:${port}/api/auth/captcha`);
    assert.equal(captcha.status, 200);
    assert.ok((await captcha.json()).svg.includes('<line'));
  } finally {
    child.kill('SIGTERM');
    const code = await waitExit(child);
    assert.ok(code === 0 || code === null, `SIGTERM 退出码 ${code}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve：SIGINT 退出后数据库可重新打开', { timeout: 20000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const { child, dbPath, stdout, stderr } = spawnServe(port, dir);
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );
    child.kill('SIGINT');
    const code = await waitExit(child);
    assert.ok(code === 0 || code === null, `SIGINT 退出码 ${code}`);
    assert.ok(!stderr().includes('Error'), `stderr: ${stderr()}`);

    const store = openStore({ path: dbPath });
    try {
      assert.equal(store.schemaVersion, 6);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve：静态登录页可访问', { timeout: 20000 }, async () => {
  const port = await freePort();
  const dir = makeTempDir();
  const { child, stdout, stderr } = spawnServe(port, dir);
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );
    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.ok((await response.text()).includes('AllBot'));
  } finally {
    child.kill('SIGTERM');
    const code = await waitExit(child);
    assert.ok(code === 0 || code === null, `SIGTERM 退出码 ${code}`);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve：渠道入站写入 SQLite', { timeout: 25000 }, async () => {
  const port = await freePort();
  const providerPort = await freePort();
  const dir = makeTempDir();
  const config = {
    http: {
      accounts: [{ id: 'local', port: providerPort, path: '/inbound', token: '', replyUrl: '' }],
    },
  };
  const { child, dbPath, stdout, stderr } = spawnServe(port, dir, { config });
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );

    const body = { id: 'cli-e2e-1', conversationId: 'conv-1', text: 'hello from channel' };
    let status = 0;
    for (let index = 0; index < 50; index += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${providerPort}/inbound`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        status = response.status;
        if (response.ok) break;
      } catch {
        // 渠道可能尚未启动
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(status >= 200 && status < 300, `inbound status ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    child.kill('SIGTERM');
    await waitExit(child);
  }

  const store = openStore({ path: dbPath });
  try {
    const messages = store.listMessages({ tenantId: 'default' });
    assert.ok(messages.some((message) => message.text === 'hello from channel'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve：预置 outbox 命令会被 worker 发出', { timeout: 25000 }, async () => {
  const port = await freePort();
  const providerPort = await freePort();
  const dir = makeTempDir();
  const dbPath = join(dir, 'serve.db');
  const received = [];

  const receiver = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"ok"}');
    });
  });
  await new Promise((resolve, reject) => {
    receiver.once('error', reject);
    receiver.listen(0, '127.0.0.1', resolve);
  });
  const replyPort = receiver.address().port;

  const store = openStore({ path: dbPath });
  const connection = store.ensureConnection({
    tenantId: 'default',
    userId: 'default',
    providerId: 'http',
    accountId: 'local',
  });
  const conversation = store.ensureConversation({
    tenantId: 'default',
    connectionId: connection.id,
    kind: 'dm',
    nativeId: 'peer-1',
  });
  store.enqueueCommand({
    tenantId: 'default',
    botAppId: 'test',
    idempotencyKey: 'k1',
    action: 'message.send',
    target: { connectionId: connection.id, conversationId: conversation.id },
    payload: { segments: [{ type: 'text', text: 'queued hello' }] },
  });
  store.close();

  const config = {
    http: {
      accounts: [{
        id: 'local',
        port: providerPort,
        path: '/inbound',
        token: '',
        replyUrl: `http://127.0.0.1:${replyPort}/reply`,
      }],
    },
  };
  const { child, stdout, stderr } = spawnServe(port, dir, { config, dbPath });
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );
    await waitFor(
      () => received.length > 0,
      8000,
      () => `received ${received.length}, stderr: ${stderr()}`,
    );
    assert.equal(received[0].text, 'queued hello');
    assert.equal(received[0].conversationId, 'peer-1');
  } finally {
    child.kill('SIGTERM');
    await waitExit(child);
    await new Promise((resolve) => receiver.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('serve：渠道端口冲突时页面仍可用', { timeout: 20000 }, async () => {
  const port = await freePort();
  const providerPort = await freePort();
  const dir = makeTempDir();
  const blocker = createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(providerPort, '127.0.0.1', resolve);
  });

  const config = {
    http: {
      accounts: [{ id: 'local', port: providerPort, path: '/inbound', token: '', replyUrl: '' }],
    },
  };
  const { child, stdout, stderr } = spawnServe(port, dir, { config });
  try {
    await waitFor(
      () => stdout().includes('Web UI:'),
      10000,
      () => `stderr: ${stderr()}`,
    );
    const response = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(response.status, 200);
  } finally {
    child.kill('SIGTERM');
    await waitExit(child);
    blocker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
