// Acceptance test for the LangRAG knowledge base on the pgvector backend.
//
//   node tests/kb-pgvector.test.mjs
//
// The test talks real HTTP to the running adapter (`/api/console/skybot/...`)
// and kit. It is skipped when either service is down, so `npm test` stays green
// on machines that have not started the stack; on the Windows acceptance host the
// suite must pass (that is the point of the test).
//
// Evidence is appended to logs/kb-pgvector-test.log.

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGS_DIR = path.join(ROOT, 'logs');
const EVIDENCE_LOG = path.join(LOGS_DIR, 'kb-pgvector-test.log');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'kb-refund-policy.md');

const ADAPTER = (process.env.KB_TEST_ADAPTER ?? 'http://127.0.0.1:6180').replace(/\/+$/, '');
const KIT = (process.env.CONSOLE_SKYBOT_URL ?? 'http://127.0.0.1:8789').replace(/\/+$/, '');

const KEYWORD = 'PGVECTOR-VERIFY-KB-7F3A';
const QUERY = '退款政策是什么';
const KB_NAME = `kb-pgvector-test-${Date.now()}`;
// 嵌入模型不再写死：优先用环境变量，否则取 kit 里已 bootstrap 的第一个模型
// （网关的 text-embedding-v4 等 OpenAI 兼容嵌入模型）。
let EMBEDDING_MODEL_UUID = process.env.KB_TEST_EMBEDDING_UUID ?? null;
const READY_STATUSES = new Set(['completed', 'ready', 'success']);

let skipReason = null;
let baseUuid = null;

function evidence(line) {
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    appendFileSync(EVIDENCE_LOG, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch {
    // Evidence logging must never fail the suite.
  }
}

async function probe(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    await response.text().catch(() => '');
    return response.ok;
  } catch {
    return false;
  }
}

