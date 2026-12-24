import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createCatbusClient } from '../src/client.js';
import { createCatbusProviders } from '../index.js';
import { createSerialQueue } from '../src/serial-queue.js';
import { fetchHistoryWithRetry } from '../src/taobao-im.js';
import { createWakeLease } from '../src/wake-lease.js';

function childWith(stdout = '', stderr = '', code = 0) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.kill = () => {};
  queueMicrotask(() => {
    if (stdout) child.stdout.emit('data', stdout);
    if (stderr) child.stderr.emit('data', stderr);
    child.emit('close', code);
  });
  return child;
}

test('wake lease：先 pause，等 settle，发送后 resume；异常也 resume', async () => {
  const events = [];
  const runtime = {
    pause(ms) { events.push(`pause:${ms}`); },
    resume() { events.push('resume'); },
  };
  const withPaused = createWakeLease({
    pauseMs: 15000,
    settleMs: 1200,
    sleepImpl: async (ms) => { events.push(`sleep:${ms}`); },
  });

  const result = await withPaused(runtime, async () => {
    events.push('send');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.deepEqual(events, ['pause:15000', 'sleep:1200', 'send', 'resume']);

  events.length = 0;
  await assert.rejects(withPaused(runtime, async () => {
    events.push('send');
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(events, ['pause:15000', 'sleep:1200', 'send', 'resume']);
});

test('serial queue：并发任务被串行化，并保留 800ms 间隔', async () => {
  const events = [];
  const queue = createSerialQueue({
    gapMs: 800,
    sleepImpl: async (ms) => { events.push(`gap:${ms}`); },
  });
  let active = 0;
  let maxActive = 0;
  const task = (name) => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`start:${name}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    events.push(`end:${name}`);
    active -= 1;
    return name;
  };

  const [first, second] = await Promise.all([queue(task('a')), queue(task('b'))]);
  assert.equal(first, 'a');
  assert.equal(second, 'b');
  assert.equal(maxActive, 1);
  assert.deepEqual(events, ['start:a', 'end:a', 'gap:800', 'start:b', 'end:b', 'gap:800']);
});

test('taobao history：token 类失败重试一次，风控不重试', async () => {
  const transient = {
    calls: 0,
    async history() {
      this.calls += 1;
      if (this.calls === 1) return { ok: false, error: 'token is not found' };
      return { ok: true, messages: [] };
    },
  };
  const transientResult = await fetchHistoryWithRetry(transient, 'cid', {}, { sleepImpl: async () => {} });
  assert.equal(transientResult.ok, true);
  assert.equal(transient.calls, 2);

  const risk = {
    calls: 0,
    async history() {
      this.calls += 1;
      return { ok: false, error: 'RISK_CONTROL FAIL_SYS_USER_VALIDATE' };
    },
  };
  const riskResult = await fetchHistoryWithRetry(risk, 'cid', {}, { sleepImpl: async () => {} });
  assert.equal(riskResult.ok, false);
  assert.equal(risk.calls, 1);

  const broken = {
    calls: 0,
    async history() {
      this.calls += 1;
      return { ok: false, error: 'token is not found' };
    },
  };
  const brokenResult = await fetchHistoryWithRetry(broken, 'cid', {}, { sleepImpl: async () => {} });
  assert.equal(brokenResult.ok, false);
  assert.equal(broken.calls, 2);
});

test('catbus send：WebSocket reset 标记为可重试 CONNECTION_RESET', async () => {
  const client = createCatbusClient({
    binPath: 'catbus',
    platform: 'xianyu',
    account: { id: 'x', account: 'default', script: 'fake' },
    spawnImpl: () => childWith('', 'request or response body error: WebSocket protocol error: Connection reset without closing handshake\n', 1),
  });
  const result = await client.send('你好', 'conv-1');
  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
  assert.equal(result.code, 'CONNECTION_RESET');
});

test('xianyu send/sendText：spawn 前 pause，完成后 resume', async () => {
  const events = [];
  let spawns = 0;
  const runtime = {
    pause(ms) { events.push(`pause:${ms}`); },
    resume() { events.push('resume'); },
  };
  const provider = createCatbusProviders({
    binPath: 'catbus',
    accounts: [{
      id: 'xianyu-main',
      platform: 'xianyu',
      account: 'default',
      script: 'fake',
      credentialPath: join(tmpdir(), 'allbot-test-no-catbus-credential.json'),
    }],
  }, {
    wakeRuntime: () => runtime,
    wakeLeaseSleep: async (ms) => { events.push(`sleep:${ms}`); },
    spawnImpl: () => {
      spawns += 1;
      events.push('spawn');
      return childWith(`${JSON.stringify({ ok: true, data: { id: 'sent-1' } })}\n`, '', 0);
    },
  }).find((item) => item.id === 'xianyu');
  const hub = createHub();
  hub.register(provider);

  const sent = await hub.send('xianyu', 'xianyu-main', { messageType: 'dm', id: 'conv-1' }, {
    segments: [{ type: 'text', text: '你好' }],
    text: '你好',
  });
  assert.equal(sent.ok, true);
  assert.deepEqual(events, ['pause:15000', 'sleep:1200', 'spawn', 'resume']);

  events.length = 0;
  const sentText = await hub.send('xianyu', 'xianyu-main', { messageType: 'dm', id: 'conv-1' }, { text: '你好' });
  assert.equal(sentText.ok, true);
  assert.deepEqual(events, ['pause:15000', 'sleep:1200', 'spawn', 'resume']);
  assert.equal(spawns, 2);
});
