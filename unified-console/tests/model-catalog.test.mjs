// 模型列表 / 连通性探测（系统设置页新增能力）。
//
// 全部 hermetic：本地起一个 OpenAI 兼容的上游桩 + 进程内 bare router，
// 不连真实模型服务、不读真实 runtime。

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createRouter } = await import(
  pathToFileURL(path.join(repoRoot, 'adapter', 'src', 'router.mjs')).href
);
const {
  extractModelEntries,
  normalizeBaseUrl,
  ModelCatalogError,
} = await import(
  pathToFileURL(path.join(repoRoot, 'adapter', 'src', 'ai', 'model-catalog.mjs')).href
);
const modelCatalogRoute = await import(
  pathToFileURL(path.join(repoRoot, 'adapter', 'src', 'routes', 'model-catalog.mjs')).href
);

// ---- 纯函数 -------------------------------------------------------------

test('extractModelEntries：兼容 OpenAI / 嵌套 / 裸数组 / 字符串五种形状', () => {
  assert.deepEqual(
    extractModelEntries({ object: 'list', data: [{ id: 'alpha' }, { id: 'beta', owned_by: 'acme' }] })
      .map((item) => item.id),
    ['alpha', 'beta'],
  );
  assert.deepEqual(
    extractModelEntries({ data: { models: [{ id: 'nested-1' }] } }).map((item) => item.id),
    ['nested-1'],
  );
  assert.deepEqual(
    extractModelEntries({ models: ['plain-a', 'plain-b'] }).map((item) => item.id),
    ['plain-a', 'plain-b'],
  );
  assert.deepEqual(extractModelEntries(['bare-1']).map((item) => item.id), ['bare-1']);
  assert.deepEqual(
    extractModelEntries({ models: [{ name: 'named', display_name: '显示名' }] })[0],
    { id: 'named', name: '显示名', ownedBy: null },
  );
  // 去重且保持上游顺序。
  assert.deepEqual(
    extractModelEntries([{ id: 'dup' }, { id: 'dup' }, { id: 'other' }]).map((item) => item.id),
    ['dup', 'other'],
  );
  assert.deepEqual(extractModelEntries(null), []);
});

test('normalizeBaseUrl：去掉粘贴进来的端点后缀，拒绝非 http(s)', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:3000/v1/'), 'http://127.0.0.1:3000/v1');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:3000/v1/chat/completions'), 'http://127.0.0.1:3000/v1');
  assert.equal(normalizeBaseUrl('https://api.example.com/v1/models?x=1'), 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('  '), '');
  assert.throws(
    () => normalizeBaseUrl('ftp://example.com/v1'),
    (error) => error instanceof ModelCatalogError && error.code === 'MODEL_BASE_URL_INVALID',
  );
});

// ---- 进程内服务：上游桩 + 适配层路由 ------------------------------------

const UPSTREAM_REQUESTS = [];
let upstreamBase = '';
let adapterBase = '';
let runtimeDir = '';
let adapterServer = null;
let upstreamServer = null;

function jsonResponse(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
    server.listen(0, '127.0.0.1');
  });
  return server.address().port;
}

async function requestJson(url, { method = 'GET', body } = {}) {
  const init = {
    method,
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json' },
  };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function fakeSkybot(handler) {
  return {
    async call(method, apiPath, options = {}) {
      return handler(method, apiPath, options);
    },
  };
}

before(async () => {
  // 上游桩：/v1 正常、/nokey 401、/nomodels 只有对话接口。
  upstreamServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      UPSTREAM_REQUESTS.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization ?? null,
        body: chunks.length ? Buffer.concat(chunks).toString('utf8') : '',
      });
      if (req.url === '/v1/models') {
        jsonResponse(res, 200, {
          object: 'list',
          data: [{ id: 'alpha' }, { id: 'beta', owned_by: 'acme' }],
        });
        return;
      }
      if (req.url === '/nokey/v1/models') {
        jsonResponse(res, 401, { error: { message: 'invalid api key' } });
        return;
      }
      if (req.url === '/nomodels/v1/models') {
        jsonResponse(res, 404, { error: { message: 'not found' } });
        return;
      }
      if (req.url === '/nomodels/v1/chat/completions') {
        jsonResponse(res, 200, {
          choices: [{ message: { role: 'assistant', content: 'pong' } }],
        });
        return;
      }
      jsonResponse(res, 404, { error: { message: 'unexpected path' } });
    });
  });
  const upstreamPort = await listen(upstreamServer);
  upstreamBase = `http://127.0.0.1:${upstreamPort}`;

  runtimeDir = mkdtempSync(path.join(tmpdir(), 'unified-console-catalog-'));
  mkdirSync(runtimeDir, { recursive: true });

  const router = createRouter();
  const config = { runtimeDir };
  const skybot = fakeSkybot((method, apiPath) => {
    if (method === 'GET' && apiPath === '/api/v1/provider/models/llm') {
      return {
        ok: true,
        code: 0,
        msg: 'ok',
        latencyMs: 3,
        data: {
          models: [
            { uuid: 'm-1', name: 'kit-model-a' },
            { uuid: 'm-2', name: 'kit-model-b', provider_uuid: 'p-1' },
          ],
        },
      };
    }
    return { ok: false, status: 404, code: 'NOT_FOUND', msg: 'not found' };
  });
  const log = { info() {}, warn() {}, error() {} };
  const ctx = { route: router.route, config, store: null, allbot: null, skybot, log };
  await modelCatalogRoute.register(ctx);

  adapterServer = http.createServer((req, res) => {
    router.handle(req, res, ctx).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error?.message ?? '测试服务内部错误' }));
      }
    });
  });
  const adapterPort = await listen(adapterServer);
  adapterBase = `http://127.0.0.1:${adapterPort}`;
});

