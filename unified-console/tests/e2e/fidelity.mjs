#!/usr/bin/env node
// 统一控制台「功能补全」保真验收（V1，独立验收，不改产品源码）。
//
// 覆盖 F1–F9（对应 markdown/unified-console-fidelity-design.md、
// unified-console-fidelity-message-matrix.md、unified-console-fidelity-task-board.md）：
//   F1 市场搜索 LangRAG            F2 市场安装幂等（已装 LangRAG）
//   F3 已安装列表含 LangRAG+LocalAgent 且 enabled
//   F4 /embedding/models 非空      F5 新建 KB → 上传 md → completed → 检索命中 → 删除
//   F6 /demo/seed 幂等 + pipeline run completed + reply 非空（真实 LLM）
//   F7 /channels 含 inboxId + 两个 inbox 过滤计数不同 + UI「查看会话」跳转过滤
//   F8 x-local 富消息（图片/引用/链接/位置/卡片/表情）API 契约 + 浏览器渲染 + uncaught=0
//   F9 页面级：Knowledge 检索成功 / Agents pipeline run 成功 + 截图
//
// 用法：
//   node tests/e2e/fidelity.mjs                       # 全量（API + 浏览器）
//   node tests/e2e/fidelity.mjs --skip-browser        # 只跑 API，F7/F8 的 UI 子项标记跳过
//   node tests/e2e/fidelity.mjs --only=F1,F5 --skip-browser
//
// 环境变量（复用 lib/util.mjs 的 E2E_* 覆盖）：
//   E2E_OUT_ROOT      证据根目录（默认仓库根；本机验收用 F:\work\wechat，报告与截图落 workspace/output）
//   E2E_BASELINE_REPORT  上一轮 44 项基线 JSON 路径（默认 worktree output/test-reports 最新一份）
//
// 依赖：AllBot 8787 / kit 8789 / adapter 6180 / UI 6178 已启动；浏览器验收需 Edge CDP。
// 只写 tests/e2e/**、output/**、logs/**、temp/**；不修改产品源码。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { createAllBotClient } from '../../adapter/src/allbot/client.mjs';
import { connectCdp } from './lib/cdp.mjs';
import {
  BASE,
  INBOUND_ACCOUNT_ID,
  INBOUND_CHANNEL_ID,
  ROOT,
  adapter,
  adapterDel,
  adapterPost,
  adapterPut,
  createLogger,
  del,
  get,
  gitInfo,
  inboundHeaders,
  isoDate,
  post,
  put,
  request,
  sleep,
  stamp,
  truncate,
  waitFor,
} from './lib/util.mjs';

// --------------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--') && !a.includes('=')));
const valueOf = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const skipBrowser = flags.has('--skip-browser');
const only = valueOf('only')
  ? valueOf('only').split(',').map((s) => s.trim()).filter(Boolean)
  : null;
const enabled = (id) => !only || only.includes(id) || only.includes('all');

// --------------------------------------------------------------------- 证据目录
const EVIDENCE_ROOT = path.resolve(process.env.E2E_OUT_ROOT || ROOT);
const OUT = {
  screenshots: path.join(EVIDENCE_ROOT, 'output', 'screenshots'),
  reports: path.join(EVIDENCE_ROOT, 'output', 'test-reports'),
  logs: path.join(EVIDENCE_ROOT, 'logs'),
};
for (const dir of Object.values(OUT)) fs.mkdirSync(dir, { recursive: true });

const DATE = isoDate();
const REPORT_BASE = `unified-console-fidelity-verification-${DATE}`;
const RUN_ID = stamp();
const LOG_PATH = path.join(OUT.logs, `fidelity-${RUN_ID}.log`);
const log = createLogger(LOG_PATH);

// 本机验收环境固定的 demo 资源（task board / lead 告知）。
const DEMO_PIPELINE_UUID = 'b49f0eff-b1d6-465a-9a9f-cf3f8380de91';
const RETAINED_KB_UUID = 'ebc1f5d4-70a2-42bf-b22c-14370631e443';
const RETAINED_KB_NAME = '知识库示例';
const EMBEDDING_NAME = 'all-MiniLM-L6-v2';
const KB_KEYWORD = `FIDELITY-KB-${RUN_ID}`;

const state = {
  screenshots: [],
  observations: [],
  f6: { pipelineUuid: null, reply: null },
  f7: { inboxA: null, inboxB: null, counts: {} },
  f8: { conversationId: null, cid: null, messageId: null, uploadId: null },
  ruleSnapshot: null,
  ruleRestored: false,
  kbUuid: null,
};

// --------------------------------------------------------------------- 结果记录
const results = [];
function record(id, title, status, evidence, extra = {}, ms = 0) {
  results.push({ id, title, status, evidence, extra, ms });
  const icon = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' }[status] ?? status;
  log.info(`${id} [${icon}] ${title} — ${truncate(evidence, 600)}`);
}

async function step(id, title, fn) {
  if (!enabled(id)) return null;
  const startedAt = Date.now();
  log.step(`${id} ${title}`);
  try {
    const out = (await fn()) ?? {};
    record(id, title, out.status ?? 'pass', out.evidence ?? '', out.extra ?? {}, Date.now() - startedAt);
    return out;
  } catch (error) {
    record(id, title, 'fail', `未捕获异常：${error?.message ?? error}`, {}, Date.now() - startedAt);
    log.error(`${id} ${error?.stack ?? error}`);
    return null;
  }
}

function note(text) {
  state.observations.push(text);
  log.warn(`观察：${text}`);
}

// --------------------------------------------------------------------- 小工具
const jsonOf = (res) => res?.json ?? null;
const convUrl = () => `${BASE.adapter}/api/v1/accounts/1/conversations`;
const apiGet = (p, o) => get(BASE.adapter + p, o);
const apiPost = (p, body, o) => post(BASE.adapter + p, body, o);
const apiDel = (p, o) => del(BASE.adapter + p, o);

async function fetchConversations(query = '?page=1') {
  const res = await get(`${convUrl()}${query}`);
  return { res, list: jsonOf(res)?.data?.payload ?? [] };
}

async function fetchMessages(conversationId) {
  const res = await get(`${convUrl()}/${conversationId}/messages`);
  return { res, payload: jsonOf(res)?.payload ?? jsonOf(res)?.data?.payload ?? [] };
}

async function fetchBindings() {
  return jsonOf(await adapter('/api/console/bindings')) ?? {};
}

async function putBinding(patch) {
  const res = await adapterPut('/api/console/bindings', {
    channelId: INBOUND_CHANNEL_ID,
    accountId: INBOUND_ACCOUNT_ID,
    ...patch,
  });
  return { res, rule: jsonOf(res)?.rule };
}

function ruleOf(bindings) {
  return (bindings.rules ?? []).find(
    (r) => r.channelId === INBOUND_CHANNEL_ID
      && (r.accountId ?? INBOUND_ACCOUNT_ID) === INBOUND_ACCOUNT_ID,
  ) ?? null;
}

/** 快照 UI 入站规则并临时置 off，避免 F8 入站触发真实模型回复。 */
async function isolateRule() {
  const bindings = await fetchBindings();
  state.ruleSnapshot = ruleOf(bindings);
  const res = await putBinding({ mode: 'off' });
  log.info(`隔离：规则 mode=off → ${res.res.status} mode=${res.rule?.mode}`);
  return res;
}

/** 恢复快照（mode/provider 等原字段）；失败只记日志，不掩盖用例结果。 */
async function restoreRule() {
  if (!state.ruleSnapshot) return { skipped: true };
  const original = state.ruleSnapshot ?? {};
  const patch = {
    ...(original.mode !== undefined ? { mode: original.mode } : { mode: 'auto' }),
    ...(original.provider !== undefined ? { provider: original.provider } : {}),
    ...(original.systemPrompt !== undefined ? { systemPrompt: original.systemPrompt } : {}),
    ...(original.minIntervalMs !== undefined ? { minIntervalMs: original.minIntervalMs } : {}),
    ...(original.skipIfHumanReplied !== undefined
      ? { skipIfHumanReplied: original.skipIfHumanReplied }
      : {}),
  };
  try {
    const res = await putBinding(patch);
    log.info(`恢复规则：${res.res.status} mode=${res.rule?.mode} provider=${res.rule?.provider}`);
    state.ruleRestored = res.res.status === 200;
    state.ruleSnapshot = null;
    return { status: res.res.status, mode: res.rule?.mode, provider: res.rule?.provider };
  } catch (error) {
    log.error(`恢复规则失败：${error?.message ?? error}`);
    return { error: String(error?.message ?? error) };
  }
}

/** 与 lib/util.mjs 独立：报告根可用 E2E_OUT_ROOT 指向 workspace。 */
function screenshotPath(name) {
  return path.join(OUT.screenshots, name);
}

function pngInfo(file) {
  try {
    const buf = fs.readFileSync(file);
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      bytes: buf.length,
    };
  } catch {
    return null;
  }
}

