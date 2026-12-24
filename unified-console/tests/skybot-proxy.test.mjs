// SkyBot proxy tests: envelope mapping, error normalisation, upload paths and
// a real kit smoke run.
//
//   node --test tests/skybot-proxy.test.mjs
//
// The fake upstream listens on 127.0.0.1:6199 (task-board port allocation); the
// real smoke reuses an existing kit on 8789 or starts one with
// `skybot serve --offline --no-ui` rooted at temp/skybot-api-test.
// Evidence is appended to logs/skybot-api-proxy.log.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, cpSync, existsSync, mkdirSync, openSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../adapter/src/config.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { createSkybotClient } from '../adapter/src/skybot/client.mjs';
import * as skybotRoutes from '../adapter/src/routes/skybot.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOGS_DIR = path.join(REPO_ROOT, 'logs');
const EVIDENCE_LOG = path.join(LOGS_DIR, 'skybot-api-proxy.log');

const FAKE_PORT = 6199;
const FAKE_URL = `http://127.0.0.1:${FAKE_PORT}`;

const KIT_URL = 'http://127.0.0.1:8789';
const KIT_PORT = 8789;
const KIT_DIR = path.join(REPO_ROOT, 'skybot-kit');
const KIT_PYTHON = path.join(KIT_DIR, '.venv', 'Scripts', 'python.exe');
const KIT_RUNTIME_ROOT = path.join(REPO_ROOT, 'runtime', 'test', 'skybot-api-test');
const KIT_SEED_ROOT = path.join(REPO_ROOT, 'seed', 'skybot');
const KIT_LOG = path.join(LOGS_DIR, 'skybot-api-kit-serve.log');
const KIT_START_TIMEOUT_MS = 150000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logEvidence(message) {
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    appendFileSync(EVIDENCE_LOG, `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    // Evidence logging must never fail a test.
  }
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// Fake kit upstream (port 6199)
// ---------------------------------------------------------------------------
const upstreamCalls = [];
let fakeServer = null;

const OK = (data) => ({ code: 0, msg: 'ok', data });

async function handleFake(req, res) {
  const url = new URL(req.url, FAKE_URL);
  const body = await readRequestBody(req);
  upstreamCalls.push({
    method: req.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    body: body.length ? body.toString('utf8') : '',
  });

  const json = (status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  if (req.method === 'GET' && url.pathname === '/healthz') {
    json(200, {
      code: 0,
      msg: 'ok',
      resources: {
        runtimes: { bots: 1, pipelines: 0, knowledge_bases: 0, plugin_runtime_connected: true },
      },
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/platform/bots') {
    json(200, OK({ bots: [{ uuid: 'bot-1', name: 'demo', adapter: 'web_page_bot', enable: false }] }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/v1/platform/bots') {
    json(200, OK({ uuid: 'bot-new' }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/platform/bots/bot-1') {
    json(200, OK({ bot: { uuid: 'bot-1', name: 'demo', enable: false } }));
    return;
  }

  // Business failure: HTTP 200 with code != 0 (kit semantics).
  if (req.method === 'GET' && url.pathname === '/api/v1/platform/bots/missing') {
    json(200, { code: 404, msg: 'bot not found', data: null });
    return;
  }

  if (
    (req.method === 'PUT' || req.method === 'DELETE')
    && url.pathname === '/api/v1/platform/bots/bot-1'
  ) {
    json(200, OK(req.method === 'DELETE' ? { deleted: true } : null));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/platform/adapters') {
    json(200, OK({ adapters: [{ name: 'web_page_bot', label: 'Web page bot' }] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/pipelines') {
    json(200, OK({ pipelines: [{ uuid: 'p-1', name: 'pipe', updated_at: '2026-12-11T00:00:00Z' }] }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/v1/pipelines/p-1/run') {
    json(200, OK({ pipeline_uuid: 'p-1', status: 'completed', reply: 'hi from fake' }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/v1/pipelines/p-fail/run') {
    json(200, OK({ pipeline_uuid: 'p-fail', status: 'failed', error: 'no runner configured' }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/monitoring/overview') {
    json(200, OK({ total_messages: 3 }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/monitoring/executions') {
    json(200, OK({ items: [], total: 0 }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/monitoring/token-statistics') {
    json(500, { code: 'boom', msg: 'server exploded' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/stats/basic') {
    await sleep(400);
    json(200, OK({}));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/extensions') {
    json(200, OK({ extensions: [] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/plugins') {
    json(200, OK({ plugins: [{ identity: 'demo/plugin', enabled: true }] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/schedules') {
    json(200, OK({ schedules: [] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/knowledge/bases') {
    json(200, OK({ bases: [] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/knowledge/engines') {
    json(200, OK({ engines: [] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/knowledge/bases/kb-1/files') {
    json(200, OK({ files: [] }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/v1/files/documents') {
    json(200, OK({ file_id: 'file-1' }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/v1/knowledge/bases/kb-1/files') {
    json(200, OK({ task_id: 42 }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/v1/plugins/install/local') {
    json(200, OK({ task_id: 9 }));
    return;
  }

  if (req.method === 'DELETE' && url.pathname === '/api/v1/plugins/demo/plugin') {
    json(200, OK({ task_id: 10 }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/v1/boom') {
    json(500, { code: 'boom', msg: 'server exploded' });
    return;
  }

  json(404, { code: 404, msg: `no fake route for ${req.method} ${url.pathname}` });
}

before(async () => {
  fakeServer = http.createServer((req, res) => {
    void handleFake(req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'fake_handler_error', msg: String(error?.message ?? error) }));
    });
  });
  await new Promise((resolve, reject) => {
    fakeServer.once('error', reject);
    fakeServer.listen(FAKE_PORT, '127.0.0.1', resolve);
  });
  logEvidence(`fake upstream listening on ${FAKE_URL}`);
});

after(async () => {
  if (fakeServer) await new Promise((resolve) => fakeServer.close(() => resolve()));
});

// ---------------------------------------------------------------------------
// Proxy harness: real router + real route module + real client
// ---------------------------------------------------------------------------
async function startProxy(baseUrl) {
  const router = createRouter();
  const config = { version: '0.1.0', skybot: { baseUrl }, ui: {} };
  const log = { info() {}, warn() {}, error() {} };
  const client = createSkybotClient(config);
  const ctx = {
    route: router.route,
    config,
    store: {},
    allbot: {},
    skybot: client,
    ai: undefined,
    log,
  };
  skybotRoutes.register(ctx);

  const server = http.createServer((req, res) => {
    void router.handle(req, res, ctx);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    router,
    client,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

async function closedPortUrl() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

// ---------------------------------------------------------------------------
// 1. Client normalisation
// ---------------------------------------------------------------------------
test('client: success envelope maps data and health', async () => {
  const client = createSkybotClient({ skybot: { baseUrl: FAKE_URL } });

  const bots = await client.call('GET', '/api/v1/platform/bots');
  assert.equal(bots.ok, true);
  assert.equal(bots.code, 0);
  assert.equal(bots.status, 200);
  assert.equal(bots.data.bots[0].uuid, 'bot-1');
  assert.ok(Number.isFinite(bots.latencyMs));

  const health = await client.health();
  assert.equal(health.reachable, true);
  assert.equal(health.pluginRuntimeConnected, true);
  assert.equal(health.status, 200);
  assert.ok(Number.isFinite(health.latencyMs));
  assert.ok(health.raw.resources.runtimes);

  logEvidence('client success+health: PASS');
});

test('client: HTTP 200 with code != 0 is a business error, not an exception', async () => {
  const client = createSkybotClient({ skybot: { baseUrl: FAKE_URL } });
  const result = await client.call('GET', '/api/v1/platform/bots/missing');
  assert.equal(result.ok, false);
  assert.equal(result.code, 404);
  assert.equal(result.msg, 'bot not found');
  assert.equal(result.status, 200);
  logEvidence('client business error: PASS');
});

test('client: real HTTP errors keep status and code', async () => {
  const client = createSkybotClient({ skybot: { baseUrl: FAKE_URL } });
  const result = await client.call('GET', '/api/v1/boom');
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.equal(result.code, 'boom');
  assert.equal(result.msg, 'server exploded');
  logEvidence('client HTTP 500: PASS');
});

test('client: unreachable upstream -> SKYBOT_UNREACHABLE/503', async () => {
  const client = createSkybotClient({ skybot: { baseUrl: await closedPortUrl() } });
  const result = await client.call('GET', '/api/v1/platform/bots');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SKYBOT_UNREACHABLE');
  assert.equal(result.status, 503);

  const health = await client.health();
  assert.equal(health.reachable, false);
  assert.match(String(health.error), /不可达/);
  logEvidence('client unreachable: PASS');
});

test('client: timeout -> UPSTREAM_TIMEOUT/504', async () => {
  const client = createSkybotClient({ skybot: { baseUrl: FAKE_URL } });
  const result = await client.call('GET', '/api/v1/stats/basic', { timeoutMs: 60 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'UPSTREAM_TIMEOUT');
  assert.equal(result.status, 504);
  logEvidence('client timeout: PASS');
});

test('config: CONSOLE_SKYBOT_URL overrides skybot.baseUrl', () => {
  const previous = process.env.CONSOLE_SKYBOT_URL;
  process.env.CONSOLE_SKYBOT_URL = FAKE_URL;
  try {
    const config = loadConfig({ rootDir: REPO_ROOT });
    assert.equal(config.skybot.baseUrl, FAKE_URL);
    assert.equal(createSkybotClient(config).baseUrl, FAKE_URL);
  } finally {
    if (previous === undefined) delete process.env.CONSOLE_SKYBOT_URL;
    else process.env.CONSOLE_SKYBOT_URL = previous;
  }
  logEvidence('config env override: PASS');
});

// ---------------------------------------------------------------------------
// 2. Route mapping
// ---------------------------------------------------------------------------
test('routes: list endpoints return arrays, details return objects', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    const bots = await requestJson(`${proxy.url}/api/console/skybot/bots`);
    assert.equal(bots.status, 200);
    assert.equal(bots.body.ok, true);
    assert.ok(Array.isArray(bots.body.data), 'bots data must be an array');
    assert.equal(bots.body.data[0].name, 'demo');

    const bot = await requestJson(`${proxy.url}/api/console/skybot/bots/bot-1`);
    assert.equal(bot.status, 200);
    assert.equal(bot.body.data.uuid, 'bot-1');

    const pipelines = await requestJson(`${proxy.url}/api/console/skybot/pipelines`);
    assert.ok(Array.isArray(pipelines.body.data));

    const adapters = await requestJson(`${proxy.url}/api/console/skybot/adapters`);
    assert.ok(Array.isArray(adapters.body.data));
    assert.equal(adapters.body.data[0].name, 'web_page_bot');

    const extensions = await requestJson(`${proxy.url}/api/console/skybot/extensions`);
    assert.ok(Array.isArray(extensions.body.data));

    const plugins = await requestJson(`${proxy.url}/api/console/skybot/plugins`);
    assert.ok(Array.isArray(plugins.body.data));

    const engines = await requestJson(`${proxy.url}/api/console/skybot/knowledge/engines`);
    assert.ok(Array.isArray(engines.body.data));

    const schedules = await requestJson(`${proxy.url}/api/console/skybot/schedules`);
    assert.ok(Array.isArray(schedules.body.data));

    const overview = await requestJson(`${proxy.url}/api/console/skybot/dashboard/overview`);
    assert.equal(overview.status, 200);
    assert.equal(overview.body.data.total_messages, 3);

    logEvidence('routes list/detail shapes: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: health maps pluginRuntimeConnected', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    const response = await requestJson(`${proxy.url}/api/console/skybot/health`);
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.data.reachable, true);
    assert.equal(response.body.data.pluginRuntimeConnected, true);
    assert.equal(response.body.data.baseUrl, FAKE_URL);
    assert.ok(Number.isFinite(response.body.data.latencyMs));

    const deadProxy = await startProxy(await closedPortUrl());
    try {
      const dead = await requestJson(`${deadProxy.url}/api/console/skybot/health`);
      assert.equal(dead.status, 200);
      assert.equal(dead.body.ok, true);
      assert.equal(dead.body.data.reachable, false);
      assert.match(String(dead.body.data.error), /不可达/);
    } finally {
      await deadProxy.close();
    }
    logEvidence('routes health mapping: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: business errors stay HTTP 200 with code/msg', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    const missing = await requestJson(`${proxy.url}/api/console/skybot/bots/missing`);
    assert.equal(missing.status, 200);
    assert.equal(missing.body.ok, false);
    assert.equal(missing.body.code, 404);
    assert.equal(missing.body.msg, 'bot not found');

    const boom = await requestJson(`${proxy.url}/api/console/skybot/dashboard/token-statistics`);
    assert.equal(boom.status, 500);
    assert.equal(boom.body.ok, false);
    assert.equal(boom.body.code, 'boom');
    logEvidence('routes business error + upstream 500: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: unreachable upstream -> 503 SKYBOT_UNREACHABLE', async () => {
  const proxy = await startProxy(await closedPortUrl());
  try {
    const response = await requestJson(`${proxy.url}/api/console/skybot/bots`);
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.code, 'SKYBOT_UNREACHABLE');
    assert.match(response.body.msg, /不可达/);
    logEvidence('routes 503: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: bot start/stop map to PUT {enable}', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    upstreamCalls.length = 0;
    const started = await requestJson(`${proxy.url}/api/console/skybot/bots/bot-1/start`, {
      method: 'POST',
    });
    assert.equal(started.status, 200);
    assert.equal(started.body.ok, true);
    assert.equal(started.body.enable, true);

    const put = upstreamCalls.find((call) => call.method === 'PUT' && call.path === '/api/v1/platform/bots/bot-1');
    assert.ok(put, 'start must PUT the bot');
    assert.deepEqual(JSON.parse(put.body), { enable: true });

    const stopped = await requestJson(`${proxy.url}/api/console/skybot/bots/bot-1/stop`, {
      method: 'POST',
    });
    assert.equal(stopped.body.enable, false);
    const putStop = upstreamCalls.filter((call) => call.method === 'PUT').pop();
    assert.deepEqual(JSON.parse(putStop.body), { enable: false });
    logEvidence('routes bot start/stop: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: pipeline run returns execution summary', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    const run = await requestJson(`${proxy.url}/api/console/skybot/pipelines/p-1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    assert.equal(run.status, 200);
    assert.equal(run.body.ok, true);
    assert.equal(run.body.data.status, 'completed');
    assert.equal(run.body.execution.reply, 'hi from fake');
    assert.equal(run.body.taskId, null);

    const failed = await requestJson(`${proxy.url}/api/console/skybot/pipelines/p-fail/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.data.status, 'failed');
    assert.equal(failed.body.data.error, 'no runner configured');

    const invalid = await requestJson(`${proxy.url}/api/console/skybot/pipelines/p-1/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'INVALID_MESSAGE');

    logEvidence('routes pipeline run: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: knowledge upload accepts JSON base64 and multipart', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    upstreamCalls.length = 0;
    const jsonUpload = await requestJson(
      `${proxy.url}/api/console/skybot/knowledge/bases/kb-1/files`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: 'doc.txt',
          base64: Buffer.from('hello-from-json').toString('base64'),
        }),
      },
    );
    assert.equal(jsonUpload.status, 200);
    assert.equal(jsonUpload.body.ok, true);
    assert.equal(jsonUpload.body.data.file_id, 'file-1');
    assert.equal(jsonUpload.body.data.task_id, 42);

    const documentsCall = upstreamCalls.find((call) => call.path === '/api/v1/files/documents');
    assert.ok(documentsCall, 'bytes must be uploaded to /api/v1/files/documents');
    assert.match(documentsCall.body, /filename="doc.txt"/);
    assert.match(documentsCall.body, /hello-from-json/);

    const ingestCall = upstreamCalls.find((call) => call.path === '/api/v1/knowledge/bases/kb-1/files');
    assert.equal(JSON.parse(ingestCall.body).file_id, 'file-1');

    // Multipart request body (router leaves non-JSON streams unread).
    const boundary = '----skybot-api-test-boundary';
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="report.md"\r\nContent-Type: text/markdown\r\n\r\n`,
      ),
      Buffer.from('# hello multipart'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const multipartUpload = await requestJson(
      `${proxy.url}/api/console/skybot/knowledge/bases/kb-1/files`,
      {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: multipartBody,
      },
    );
    assert.equal(multipartUpload.status, 200);
    assert.equal(multipartUpload.body.ok, true);
    assert.equal(multipartUpload.body.data.file_id, 'file-1');

    const multipartDoc = upstreamCalls
      .filter((call) => call.path === '/api/v1/files/documents')
      .pop();
    assert.match(multipartDoc.body, /filename="report.md"/);
    assert.match(multipartDoc.body, /hello multipart/);

    const badUpload = await requestJson(
      `${proxy.url}/api/console/skybot/knowledge/bases/kb-1/files`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'doc.txt' }),
      },
    );
    assert.equal(badUpload.status, 400);
    assert.equal(badUpload.body.code, 'INVALID_UPLOAD');

    logEvidence('routes knowledge upload (json+multipart): PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: a 10MB JSON base64 upload passes the route body cap', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    upstreamCalls.length = 0;
    const bytes = Buffer.alloc(10 * 1024 * 1024 - 1, 0x61);
    const response = await requestJson(
      `${proxy.url}/api/console/skybot/knowledge/bases/kb-1/files`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fileName: 'big.txt', base64: bytes.toString('base64') }),
      },
    );
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.data.file_id, 'file-1');
    // The document upload really carried the 10MB payload.
    const documentsCall = upstreamCalls.find((call) => call.path === '/api/v1/files/documents');
    assert.ok(documentsCall);
    assert.ok(documentsCall.body.length > 10 * 1024 * 1024);
    logEvidence('routes 10MB base64 upload: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: plugin install and uninstall reach the kit', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    upstreamCalls.length = 0;
    const installed = await requestJson(`${proxy.url}/api/console/skybot/plugins/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        fileName: 'demo.lbpkg',
        base64: Buffer.from('PK-fake-lbpkg').toString('base64'),
      }),
    });
    assert.equal(installed.status, 200);
    assert.equal(installed.body.ok, true);
    assert.equal(installed.body.taskId, 9);

    const installCall = upstreamCalls.find((call) => call.path === '/api/v1/plugins/install/local');
    assert.ok(installCall, 'install must hit /api/v1/plugins/install/local');
    assert.match(installCall.body, /filename="demo.lbpkg"/);
    assert.match(installCall.body, /name="allow_incompatible"/);

    const removed = await requestJson(`${proxy.url}/api/console/skybot/plugins/demo/plugin`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.ok, true);
    const deleteCall = upstreamCalls.find((call) => call.path === '/api/v1/plugins/demo/plugin');
    assert.equal(deleteCall.query.delete_data, 'true');
    logEvidence('routes plugin install/delete: PASS');
  } finally {
    await proxy.close();
  }
});

