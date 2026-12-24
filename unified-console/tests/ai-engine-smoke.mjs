// Optional real-service smoke for the AI takeover engine.
//
// Requires: AllBot :8788 with the `http` channel account `local` (inbound port
// 8790, replyUrl http://127.0.0.1:8791/reply) and the adapter on :6180.
// This script owns the 8791 peer for the duration of the run and removes the
// binding rule it creates afterwards. Evidence is appended to
// logs/ai-engine-smoke.log (workspace root).
//
// Run: node tests/ai-engine-smoke.mjs

import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

const ADAPTER = process.env.CONSOLE_ADAPTER_URL ?? 'http://127.0.0.1:6180';
const ALLBOT_HTTP = process.env.ALLBOT_HTTP_INBOUND ?? 'http://127.0.0.1:8790/inbound';
const PEER_PORT = Number(process.env.AI_SMOKE_PEER_PORT ?? 8791);
const LOG_DIR = path.resolve(process.cwd(), '..', '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'ai-engine-smoke.log');

mkdirSync(LOG_DIR, { recursive: true });
const lines = [];
function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  lines.push(line);
  console.log(line);
}

async function request(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: response.status, data, text };
}

const replies = [];
const peer = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    try {
      replies.push(JSON.parse(raw));
    } catch {
      replies.push({ raw });
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, messageId: `peer-${replies.length}` }));
  });
});

let ruleId = null;
let ok = false;
try {
  await new Promise((resolve, reject) => {
    peer.once('error', reject);
    peer.listen(PEER_PORT, '127.0.0.1', resolve);
  });
  log(`peer listening on 127.0.0.1:${PEER_PORT}`);

  const status = await request('GET', `${ADAPTER}/api/console/status`);
  log(`adapter status HTTP ${status.status} allbot.reachable=${status.data?.allbot?.reachable}`);
  if (!status.data?.allbot?.reachable) throw new Error('AllBot 不可达，跳过真实 smoke');

  const binding = await request('PUT', `${ADAPTER}/api/console/bindings`, {
    channelId: 'http',
    accountId: 'local',
    mode: 'auto',
    provider: 'mock',
    minIntervalMs: 0,
    skipIfHumanReplied: false,
  });
  ruleId = binding.data?.rule?.id ?? null;
  log(`PUT /api/console/bindings HTTP ${binding.status} ruleId=${ruleId}`);
  if (!ruleId) throw new Error(`创建绑定规则失败：${binding.text}`);

  const conversationId = `smoke-${Date.now()}`;
  const inbound = await request('POST', ALLBOT_HTTP, {
    conversationId,
    conversation: { kind: 'dm', nativeId: conversationId },
    nativeId: `smoke-msg-${Date.now()}`,
    sender: { id: 'user_a', name: 'smoke-peer' },
    text: 'AI 托管 smoke',
  });
  log(`POST inbound HTTP ${inbound.status} conversationId=${conversationId} body=${inbound.text}`);

  const deadline = Date.now() + 15_000;
  while (replies.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  log(`peer replies=${replies.length} first=${JSON.stringify(replies[0] ?? null)}`);

  const events = await request('GET', `${ADAPTER}/api/console/ai/events?limit=5`);
  log(`GET /api/console/ai/events HTTP ${events.status} count=${events.data?.events?.length}`);
  log(`first event=${JSON.stringify(events.data?.events?.[0] ?? null)}`);

  const aiStatus = await request('GET', `${ADAPTER}/api/console/ai/status`);
  log(`GET /api/console/ai/status HTTP ${aiStatus.status} ${JSON.stringify(aiStatus.data)}`);

  ok = replies.length > 0
    && String(replies[0]?.text ?? '').includes('【模拟 AI】')
    && events.data?.events?.some?.((event) => event.ok === true);
  log(`RESULT ${ok ? 'PASS' : 'FAIL'}`);
} catch (error) {
  log(`ERROR ${error?.stack ?? error}`);
} finally {
  try {
    if (ruleId) {
      const removed = await request('DELETE', `${ADAPTER}/api/console/bindings/${encodeURIComponent(ruleId)}`);
      log(`DELETE /api/console/bindings/${ruleId} HTTP ${removed.status}`);
    }
  } catch (error) {
    log(`cleanup rule error: ${error?.message ?? error}`);
  }
  await new Promise((resolve) => peer.close(resolve));
  appendFileSync(LOG_FILE, `${lines.join('\n')}\n`, 'utf8');
  process.exit(ok ? 0 : 1);
}