// ---- 生成 PNG（不依赖第三方库；用于 F8 真机上传与截图可见性） ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makePng(width = 96, height = 96) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowLength = width * 4 + 1;
  const raw = Buffer.alloc(rowLength * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowLength] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = y * rowLength + 1 + x * 4;
      const checker = ((x >> 4) + (y >> 4)) % 2 === 0;
      raw[offset] = checker ? 0x2f : 0x1c;
      raw[offset + 1] = checker ? 0x80 : 0x55;
      raw[offset + 2] = checker ? 0xc8 : 0x9a;
      raw[offset + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- AllBot 客户端（登录/上传/收件箱；不打印凭据） ----------------------
let allbotClient = null;
function getAllbotClient() {
  if (!allbotClient) {
    allbotClient = createAllBotClient({
      allbot: { baseUrl: BASE.allbot },
      runtimeDir: path.join(ROOT, 'runtime'),
      logger: { warn: (m) => log.warn(`[allbot] ${m}`) },
    });
  }
  return allbotClient;
}

/** 按 nativeId 找到 AllBot 会话摘要（轮询，最多 40s）。 */
async function waitAllbotConversation(nativeId, timeoutMs = 40000) {
  return waitFor(async () => {
    const inbox = await getAllbotClient().inbox({ limit: 100 });
    const list = Array.isArray(inbox?.conversations) ? inbox.conversations : [];
    return list.find((item) => String(item.nativeId) === String(nativeId)) ?? null;
  }, { timeoutMs, intervalMs: 1000, label: `AllBot 会话 ${nativeId}` });
}

/** 用内部 uuid 在 Chatwoot 兼容层找到会话（返回完整对象）。 */
async function waitChatwootConversation(uuid, timeoutMs = 40000) {
  return waitFor(async () => {
    const { list } = await fetchConversations('?page=1');
    return list.find((item) => String(item.uuid) === String(uuid)) ?? null;
  }, { timeoutMs, intervalMs: 1000, label: `Chatwoot 会话 ${uuid}` });
}

// ---- CDP 页面辅助 ------------------------------------------------------
/** 每个页面用独立 CDP 会话，天然隔离 uncaught/console 错误统计。 */
async function withPage(route, fn, { minLength = 180, settleMs = 800 } = {}) {
  const cdp = await connectCdp({ port: BASE.cdpPort });
  const startedAt = Date.now();
  try {
    const ready = await openPage(cdp, route, { minLength });
    if (ready.ok) await sleep(settleMs);
    let out = null;
    let fnError = null;
    try {
      out = await fn(cdp, ready);
    } catch (error) {
      fnError = error;
      throw error;
    } finally {
      const errors = pageErrors(cdp);
      state.observations.push(...errors.notes);
      log.info(
        `页面 ${route}：uncaught=${errors.uncaught.length} consoleErrors=${errors.consoleErrors.length} `
        + `httpErrors=${errors.httpErrors.length}（${Date.now() - startedAt}ms）`,
      );
      if (fnError === null && out) {
        // eslint-disable-next-line no-param-reassign
        out.pageErrors = errors;
      }
    }
    return out;
  } finally {
    cdp.close();
  }
}

async function openPage(cdp, route, { minLength = 180 } = {}) {
  const url = BASE.ui + route;
  let last = { ok: false, length: 0, elapsedMs: 0 };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await cdp.send('Page.stopLoading').catch(() => {});
      await cdp.navigate(url);
      last = await cdp.waitForApp(minLength, 60000);
      if (last.ok) return { ...last, url, attempts: attempt };
      await cdp.send('Page.reload', { ignoreCache: false }).catch(() => {});
      await sleep(1200);
    } catch (error) {
      log.warn(`页面 ${route} 第 ${attempt} 次导航异常：${error?.message ?? error}`);
    }
  }
  return { ...last, ok: false, url, attempts: 2 };
}

const KNOWN_CONSOLE_NOISE = [
  /service.?worker/i,
  /favicon/i,
  /unsupported MIME type \('text\/html'\)/i,
  /Failed to load resource: the server responded with a status of 500/i, // Vite 代理会中断长轮询
];

function pageErrors(cdp) {
  const raw = cdp.errors();
  const uncaught = raw.uncaught;
  const consoleErrors = raw.consoleErrors.filter((text) => !KNOWN_CONSOLE_NOISE.some((re) => re.test(text)));
  const httpErrors = raw.httpErrors.filter(
    (item) => !/favicon/i.test(item.url) && !(/\/api\/console\/events\?/.test(item.url) && item.status === 500),
  );
  const notes = [];
  if (uncaught.length) notes.push(`浏览器未捕获异常：${uncaught[0]}`);
  if (consoleErrors.length) notes.push(`浏览器 console error：${truncate(consoleErrors[0], 160)}`);
  if (httpErrors.length) {
    notes.push(`浏览器 4xx/5xx：${httpErrors.map((e) => `${e.status} ${e.url}`).slice(0, 3).join(' | ')}`);
  }
  return { uncaught, consoleErrors, httpErrors, rawConsoleErrors: raw.consoleErrors, notes };
}

function browserUncaughtOk(pageErrorsValue) {
  return Array.isArray(pageErrorsValue?.uncaught) && pageErrorsValue.uncaught.length === 0;
}

async function shot(cdp, name) {
  const file = screenshotPath(name);
  await cdp.shot(file);
  const info = pngInfo(file);
  state.screenshots.push({
    name,
    path: file,
    width: info?.width ?? null,
    height: info?.height ?? null,
    bytes: info?.bytes ?? null,
  });
  return file;
}

/** 裁剪截图：只截消息气泡区域，避免侧栏出现真实微信昵称/聊天预览。 */
async function shotClip(cdp, name, clip) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
  const file = screenshotPath(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  const info = pngInfo(file);
  state.screenshots.push({
    name,
    path: file,
    width: info?.width ?? null,
    height: info?.height ?? null,
    bytes: info?.bytes ?? null,
    cropped: true,
  });
  return file;
}

