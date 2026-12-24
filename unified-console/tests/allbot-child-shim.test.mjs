// AllBot 子进程 shim：默认加 windowsHide（避免状态轮询反复弹命令行窗口），
// 并把子进程退出码/stderr 记录到日志，便于排查抖音监听等长驻进程退出原因。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHIM = path.join(ROOT, 'scripts', 'allbot-child-shim.cjs');

test('child shim：被 preload 后记录子进程 stderr 与退出码', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shim-test-'));
  try {
    const logFile = path.join(dir, 'child.log');
    const inner = "const {spawn}=require('node:child_process');"
      + "const c=spawn(process.execPath,['-e',\"process.stderr.write('boom'); process.exit(3)\"],{stdio:['ignore','pipe','pipe']});"
      + "c.on('exit',code=>{process.exitCode=code;});";
    const result = spawnSync(process.execPath, ['-e', inner], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${SHIM.replace(/\\/g, '/')}`,
        CONSOLE_CHILD_SHIM_LOG: logFile,
        CONSOLE_CHILD_SHIM_LOG_ALL: '1',
      },
    });
    assert.equal(result.status, 3, `${result.stdout}\n${result.stderr}`);
    const log = readFileSync(logFile, 'utf8');
    assert.match(log, /boom/);
    assert.match(log, /exit code=3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('child shim：存在引用任务时，抖音 bridge send 被改走 RPA 风险分派', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shim-quote-'));
  try {
    const jobsDir = path.join(dir, 'jobs');
    mkdirSync(jobsDir, { recursive: true });
    writeFileSync(path.join(jobsDir, 'job.json'), JSON.stringify({
      id: 'job-1',
      channel: 'douyin',
      createdAt: new Date().toISOString(),
      peerName: '示例用户',
      peerNameKey: '示例用户',
      bodyText: '正文',
      target: { text: '被引用原文', isSelf: false },
    }));
    const fakeBridge = path.join(dir, 'douyin-bridge', 'index.mjs');
    const inner = "const {spawn}=require('node:child_process');"
      + `const c=spawn(process.execPath, [${JSON.stringify(fakeBridge)}, 'send', '--conversation', 'c1', '--text', '「引用 示例用户」被引用原文正文'], {stdio:['ignore','pipe','pipe']});`
      + "let out=''; c.stdout.on('data',d=>out+=d);"
      + "c.on('close',()=>{process.stdout.write(out); process.exitCode=c.exitCode; });";
    const result = spawnSync(process.execPath, ['-e', inner], {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${SHIM.replace(/\\/g, '/')}`,
        CONSOLE_QUOTE_JOBS_DIR: jobsDir,
        CONSOLE_CHILD_SHIM_LOG: path.join(dir, 'child.log'),
      },
    });
    const envelope = JSON.parse(result.stdout.trim().split(/\r?\n/).pop());
    assert.equal(envelope.ok, false);
    assert.equal(envelope.code, 'UPSTREAM');
    assert.equal(envelope.statusCode, 3);
    assert.match(String(envelope.checkCode), /10509/);
    assert.equal(result.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
