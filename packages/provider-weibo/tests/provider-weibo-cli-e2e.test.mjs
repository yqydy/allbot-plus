import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { startWeiboTestServer } from './fake-weibo-server.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = join(ROOT, 'packages', 'cli', 'index.js');

function waitFor(check, timeoutMs = 10000, context = () => '') {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error(`等待超时。${context()}`));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function waitExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未退出')), timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('weibo：真 CLI 子进程通过本地 Open IM 桩收到入站消息', { timeout: 20000 }, async () => {
  const server = await startWeiboTestServer();
  const dir = mkdtempSync(join(tmpdir(), 'allbot-weibo-'));
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, JSON.stringify({
    weibo: {
      accounts: [{
        id: 'weibo-main',
        appId: 'app-1',
        appSecret: 'secret-1',
        tokenUrl: server.tokenUrl,
        wsUrl: server.wsUrl,
      }],
    },
  }));

  const child = spawn(
    process.execPath,
    [CLI, 'listen', '--jsonl', '--config', configPath, '--db', join(dir, 'allbot.db')],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const lines = [];
  let stderr = '';
  createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  try {
    await waitFor(() => server.connections.length === 1, 10000, () => stderr);
    server.connections[0].sendText({
      type: 'message',
      payload: {
        messageId: 'cli-m-1',
        fromUserId: 'u-cli',
        text: 'CLI 入站',
        timestamp: 1750000000,
      },
    });

    await waitFor(
      () => lines.some((line) => line.startsWith('{') && JSON.parse(line).messageId === 'cli-m-1'),
      10000,
      () => stderr,
    );
    const message = lines
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .find((item) => item.messageId === 'cli-m-1');
    assert.equal(message.messageStr, 'CLI 入站');
    assert.equal(message.sessionId, 'u-cli');

    child.kill('SIGINT');
    const code = await waitExit(child);
    // Windows 上 SIGINT 可能直接终止子进程，exitCode 为 null；两种都视为正常退出。
    assert.ok(code === 0 || code === null, `SIGINT 退出码 ${code}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