async function setNativeValue(cdp, selector, value) {
  return cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.focus();
    return true;
  })()`);
}

async function bodyText(cdp) {
  return cdp.evaluate('document.body.innerText');
}

// --------------------------------------------------------------------- F4
async function f4EmbeddingModels() {
  return step('F4', '/embedding/models 非空（具体嵌入模型由 runtime/console.json 决定）', async () => {
    const res = await adapter('/api/console/skybot/embedding/models', { timeoutMs: 30000 });
    const list = jsonOf(res)?.data;
    const models = Array.isArray(list) ? list : [];
    const model = models.find((m) => m.name === EMBEDDING_NAME) ?? models[0] ?? null;
    const ok = res.status === 200 && jsonOf(res)?.ok === true && Boolean(model?.uuid);
    return {
      status: ok ? 'pass' : 'fail',
      evidence:
        `GET /api/console/skybot/embedding/models → ${res.status} count=${models.length}\n`
        + models.map((m) => `${m.name} uuid=${m.uuid} provider=${m.provider_name}`).join('\n'),
      extra: { status: res.status, count: models.length, model: model?.uuid ?? null },
    };
  });
}

// --------------------------------------------------------------------- F5
async function listKbFiles(baseUuid) {
  const res = await apiGet(
    `/api/console/skybot/knowledge/bases/${encodeURIComponent(baseUuid)}/files`,
    { timeoutMs: 60000 },
  );
  const list = jsonOf(res)?.data;
  return { res, files: Array.isArray(list) ? list : [] };
}

async function f5KnowledgeLifecycle() {
  return step('F5', '新建唯一 KB → 上传 md → completed → 检索命中关键词 → 删除', async () => {
    const kbName = `fidelity-kb-${RUN_ID}`;
    const evidence = [];
    let baseUuid = null;
    let created = null;
    let deleted = null;
    try {
      // 前置：引擎 + 嵌入模型
      const enginesRes = await apiGet('/api/console/skybot/knowledge/engines', { timeoutMs: 30000 });
      const engines = jsonOf(enginesRes)?.data ?? [];
      const engine = Array.isArray(engines)
        ? engines.find((e) => e.plugin_id === 'langbot-team/LangRAG')
        : null;
      if (!engine) throw new Error(`知识库引擎缺失：GET /knowledge/engines → ${enginesRes.status}`);
      const modelsRes = await apiGet('/api/console/skybot/embedding/models', { timeoutMs: 30000 });
      const model = (jsonOf(modelsRes)?.data ?? []).find((m) => m.name === EMBEDDING_NAME)
        ?? (jsonOf(modelsRes)?.data ?? [])[0];
      if (!model) throw new Error(`嵌入模型缺失：GET /embedding/models → ${modelsRes.status}`);
      evidence.push(`引擎=${engine.plugin_id} 嵌入模型=${model.name}(${model.uuid})`);

      const createRes = await apiPost(
        '/api/console/skybot/knowledge/bases',
        {
          name: kbName,
          description: `保真验收测试库（${RUN_ID}）`,
          knowledge_engine_plugin_id: engine.plugin_id,
          creation_settings: {
            embedding_model_uuid: model.uuid,
            index_type: 'chunk',
            chunk_size: 512,
            overlap: 50,
          },
          retrieval_settings: { top_k: 5, search_type: 'vector' },
        },
        { timeoutMs: 120000 },
      );
      created = createRes;
      baseUuid = jsonOf(createRes)?.data?.uuid ?? null;
      state.kbUuid = baseUuid;
      if (createRes.status !== 200 || !baseUuid) {
        throw new Error(`创建知识库失败：HTTP ${createRes.status} ${truncate(createRes.text, 400)}`);
      }
      evidence.push(`POST /knowledge/bases name=${kbName} → ${createRes.status} uuid=${baseUuid}`);

      const markdown = [
        '# 保真验收知识库文档',
        '',
        `唯一关键词：${KB_KEYWORD}。`,
        '统一控制台保真验收覆盖：图片显示、引用还原（引者 + 原文）、链接卡、位置卡、卡片字段与表情。',
        '退款政策：购买后 7 天内可无理由退款。订单超过 30 天后只能申请部分退款。',
        `检索命中时应返回包含 ${KB_KEYWORD} 的片段。`,
      ].join('\n');
      const uploadRes = await apiPost(
        `/api/console/skybot/knowledge/bases/${encodeURIComponent(baseUuid)}/files`,
        {
          fileName: `fidelity-${RUN_ID}.md`,
          base64: Buffer.from(markdown, 'utf8').toString('base64'),
        },
        { timeoutMs: 120000 },
      );
      const fileId = jsonOf(uploadRes)?.data?.file_id;
      if (uploadRes.status !== 200 || !fileId) {
        throw new Error(`上传文档失败：HTTP ${uploadRes.status} ${truncate(uploadRes.text, 400)}`);
      }
      evidence.push(`POST /knowledge/bases/${baseUuid}/files → ${uploadRes.status} file_id=${fileId}`);

      // 入库异步：轮询文件状态，最长 240s。
      const readyStatuses = new Set(['completed', 'ready', 'success']);
      let file = null;
      const ingest = await waitFor(async () => {
        const { files } = await listKbFiles(baseUuid);
        if (!files.length) return null;
        file = files[0];
        const status = String(file.status ?? '').toLowerCase();
        if (status === 'failed' || status === 'interrupted') {
          throw new Error(`文档入库 ${status}：${truncate(JSON.stringify(file), 400)}`);
        }
        return readyStatuses.has(status) ? files[0] : null;
      }, { timeoutMs: 240000, intervalMs: 3000, label: '文档入库 completed' });
      if (!ingest.ok) {
        throw new Error(`文档 240s 内未 completed（最后状态 ${file?.status ?? 'missing'}）`);
      }
      evidence.push(`文件状态=${file.status} uuid=${file.uuid} file=${file.file_name ?? file.name ?? '—'}`);

      const retrieveRes = await apiPost(
        `/api/console/skybot/knowledge/bases/${encodeURIComponent(baseUuid)}/retrieve`,
        { query: `${KB_KEYWORD} 是什么`, topK: 5 },
        { timeoutMs: 180000 },
      );
      const hits = jsonOf(retrieveRes)?.data;
      const hitList = Array.isArray(hits) ? hits : [];
      const serialized = JSON.stringify(hitList);
      const keywordHit = serialized.includes(KB_KEYWORD);
      if (retrieveRes.status !== 200 || hitList.length === 0 || !keywordHit) {
        throw new Error(
          `检索未命中：HTTP ${retrieveRes.status} hits=${hitList.length} keyword=${keywordHit} `
          + `body=${truncate(retrieveRes.text, 400)}`,
        );
      }
      const firstText = (hitList[0]?.content ?? []).map((part) => part?.text ?? '').join('\n');
      evidence.push(
        `POST /retrieve query="${KB_KEYWORD} 是什么" topK=5 → ${retrieveRes.status} hits=${hitList.length} `
        + `keywordHit=${keywordHit}\n片段#1=${JSON.stringify(truncate(firstText || serialized, 240))}`,
      );

      // 清理（成功后立即删；测试库不保留）
      const deleteRes = await apiDel(
        `/api/console/skybot/knowledge/bases/${encodeURIComponent(baseUuid)}`,
        { timeoutMs: 60000 },
      );
      deleted = deleteRes;
      if (deleteRes.status === 200 && jsonOf(deleteRes)?.ok === true) {
        evidence.push(`DELETE /knowledge/bases/${baseUuid} → ${deleteRes.status} deleted=true`);
        state.kbUuid = null;
      } else {
        evidence.push(`DELETE /knowledge/bases/${baseUuid} → ${deleteRes.status}（清理失败，需手工确认）`);
        note(`F5 测试库 ${baseUuid} 删除失败：HTTP ${deleteRes.status}`);
      }
      return {
        status: 'pass',
        evidence: `知识库 ${kbName}\n${evidence.join('\n')}`,
        extra: {
          kbName,
          uuid: baseUuid,
          fileStatus: file?.status ?? null,
          hits: hitList.length,
          keywordHit,
          deleted: deleted?.status === 200,
        },
      };
    } catch (error) {
      // 失败也要尽力清理测试库（不影响断言结论）。
      let cleanup = '未创建，无需删除';
      if (baseUuid) {
        try {
          const res = await apiDel(
            `/api/console/skybot/knowledge/bases/${encodeURIComponent(baseUuid)}`,
            { timeoutMs: 60000 },
          );
          cleanup = `DELETE ${baseUuid} → ${res.status}`;
          if (res.status === 200) state.kbUuid = null;
        } catch (deleteError) {
          cleanup = `DELETE ${baseUuid} 失败：${deleteError?.message ?? deleteError}`;
        }
      }
      return {
        status: 'fail',
        evidence: `${evidence.join('\n')}\n${String(error?.message ?? error)}\n清理：${cleanup}`,
        extra: { kbName, uuid: baseUuid },
      };
    }
  });
}

// --------------------------------------------------------------------- F6
async function f6DemoSeedAndRun() {
  return step('F6', '/demo/seed 幂等 + pipeline run completed + reply 非空（真实 LLM）', async () => {
    const seed1 = await apiPost('/api/console/skybot/demo/seed', undefined, { timeoutMs: 120000 });
    if (seed1.status !== 200 || jsonOf(seed1)?.ok !== true) {
      throw new Error(`demo seed #1 失败：HTTP ${seed1.status} ${truncate(seed1.text, 400)}`);
    }
    const data1 = jsonOf(seed1)?.data ?? {};
    const seed2 = await apiPost('/api/console/skybot/demo/seed', undefined, { timeoutMs: 120000 });
    if (seed2.status !== 200 || jsonOf(seed2)?.ok !== true) {
      throw new Error(`demo seed #2 失败：HTTP ${seed2.status} ${truncate(seed2.text, 400)}`);
    }
    const data2 = jsonOf(seed2)?.data ?? {};
    const pipelineUuid = data1.pipeline?.uuid ?? null;
    if (!pipelineUuid) throw new Error(`demo seed 未返回 pipeline.uuid：${truncate(JSON.stringify(data1), 400)}`);

    const evidence = [
      `POST /demo/seed #1 → ${seed1.status} pipeline=${data1.pipeline?.uuid} bot=${data1.bot?.uuid}`
        + ` bot.enabled=${data1.bot?.enabled} model.configured=${data1.model?.configured} runner.wired=${data1.runner?.wired}`,
      `POST /demo/seed #2 → ${seed2.status} pipeline=${data2.pipeline?.uuid} bot=${data2.bot?.uuid}`,
      `幂等：pipeline 相同=${pipelineUuid === data2.pipeline?.uuid}，bot 相同=${data1.bot?.uuid === data2.bot?.uuid}`,
    ];
    const seedOk = pipelineUuid === data2.pipeline?.uuid
      && data1.bot?.uuid === data2.bot?.uuid
      && data1.bot?.enabled === true;
    const expectedPipeline = pipelineUuid === DEMO_PIPELINE_UUID;
    if (!expectedPipeline) {
      note(`F6 demo pipeline uuid=${pipelineUuid}，与告知的 ${DEMO_PIPELINE_UUID} 不一致（按实际返回运行）`);
    }
    evidence.push(`pipeline uuid 与告知值 ${DEMO_PIPELINE_UUID} 一致=${expectedPipeline}`);

    const runRes = await apiPost(
      `/api/console/skybot/pipelines/${encodeURIComponent(pipelineUuid)}/run`,
      { message: '请用一句话介绍你自己。' },
      { timeoutMs: 180000 },
    );
    const execution = jsonOf(runRes)?.data ?? jsonOf(runRes)?.execution ?? null;
    const status = execution?.status ?? null;
    const reply = typeof execution?.reply === 'string' ? execution.reply.trim() : '';
    const runOk = runRes.status === 200 && status === 'completed' && reply.length > 0;
    evidence.push(
      `POST /pipelines/${pipelineUuid}/run {"message":"请用一句话介绍你自己。"} → ${runRes.status}\n`
      + `status=${status} reply=${JSON.stringify(truncate(reply, 200))} 耗时=${runRes.elapsedMs}ms`,
    );
    state.f6 = { pipelineUuid, reply };
    return {
      status: runOk && seedOk ? 'pass' : 'fail',
      evidence: evidence.join('\n'),
      extra: {
        pipelineUuid,
        botUuid: data1.bot?.uuid ?? null,
        seedIdempotent: seedOk,
        expectedPipeline,
        runStatus: status,
        replyLength: reply.length,
      },
    };
  });
}