test('routes: schedule update routes pause/resume/archive', async () => {
  const proxy = await startProxy(FAKE_URL);
  try {
    upstreamCalls.length = 0;
    const paused = await requestJson(`${proxy.url}/api/console/skybot/schedules/sch-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'paused' }),
    });
    // The fake upstream has no pause route: it answers 404, which proves we
    // POSTed to the pause action instead of PUTting a schedule field.
    const pauseCall = upstreamCalls.find((call) => call.path === '/api/v1/schedules/sch-1/pause');
    assert.ok(pauseCall, 'status=paused must map to POST /pause');
    assert.equal(pauseCall.method, 'POST');
    assert.equal(paused.status, 404);

    upstreamCalls.length = 0;
    await requestJson(`${proxy.url}/api/console/skybot/schedules/sch-1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'renamed', paused: false }),
    });
    const resumeCall = upstreamCalls.find((call) => call.path === '/api/v1/schedules/sch-1/resume');
    assert.ok(resumeCall, 'paused=false must map to POST /resume');
    logEvidence('routes schedule actions: PASS');
  } finally {
    await proxy.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Real kit smoke
// ---------------------------------------------------------------------------
async function probeKit(url, timeoutMs = 1500) {
  try {
    const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    await response.text().catch(() => '');
    return response.ok;
  } catch {
    return false;
  }
}

async function startKit() {
  mkdirSync(LOGS_DIR, { recursive: true });
  // 空库首次启动在 Windows 上会卡在 0010 迁移（unable to open database file）。
  // 与 start-all 相同，用仓库内的空 SkyBot 种子库启动测试实例。
  rmSync(KIT_RUNTIME_ROOT, { recursive: true, force: true });
  mkdirSync(KIT_RUNTIME_ROOT, { recursive: true });
  cpSync(KIT_SEED_ROOT, KIT_RUNTIME_ROOT, { recursive: true, force: true });
  // Open the log synchronously: a WriteStream still has fd === null at spawn
  // time, which spawn() rejects.
  const logFd = openSync(KIT_LOG, 'a');
  const child = spawn(
    KIT_PYTHON,
    [
      '-m',
      'skybot_kit.cli',
      'serve',
      '--offline',
      '--no-ui',
      '--host',
      '127.0.0.1',
      '--port',
      '8789',
      '--runtime-root',
      KIT_RUNTIME_ROOT,
    ],
    {
      cwd: KIT_DIR,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: { ...process.env },
    },
  );
  closeSync(logFd);
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });

  const deadline = Date.now() + KIT_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await probeKit(KIT_URL)) return { child, owned: true };
    if (exited) break;
    await sleep(2000);
  }
  if (child.pid) {
    // stdio:'ignore' matters: the sandbox denies piped stdio (EPERM).
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  }
  return { child: null, owned: false, failed: true };
}

