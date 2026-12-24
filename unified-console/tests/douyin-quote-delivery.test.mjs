// 抖音引用发送：路由写入 rpa_native_quote 备注、同 echo_id 复用引用任务、
// 上游失败保留详细原因。全部用桩 AllBot + 临时目录，不访问网络/真实 runtime。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const routesUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;
const idsUrl = pathToFileURL(path.join(adapterSrc, 'ids.mjs')).href;
const outboundUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'outbound.mjs')).href;

const { register: registerChatwoot } = await import(routesUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);
const { toCid } = await import(idsUrl);
const { sendViaAllBot, SendError } = await import(outboundUrl);

const silentLog = { info() {}, warn() {}, error() {} };
const CONV_UUID = '11111111-1111-4111-8111-111111111111';
const CONV_CID = toCid(CONV_UUID);
const TARGET_UUID = '22222222-2222-4222-8222-222222222222';
const OUT_MSG_UUID = '33333333-3333-4333-8333-333333333333';
const COMMAND_ID = '44444444-4444-4444-8444-444444444444';

function createDouyinAllBot({ sendResult = null } = {}) {
  const calls = { sends: [] };
  const allbot = {
    calls,
    inbox: async () => ({
      ok: true,
      conversations: [{
        id: CONV_UUID,
        providerId: 'douyin',
        accountId: 'local',
        peerId: 'peer-1',
        peerName: '示例用户*',
        lastMessage: {
          messageId: TARGET_UUID,
          text: '被引用原文',
          direction: 'inbound',
          occurredAt: '2026-12-15T06:00:00.000Z',
          segments: [{ type: 'text', text: '被引用原文' }],
        },
      }],
    }),
    accounts: async () => ({
      ok: true,
      channels: [{ id: 'douyin', label: '抖音', accounts: [{ id: 'local', status: { state: 'online' } }] }],
    }),
    channels: async () => ({ ok: true, channels: [] }),
    conversation: async () => ({
      ok: true,
      messages: [{
        messageId: TARGET_UUID,
        nativeId: 'native-1',
        direction: 'inbound',
        senderName: '示例用户',
        text: '被引用原文',
        segments: [{ type: 'text', text: '被引用原文' }],
      }],
    }),
    upload: async () => ({ ok: true, upload: { uploadId: 'upl_55555555-5555-4555-8555-555555555555' } }),
    sendMessage: async (payload) => {
      calls.sends.push(payload);
      return sendResult ?? {
        ok: true,
        commandId: COMMAND_ID,
        messageId: OUT_MSG_UUID,
        conversationId: CONV_UUID,
        status: 'accepted',
        replay: false,
      };
    },
  };
  allbot.send = allbot.sendMessage;
  return allbot;
}

function startHarness(store, allbot) {
  const router = createRouter();
  registerChatwoot({ route: router.route, config: {}, store, allbot, log: silentLog });
  const server = http.createServer((req, res) => {
    router.handle(req, res, { config: {}, store, allbot, log: silentLog }).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      async stop() {
        await new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        });
      },
    }));
  });
}