// --------------------------------------------------------------------- F7
async function f7ChannelsAndInboxFilter() {
  return step('F7', '渠道 inboxId + 两个 inbox 过滤计数不同 + UI「查看会话」跳转过滤', async () => {
    const evidence = [];
    const channelsRes = await adapter('/api/console/channels', { timeoutMs: 30000 });
    const channels = jsonOf(channelsRes)?.channels ?? [];
    if (channelsRes.status !== 200 || !Array.isArray(channels) || !channels.length) {
      throw new Error(`渠道接口失败：HTTP ${channelsRes.status}`);
    }
    const withInbox = channels.filter((c) => Number.isInteger(Number(c.inboxId)) && Number(c.inboxId) > 0);
    evidence.push(
      `GET /api/console/channels → ${channelsRes.status} channels=${channels.length} 含 inboxId 的渠道=${withInbox.length}`
      + `（${withInbox.map((c) => `${c.id}:${c.inboxId}`).join(', ') || '无'}）`,
    );
    const ipad = channels.find((c) => c.id === 'wechat_ipad');
    if (!withInbox.length) throw new Error('渠道列表没有任何 inboxId');

    // 两个 inbox：来自 /api/v1/accounts/1/inboxes
    const inboxesRes = await apiGet('/api/v1/accounts/1/inboxes', { timeoutMs: 30000 });
    const inboxes = jsonOf(inboxesRes)?.payload ?? [];
    if (inboxesRes.status !== 200 || inboxes.length < 2) {
      throw new Error(`inbox 列表不足 2 个：HTTP ${inboxesRes.status} count=${inboxes.length}`);
    }
    evidence.push(
      `GET /api/v1/accounts/1/inboxes → ${inboxesRes.status} count=${inboxes.length}：`
      + inboxes.map((i) => `${i.id}(${i.name})`).join('、'),
    );

    // 未过滤分布 + 每个 inbox 过滤后的会话必须全部属于该 inbox
    const all = await fetchConversations('?page=1');
    const dist = new Map();
    for (const conv of all.list) {
      const key = String(conv.inbox_id);
      dist.set(key, (dist.get(key) ?? 0) + 1);
    }
    evidence.push(
      `GET /conversations?page=1 → ${all.res.status} payload=${all.list.length}，inbox 分布=`
      + JSON.stringify(Object.fromEntries(dist)),
    );

    const filtered = [];
    for (const inbox of inboxes.slice(0, 2)) {
      const res = await get(`${convUrl()}?inbox_id=${inbox.id}&page=1`);
      const list = jsonOf(res)?.data?.payload ?? [];
      const wrong = list.filter((conv) => Number(conv.inbox_id) !== Number(inbox.id));
      filtered.push({ inbox, res, list, wrong });
      evidence.push(
        `GET /conversations?inbox_id=${inbox.id} → ${res.status} count=${list.length}`
        + ` 全部匹配 inbox=${wrong.length === 0}`,
      );
      if (res.status !== 200 || wrong.length) {
        throw new Error(`inbox ${inbox.id} 过滤失败：HTTP ${res.status} wrongInbox=${wrong.length}`);
      }
    }
    const countsDiffer = filtered[0].list.length !== filtered[1].list.length;
    if (!countsDiffer) {
      throw new Error(
        `两个 inbox 过滤计数相同（${filtered[0].list.length} vs ${filtered[1].list.length}），无法证明过滤生效`,
      );
    }
    evidence.push(
      `过滤计数不同：inbox ${filtered[0].inbox.id}=${filtered[0].list.length} vs `
      + `inbox ${filtered[1].inbox.id}=${filtered[1].list.length}`,
    );
    state.f7 = {
      inboxA: filtered[0].inbox.id,
      inboxB: filtered[1].inbox.id,
      counts: {
        [filtered[0].inbox.id]: filtered[0].list.length,
        [filtered[1].inbox.id]: filtered[1].list.length,
      },
    };

    // 渠道 inboxId 与 /inboxes 同源
    if (ipad?.inboxId) {
      const match = inboxes.find((i) => Number(i.id) === Number(ipad.inboxId));
      evidence.push(`wechat_ipad inboxId=${ipad.inboxId} 在 /inboxes 中存在=${Boolean(match)}（${match?.name ?? '—'}）`);
      if (!match) throw new Error('渠道 inboxId 在 /inboxes 中不存在（映射不同源）');
    }

    // ---- UI：渠道页「查看会话」→ /inbox/<id>，列表按 inbox 过滤
    if (skipBrowser) {
      evidence.push('UI 子项：--skip-browser，跳过浏览器断言');
      return {
        status: 'warn',
        evidence: evidence.join('\n'),
        extra: { counts: state.f7.counts, ui: 'skipped' },
      };
    }
    const targetInbox = Number(ipad?.inboxId ?? filtered[1].inbox.id);
    const targetConvRes = await get(`${convUrl()}?inbox_id=${targetInbox}&page=1`);
    const targetList = jsonOf(targetConvRes)?.data?.payload ?? [];
    // 真实对端昵称只用于内存断言，不写入证据/报告；证据里只保留命中次数。
    const filteredPeer = targetList[0]?.meta?.sender?.name
      ?? targetList[0]?.additional_attributes?.peerName
      ?? null;
    const ui = await withPage('/app/accounts/1/console/channels', async (cdp) => {
      const ready = await waitFor(async () => {
        const text = await cdp.innerText('#app');
        return text.includes('微信 iPad 网关') && text.includes('查看会话') ? text : null;
      }, { timeoutMs: 45000, intervalMs: 800, label: '渠道页渲染' });
      if (!ready.ok) {
        return { ok: false, reason: '渠道页未渲染出「微信 iPad 网关」/「查看会话」', text: truncate(ready.value ?? '', 300) };
      }
      const buttonCount = await cdp.evaluate(`(() => [...document.querySelectorAll('button')]
        .filter((el) => el.textContent.trim().includes('查看会话')).length)()`);
      const navRequests = [];
      const off = cdp.on('Network.requestWillBeSent', (params) => {
        const url = params?.request?.url;
        if (typeof url === 'string') navRequests.push(url);
      });
      const click = await cdp.clickRowButton('微信 iPad 网关', '查看会话');
      let landed = { ok: false, url: null };
      if (click.clicked) {
        const hit = await waitFor(async () => {
          const url = await cdp.evaluate('location.href');
          return url.includes(`/inbox/${targetInbox}`) ? url : null;
        }, { timeoutMs: 45000, intervalMs: 800, label: 'inbox 路由' });
        landed = { ok: hit.ok, url: hit.value ?? null };
      }
      off();
      let filteredRequest = null;
      let listFiltered = false;
      let peerOccurrences = 0;
      if (landed.ok) {
        await cdp.waitForApp(120, 45000);
        await sleep(1500);
        const loaded = await waitFor(async () => {
          const requests = await cdp.evaluate(`(() => performance.getEntriesByType('resource')
            .map((entry) => entry.name).filter((name) => name.includes('/conversations')))()`);
          const hit = [...navRequests, ...(requests ?? [])]
            .find((url) => url.includes('/api/v1/accounts/1/conversations') && url.includes(`inbox_id=${targetInbox}`));
          return hit ?? null;
        }, { timeoutMs: 45000, intervalMs: 1000, label: 'inbox_id 过滤请求' });
        if (loaded.ok) filteredRequest = loaded.value;
        const listHit = await waitFor(async () => {
          const stateValue = await cdp.evaluate(`(() => {
            const app = document.querySelector('#app');
            return { text: app ? app.textContent : '', innerLen: document.body.innerText.length };
          })()`);
          if (!filteredPeer) return null;
          const count = stateValue.text.split(filteredPeer).length - 1;
          return count >= 1 ? { count, innerLen: stateValue.innerLen } : null;
        }, { timeoutMs: 45000, intervalMs: 1000, label: '过滤后会话列表' });
        listFiltered = Boolean(listHit.ok);
        peerOccurrences = listHit.value?.count ?? 0;
      }
      return {
        ok: click.clicked && landed.ok && Boolean(filteredRequest)
          && listFiltered && peerOccurrences >= 1,
        buttonCount,
        clicked: click.clicked,
        clickReason: click.reason ?? null,
        url: landed.url,
        filteredRequest,
        filteredPeerOccurrences: peerOccurrences,
        apiFilteredCount: targetList.length,
      };
    });
    evidence.push(
      'UI：导航 /app/accounts/1/console/channels → '
      + `「查看会话」按钮数=${ui?.buttonCount}，点击=${ui?.clicked}（${ui?.clickReason ?? 'ok'}）\n`
      + `跳转 URL=${ui?.url ?? '—'}（期望含 /inbox/${targetInbox}）\n`
      + `过滤请求含 inbox_id=${targetInbox}：${ui?.filteredRequest ?? '未观察到'}\n`
      + `过滤后列表出现该 inbox 的会话（对端名脱敏，不写入报告）=${ui?.filteredPeerOccurrences ?? 0} 次，`
      + `API 过滤计数=${ui?.apiFilteredCount ?? 0}\n`
      + '隐私：本项不落截图（图表中含真实微信昵称），仅保留 URL/网络请求/DOM 计数证据。',
    );
    const uiOk = Boolean(ui?.ok) && browserUncaughtOk(ui?.pageErrors);
    if (!browserUncaughtOk(ui?.pageErrors)) {
      evidence.push(`UI uncaught=${JSON.stringify(ui?.pageErrors?.uncaught ?? [])}`);
    }
    return {
      status: uiOk ? 'pass' : 'fail',
      evidence: evidence.join('\n'),
      extra: { counts: state.f7.counts, ui: uiOk, inbox: targetInbox },
    };
  });
}