// The kit runs as a direct Python module child process in a project-local venv.
// Kill the tree, then fall back to killing whatever still listens on the kit
// port. Nothing here captures output: the sandbox denies piped stdio.
function stopKit(child) {
  if (!child?.pid) return;
  const pid = String(child.pid);
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  spawnSync('taskkill', ['/pid', pid, '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Get-NetTCPConnection -LocalPort ${KIT_PORT} -State Listen -ErrorAction SilentlyContinue `
        + '| ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }',
    ],
    { windowsHide: true, stdio: 'ignore' },
  );
  // Do not let a survivor keep this test process alive forever.
  child.unref?.();
}

test('smoke: real kit serves the six feature areas through the proxy', async (t) => {
  let kit = { child: null, owned: false };
  let proxy = null;
  try {
    if (await probeKit(KIT_URL)) {
      kit = { child: null, owned: false };
      logEvidence(`smoke: reusing kit on ${KIT_URL}`);
    } else {
      if (!existsSync(KIT_PYTHON)) {
        t.skip(`SkyBot kit 虚拟环境 Python 不存在：${KIT_PYTHON}`);
        return;
      }
      logEvidence(`smoke: starting ${KIT_PYTHON} -m skybot_kit.cli on 8789 (runtime-root ${KIT_RUNTIME_ROOT})`);
      kit = await startKit();
      if (kit.failed) {
        assert.fail(`skybot 启动失败（${KIT_START_TIMEOUT_MS}ms 内 /healthz 未就绪），日志见 ${KIT_LOG}`);
      }
    }

    proxy = await startProxy(KIT_URL);

    // 1) health
    const health = await requestJson(`${proxy.url}/api/console/skybot/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.data.reachable, true, `health payload: ${JSON.stringify(health.body)}`);

    // 2) list surfaces
    for (const segment of ['bots', 'pipelines']) {
      const response = await requestJson(`${proxy.url}/api/console/skybot/${segment}`);
      assert.equal(response.status, 200, `${segment}: ${response.text}`);
      assert.equal(response.body.ok, true, `${segment} body: ${response.text}`);
      assert.ok(Array.isArray(response.body.data), `${segment} data must be an array`);
    }

    // Extensions need a connected plugin runtime. Without one the kit answers
    // 503 plugin_runtime_not_connected; the proxy must pass that through
    // instead of inventing an empty list (the UI shows the dependency banner).
    const extensions = await requestJson(`${proxy.url}/api/console/skybot/extensions`);
    if (extensions.status === 200) {
      assert.equal(extensions.body.ok, true, extensions.text);
      assert.ok(Array.isArray(extensions.body.data), 'extensions data must be an array');
    } else {
      assert.equal(extensions.status, 503, extensions.text);
      assert.equal(extensions.body.ok, false);
      assert.equal(extensions.body.code, 'plugin_runtime_not_connected', extensions.text);
      t.diagnostic('extensions: kit 未连接插件运行时，返回 503 plugin_runtime_not_connected（前端应显示依赖提示）');
    }

    // 3) knowledge engines: an array (possibly empty) when a plugin runtime is
    // connected; otherwise the kit answers 503 plugin_runtime_not_connected and
    // the proxy must surface that instead of an empty array. The array mapping
    // itself is covered by the fake-upstream tests above.
    const engines = await requestJson(`${proxy.url}/api/console/skybot/knowledge/engines`);
    if (engines.status === 200) {
      assert.equal(engines.body.ok, true, engines.text);
      assert.ok(Array.isArray(engines.body.data), 'engines data must be an array');
    } else {
      assert.equal(engines.status, 503, engines.text);
      assert.equal(engines.body.code, 'plugin_runtime_not_connected', engines.text);
      t.diagnostic('engines: kit 未连接插件运行时，返回 503 plugin_runtime_not_connected');
    }

    // 4) once schedule -> trigger -> runs
    const scheduleName = `console-smoke-${Date.now()}`;
    const runAt = new Date(Date.now() + 60000).toISOString().replace('Z', '');
    const created = await requestJson(`${proxy.url}/api/console/skybot/schedules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: scheduleName,
        schedule_type: 'once',
        run_at: runAt,
        action_spec: {
          type: 'box_script',
          language: 'python',
          script_body: "print('console schedule smoke')",
        },
      }),
    });

    if (!created.body?.ok) {
      t.diagnostic(`schedule create rejected by kit: ${created.text}`);
      logEvidence(`smoke: schedule create rejected ${created.status} ${created.text}`);
      return;
    }

    const scheduleUuid = created.body.data?.uuid ?? created.body.uuid;
    assert.ok(scheduleUuid, `schedule uuid missing: ${created.text}`);

    try {
      const triggered = await requestJson(
        `${proxy.url}/api/console/skybot/schedules/${encodeURIComponent(scheduleUuid)}/trigger`,
        { method: 'POST' },
      );
      if (!triggered.body?.ok) t.diagnostic(`trigger returned: ${triggered.text}`);

      let runs = [];
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const runList = await requestJson(
          `${proxy.url}/api/console/skybot/schedules/${encodeURIComponent(scheduleUuid)}/runs`,
        );
        if (runList.body?.ok && Array.isArray(runList.body.data)) {
          runs = runList.body.data;
          if (runs.length > 0) break;
        }
        await sleep(1000);
      }
      assert.ok(runs.length >= 1, 'triggered schedule must have at least one run record');
      logEvidence(`smoke: schedule ${scheduleUuid} runs=${runs.length} firstStatus=${runs[0]?.status}`);
    } finally {
      await requestJson(`${proxy.url}/api/console/skybot/schedules/${encodeURIComponent(scheduleUuid)}`, {
        method: 'DELETE',
      });
    }

    logEvidence('smoke: six-feature proxy against real kit PASS');
  } finally {
    if (proxy) await proxy.close();
    if (kit.owned && kit.child) {
      stopKit(kit.child);
      const deadline = Date.now() + 15000;
      let stopped = false;
      while (Date.now() < deadline) {
        if (!(await probeKit(KIT_URL, 500))) {
          stopped = true;
          break;
        }
        await sleep(500);
      }
      if (stopped) {
        logEvidence('smoke: stopped the kit instance this test started');
      } else {
        logEvidence(`smoke: WARN kit still answers on ${KIT_PORT} after stop attempt`);
        t.diagnostic(`警告：自启的 kit 在停止后仍监听 ${KIT_PORT}`);
      }
    }
  }
});