after(async () => {
  for (const server of [adapterServer, upstreamServer]) {
    if (!server) continue;
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
  }
  try {
    rmSync(runtimeDir, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放有延迟；temp 目录本身可丢。
  }
});

const post = (suffix, body) => requestJson(`${adapterBase}${suffix}`, { method: 'POST', body });

// ---- 路由行为 -----------------------------------------------------------

test('POST /ai/models：拉取 OpenAI 兼容模型列表', async () => {
  UPSTREAM_REQUESTS.length = 0;
  const result = await post('/api/console/ai/models', {
    provider: 'openai',
    baseUrl: `${upstreamBase}/v1`,
    apiKey: 'sk-request-key',
  });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.count, 2);
  assert.deepEqual(result.json.models.map((item) => item.id), ['alpha', 'beta']);
  assert.equal(result.json.apiKeySource, 'request');
  assert.equal(result.json.endpoint, `${upstreamBase}/v1/models`);
  assert.equal(UPSTREAM_REQUESTS[0].url, '/v1/models');
  assert.equal(UPSTREAM_REQUESTS[0].authorization, 'Bearer sk-request-key');
  assert.ok(!result.text.includes('sk-request-key'), '响应不得回显 API Key');
});

test('POST /ai/models：缺 Base URL 时 400，mock 提供方给出可执行提示', async () => {
  const missing = await post('/api/console/ai/models', { provider: 'openai', baseUrl: '' });
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.code, 'MODEL_BASE_URL_REQUIRED');

  const mock = await post('/api/console/ai/models', { provider: 'mock' });
  assert.equal(mock.status, 400, mock.text);
  assert.equal(mock.json.code, 'MODEL_PROVIDER_UNSUPPORTED');
});

test('POST /ai/models：非法 Base URL / 非法 provider 被拒', async () => {
  const badUrl = await post('/api/console/ai/models', { provider: 'openai', baseUrl: 'ftp://example.com/v1' });
  assert.equal(badUrl.status, 400, badUrl.text);
  assert.equal(badUrl.json.code, 'MODEL_BASE_URL_INVALID');

  const badProvider = await post('/api/console/ai/models', { provider: 'wat' });
  assert.equal(badProvider.status, 400, badProvider.text);
  assert.equal(badProvider.json.code, 'INVALID_PROVIDER');
});

test('POST /ai/models：pipeline 读 SkyBot 已登记模型', async () => {
  const result = await post('/api/console/ai/models', { provider: 'pipeline' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.count, 2);
  assert.deepEqual(result.json.models.map((item) => item.id), ['kit-model-a', 'kit-model-b']);
  assert.equal(result.json.endpoint, '/api/v1/provider/models/llm');
});

test('POST /ai/test：模型在列表内 / 不在列表内都能给出明确结论', async () => {
  const hit = await post('/api/console/ai/test', {
    provider: 'openai',
    baseUrl: `${upstreamBase}/v1`,
    model: 'alpha',
  });
  assert.equal(hit.status, 200, hit.text);
  assert.equal(hit.json.mode, 'models');
  assert.equal(hit.json.modelAvailable, true);
  assert.match(hit.json.message, /包含「alpha」/);

  const miss = await post('/api/console/ai/test', {
    provider: 'openai',
    baseUrl: `${upstreamBase}/v1`,
    model: 'gamma',
  });
  assert.equal(miss.status, 200, miss.text);
  assert.equal(miss.json.modelAvailable, false);
  assert.match(miss.json.message, /没有「gamma」/);
});

test('POST /ai/test：401 直接报错，不会退回对话探测', async () => {
  UPSTREAM_REQUESTS.length = 0;
  const result = await post('/api/console/ai/test', {
    provider: 'openai',
    baseUrl: `${upstreamBase}/nokey/v1`,
    model: 'alpha',
  });
  assert.equal(result.status, 401, result.text);
  assert.equal(result.json.code, 'MODEL_UNAUTHORIZED');
  assert.equal(UPSTREAM_REQUESTS.length, 1, '只应请求一次 /models');
});

test('POST /ai/test：上游没有 /models 时回退到最小对话请求', async () => {
  UPSTREAM_REQUESTS.length = 0;
  const result = await post('/api/console/ai/test', {
    provider: 'openai',
    baseUrl: `${upstreamBase}/nomodels/v1`,
    model: 'fallback-model',
  });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.mode, 'chat');
  assert.equal(result.json.modelAvailable, true);
  const chat = UPSTREAM_REQUESTS.find((item) => item.url === '/nomodels/v1/chat/completions');
  assert.ok(chat, '应请求对话接口');
  const sent = JSON.parse(chat.body);
  assert.equal(sent.model, 'fallback-model');
  assert.equal(sent.max_tokens, 1);
});

test('POST /ai/models：未传 apiKey 时用 console.json 里保存的 key', async () => {
  writeFileSync(
    path.join(runtimeDir, 'console.json'),
    JSON.stringify(
      {
        ai: {
          model: {
            provider: 'openai',
            baseUrl: `${upstreamBase}/v1`,
            model: 'alpha',
            apiKey: 'sk-stored-key',
            requester: 'lmstudio-chat-completions',
            providerName: '示例提供方',
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  UPSTREAM_REQUESTS.length = 0;
  const result = await post('/api/console/ai/models', { provider: 'openai' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.apiKeySource, 'stored');
  assert.equal(result.json.baseUrl, `${upstreamBase}/v1`);
  assert.equal(UPSTREAM_REQUESTS[0].authorization, 'Bearer sk-stored-key');
  assert.ok(!result.text.includes('sk-stored-key'), '响应不得回显 API Key');
});