// --------------------------------------------------------------------- F8
async function f8MessageFidelity() {
  return step('F8', '消息还原：图片/引用/链接/位置/卡片/表情（API + 浏览器 uncaught=0）', async () => {
    const evidence = [];
    const png = makePng(96, 96);
    const stampText = `${RUN_ID}-${Date.now().toString(36)}`;
    const nativeConversationId = `fidelity-conv-${stampText}`;
    const messageId = `fidelity-msg-${stampText}`;
    const quoteSegment = {
      type: 'custom',
      platform: 'wechat-ipad',
      schema: 'wechat-ipad.quote.v1',
      description: '微信引用消息：被引用者与被引用原文',
      payload: { quoteUser: '示例用户', quoteText: "示例引用原文" },
      fallbackText: "[引用 示例用户] 示例引用原文",
    };
    const inboundSegments = [
      { type: 'text', text: '示例正文' },
      quoteSegment,
      {
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId: null, // 下方上传后回填
          mime: 'image/png',
          filename: 'fidelity.png',
          size: png.length,
          width: 96,
          height: 96,
        },
      },
      { type: 'link', url: 'https://example.com/fidelity', title: '示例链接', description: '还原链接卡' },
      { type: 'location', latitude: 31.23, longitude: 121.47, title: '上海外滩' },
      {
        type: 'card',
        title: '订单卡片',
        text: '卡片正文',
        fields: [{ label: '订单号', value: 'FID-001' }, { label: '金额', value: '¥ 99.00' }],
        fallbackText: '[卡片] 订单卡片',
        url: 'https://example.com/fidelity',
      },
      // AMS 的段类型是 sticker（kind=emoji），适配层归一化成 console_segments.emoji。
      { type: 'sticker', kind: 'emoji', alt: '😀' },
    ];
    let ruleRestored = null;
    const finish = async (status, extra = {}) => {
      if (!ruleRestored && state.ruleSnapshot) {
        ruleRestored = await restoreRule();
        evidence.push(`恢复规则：${JSON.stringify(ruleRestored)}`);
      }
      return { status, evidence: evidence.join('\n'), extra };
    };
    try {
      await isolateRule();
      evidence.push('隔离：PUT /api/console/bindings mode=off（避免入站触发真实模型回复）');

      // 1) 上传 PNG 到 AllBot
      const upload = await getAllbotClient().post('/api/uploads', {
        body: { filename: 'fidelity.png', mime: 'image/png', data: png.toString('base64') },
        timeoutMs: 30000,
      });
      const uploadId = upload?.upload?.uploadId ?? null;
      if (!uploadId) throw new Error(`AllBot 上传未返回 uploadId：${truncate(JSON.stringify(upload), 300)}`);
      state.f8 = { ...state.f8, messageId, uploadId };
      inboundSegments[2].media.uploadId = uploadId;
      evidence.push(`POST ${BASE.allbot}/api/uploads → uploadId=${uploadId} bytes=${png.length}`);

      // 2) x-local 入站
      const inbound = await post(
        `${BASE.inbound}/inbound`,
        {
          messageId,
          conversationId: nativeConversationId,
          sender: { id: 'fidelity_user', name: '保真验收用户' },
          segments: inboundSegments,
        },
        { timeoutMs: 20000, headers: inboundHeaders() },
      );
      if (inbound.status !== 200 && inbound.status !== 202) {
        throw new Error(`入站失败：HTTP ${inbound.status} ${truncate(inbound.text, 400)}`);
      }
      evidence.push(
        `POST ${BASE.inbound}/inbound（带 x-allbot-token）→ ${inbound.status} `
        + `segments=${inboundSegments.map((s) => s.type).join('+')}`,
      );

      // 3) 等 AllBot 摘要 → Chatwoot 会话 → 消息
      const summary = await waitAllbotConversation(nativeConversationId);
      if (!summary.ok || !summary.value?.id) {
        throw new Error(`AllBot 未出现会话 ${nativeConversationId}（等待 ${summary.elapsedMs}ms）`);
      }
      const conv = await waitChatwootConversation(summary.value.id);
      if (!conv.ok || !conv.value?.id) {
        throw new Error(`Chatwoot 兼容层未出现会话 uuid=${summary.value.id}（等待 ${conv.elapsedMs}ms）`);
      }
      state.f8.cid = conv.value.id;
      state.f8.conversationId = nativeConversationId;
      evidence.push(`会话：AllBot uuid=${summary.value.id} → Chatwoot id=${conv.value.id}（native=${nativeConversationId}）`);

      const messageWait = await waitFor(async () => {
        const { payload } = await fetchMessages(conv.value.id);
        return payload.find(
          (m) => Array.isArray(m.attachments) && m.attachments.length > 0
            && m.content_attributes?.console_quote,
        ) ?? null;
      }, { timeoutMs: 45000, intervalMs: 1000, label: '带附件/引用的消息' });
      if (!messageWait.ok || !messageWait.value) {
        const { payload } = await fetchMessages(conv.value.id);
        throw new Error(`消息未还原出 attachments+console_quote：${truncate(JSON.stringify(payload), 500)}`);
      }
      const message = messageWait.value;
      const attachment = message.attachments[0];
      const attrs = message.content_attributes ?? {};
      const segments = Array.isArray(attrs.console_segments) ? attrs.console_segments : [];
      const segmentTypes = segments.map((s) => s.type);
      const linkSeg = segments.find((s) => s.type === 'link');
      const locationSeg = segments.find((s) => s.type === 'location');
      const cardSeg = segments.find((s) => s.type === 'card');
      const emojiSeg = segments.find((s) => s.type === 'emoji');
      const quote = attrs.console_quote;

      const apiChecks = {
        attachmentFileType: attachment.file_type === 'image',
        dataUrlProxy: typeof attachment.data_url === 'string'
          && attachment.data_url.startsWith('/api/console/media/upload/'),
        contentMatchesQuote: message.content === '示例正文',
        noFallbackDuplicate: !String(message.content ?? '').includes('[引用 示例用户]'),
        quoteUser: quote?.user === '示例用户',
        quoteText: quote?.text === "示例引用原文",
        quoteSchema: quote?.schema === 'wechat-ipad.quote.v1',
        segments: ['link', 'location', 'card', 'emoji'].every((type) => segmentTypes.includes(type)),
        linkUrl: linkSeg?.url === 'https://example.com/fidelity' && linkSeg?.title === '示例链接',
        location: Number(locationSeg?.latitude) === 31.23 && Number(locationSeg?.longitude) === 121.47,
        card: cardSeg?.title === '订单卡片'
          && (cardSeg?.fields ?? []).some((f) => f.label === '订单号' && f.value === 'FID-001'),
        emoji: emojiSeg?.alt === '😀',
      };
      const apiOk = Object.values(apiChecks).every(Boolean);
      evidence.push(
        `GET /conversations/${conv.value.id}/messages → message id=${message.id}\n`
        + `content=${JSON.stringify(message.content)} console_segments=${JSON.stringify(segmentTypes)}\n`
        + `console_quote=${JSON.stringify(quote)}\n`
        + `attachment: file_type=${attachment.file_type} content_type=${attachment.content_type} `
        + `file_size=${attachment.file_size} data_url=${attachment.data_url}\n`
        + `API 断言：${Object.entries(apiChecks).map(([k, v]) => `${k}=${v}`).join(' ')}`,
      );

      // 4) data_url 真实可取（200 + image/png + PNG 字节）
      const mediaRes = await fetch(BASE.adapter + attachment.data_url, {
        signal: AbortSignal.timeout(20000),
      });
      const mediaBuf = Buffer.from(await mediaRes.arrayBuffer());
      const mediaType = mediaRes.headers.get('content-type') ?? '';
      const mediaOk = mediaRes.status === 200
        && /^image\/png/i.test(mediaType)
        && mediaBuf.length === png.length
        && mediaBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      evidence.push(
        `GET ${attachment.data_url} → ${mediaRes.status} content-type=${mediaType} `
        + `bytes=${mediaBuf.length}（期望 ${png.length}）PNG 签名=${mediaBuf.subarray(1, 4).toString('ascii')}`,
      );

      if (skipBrowser) {
        evidence.push('浏览器子项：--skip-browser，跳过');
        return await finish(apiOk && mediaOk ? 'warn' : 'fail', { apiChecks, mediaOk, ui: 'skipped' });
      }

      // 5) 浏览器：图片 <img> 200、引用、链接/位置/卡片/表情可见、uncaught=0
      const ui = await withPage(`/app/accounts/1/conversations/${conv.value.id}`, async (cdp) => {
        const ready = await waitFor(async () => {
          const stateValue = await cdp.evaluate(`(() => {
            const imgs = [...document.querySelectorAll('img')]
              .filter((img) => img.src.includes('/api/console/media/upload/'))
              .map((img) => ({ src: img.src, complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight }));
            return {
              text: document.body.innerText,
              imgs,
              quote: Boolean(document.querySelector('[data-console-quote="true"]')),
              segments: [...document.querySelectorAll('[data-console-segment]')]
                .map((el) => el.getAttribute('data-console-segment')),
            };
          })()`);
          if (!stateValue) return null;
          const hasBubble = stateValue.text.includes('示例正文');
          const hasSegments = stateValue.segments.length >= 4;
          const hasImg = stateValue.imgs.some((img) => img.complete && img.naturalWidth > 0);
          return hasBubble && hasSegments && hasImg ? stateValue : null;
        }, { timeoutMs: 60000, intervalMs: 1200, label: '富消息 DOM' });
        await sleep(600);
        const snapshot = ready.value ?? await cdp.evaluate(`(() => ({
          text: document.body.innerText,
          imgs: [...document.querySelectorAll('img')]
            .filter((img) => img.src.includes('/api/console/media/upload/'))
            .map((img) => ({ src: img.src, complete: img.complete, naturalWidth: img.naturalWidth })),
          quote: Boolean(document.querySelector('[data-console-quote="true"]')),
          quoteText: document.querySelector('[data-console-quote="true"]')?.innerText ?? '',
          segments: [...document.querySelectorAll('[data-console-segment]')]
            .map((el) => el.getAttribute('data-console-segment')),
        }))()`);
        const text = String(snapshot?.text ?? '');
        const quoteEl = await cdp.evaluate(`document.querySelector('[data-console-quote="true"]')?.innerText ?? ''`);
        const segTypes = Array.isArray(snapshot?.segments) ? snapshot.segments : [];
        const imgOk = (snapshot?.imgs ?? []).some((img) => img.complete && img.naturalWidth > 0);
        const uiChecks = {
          ready: Boolean(ready.ok),
          imageLoaded: imgOk,
          quoteBlock: Boolean(snapshot?.quote) && String(quoteEl).includes('示例用户')
            && String(quoteEl).includes("示例引用原文"),
          text: text.includes('示例正文'),
          link: segTypes.includes('link') && text.includes('示例链接'),
          location: segTypes.includes('location') && text.includes('上海外滩'),
          card: segTypes.includes('card') && text.includes('订单卡片') && text.includes('FID-001'),
          emoji: segTypes.includes('emoji') && text.includes('😀'),
          noQuoteFallbackDuplicate: !text.includes('[引用 示例用户]'),
        };
        // 只截消息气泡：整页截图会带出左侧会话列表里的真实微信昵称/聊天预览。
        await cdp.evaluate(`(() => {
          const bubble = [...document.querySelectorAll('[data-bubble-name="text"]')]
            .find((el) => el.textContent.includes('示例正文'));
          bubble?.scrollIntoView({ block: 'center' });
          return Boolean(bubble);
        })()`);
        await sleep(500);
        const clip = await cdp.evaluate(`(() => {
          const bubble = [...document.querySelectorAll('[data-bubble-name="text"]')]
            .find((el) => el.textContent.includes('示例正文'));
          if (!bubble) return null;
          const rect = bubble.getBoundingClientRect();
          const x = Math.max(0, Math.floor(rect.x - 40));
          const y = Math.max(0, Math.floor(rect.y - 30));
          return {
            x,
            y,
            width: Math.min(1920 - x, Math.ceil(rect.width + 80)),
            height: Math.min(1080 - y, Math.ceil(rect.height + 60)),
            scale: 1,
          };
        })()`);
        if (clip) await shotClip(cdp, 'fidelity-conversation-rich.png', clip);
        else await shot(cdp, 'fidelity-conversation-rich.png');
        return {
          ok: Object.values(uiChecks).every(Boolean),
          uiChecks,
          imgInfo: snapshot?.imgs ?? [],
          segments: segTypes,
          quoteText: truncate(String(quoteEl).replace(/\n+/g, ' '), 160),
        };
      });
      const uiOk = Boolean(ui?.ok) && browserUncaughtOk(ui?.pageErrors);
      evidence.push(
        `UI：导航 /app/accounts/1/conversations/${conv.value.id} → `
        + `图片 <img> 加载=${ui?.uiChecks?.imageLoaded}（${JSON.stringify(ui?.imgInfo?.[0] ?? null)}）\n`
        + `引用块=${ui?.uiChecks?.quoteBlock} 引文=${JSON.stringify(ui?.quoteText)}\n`
        + `segments=${JSON.stringify(ui?.segments)} link=${ui?.uiChecks?.link} location=${ui?.uiChecks?.location} `
        + `card=${ui?.uiChecks?.card} emoji=${ui?.uiChecks?.emoji}\n`
        + `正文不重复 fallback=${ui?.uiChecks?.noQuoteFallbackDuplicate}\n`
        + `uncaught=${JSON.stringify(ui?.pageErrors?.uncaught ?? [])} `
        + `consoleErrors=${JSON.stringify(ui?.pageErrors?.consoleErrors ?? [])} `
        + `httpErrors=${JSON.stringify((ui?.pageErrors?.httpErrors ?? []).map((e) => `${e.status} ${e.url}`))}\n`
        + '截图 output/screenshots/fidelity-conversation-rich.png（已裁剪到消息气泡，避开侧栏他人数据）',
      );
      return await finish(apiOk && mediaOk && uiOk ? 'pass' : 'fail', {
        apiChecks,
        mediaOk,
        uiChecks: ui?.uiChecks ?? null,
        uncaught: ui?.pageErrors?.uncaught ?? [],
      });
    } catch (error) {
      evidence.push(`异常：${error?.stack ?? error}`);
      return await finish('fail', { error: String(error?.message ?? error) });
    }
  });
}

