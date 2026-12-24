// 市场元数据行为测试（P2-01 安装来源 / P2-02 demo seed 不覆盖用户资源）。
//
// 全部 hermetic：fake skybot 只返回固定数据，不连 kit / 市场。

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skybotDir = path.join(repoRoot, 'adapter', 'src', 'skybot');
const {
  DEMO_ALT_NAME,
  DEMO_BOT_NAME,
  DEMO_PIPELINE_NAME,
  listInstalledPlugins,
  seedDemo,
} = await import(
  pathToFileURL(path.join(skybotDir, 'marketplace.mjs')).href
);
const { forgetInstallSource, recordInstallSource } = await import(
  pathToFileURL(path.join(skybotDir, 'install.mjs')).href
);
const { ensureEmbeddingModel } = await import(
  pathToFileURL(path.join(skybotDir, 'models.mjs')).href
);

const roots = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function tempRuntimeDir() {
  const root = await mkdtemp(path.join(tmpdir(), 'unified-console-source-'));
  roots.push(root);
  return root;
}

function fakeSkybot(handler) {
  const calls = [];
  return {
    calls,
    async call(method, apiPath, options = {}) {
      calls.push({ method, path: apiPath, body: options.body ?? null });
      return handler(method, apiPath, options);
    },
  };
}

// ---- P2-01: 市场安装来源 ------------------------------------------------

test('source：市场安装经 /install/local 也标 marketplace，内置插件不被覆盖', async () => {
  const runtimeDir = await tempRuntimeDir();
  await recordInstallSource(runtimeDir, 'langbot-team', 'LangRAG', 'marketplace');

  const installed = [
    {
      author: 'langbot-team',
      name: 'LangRAG',
      install_source: 'local', // kit 对 /install/local 的真实返回值
      enabled: true,
      manifest: { manifest: { metadata: { version: '1.2.3' } } },
    },
    {
      author: 'langbot-team',
      name: 'LocalAgent',
      install_source: 'builtin',
      enabled: true,
      manifest: { manifest: { metadata: { version: '0.2.20' }, owner: 'langbot-team/LocalAgent' } },
    },
  ];
  const skybot = fakeSkybot((method, apiPath) => {
    if (method === 'GET' && apiPath === '/api/v1/plugins') {
      return { ok: true, data: { plugins: installed } };
    }
    // extensions 不可用不影响已安装列表。
    return { ok: false, status: 404, code: 'NOT_FOUND', msg: 'not found' };
  });

  const list = await listInstalledPlugins({ skybot, runtimeDir });
  const langrag = list.find((item) => item.name === 'LangRAG');
  const localAgent = list.find((item) => item.name === 'LocalAgent');
  assert.equal(langrag.source, 'marketplace', '市场安装应显示 marketplace，而不是 kit 的 local');
  assert.equal(localAgent.source, 'builtin', '内置插件优先保留 builtin');

  // 卸载后记录移除，回到 kit 的 install_source。
  await forgetInstallSource(runtimeDir, 'langbot-team', 'LangRAG');
  const afterUninstall = await listInstalledPlugins({ skybot, runtimeDir });
  assert.equal(afterUninstall.find((item) => item.name === 'LangRAG').source, 'local');
});

// ---- P2-02: demo seed 不覆盖用户同名资源 --------------------------------

test('demo seed：同名用户处理器/机器人不被改写，示例改用示例名', async () => {
  const userPipeline = { uuid: 'user-pipeline', name: DEMO_PIPELINE_NAME, description: '我自己的处理器' };
  const userBot = {
    uuid: 'user-bot',
    name: DEMO_BOT_NAME,
    adapter: 'web_page_bot',
    description: '我自己的机器人',
    enable: false,
  };
  const skybot = fakeSkybot((method, apiPath) => {
    if (method === 'GET' && apiPath === '/api/v1/pipelines') {
      return { ok: true, data: { pipelines: [userPipeline] } };
    }
    if (method === 'GET' && apiPath === '/api/v1/platform/bots') {
      return { ok: true, data: { bots: [userBot] } };
    }
    if (method === 'GET' && apiPath.startsWith('/api/v1/pipelines/')) {
      return { ok: true, data: { pipeline: { config: { ai: { runner: { id: 'runner-1' } } } } } };
    }
    if (method === 'POST' && apiPath === '/api/v1/pipelines') {
      return { ok: true, data: { uuid: 'demo-pipeline-uuid' } };
    }
    if (method === 'POST' && apiPath === '/api/v1/platform/bots') {
      return { ok: true, data: { uuid: 'demo-bot-uuid' } };
    }
    return { ok: false, status: 404, code: 'NOT_FOUND', msg: 'not found' };
  });

  const result = await seedDemo({ skybot, config: {} });

  const touchedUserPipeline = skybot.calls.some(
    (call) => call.method !== 'GET' && call.path.includes('user-pipeline'),
  );
  const touchedUserBot = skybot.calls.some(
    (call) => call.method !== 'GET' && call.path.includes('user-bot'),
  );
  assert.equal(touchedUserPipeline, false, '不得 PUT 用户已有处理器（会重写模型配置）');
  assert.equal(touchedUserBot, false, '不得启用/改写用户已有机器人');

  const createdPipeline = skybot.calls.find(
    (call) => call.method === 'POST' && call.path === '/api/v1/pipelines',
  );
  const createdBot = skybot.calls.find(
    (call) => call.method === 'POST' && call.path === '/api/v1/platform/bots',
  );
  assert.equal(createdPipeline.body.name, DEMO_ALT_NAME);
  assert.equal(createdBot.body.name, DEMO_ALT_NAME);
  assert.equal(result.pipeline.uuid, 'demo-pipeline-uuid');
  assert.equal(result.bot.uuid, 'demo-bot-uuid');
  assert.ok(
    result.warnings.some((warning) => warning.includes('不是 demo seed 创建的')),
    `应提示同名冲突，实际：${JSON.stringify(result.warnings)}`,
  );
});

