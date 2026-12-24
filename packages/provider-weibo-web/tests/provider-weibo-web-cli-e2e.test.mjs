import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { startWeiboWebTestServer } from './fake-weibo-web-server.mjs';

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

test('weibo_web：真 CLI 子进程通过本地 WebIM 桩收到好友私信', { timeout: 25000 }, async () => {
  const server = await startWeiboWebTestServer();
  server.setContacts([{
    unread_count: 1,
    message: { text: 'CLI 入站' },
    user: { id: 7001, screen_name: '好友' },
  }]);
  server.setConversation('7001', [{
    id: 88001,
    idstr: '88001',
    sender_id: 7001,
    recipient_id: 42,
    sender_screen_name: '好友',
    text: 'CLI 入站',
    media_type: 0,
    created_at: '2026-11-16 15:10:00',
  }]);

  const dir = mkdtempSync(join(tmpdir(), 'allbot-weibo-web-'));
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, JSON.stringify({
    weibo: {
      web: {
        accounts: [{
          id: 'weibo-friends',
          cookie: 'SUB=ok',
          apiOrigin: server.apiOrigin,
          handshakeUrl: server.handshakeUrl,
          renewUrl: server.renewUrl,
          pollSeconds: 1,
        }],
      },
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
    await waitFor(
      () => lines.some((line) => line.startsWith('{') && JSON.parse(line).messageId === '88001'),
      15000,
      () => stderr,
    );
    const message = lines
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .find((item) => item.messageId === '88001');
    assert.equal(message.messageStr, 'CLI 入站');
    assert.equal(message.sessionId, '7001');
    assert.equal(message.channel, 'weibo_web');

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