// --------------------------------------------------------------------- F9
async function f9Pages() {
  return step('F9', '页面级：Knowledge 检索成功 / Agents pipeline run 成功 + 截图', async () => {
    if (skipBrowser) {
      return { status: 'skip', evidence: '--skip-browser：页面级验收未执行' };
    }
    const evidence = [];
    const sub = {};

    // ---- 1. Knowledge 检索成功
    sub.knowledge = await withPage('/app/accounts/1/console/knowledge', async (cdp) => {
      const ready = await waitFor(async () => {
        const text = await cdp.innerText('#app');
        return text.includes(RETAINED_KB_NAME) ? text : null;
      }, { timeoutMs: 60000, intervalMs: 1000, label: '知识库页列表' });
      let entered = { clicked: false, reason: 'not-run' };
      if (ready.ok) entered = await cdp.clickRowButton(RETAINED_KB_NAME, '进入');
      const detail = await waitFor(async () => {
        const text = await cdp.innerText('#app');
        return text.includes('检索测试') ? text : null;
      }, { timeoutMs: 30000, intervalMs: 800, label: '知识库详情' });
      let retrieved = false;
      let hitExcerpt = '';
      if (entered.clicked && detail.ok) {
        await setNativeValue(cdp, '#skybot-kb-query', '退款政策是什么');
        const clicked = await cdp.evaluate(`(() => {
          const input = document.querySelector('#skybot-kb-query');
          const section = input?.closest('section');
          const button = [...(section ?? document).querySelectorAll('button')]
            .find((el) => el.textContent.trim() === '检索');
          if (button) { button.click(); return true; }
          input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
          return false;
        })()`);
        const result = await waitFor(async () => {
          const text = await cdp.innerText('#app');
          return text.includes('命中 ') && text.includes('7 天内可无理由退款') ? text : null;
        }, { timeoutMs: 90000, intervalMs: 1500, label: '检索命中' });
        retrieved = result.ok;
        hitExcerpt = truncate(String(result.value ?? '').replace(/\n+/g, ' '), 260);
        if (!retrieved && !clicked) {
          // 仅记录，最终以是否命中为准
        }
      }
      if (retrieved) {
        await cdp.evaluate(`(() => {
          const input = document.querySelector('#skybot-kb-query');
          input?.closest('section')?.scrollIntoView({ block: 'center' });
          return true;
        })()`);
        await sleep(500);
      }
      await shot(cdp, 'fidelity-knowledge-retrieve.png');
      return {
        ready: ready.ok,
        entered: entered.clicked,
        enteredReason: entered.reason ?? null,
        detail: detail.ok,
        retrieved,
        excerpt: hitExcerpt,
      };
    });
    sub.knowledge.ok = Boolean(sub.knowledge?.retrieved)
      && browserUncaughtOk(sub.knowledge?.pageErrors);
    evidence.push(
      `Knowledge：/console/knowledge → 「${RETAINED_KB_NAME}」进入详情 → 查询「退款政策是什么」→ 命中=${sub.knowledge?.retrieved}\n`
      + `uncaught=${JSON.stringify(sub.knowledge?.pageErrors?.uncaught ?? [])} `
      + `consoleErrors=${JSON.stringify(sub.knowledge?.pageErrors?.consoleErrors ?? [])}\n`
      + `页面节选=${JSON.stringify(sub.knowledge?.excerpt ?? '')}\n`
      + '截图 output/screenshots/fidelity-knowledge-retrieve.png',
    );

    // ---- 2. Agents pipeline run 成功
    sub.agents = await withPage('/app/accounts/1/console/agents', async (cdp) => {
      const ready = await waitFor(async () => {
        const text = await cdp.innerText('#app');
        return text.includes('处理器') && text.includes('机器人') ? text : null;
      }, { timeoutMs: 60000, intervalMs: 1000, label: '智能体页渲染' });
      const tab = ready.ok ? await cdp.clickText('处理器（Pipelines）') : { clicked: false };
      let row = { clicked: false, reason: 'not-run' };
      if (tab.clicked) {
        const listed = await waitFor(async () => {
          const text = await cdp.innerText('#app');
          return text.includes('shukeyun助手') ? text : null;
        }, { timeoutMs: 30000, intervalMs: 800, label: '处理器列表' });
        if (listed.ok) row = await cdp.clickRowButton('shukeyun助手', '运行');
      }
      const panel = await waitFor(async () => {
        const present = await cdp.evaluate(`Boolean(document.querySelector('#skybot-run-input'))`);
        return present ? true : null;
      }, { timeoutMs: 30000, intervalMs: 800, label: '运行面板' });
      let runStarted = false;
      let runOk = false;
      let excerpt = '';
      if (panel.ok) {
        await setNativeValue(cdp, '#skybot-run-input', '请用一句话介绍你自己。');
        runStarted = await cdp.evaluate(`(() => {
          const input = document.querySelector('#skybot-run-input');
          if (!input) return false;
          const section = input.closest('section');
          const button = [...(section ?? document).querySelectorAll('button')]
            .find((el) => el.textContent.trim() === '运行');
          if (button) { button.click(); return true; }
          return false;
        })()`);
        const finished = await waitFor(async () => {
          const text = await cdp.innerText('#app');
          if (text.includes('回复内容')) return text;
          if (text.includes('运行请求失败') || text.includes('运行失败')) return { failed: text };
          return null;
        }, { timeoutMs: 150000, intervalMs: 1500, label: '处理器运行完成' });
        if (finished.ok && typeof finished.value === 'string') {
          runOk = true;
          excerpt = truncate(finished.value.replace(/\n+/g, ' '), 320);
        } else {
          excerpt = truncate(
            JSON.stringify(finished.value ?? (await cdp.innerText('#app'))).replace(/\n+/g, ' '),
            320,
          );
        }
      }
      if (runOk) {
        await cdp.evaluate(`(() => {
          const result = document.querySelector('section[aria-live="polite"]');
          result?.scrollIntoView({ block: 'center' });
          return Boolean(result);
        })()`);
        await sleep(500);
      }
      await shot(cdp, 'fidelity-agents-pipeline-run.png');
      return {
        ready: ready.ok,
        tab: tab.clicked,
        row: row.clicked,
        panel: panel.ok,
        runStarted,
        runOk,
        excerpt,
      };
    });
    sub.agents.ok = Boolean(sub.agents?.runOk) && browserUncaughtOk(sub.agents?.pageErrors);
    evidence.push(
      `Agents：/console/agents → 处理器（Pipelines）Tab → 「shukeyun助手」运行 → 输入并 Ctrl+Enter/运行 → `
      + `runOk=${sub.agents?.runOk}\n`
      + `uncaught=${JSON.stringify(sub.agents?.pageErrors?.uncaught ?? [])} `
      + `consoleErrors=${JSON.stringify(sub.agents?.pageErrors?.consoleErrors ?? [])}\n`
      + `页面节选=${JSON.stringify(sub.agents?.excerpt ?? '')}\n`
      + '截图 output/screenshots/fidelity-agents-pipeline-run.png',
    );

    const pages = ['knowledge', 'agents'].map((key) => ({
      key,
      ok: Boolean(sub[key]?.ok),
      uncaught: sub[key]?.pageErrors?.uncaught ?? [],
    }));
    const allOk = pages.every((page) => page.ok && page.uncaught.length === 0);
    return {
      status: allOk ? 'pass' : 'fail',
      evidence: evidence.join('\n'),
      extra: { pages, sub },
    };
  });
}