test('demo seed：已 seeded 的同名资源直接复用，不重复创建', async () => {
  const seededPipeline = {
    uuid: 'demo-pipeline',
    name: DEMO_PIPELINE_NAME,
    description: '统一控制台示例处理器（demo seed 创建）',
  };
  const seededBot = {
    uuid: 'demo-bot',
    name: DEMO_BOT_NAME,
    adapter: 'web_page_bot',
    description: '统一控制台示例机器人（demo seed 创建）',
    enable: true,
  };
  const skybot = fakeSkybot((method, apiPath) => {
    if (method === 'GET' && apiPath === '/api/v1/pipelines') {
      return { ok: true, data: { pipelines: [seededPipeline] } };
    }
    if (method === 'GET' && apiPath === '/api/v1/platform/bots') {
      return { ok: true, data: { bots: [seededBot] } };
    }
    if (method === 'GET' && apiPath.startsWith('/api/v1/pipelines/')) {
      return { ok: true, data: { pipeline: { config: { ai: { runner: { id: 'runner-1' } } } } } };
    }
    return { ok: false, status: 404, code: 'NOT_FOUND', msg: 'not found' };
  });

  const result = await seedDemo({ skybot, config: {} });
  const writes = skybot.calls.filter((call) => call.method !== 'GET');
  assert.deepEqual(writes, [], '已 seeded 时不应产生任何写请求');
  assert.equal(result.pipeline.uuid, 'demo-pipeline');
  assert.equal(result.bot.uuid, 'demo-bot');
  assert.equal(result.warnings.some((warning) => warning.includes('不是 demo seed 创建的')), false);
});

// ---- 嵌入模型：只从 ai.embedding 配置创建，绝不隐式创建 ----
//
// 控制台不再内置本地 ONNX 嵌入模型；没有配置时必须返回 configured:false 且不写
// 任何东西。历史配置 provider=chroma 同样不再创建模型。

test('embedding bootstrap：无 ai.embedding 配置时不创建本地模型', async () => {
  const runtimeDir = await tempRuntimeDir();
  const skybot = fakeSkybot(() => ({
    ok: false,
    status: 404,
    code: 'NOT_FOUND',
    msg: '不应发起任何 kit 请求',
  }));

  const result = await ensureEmbeddingModel({ skybot, config: { runtimeDir } });

  assert.equal(result.configured, false);
  assert.equal(result.code, 'EMBEDDING_NOT_CONFIGURED');
  assert.equal(skybot.calls.length, 0, '未配置时不得调用 kit 创建 provider/model');
});

test('embedding bootstrap：ai.embedding 仍为已移除的 chroma 时不创建模型', async () => {
  const runtimeDir = await tempRuntimeDir();
  await writeFile(
    path.join(runtimeDir, 'console.json'),
    JSON.stringify({
      ai: { embedding: { provider: 'chroma', model: 'all-MiniLM-L6-v2' } },
    }),
    'utf8',
  );
  const skybot = fakeSkybot(() => ({
    ok: false,
    status: 404,
    code: 'NOT_FOUND',
    msg: '不应发起任何 kit 请求',
  }));

  const result = await ensureEmbeddingModel({ skybot, config: { runtimeDir } });

  assert.equal(result.configured, false);
  assert.equal(result.code, 'EMBEDDING_NOT_CONFIGURED');
  assert.equal(skybot.calls.length, 0, '已移除的本地嵌入配置不得调用 kit');
});