async function api(method, apiPath, body, { timeoutMs = 120_000 } = {}) {
  const init = { method, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${ADAPTER}${apiPath}`, init);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function expectOk(response, label) {
  assert.equal(
    response.status,
    200,
    `${label}: HTTP ${response.status} ${response.text.slice(0, 500)}`,
  );
  assert.equal(
    response.json?.ok,
    true,
    `${label}: ${JSON.stringify(response.json).slice(0, 500)}`,
  );
  return response.json.data;
}

const adapterUp = await probe(`${ADAPTER}/api/healthz`);
const kitUp = adapterUp ? await probe(`${KIT}/healthz`) : false;
if (!adapterUp) skipReason = `适配层未运行（${ADAPTER}）；先 node scripts/start-all.mjs`;
else if (!kitUp) skipReason = `SkyBot kit 未运行（${KIT}）；先 node scripts/start-all.mjs`;

test('KB pgvector: create a clean LangRAG base', { skip: skipReason ?? false, timeout: 60_000 }, async () => {
  if (!EMBEDDING_MODEL_UUID) {
    const models = expectOk(
      await api('GET', '/api/console/skybot/embedding/models'),
      'embedding models',
    );
    EMBEDDING_MODEL_UUID = Array.isArray(models) ? models[0]?.uuid ?? null : null;
    assert.ok(EMBEDDING_MODEL_UUID, 'kit 里没有任何嵌入模型；请先在运行配置中配置嵌入模型');
  }
  const data = expectOk(
    await api('POST', '/api/console/skybot/knowledge/bases', {
      name: KB_NAME,
      description: 'pgvector acceptance (tests/kb-pgvector.test.mjs)',
      knowledge_engine_plugin_id: 'langbot-team/LangRAG',
      creation_settings: {
        embedding_model_uuid: EMBEDDING_MODEL_UUID,
        chunk_size: 512,
        overlap: 50,
        index_type: 'chunk',
      },
    }),
    'create knowledge base',
  );
  baseUuid = data.uuid;
  assert.match(baseUuid, /^[0-9a-f-]{36}$/i, `unexpected KB uuid: ${baseUuid}`);
  evidence(`create base name=${KB_NAME} uuid=${baseUuid}`);
});

test('KB pgvector: upload markdown document', { skip: skipReason ?? false, timeout: 120_000 }, async () => {
  assert.ok(baseUuid, 'create test must run first');
  const markdown = readFileSync(FIXTURE, 'utf8');
  assert.ok(markdown.includes(KEYWORD), `fixture must contain ${KEYWORD}`);
  const data = expectOk(
    await api('POST', `/api/console/skybot/knowledge/bases/${baseUuid}/files`, {
      fileName: 'kb-refund-policy.md',
      base64: Buffer.from(markdown, 'utf8').toString('base64'),
    }),
    'upload document',
  );
  assert.ok(data.file_id, `upload response must carry file_id: ${JSON.stringify(data).slice(0, 400)}`);
  evidence(`upload file_id=${data.file_id} task_id=${data.task_id ?? 'n/a'}`);
});

test('KB pgvector: document is ingested and ready', { skip: skipReason ?? false, timeout: 240_000 }, async () => {
  assert.ok(baseUuid, 'create test must run first');
  const deadline = Date.now() + 210_000;
  let file = null;
  let lastStatus = 'missing';
  while (Date.now() < deadline) {
    const files = expectOk(
      await api('GET', `/api/console/skybot/knowledge/bases/${baseUuid}/files`),
      'list documents',
    );
    assert.ok(Array.isArray(files), 'files must be an array');
    if (files.length > 0) {
      file = files[0];
      lastStatus = String(file.status ?? '').toLowerCase();
      if (lastStatus === 'failed' || lastStatus === 'interrupted') {
        assert.fail(`ingestion ${lastStatus} for ${file.file_name}; see logs/skybot-kit.log`);
      }
      if (READY_STATUSES.has(lastStatus)) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  assert.ok(file, `document never appeared (last status ${lastStatus})`);
  assert.ok(
    READY_STATUSES.has(String(file.status ?? '').toLowerCase()),
    `document not ready within 210s (last status ${lastStatus})`,
  );
  evidence(`ingested uuid=${file.uuid} status=${file.status} file=${file.file_name}`);
});

test('KB pgvector: retrieve returns the policy chunk', { skip: skipReason ?? false, timeout: 120_000 }, async () => {
  assert.ok(baseUuid, 'create test must run first');
  const results = expectOk(
    await api('POST', `/api/console/skybot/knowledge/bases/${baseUuid}/retrieve`, {
      query: QUERY,
      topK: 3,
    }),
    'retrieve',
  );
  assert.ok(Array.isArray(results), 'retrieve results must be an array');
  assert.ok(results.length > 0, `retrieve returned no hits for ${QUERY}`);

  const hit = results.find((item) => {
    const text = (item.content ?? [])
      .map((part) => part?.text ?? '')
      .join('\n');
    return text.includes('退款政策') || text.includes(KEYWORD);
  });
  assert.ok(hit, `no hit contains the policy text: ${JSON.stringify(results).slice(0, 600)}`);

  const text = (hit.content ?? []).map((part) => part?.text ?? '').join('\n');
  assert.match(text, /7 天内可无理由退款/, `hit text missing the policy: ${text.slice(0, 300)}`);
  assert.ok(Number.isFinite(Number(hit.distance)), `hit must carry a numeric distance: ${JSON.stringify(hit).slice(0, 300)}`);
  assert.ok(hit.metadata?.file_id, 'hit metadata must carry the source file_id');
  assert.equal(String(hit.id ?? '').length > 0, true, 'hit must carry an id');

  evidence(
    `retrieve query=${QUERY} hits=${results.length} id=${hit.id} distance=${hit.distance} file_id=${hit.metadata.file_id}`
    + ` text=${JSON.stringify(text).slice(0, 200)}`,
  );
});

test('KB pgvector: cleanup deletes the test base', { skip: skipReason ?? false, timeout: 60_000 }, async () => {
  assert.ok(baseUuid, 'create test must run first');
  expectOk(
    await api('DELETE', `/api/console/skybot/knowledge/bases/${baseUuid}`),
    'delete knowledge base',
  );
  evidence(`cleanup deleted base uuid=${baseUuid}`);
  baseUuid = null;
});