// --------------------------------------------------------------------- 服务探测 / 基线
async function probeServices() {
  const services = {};
  const probes = [
    ['allbot', `${BASE.allbot}/api/health`],
    ['skybot', `${BASE.kit}/healthz`],
    ['adapter', `${BASE.adapter}/api/console/status`],
    ['ui', `${BASE.ui}/app/accounts/1/dashboard`],
  ];
  for (const [name, url] of probes) {
    const res = await request('GET', url, { timeoutMs: 15000 });
    services[name] = {
      url,
      status: res.status,
      ok: res.ok,
      elapsedMs: res.elapsedMs,
      error: res.error ?? null,
    };
  }
  return services;
}

function loadJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function baselineSummary(payload) {
  if (!payload) return null;
  const summary = payload.summary ?? null;
  const failed = (payload.results ?? [])
    .filter((item) => item.status === 'fail')
    .map((item) => item.id);
  return {
    runId: payload.runId ?? null,
    generatedAt: payload.generatedAt ?? null,
    commit: payload.commit ?? null,
    summary,
    failed,
    total: payload.results?.length ?? null,
  };
}

function loadBaselines() {
  const currentPath = process.env.E2E_BASELINE_REPORT
    || path.join(ROOT, 'output', 'test-reports', `unified-console-verification-${DATE}.json`);
  const previousPath = path.join(EVIDENCE_ROOT, 'output', 'test-reports', `unified-console-verification-${DATE}.json`);
  const currentPayload = loadJsonFile(currentPath);
  // 证据根与仓库根相同时当前基线即历史基线，避免重复计两遍。
  const previousPayload = path.resolve(currentPath) === path.resolve(previousPath)
    ? null
    : loadJsonFile(previousPath);
  return {
    current: currentPayload ? { path: currentPath, ...baselineSummary(currentPayload) } : { path: currentPath, missing: true },
    previous: previousPayload ? { path: previousPath, ...baselineSummary(previousPayload) } : null,
  };
}

// --------------------------------------------------------------------- 报告
function summarize() {
  const summary = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const item of results) summary[item.status] = (summary[item.status] ?? 0) + 1;
  summary.total = results.length;
  return summary;
}

function buildLimitations() {
  const limitations = [
    `浏览器：Edge headless CDP ${BASE.cdpPort}，每页独立 CDP 会话；uncaught / console error / 4xx-5xx 分别记录。`
      + '允许并标注 favicon、service-worker、Vite 代理长轮询 500 三类噪声（见各页证据）。',
    'F8 只覆盖 task board 指明的图片(uploadId)+引用+链接+位置+卡片+表情；native 媒体代理、文件/视频/语音由单测与上一轮 44 项基线覆盖。',
    '隐私：F8 全部使用占位数据（示例用户 / 示例引用原文 / 示例正文）；F8 截图裁剪到消息气泡，'
      + 'F7 的 inbox 过滤不落截图（列表会带出真实微信昵称），报告中只保留 URL / 网络请求 / DOM 计数。',
    'F8 新建的 x-local 会话保留（Chatwoot 无删除会话 API；不做破坏性 reset），不影响保留的「知识库示例」「UI KB Success」。',
    'F5 会新建并删除唯一测试知识库；不触碰「知识库示例」与「UI KB Success」及其文件。',
    'F6 是真实 LLM 调用（DeepSeek-V4.1），耗时与回复内容受模型服务影响，断言只要求 completed + reply 非空。',
    `F6/F8 运行前临时把 ${INBOUND_CHANNEL_ID}/${INBOUND_ACCOUNT_ID} 规则置 mode=off，结束后恢复快照；未修改产品配置。`,
  ];
  if (skipBrowser) limitations.push('本轮 --skip-browser：F7 UI / F8 浏览器 / F9 未执行。');
  return limitations;
}

