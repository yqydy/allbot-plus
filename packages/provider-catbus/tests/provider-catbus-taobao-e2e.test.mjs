import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = join(ROOT, 'packages', 'cli', 'index.js');
const FAKE_TAOBAO = fileURLToPath(new URL('./fake-catbus-taobao.mjs', import.meta.url));
const CONVERSATION = '100001.1-200002.1#11001';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 20000, context = () => '') {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error(`等待超时。${context()}`);
    await sleep(40);
  }
}

function waitExit(child, timeout = 15000) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('子进程未退出')), timeout);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function readCalls(logPath) {
  if (!existsSync(logPath)) return [];
  const calls = [];
  for (const line of readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try {
      calls.push(JSON.parse(line));
    } catch {
      // 子进程可能正在追加最后一行
    }
  }
  return calls;
}

function argsOf(call) {
  return call?.args ?? [];
}

test('e2e：catbus 淘宝真进程入站 + 回复/商品发起出站', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'taobao-e2e-'));
  const configPath = join(dir, 'allbot.config.json');
  const dbPath = join(dir, 'allbot.db');
  const logPath = join(dir, 'catbus-send.log');
  writeFileSync(configPath, JSON.stringify({
    catbus: {
      binPath: process.execPath,
      accounts: [{
        id: 'taobao-e2e',
        platform: 'taobao',
        account: 'default',
        script: FAKE_TAOBAO,
        // 不读本机真实 catbus 凭证，保证 E2E 走假 catbus listen。
        credentialPath: join(dir, 'no-such-taobao-credential.json'),
      }],
    },
  }));

  const previousLog = process.env.CATBUS_FAKE_LOG;
  process.env.CATBUS_FAKE_LOG = logPath;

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

  async function runSend(peer, text) {
    const send = spawn(process.execPath, [
      CLI, 'send', 'taobao', 'taobao-e2e', 'dm', peer, text,
      '--config', configPath, '--db', dbPath,
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    send.stdout.setEncoding('utf8');
    send.stderr.setEncoding('utf8');
    send.stdout.on('data', (chunk) => { out += chunk; });
    send.stderr.on('data', (chunk) => { err += chunk; });
    const code = await waitExit(send);
    assert.equal(code, 0, `send 退出码 ${code}：${err}${out}`);
  }

  try {
    await waitFor(
      () => lines.some((line) => line.includes('已启动')),
      10000,
      () => `stderr: ${stderr}`,
    );
    await waitFor(
      () => jsonLines().some((message) => message.messageId === 'tb1'),
      10000,
      () => `stderr: ${stderr()} lines: ${lines.join(' | ')}`,
    );

    const inbound = jsonLines().find((message) => message.messageId === 'tb1');
    assert.equal(inbound.sessionKey, `taobao:dm:${CONVERSATION}`);
    assert.equal(inbound.messageStr, '在吗');
    assert.equal(inbound.sender.id, '200002');

    await runSend(CONVERSATION, '收到');
    await waitFor(
      () => readCalls(logPath).some((call) => argsOf(call).includes('--conversation')),
      20000,
      () => `未看到回复出站；stderr: ${stderr}`,
    );
    const reply = readCalls(logPath).find((call) => argsOf(call).includes('--conversation'));
    const replyArgs = argsOf(reply);
    assert.equal(replyArgs[replyArgs.indexOf('--conversation') + 1], CONVERSATION);

    await runSend('https://item.taobao.com/item.htm?id=654321', '请问有现货吗');
    await waitFor(
      () => readCalls(logPath).some((call) => argsOf(call).includes('--item')),
      20000,
      () => `未看到商品发起出站；stderr: ${stderr}`,
    );
    const item = readCalls(logPath).find((call) => argsOf(call).includes('--item'));
    assert.equal(argsOf(item)[argsOf(item).indexOf('--item') + 1], 'https://item.taobao.com/item.htm?id=654321');
  } finally {
    child.kill('SIGTERM');
    await waitExit(child).catch(() => {});
    if (previousLog === undefined) delete process.env.CATBUS_FAKE_LOG;
    else process.env.CATBUS_FAKE_LOG = previousLog;
    rmSync(dir, { recursive: true, force: true });
  }
});
