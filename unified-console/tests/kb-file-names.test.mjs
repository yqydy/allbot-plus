// 知识库文件显示名修复：
// 1. 适配层上传时记住原始文件名（console.db），文件列表接口回填 display_name；
// 2. 前端文件显示名工具优先 display_name，旧数据回退内部路径短名；
// 3. 文件列表与检索来源不再展示内部存储路径。
//
//   node --test tests/kb-file-names.test.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openStore } from '../adapter/src/store.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { createSkybotClient } from '../adapter/src/skybot/client.mjs';
import * as skybotRoutes from '../adapter/src/routes/skybot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');
const UI_HELPER = 'ui/app/javascript/dashboard/routes/console/components/skybot/knowledge/file-names.js';

test('store: records and returns original knowledge-base file names', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-file-names-store-'));
  try {
    const store = openStore(dir);
    assert.equal(typeof store.rememberKbFileName, 'function');
    assert.equal(typeof store.getKbFileNames, 'function');
    assert.deepEqual(store.getKbFileNames('kb-1'), {});
    store.rememberKbFileName('kb-1', 'v1/a/b.docx', '摸着良心不会痛公司介绍.docx');
    assert.deepEqual(store.getKbFileNames('kb-1'), {
      'v1/a/b.docx': '摸着良心不会痛公司介绍.docx',
    });
    store.close();
    const reopened = openStore(dir);
    assert.deepEqual(reopened.getKbFileNames('kb-1'), {
      'v1/a/b.docx': '摸着良心不会痛公司介绍.docx',
    });
    assert.deepEqual(reopened.getKbFileNames('kb-2'), {});
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('adapter: upload remembers original file name and file list returns display_name', async () => {
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'POST' && url.pathname === '/api/v1/files/documents') {
        json(200, { code: 0, msg: 'ok', data: { file_id: 'v1/kb/abc.docx' } });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/knowledge/bases/kb-1/files') {
        json(200, { code: 0, msg: 'ok', data: { task_id: 7 } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/knowledge/bases/kb-1/files') {
        json(200, {
          code: 0,
          msg: 'ok',
          data: {
            files: [
              {
                uuid: 'file-uuid-1',
                file_name: 'v1/kb/abc.docx',
                extension: 'docx',
                status: 'completed',
                created_at: '2026-12-22 05:33:02',
              },
            ],
          },
        });
        return;
      }
      if (
        req.method === 'GET'
        && url.pathname === '/api/v1/knowledge/bases/kb-1/files/file-uuid-1/chunks'
      ) {
        json(200, {
          code: 0,
          msg: 'ok',
          data: {
            file_uuid: 'file-uuid-1',
            chunks: [{ id: 'chunk-0', chunk_index: 0, text: '第一块内容', length: 5 }],
            total: 1,
          },
        });
        return;
      }
      json(404, { code: 404, msg: `no route ${req.method} ${url.pathname}` });
    });
  });
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${fake.address().port}`;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-file-names-route-'));
  const store = openStore(dir);
  try {
    const router = createRouter();
    const config = { skybot: { baseUrl: fakeUrl } };
    const log = { info() {}, warn() {}, error() {} };
    const ctx = {
      route: router.route,
      config,
      store,
      allbot: {},
      skybot: createSkybotClient(config),
      log,
    };
    skybotRoutes.register(ctx);
    const server = http.createServer((req, res) => {
      void router.handle(req, res, ctx);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const upload = await fetch(`${base}/api/console/skybot/knowledge/bases/kb-1/files`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileName: '产品介绍.docx',
          base64: Buffer.from('hello').toString('base64'),
        }),
      });
      const uploadBody = await upload.json();
      assert.equal(upload.status, 200);
      assert.equal(uploadBody.data.display_name, '产品介绍.docx');

      const list = await fetch(`${base}/api/console/skybot/knowledge/bases/kb-1/files`);
      const listBody = await list.json();
      assert.equal(listBody.ok, true);
      assert.equal(listBody.data[0].display_name, '产品介绍.docx');

      const chunks = await fetch(
        `${base}/api/console/skybot/knowledge/bases/kb-1/files/file-uuid-1/chunks?limit=100&offset=0`,
      );
      const chunksBody = await chunks.json();
      assert.equal(chunks.status, 200);
      assert.equal(chunksBody.ok, true);
      assert.equal(chunksBody.data.total, 1);
      assert.equal(chunksBody.data.chunks[0].text, '第一块内容');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    store.close();
    await new Promise((resolve) => fake.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UI: file display name prefers original name and falls back for legacy rows', async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, UI_HELPER)).href);
  const { fileDisplayName } = mod;
  assert.equal(
    fileDisplayName({
      display_name: '公司介绍.docx',
      file_name: 'v1/x/y.docx',
      uuid: 'abcdef12-0000',
      extension: 'docx',
    }),
    '公司介绍.docx',
  );
  assert.equal(
    fileDisplayName({ file_name: '原始名字.pdf', uuid: 'abcdef12-0000', extension: 'pdf' }),
    '原始名字.pdf',
  );
  assert.equal(
    fileDisplayName({ file_name: 'v1/6318/abc.docx', uuid: 'abcdef12-0000', extension: 'docx' }),
    '文档 abcdef12.docx',
  );
  assert.equal(
    fileDisplayName({ file_name: 'v1/6318/abc.docx', uuid: '', extension: 'docx' }),
    'v1/6318/abc.docx',
  );
});

test('UI: file list and retrieval source use display names instead of internal paths', () => {
  const panel = read(
    'ui/app/javascript/dashboard/routes/console/components/skybot/knowledge/KnowledgeFilePanel.vue',
  );
  const retrieval = read(
    'ui/app/javascript/dashboard/routes/console/components/skybot/knowledge/KnowledgeRetrievalPanel.vue',
  );
  assert.match(panel, /fileDisplayName/);
  assert.doesNotMatch(panel, /内部路径：/);
  assert.match(panel, /查看分块/);
  assert.match(panel, /分块内容/);
  assert.match(panel, /共 \{\{ chunkTotal \}\} 块/);
  assert.match(panel, /chunk\.text/);
  assert.match(retrieval, /fileDisplayName/);
  assert.doesNotMatch(retrieval, /shortNameOf/);
});