async function postMessage(baseUrl, body) {
  const response = await fetch(`${baseUrl}/api/v1/accounts/1/conversations/${CONV_CID}/messages`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

test('抖音引用：发送响应写 rpa_native_quote，同 echo_id 复用任务不重复登记', async () => {
  const jobsDir = mkdtempSync(path.join(tmpdir(), 'douyin-quote-delivery-'));
  const previousJobs = process.env.CONSOLE_QUOTE_JOBS_DIR;
  process.env.CONSOLE_QUOTE_JOBS_DIR = jobsDir;
  const store = openStore(mkdtempSync(path.join(tmpdir(), 'douyin-quote-store-')));
  store.idMap('conversation', CONV_UUID);
  const targetCid = store.idMap('message', TARGET_UUID);
  store.idMap('message', OUT_MSG_UUID);
  const allbot = createDouyinAllBot();
  const harness = await startHarness(store, allbot);
  try {
    const body = {
      content: '你好',
      echo_id: 'echo-quote-1',
      content_attributes: { in_reply_to: targetCid },
    };
    const first = await postMessage(harness.baseUrl, body);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.content_attributes.console_delivery, 'submitted');
    assert.equal(first.json.content_attributes.console_delivery_note, 'rpa_native_quote');
    assert.equal(first.json.content_attributes.console_delivery_error, undefined);
    let jobs = readdirSync(jobsDir).filter((name) => name.endsWith('.json'));
    assert.equal(jobs.length, 1);
    const job = JSON.parse(readFileSync(path.join(jobsDir, jobs[0]), 'utf8'));
    assert.equal(job.echoId, 'echo-quote-1');
    assert.equal(job.bodyText, '你好');
    assert.equal(job.target.text, '被引用原文');
    assert.equal(allbot.calls.sends[0].idempotencyKey, `console:${CONV_UUID}:echo-quote-1`);

    // 同一 echo_id 重试：复用同一任务，不新增文件
    const second = await postMessage(harness.baseUrl, body);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    jobs = readdirSync(jobsDir).filter((name) => name.endsWith('.json'));
    assert.equal(jobs.length, 1, '同 echo_id 重试不得重复写引用任务');
    assert.equal(allbot.calls.sends[1].idempotencyKey, allbot.calls.sends[0].idempotencyKey);

    // 普通消息不带引用 note
    const plain = await postMessage(harness.baseUrl, { content: '普通文本', echo_id: 'echo-plain-1' });
    assert.equal(plain.status, 200, JSON.stringify(plain.json));
    assert.equal(plain.json.content_attributes.console_delivery_note, undefined);
  } finally {
    await harness.stop();
    store.close?.();
    rmSync(jobsDir, { recursive: true, force: true });
    if (previousJobs === undefined) delete process.env.CONSOLE_QUOTE_JOBS_DIR;
    else process.env.CONSOLE_QUOTE_JOBS_DIR = previousJobs;
  }
});

test('抖音引用：未知失败态不回退成引用成功备注，详细错误保留', async () => {
  const jobsDir = mkdtempSync(path.join(tmpdir(), 'douyin-quote-delivery-'));
  const previousJobs = process.env.CONSOLE_QUOTE_JOBS_DIR;
  process.env.CONSOLE_QUOTE_JOBS_DIR = jobsDir;
  const store = openStore(mkdtempSync(path.join(tmpdir(), 'douyin-quote-store-')));
  store.idMap('conversation', CONV_UUID);
  const targetCid = store.idMap('message', TARGET_UUID);
  const detail = '抖音原生引用未发送：网页版 RPA 服务不可用';
  const allbot = createDouyinAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: OUT_MSG_UUID,
      conversationId: CONV_UUID,
      status: 'failed',
      error: detail,
      replay: false,
    },
  });
  const harness = await startHarness(store, allbot);
  try {
    const result = await postMessage(harness.baseUrl, {
      content: '你好',
      echo_id: 'echo-quote-failed',
      content_attributes: { in_reply_to: targetCid },
    });
    assert.equal(result.status, 502, JSON.stringify(result.json));
    assert.equal(result.json.code, 'SEND_FAILED');
    assert.match(result.json.message ?? result.json.error ?? '', /网页版 RPA 服务不可用/);
  } finally {
    await harness.stop();
    store.close?.();
    rmSync(jobsDir, { recursive: true, force: true });
    if (previousJobs === undefined) delete process.env.CONSOLE_QUOTE_JOBS_DIR;
    else process.env.CONSOLE_QUOTE_JOBS_DIR = previousJobs;
  }
});

test('sendViaAllBot：failed 保留上游详细原因，unknown 保留错误全文', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'douyin-quote-store-'));
  const store = openStore(dir);
  try {
    store.idMap('conversation', CONV_UUID);
    const detail = '抖音原生引用未发送：网页版 RPA 服务不可用';
    const allbot = createDouyinAllBot({
      sendResult: {
        ok: true,
        commandId: COMMAND_ID,
        messageId: OUT_MSG_UUID,
        conversationId: CONV_UUID,
        status: 'failed',
        error: detail,
      },
    });
    await assert.rejects(
      sendViaAllBot({
        body: { content: '你好' },
        uuid: CONV_UUID,
        store,
        allbot,
        log: silentLog,
      }),
      (error) => error instanceof SendError
        && error.code === 'SEND_FAILED'
        && error.status === 502
        && String(error.message).includes(detail),
      'failed 必须抛出包含详细原因的错误，不能用泛化文案覆盖',
    );
    const unknownAllbot = createDouyinAllBot({
      sendResult: {
        ok: true,
        commandId: COMMAND_ID,
        messageId: OUT_MSG_UUID,
        conversationId: CONV_UUID,
        status: 'unknown',
        error: detail,
      },
    });
    const sent = await sendViaAllBot({
      body: { content: '你好' },
      uuid: CONV_UUID,
      store,
      allbot: unknownAllbot,
      log: silentLog,
    });
    assert.equal(sent.delivery, 'unknown');
    assert.equal(sent.deliveryError, detail);
    assert.equal(sent.deliveryNote, null);
  } finally {
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});