function writeReports({ services, baselines, startedAt, finishedAt }) {
  const git = gitInfo();
  const summary = summarize();
  const payload = {
    date: DATE,
    generatedAt: new Date().toISOString(),
    runId: RUN_ID,
    kind: 'fidelity-acceptance',
    branch: git.branch,
    commit: git.commit,
    command: `node tests/e2e/fidelity.mjs${skipBrowser ? ' --skip-browser' : ''}${only ? ` --only=${only.join(',')}` : ''}`,
    evidenceRoot: EVIDENCE_ROOT,
    baseUrls: {
      allbot: BASE.allbot,
      skybot: BASE.kit,
      adapter: BASE.adapter,
      ui: BASE.ui,
      inbound: BASE.inbound,
      cdpPort: BASE.cdpPort,
    },
    services,
    summary,
    results,
    baselines,
    screenshots: state.screenshots,
    logs: [LOG_PATH],
    limitations: buildLimitations(),
    observations: [...new Set(state.observations)],
    cleanup: {
      kbDeleted: !state.kbUuid,
      ruleRestored: Boolean(state.ruleRestored),
      conversationsRetained: state.f8.conversationId ? [state.f8.conversationId] : [],
      edgeClosedByScript: 'manual-after-run（V1 操作员关闭自起 Edge）',
    },
    durationMs: finishedAt - startedAt,
  };
  const jsonPath = path.join(OUT.reports, `${REPORT_BASE}.json`);
  const mdPath = path.join(OUT.reports, `${REPORT_BASE}.md`);
  const runJsonPath = path.join(OUT.reports, `${REPORT_BASE}-${RUN_ID}.json`);
  const runMdPath = path.join(OUT.reports, `${REPORT_BASE}-${RUN_ID}.md`);
  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(runJsonPath, jsonText, 'utf8');
  fs.writeFileSync(jsonPath, jsonText, 'utf8');

  const icon = { pass: '✅', fail: '❌', warn: '⚠️', skip: '⏭️' };
  const lines = [];
  lines.push(`# 统一控制台「功能补全」保真验收报告（${DATE}）`);
  lines.push('');
  lines.push(`- 生成时间：${payload.generatedAt}（耗时 ${(payload.durationMs / 1000).toFixed(1)}s）`);
  lines.push(`- 分支 / 提交：\`${git.branch ?? '?'}\` / \`${(git.commit ?? '').slice(0, 12)}\``);
  lines.push(`- 执行命令：\`${payload.command}\``);
  lines.push(`- 证据根：\`${EVIDENCE_ROOT}\``);
  lines.push('');
  lines.push('## 汇总（本轮 fidelity，与上一轮 44 项基线分开统计）');
  lines.push('');
  lines.push('| 通过 | 失败 | 警告 | 跳过 | 合计 |');
  lines.push('|---|---|---|---|---|');
  lines.push(`| ${summary.pass} | ${summary.fail} | ${summary.warn} | ${summary.skip ?? 0} | ${summary.total} |`);
  lines.push('');
  lines.push('## F1–F9 结果');
  lines.push('');
  lines.push('| 编号 | 结果 | 检查项 | 证据摘要 |');
  lines.push('|---|---|---|---|');
  for (const item of results) {
    const firstLine = String(item.evidence ?? '').split('\n').slice(0, 2).join('<br>').replace(/\|/g, '\\|');
    lines.push(`| ${item.id} | ${icon[item.status] ?? item.status} | ${item.title} | ${firstLine} |`);
  }
  lines.push('');
  lines.push('## 上一轮 44 项基线（分开统计）');
  lines.push('');
  lines.push('| 来源 | runId | 通过 | 失败 | 警告 | 跳过 | 合计 | 失败项 |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const [label, base] of [
    ['本轮复跑（44 项）', baselines.current],
    ['上一轮基线（外部记录）', baselines.previous],
  ]) {
    if (!base) continue;
    if (base.missing) {
      lines.push(`| ${label} | — | — | — | — | — | — | 未找到：\`${base.path}\` |`);
      continue;
    }
    const s = base.summary ?? {};
    lines.push(
      `| ${label} | ${base.runId ?? '—'} | ${s.pass ?? '—'} | ${s.fail ?? '—'} | ${s.warn ?? '—'} `
      + `| ${s.skip ?? 0} | ${s.total ?? base.total ?? '—'} | ${base.failed?.join(', ') || '无'} |`,
    );
  }
  lines.push('');
  lines.push('## 服务基线');
  lines.push('');
  lines.push('| 服务 | 地址 | HTTP | 用时 |');
  lines.push('|---|---|---|---|');
  for (const [name, info] of Object.entries(services)) {
    lines.push(`| ${name} | ${info.url} | ${info.status || `ERR ${info.error ?? ''}`} | ${info.elapsedMs}ms |`);
  }
  lines.push('');
  lines.push('## 逐项证据（命令 / 实际输出）');
  lines.push('');
  for (const item of results) {
    lines.push(`### ${item.id} ${icon[item.status] ?? item.status} ${item.title}`);
    lines.push('');
    lines.push('```text');
    lines.push(String(item.evidence ?? '').trim());
    lines.push('```');
    lines.push('');
  }
  lines.push('## 失败 / 警告详情');
  lines.push('');
  const problems = results.filter((r) => r.status === 'fail' || r.status === 'warn');
  if (!problems.length) {
    lines.push('无。');
  } else {
    for (const item of problems) {
      lines.push(`### ${item.id} ${icon[item.status] ?? item.status} ${item.title}`);
      lines.push('');
      lines.push('```text');
      lines.push(String(item.evidence ?? '').trim());
      lines.push('```');
      lines.push('');
    }
  }
  lines.push('## 截图（1920×1080 期望）');
  lines.push('');
  if (!state.screenshots.length) lines.push('本轮未产出截图。');
  for (const item of state.screenshots) {
    lines.push(`- \`${item.path}\`（${item.width}×${item.height}，${item.bytes} B）`);
  }
  lines.push('');
  lines.push('## 清理与状态');
  lines.push('');
  lines.push(`- F5 测试知识库：${payload.cleanup.kbDeleted ? '已删除（或未创建）' : `未删除：${state.kbUuid}`}`);
  lines.push(`- 入站规则：已恢复快照=${payload.cleanup.ruleRestored}`);
  lines.push(`- 保留的测试会话（未删除）：${payload.cleanup.conversationsRetained.join(', ') || '无'}`);
  lines.push('- 未停止 AllBot / kit / adapter / UI 主服务；未重置用户数据。');
  lines.push('');
  lines.push('## 局限与口径');
  lines.push('');
  for (const item of payload.limitations) lines.push(`- ${item}`);
  lines.push('');
  if (payload.observations.length) {
    lines.push('## 观察项');
    lines.push('');
    for (const item of payload.observations) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('## 日志');
  lines.push('');
  for (const item of payload.logs) lines.push(`- \`${item}\``);
  lines.push('');
  const mdText = `${lines.join('\n')}\n`;
  fs.writeFileSync(runMdPath, mdText, 'utf8');
  fs.writeFileSync(mdPath, mdText, 'utf8');
  return { jsonPath, mdPath, runJsonPath, runMdPath, summary };
}

// --------------------------------------------------------------------- 主流程
const startedAt = Date.now();
log.info(`Fidelity 验收开始 runId=${RUN_ID}`);
log.info(`base: allbot=${BASE.allbot} kit=${BASE.kit} adapter=${BASE.adapter} ui=${BASE.ui} inbound=${BASE.inbound}`);
log.info(`flags: skip-browser=${skipBrowser} only=${only?.join(',') ?? 'all'} evidenceRoot=${EVIDENCE_ROOT}`);
const services = await probeServices();
log.info(`服务探测：${JSON.stringify(services)}`);

const baselines = loadBaselines();
log.info(`基线：${JSON.stringify({
  current: baselines.current?.summary ?? null,
  previous: baselines.previous?.summary ?? null,
})}`);

try {
  await f4EmbeddingModels();
  await f5KnowledgeLifecycle();
  await f6DemoSeedAndRun();
  await f7ChannelsAndInboxFilter();
  await f8MessageFidelity();
  await f9Pages();
} catch (error) {
  log.error(`主流程异常：${error?.stack ?? error}`);
  record('F?', '主流程异常', 'fail', String(error?.stack ?? error));
} finally {
  // 兜底：若 F8 在 isolate 之后异常，保证规则不残留 off。
  try {
    if (state.ruleSnapshot) await restoreRule();
  } catch (error) {
    log.warn(`兜底恢复规则失败：${error?.message ?? error}`);
  }
  log.flush();
}

const finishedAt = Date.now();
const { jsonPath, mdPath, runJsonPath, runMdPath, summary } = writeReports({
  services,
  baselines,
  startedAt,
  finishedAt,
});

console.log('');
console.log('================ Fidelity 汇总 ================');
console.log(`pass=${summary.pass} fail=${summary.fail} warn=${summary.warn} skip=${summary.skip ?? 0} total=${summary.total}`);
console.log(`JSON  ${jsonPath}`);
console.log(`MD    ${mdPath}`);
console.log(`本run JSON ${runJsonPath}`);
console.log(`本run MD   ${runMdPath}`);
console.log(`日志  ${LOG_PATH}`);
const failed = results.filter((r) => r.status === 'fail').map((r) => r.id);
if (failed.length) {
  console.log(`失败项：${failed.join(', ')}`);
  process.exitCode = 1;
}
