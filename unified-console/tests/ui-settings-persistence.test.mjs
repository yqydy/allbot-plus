// 外观设置所需的 ui_settings（字号、侧栏宽度等）在适配层持久化：
// PUT /api/v1/profile 保存，刷新/重启后 GET /api/v1/profile 与登录响应仍可读到。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const routesUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;

const { register: registerChatwoot } = await import(routesUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);

const silentLog = { info() {}, warn() {}, error() {} };
let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'console-ui-settings-'));
  store = openStore(dir);
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const stubAllbot = {
  get: async () => ({ ok: true, channels: [] }),
  inbox: async () => ({ ok: true, conversations: [] }),
  accounts: async () => ({ ok: true, channels: [] }),
  channels: async () => ({ ok: true, channels: [] }),
  conversation: async () => ({ ok: true, messages: [] }),
};

async function startHarness() {
  const router = createRouter();
  registerChatwoot({ route: router.route, config: {}, store, allbot: stubAllbot, log: silentLog });
  const server = http.createServer((req, res) => {
    router.handle(req, res, { config: {}, store, allbot: stubAllbot, log: silentLog }).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error?.message ?? error) }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        async stop() {
          await new Promise(done => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

async function requestJson(baseUrl, suffix, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${suffix}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

test('PUT /api/v1/profile 保存 ui_settings 并跨重启保留', async () => {
  const first = await startHarness();
  let saved;
  try {
    const initial = await requestJson(first.baseUrl, '/api/v1/profile');
    assert.equal(initial.status, 200, initial.text);
    assert.equal(initial.json.ui_settings.locale, 'zh_CN');
    assert.equal(initial.json.ui_settings.font_size, undefined);

    const updated = await requestJson(first.baseUrl, '/api/v1/profile', {
      method: 'PUT',
      body: {
        profile: {
          ui_settings: {
            font_size: '20px',
            sidebar_width: 56,
            editor_message_key: 'enter',
          },
        },
      },
    });
    assert.equal(updated.status, 200, updated.text);
    assert.equal(updated.json.ui_settings.font_size, '20px');
    assert.equal(updated.json.ui_settings.sidebar_width, 56);
    assert.equal(updated.json.ui_settings.editor_message_key, 'enter');
    saved = updated.json;

    const bad = await requestJson(first.baseUrl, '/api/v1/profile', {
      method: 'PUT',
      body: { profile: { ui_settings: { font_size: '99px', sidebar_width: 10 } } },
    });
    assert.equal(bad.status, 200, bad.text);
    assert.equal(bad.json.ui_settings.font_size, '20px', '非法字号不应覆盖已有值');
    assert.equal(bad.json.ui_settings.sidebar_width, 56, '侧栏宽度应限制在 56–320');
  } finally {
    await first.stop();
  }

  // 新 layer 复用同一个 store，模拟刷新/重启。
  const second = await startHarness();
  try {
    const afterRestart = await requestJson(second.baseUrl, '/api/v1/profile');
    assert.equal(afterRestart.json.ui_settings.font_size, '20px');
    assert.equal(afterRestart.json.ui_settings.sidebar_width, 56);
    assert.equal(afterRestart.json.ui_settings.editor_message_key, 'enter');

    const signIn = await requestJson(second.baseUrl, '/auth/sign_in', { method: 'POST' });
    assert.equal(signIn.status, 200, signIn.text);
    assert.equal(signIn.json.payload.data.ui_settings.font_size, '20px');

    const validate = await requestJson(second.baseUrl, '/auth/validate_token');
    assert.equal(validate.json.payload.data.ui_settings.sidebar_width, 56);
    assert.ok(saved);
  } finally {
    await second.stop();
  }
});
