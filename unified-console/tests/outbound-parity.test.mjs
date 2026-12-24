// T2 收发语义对齐 AllBot：outbound.mjs 单元 + Chatwoot /messages 集成（桩 AllBot，不起服务）。
//
// 覆盖任务书要求的五条必测：
//   1. 纯文本 → {conversationId, text, idempotencyKey}
//   2. 引用 → replyTo.messageId = 上游 message uuid
//   3. 图片 → 先 POST /api/uploads，再以 segments[].media.kind='uploadId' 发送
//   4. 幂等键由显式 attempt 身份（echo_id/idempotency_key/clientMessageId）决定，
//      缺省每次随机 UUID（不再按内容+分钟去重）
//   5. 上游 status='failed' → 502 SEND_FAILED
//
// 另外覆盖：附件拿不到字节必须 422（禁止静默丢附件）、echo_id 回显、
// 发送响应 id 与随后 SSE message.created 的 id 一致、multipart 图片直达。

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const outboundUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'outbound.mjs')).href;
const mapUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'map.mjs')).href;
const routesUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;
const idsUrl = pathToFileURL(path.join(adapterSrc, 'ids.mjs')).href;
const clientUrl = pathToFileURL(path.join(adapterSrc, 'allbot', 'client.mjs')).href;
const eventsUrl = pathToFileURL(path.join(adapterSrc, 'routes', 'events.mjs')).href;

const {
  buildOutboundBody,
  sendViaAllBot,
  SendError,
} = await import(outboundUrl);
const {
  messageToChatwoot,
  clearCommandMessageAliases,
  commandMessageIdOf,
  rememberCommandMessageId,
} = await import(mapUrl);
const { register: registerChatwoot } = await import(routesUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);
const { toCid } = await import(idsUrl);
const { AllBotError } = await import(clientUrl);
const { createEventHub } = await import(eventsUrl);

// ---- 常量与桩件 ---------------------------------------------------------

const CONV_UUID = '11111111-1111-4111-8111-111111111111';
const CONV_CID = toCid(CONV_UUID);
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const COMMAND_ID = '44444444-4444-4444-8444-444444444444';
const UPLOAD_ID = 'upl_55555555-5555-4555-8555-555555555555';
const UPLOAD_ID_2 = 'upl_66666666-6666-4666-8666-666666666666';

// 1x1 PNG（86 字节），尺寸可从 IHDR 读出 → 不依赖附件元数据。
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

const silentLog = { info() {}, warn() {}, error() {} };

function summaryFixture() {
  return {
    id: CONV_UUID,
    providerId: 'x-test',
    accountId: 'local',
    peerId: 'peer-1',
    peerName: '测试对端',
    createdAt: '2026-12-14T08:00:00.000Z',
    lastMessageAt: '2026-12-14T08:00:00.000Z',
    lastMessage: {
      messageId: MESSAGE_ID,
      text: '入站',
      direction: 'inbound',
      occurredAt: '2026-12-14T08:00:00.000Z',
      segments: [{ type: 'text', text: '入站' }],
    },
  };
}

function createStubAllBot({
  sendResult = null,
  sendError = null,
  uploadResult = null,
  uploadError = null,
} = {}) {
  const calls = { sends: [], uploads: [], inbox: 0 };
  const allbot = {
    calls,
    inbox: async () => {
      calls.inbox += 1;
      return { ok: true, conversations: [summaryFixture()] };
    },
    accounts: async () => ({
      ok: true,
      channels: [{ id: 'x-test', label: '测试渠道', accounts: [{ id: 'local', status: { state: 'online' } }] }],
    }),
    channels: async () => ({ ok: true, channels: [] }),
    conversation: async () => ({ ok: true, messages: [] }),
    upload: async (payload) => {
      if (uploadError) throw uploadError;
      calls.uploads.push(payload);
      return uploadResult ?? { ok: true, upload: { uploadId: UPLOAD_ID, url: `/api/media/${UPLOAD_ID}` } };
    },
    sendMessage: async (payload) => {
      if (sendError) throw sendError;
      calls.sends.push(payload);
      return sendResult ?? {
        ok: true,
        commandId: COMMAND_ID,
        messageId: MESSAGE_ID,
        conversationId: CONV_UUID,
        status: 'accepted',
        replay: false,
      };
    },
  };
  allbot.send = allbot.sendMessage;
  return allbot;
}

// ---- 路由集成：真实 router + 桩 AllBot（与生产同一条 JSON/multipart 解析路径）----

function startRouteHarness({ store, allbot }) {
  const router = createRouter();
  const layer = registerChatwoot({ route: router.route, config: {}, store, allbot, log: silentLog });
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
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        layer,
        async stop() {
          await new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

async function postJson(baseUrl, suffix, body) {
  const response = await fetch(`${baseUrl}${suffix}`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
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

function multipartBody({ boundary, fields, files }) {
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      'utf8',
    ));
  }
  for (const file of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\n`
      + `content-type: ${file.mime}\r\n\r\n`,
      'utf8',
    ));
    chunks.push(file.data);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

// ---- 测试 ---------------------------------------------------------------

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 't2-outbound-'));
  store = openStore(dir);
  store.idMap('conversation', CONV_UUID);
  store.idMap('message', MESSAGE_ID);
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  clearCommandMessageAliases();
});

const NOW = Date.parse('2026-12-14T08:20:05.000Z');

test('纯文本：body 为 {conversationId, text, idempotencyKey}', async () => {
  const allbot = createStubAllBot();
  const body = await buildOutboundBody({
    body: { content: '  你好，世界  ', content_attributes: {} },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.equal(body.conversationId, CONV_UUID);
  assert.equal(body.text, '你好，世界');
  assert.equal(body.segments, undefined, '纯文本必须走 text 字段，不能混搭 segments');
  assert.equal(body.replyTo, undefined);
  assert.match(
    body.idempotencyKey,
    new RegExp(`^console:${CONV_UUID}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`),
    '无 attempt 身份时幂等键必须以每次请求随机的 UUID 结尾',
  );
  assert.equal(allbot.calls.sends.length, 0, 'buildOutboundBody 只构造，不发送');
  assert.equal(allbot.calls.uploads.length, 0);

  const again = await buildOutboundBody({
    body: { content: '  你好，世界  ', content_attributes: {} },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.notEqual(again.idempotencyKey, body.idempotencyKey, '相同内容没有 attempt 时也必须每次随机，不做内容去重');
});

test('引用：content_attributes.in_reply_to 反查为 replyTo.messageId', async () => {
  const allbot = createStubAllBot();
  const targetCid = store.idMap('message', OTHER_MESSAGE_ID);
  const body = await buildOutboundBody({
    body: { content: '收到', content_attributes: { in_reply_to: targetCid } },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.deepEqual(body.replyTo, { messageId: OTHER_MESSAGE_ID, mode: 'quote' });
  assert.match(body.idempotencyKey, new RegExp(`^console:${CONV_UUID}:`));

  await assert.rejects(
    buildOutboundBody({
      body: { content: '收到', content_attributes: { in_reply_to: targetCid + 123 } },
      uuid: CONV_UUID,
      store,
      allbot,
      log: silentLog,
      now: NOW,
    }),
    (error) => error instanceof SendError
      && error.code === 'REPLY_TARGET_UNRESOLVED'
      && error.status === 422,
    '引用目标无法反查必须显式报错，不能悄悄丢掉引用',
  );
});

test('图片：先 upload，再以 AMS segments（uploadId）发送', async () => {
  const allbot = createStubAllBot();
  const built = await buildOutboundBody({
    body: {
      content: '',
      attachments: [{ filename: 'pic.png', content_type: 'image/png', data: PNG_BASE64 }],
    },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });

  assert.equal(built.text, undefined, '带附件时必须只用 segments');
  assert.equal(allbot.calls.uploads.length, 1, '附件必须先换 uploadId');
  const upload = allbot.calls.uploads[0];
  assert.equal(upload.filename, 'pic.png');
  assert.equal(upload.mime, 'image/png');
  assert.equal(Buffer.from(upload.data, 'base64').length, PNG_BYTES.length);
  assert.equal(upload.width, 1);
  assert.equal(upload.height, 1);

  assert.deepEqual(built.segments, [{
    type: 'image',
    media: {
      kind: 'uploadId',
      uploadId: UPLOAD_ID,
      mime: 'image/png',
      size: PNG_BYTES.length,
      width: 1,
      height: 1,
      filename: 'pic.png',
    },
  }]);
});

test('文本 + 图片：text 段在前，媒体段在后', async () => {
  const allbot = createStubAllBot();
  const built = await buildOutboundBody({
    body: {
      content: '看图',
      attachments: [{ filename: 'pic.png', content_type: 'image/png', data: PNG_BASE64 }],
    },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.equal(built.text, undefined);
  assert.equal(built.segments.length, 2);
  assert.deepEqual(built.segments[0], { type: 'text', text: '看图' });
  assert.equal(built.segments[1].type, 'image');
  assert.equal(built.segments[1].media.kind, 'uploadId');
});

test('幂等键：由 attempt 身份（echo_id 等）决定，重试同键、新发送换键', async () => {
  const allbot = createStubAllBot();
  const make = (body, now = NOW) => buildOutboundBody({
    body,
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now,
  });
  const first = await make({ content: '同一条', echo_id: 'attempt-1' }, NOW);
  const retry = await make({ content: '同一条', echo_id: 'attempt-1' }, NOW + 120_000);
  assert.equal(first.idempotencyKey, `console:${CONV_UUID}:attempt-1`);
  assert.equal(retry.idempotencyKey, first.idempotencyKey, '同一 echo_id 的跨分钟网络重试必须同 key');

  const nextSend = await make({ content: '同一条', echo_id: 'attempt-2' }, NOW);
  assert.notEqual(nextSend.idempotencyKey, first.idempotencyKey, '用户新一次发送（新 echo_id）必须换新 key');

  const camel = await make({ content: '同一条', echoId: 'attempt-camel' }, NOW);
  assert.equal(camel.idempotencyKey, `console:${CONV_UUID}:attempt-camel`, 'echoId（camelCase）等价');

  const fallbackKey = await make({ content: '同一条', idempotency_key: 'key-from-client' }, NOW);
  assert.equal(fallbackKey.idempotencyKey, `console:${CONV_UUID}:key-from-client`);

  const fallbackClientId = await make({ content: '同一条', clientMessageId: 'client-msg-1' }, NOW);
  assert.equal(fallbackClientId.idempotencyKey, `console:${CONV_UUID}:client-msg-1`);

  const sameBodyWithoutAttempt = await make({ content: '同一条' }, NOW);
  const sameBodyWithoutAttemptAgain = await make({ content: '同一条' }, NOW);
  assert.notEqual(
    sameBodyWithoutAttempt.idempotencyKey,
    sameBodyWithoutAttemptAgain.idempotencyKey,
    '没有 attempt 时每次请求随机 UUID，不做内容去重',
  );

  const withAttachment = async (uploadResult) => {
    allbot.calls.uploads.length = 0;
    const stub = uploadResult ? { ...allbot, upload: async (payload) => { allbot.calls.uploads.push(payload); return uploadResult; } } : allbot;
    return buildOutboundBody({
      body: {
        content: '同一条',
        echo_id: 'attempt-attachment',
        attachments: [{ filename: 'pic.png', content_type: 'image/png', data: PNG_BASE64 }],
      },
      uuid: CONV_UUID,
      store,
      allbot: stub,
      log: silentLog,
      now: NOW,
    });
  };
  const uploaded = await withAttachment();
  const reuploaded = await withAttachment({ ok: true, upload: { uploadId: UPLOAD_ID_2, url: '/api/media/x' } });
  assert.equal(uploaded.idempotencyKey, `console:${CONV_UUID}:attempt-attachment`);
  assert.equal(reuploaded.idempotencyKey, uploaded.idempotencyKey, '重传附件拿到新 uploadId 也不能改变幂等键');
  const imageSegment = reuploaded.segments.find((segment) => segment.type === 'image');
  assert.equal(imageSegment.media.uploadId, UPLOAD_ID_2);
});

test('附件拿不到字节：422 ATTACHMENT_UNRESOLVED，且不调用上游', async () => {
  const allbot = createStubAllBot();
  await assert.rejects(
    buildOutboundBody({
      body: { content: '发图', attachments: [{ id: 987, file_type: 'image' }] },
      uuid: CONV_UUID,
      store,
      allbot,
      log: silentLog,
      now: NOW,
    }),
    (error) => error instanceof SendError
      && error.code === 'ATTACHMENT_UNRESOLVED'
      && error.status === 422,
  );
  assert.equal(allbot.calls.uploads.length, 0);
  assert.equal(allbot.calls.sends.length, 0);
});

test('sendViaAllBot：202 accepted → delivery=submitted + 确定性 Chatwoot id', async () => {
  const allbot = createStubAllBot();
  const sent = await sendViaAllBot({
    body: { content: '你好' },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.equal(allbot.calls.sends.length, 1);
  const payload = allbot.calls.sends[0];
  assert.equal(payload.conversationId, CONV_UUID);
  assert.equal(payload.text, '你好');
  assert.match(payload.idempotencyKey, /^console:/);
  assert.equal(sent.commandId, COMMAND_ID);
  assert.equal(sent.chatwootMessageId, toCid(MESSAGE_ID));
  assert.equal(sent.delivery, 'submitted');
  assert.equal(commandMessageIdOf(COMMAND_ID), toCid(MESSAGE_ID), 'commandId → messageId 映射必须登记');
});

test('sendViaAllBot：上游 status=failed → 502 SEND_FAILED', async () => {
  const allbot = createStubAllBot({
    sendResult: { ok: true, commandId: COMMAND_ID, messageId: MESSAGE_ID, status: 'failed' },
  });
  await assert.rejects(
    sendViaAllBot({
      body: { content: '会失败' },
      uuid: CONV_UUID,
      store,
      allbot,
      log: silentLog,
      now: NOW,
    }),
    (error) => error instanceof SendError
      && error.code === 'SEND_FAILED'
      && error.status === 502
      && error.commandId === COMMAND_ID,
    '上游明确 failed 时绝不能回 200 假装成功',
  );
});

test('sendViaAllBot：409 IDEMPOTENCY_CONFLICT 原样透传', async () => {
  const allbot = createStubAllBot({
    sendError: new AllBotError('IDEMPOTENCY_CONFLICT', '幂等键冲突', 409),
  });
  await assert.rejects(
    sendViaAllBot({
      body: { content: '重复' },
      uuid: CONV_UUID,
      store,
      allbot,
      log: silentLog,
      now: NOW,
    }),
    (error) => error instanceof SendError
      && error.code === 'IDEMPOTENCY_CONFLICT'
      && error.status === 409,
  );
});

test('sendViaAllBot：unknown + error 原样透传投递状态与原因，不压成 sent', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'unknown',
      error: 'fetch failed',
    },
  });
  const sent = await sendViaAllBot({
    body: { content: '结果未知' },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.equal(sent.delivery, 'unknown');
  assert.equal(sent.deliveryError, 'fetch failed');
});

test('sendViaAllBot：unknown 且无 error → 视为平台已接受（submitted + accepted_unconfirmed）', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'unknown',
      error: null,
    },
  });
  const sent = await sendViaAllBot({
    body: { content: '图片已送达但没有回执' },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.equal(sent.delivery, 'submitted');
  assert.equal(sent.deliveryNote, 'accepted_unconfirmed');
  assert.equal(sent.deliveryError, null);
  assert.equal(sent.result.status, 'unknown', '上游原始状态仍保留在 result 里');
});

test('POST /messages：回显 echo_id、console_command_id、console_delivery，且 id 与 SSE 一致', async () => {
  const allbot = createStubAllBot();
  const harness = await startRouteHarness({ store, allbot });
  try {
    const result = await postJson(
      harness.baseUrl,
      `/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      { content: '收到', echo_id: 'echo-1', message_type: 'outgoing', private: false },
    );
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.id, toCid(MESSAGE_ID));
    assert.equal(result.json.echo_id, 'echo-1', '必须回显 Chatwoot 的 echo_id，否则乐观气泡不会被替换');
    assert.equal(result.json.message_type, 1);
    assert.equal(result.json.status, 'sent');
    assert.equal(result.json.content, '收到');
    assert.equal(result.json.content_attributes.console_command_id, COMMAND_ID);
    assert.equal(result.json.content_attributes.console_delivery, 'submitted');

    // 模拟随后 SSE message.created 的映射：同一条上游消息必须得到同一个 Chatwoot id。
    const fromSse = messageToChatwoot({
      messageId: MESSAGE_ID,
      commandId: COMMAND_ID,
      direction: 'outbound',
      text: '收到',
      segments: [{ type: 'text', text: '收到' }],
      occurredAt: '2026-12-14T08:20:06.000Z',
      sender: { senderId: 'self', name: '本地管理员' },
      delivery: { status: 'submitted', error: null },
    }, {
      conversationUuid: CONV_UUID,
      inboxId: result.json.inbox_id,
      chatwootConversationId: CONV_CID,
      store,
    });
    assert.equal(fromSse.id, result.json.id, 'POST 响应与 SSE 必须使用同一消息 id（双气泡根因）');
    assert.equal(fromSse.content_attributes.console_command_id, COMMAND_ID);
    assert.equal(fromSse.content_attributes.console_delivery, 'submitted');
  } finally {
    await harness.stop();
  }
});

test('POST /messages：AllBot 返回 unknown + fetch failed → 响应保留 unknown 与详细错误，不误报 failed', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'unknown',
      error: 'fetch failed',
    },
  });
  const harness = await startRouteHarness({ store, allbot });
  try {
    const result = await postJson(
      harness.baseUrl,
      `/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      { content: '结果未知', echo_id: 'echo-unknown' },
    );
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.echo_id, 'echo-unknown');
    assert.equal(result.json.content_attributes.console_delivery, 'unknown');
    assert.equal(
      result.json.content_attributes.console_delivery_error,
      'fetch failed',
      '发送响应必须带具体投递错误，不能只剩 unknown 状态',
    );
    assert.notEqual(result.json.status, 'failed', 'unknown 绝不能误报为失败');
    assert.equal(result.json.status, 'sent', '兼容层 unknown → sent');
  } finally {
    await harness.stop();
  }
});

test('POST /messages：AllBot 返回 unknown 且无 error → 响应 submitted + accepted_unconfirmed', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'unknown',
      error: null,
    },
  });
  const harness = await startRouteHarness({ store, allbot });
  try {
    const result = await postJson(
      harness.baseUrl,
      `/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      { content: '图片已送达但没有回执', echo_id: 'echo-accepted-unconfirmed' },
    );
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.echo_id, 'echo-accepted-unconfirmed');
    assert.equal(result.json.status, 'sent');
    assert.equal(result.json.content_attributes.console_delivery, 'submitted');
    assert.equal(result.json.content_attributes.console_delivery_note, 'accepted_unconfirmed');
    assert.equal(result.json.content_attributes.console_delivery_error, undefined);
  } finally {
    await harness.stop();
  }
});

test('POST /messages：AllBot 返回 expired + COMMAND_EXPIRED → status=failed 且带具体原因', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'expired',
      error: 'COMMAND_EXPIRED',
    },
  });
  const harness = await startRouteHarness({ store, allbot });
  try {
    const result = await postJson(
      harness.baseUrl,
      `/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      { content: '已过期' },
    );
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.content_attributes.console_delivery, 'expired');
    assert.equal(result.json.content_attributes.console_delivery_error, 'COMMAND_EXPIRED');
    assert.equal(result.json.status, 'failed', 'expired 在兼容层必须映射成 failed');
  } finally {
    await harness.stop();
  }
});

test('POST /messages：上游 failed → 502 {code:SEND_FAILED, commandId}', async () => {
  const allbot = createStubAllBot({
    sendResult: { ok: true, commandId: COMMAND_ID, messageId: MESSAGE_ID, status: 'failed' },
  });
  const harness = await startRouteHarness({ store, allbot });
  try {
    const result = await postJson(
      harness.baseUrl,
      `/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      { content: '会失败' },
    );
    assert.equal(result.status, 502);
    assert.equal(result.json.code, 'SEND_FAILED');
    assert.equal(result.json.commandId, COMMAND_ID);
    assert.equal(result.json.ok, false);
    assert.ok(result.json.error, '必须带可读错误文案给 Chatwoot UI');
  } finally {
    await harness.stop();
  }
});

test('POST /messages（multipart）：文件 → upload → segments，不丢附件', async () => {
  const allbot = createStubAllBot();
  const harness = await startRouteHarness({ store, allbot });
  try {
    const boundary = '----t2boundary';
    const payload = multipartBody({
      boundary,
      fields: { content: '看图', private: 'false', echo_id: 'echo-mp' },
      files: [{ name: 'attachments[]', filename: 'pic.png', mime: 'image/png', data: PNG_BYTES }],
    });
    const response = await fetch(
      `${harness.baseUrl}/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: payload,
      },
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const json = JSON.parse(text);
    assert.equal(json.echo_id, 'echo-mp');
    assert.equal(json.content, '看图');
    assert.equal(json.attachments.length, 1, '响应里必须能看到图片附件');
    assert.equal(json.attachments[0].file_type, 'image');
    assert.equal(allbot.calls.uploads.length, 1);
    assert.equal(allbot.calls.sends.length, 1);
    const send = allbot.calls.sends[0];
    assert.equal(send.text, undefined);
    assert.deepEqual(
      send.segments.map((segment) => segment.type),
      ['text', 'image'],
    );
    assert.equal(send.segments[1].media.kind, 'uploadId');
    assert.equal(send.segments[1].media.uploadId, UPLOAD_ID);
  } finally {
    await harness.stop();
  }
});

test('上游只回 commandId 时：command 映射与 SSE 复用同一 id，且冲突以先到者为准', async () => {
  const allbot = createStubAllBot({
    sendResult: { ok: true, commandId: COMMAND_ID, conversationId: CONV_UUID, status: 'accepted', replay: false },
    uploadResult: { ok: true, upload: { uploadId: UPLOAD_ID, url: '/api/media/x' } },
  });
  const harness = await startRouteHarness({ store, allbot });
  try {
    const result = await postJson(
      harness.baseUrl,
      `/api/v1/accounts/1/conversations/${CONV_CID}/messages`,
      { content: '先到者', echo_id: 'echo-2' },
    );
    assert.equal(result.status, 200, result.text);
    const commandCid = store.idMap('message', `command:${COMMAND_ID}`);
    assert.equal(result.json.id, commandCid, '没有 messageId 时必须用 command 派生稳定 id');
    assert.equal(commandMessageIdOf(COMMAND_ID), commandCid);

    const fromSse = messageToChatwoot({
      messageId: MESSAGE_ID,
      commandId: COMMAND_ID,
      direction: 'outbound',
      text: '先到者',
      segments: [{ type: 'text', text: '先到者' }],
      occurredAt: '2026-12-14T08:20:06.000Z',
    }, {
      conversationUuid: CONV_UUID,
      inboxId: result.json.inbox_id,
      chatwootConversationId: CONV_CID,
      store,
    });
    assert.equal(fromSse.id, commandCid, 'SSE 到达后必须复用发送时建立的 id');

    // 冲突（同一 commandId 被登记成另一个 id）时保留先到者。
    assert.equal(rememberCommandMessageId(COMMAND_ID, 123), commandCid);
    assert.equal(commandMessageIdOf(COMMAND_ID), commandCid);
  } finally {
    await harness.stop();
  }
});

test('控制台快捷发送：接受 echo_id / idempotencyKey，缺省随机 UUID', async () => {
  const allbot = createStubAllBot();
  const hub = createEventHub({ store, allbot, log: silentLog });

  async function send(body) {
    let json = null;
    const req = { body, headers: { accept: 'application/json' } };
    const res = {
      statusCode: 0,
      headers: {},
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = headers;
        this.headersSent = true;
      },
      end(buffer) {
        if (buffer) json = JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer));
        this.writableEnded = true;
      },
      on() {},
    };
    await hub.handleSend(req, res);
    return { status: res.statusCode, json };
  }

  try {
    let result = await send({ conversationId: CONV_UUID, text: '快捷发送', echo_id: 'echo-quick-1' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(allbot.calls.sends.at(-1).idempotencyKey, `console:${CONV_UUID}:echo-quick-1`);

    result = await send({ conversationId: CONV_UUID, text: '快捷发送', idempotencyKey: 'idem-quick-2' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(allbot.calls.sends.at(-1).idempotencyKey, `console:${CONV_UUID}:idem-quick-2`);

    result = await send({ conversationId: CONV_UUID, text: '快捷发送' });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.match(
      allbot.calls.sends.at(-1).idempotencyKey,
      new RegExp(`^console:${CONV_UUID}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`),
      '缺省 attempt 必须每次随机 UUID',
    );
  } finally {
    hub.stop();
  }
});

test('控制台快捷发送：AllBot 返回 unknown + error 时响应消息带 console_delivery/console_delivery_error', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'unknown',
      error: { code: 'fetch failed' },
    },
  });
  const hub = createEventHub({ store, allbot, log: silentLog });
  let json = null;
  const req = { body: { conversationId: CONV_UUID, text: '结果未知' }, headers: { accept: 'application/json' } };
  const res = {
    statusCode: 0,
    headers: {},
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(buffer) {
      if (buffer) json = JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer));
      this.writableEnded = true;
    },
    on() {},
  };
  try {
    await hub.handleSend(req, res);
    assert.equal(res.statusCode, 200, JSON.stringify(json));
    assert.notEqual(json.message.status, 'failed');
    assert.equal(json.message.content_attributes.console_delivery, 'unknown');
    assert.equal(json.message.content_attributes.console_delivery_error, 'fetch failed');
  } finally {
    hub.stop();
  }
});

test('控制台快捷发送：AllBot 返回 unknown 且无 error 时响应消息为 submitted + accepted_unconfirmed', async () => {
  const allbot = createStubAllBot({
    sendResult: {
      ok: true,
      commandId: COMMAND_ID,
      messageId: MESSAGE_ID,
      conversationId: CONV_UUID,
      status: 'unknown',
      error: null,
    },
  });
  const hub = createEventHub({ store, allbot, log: silentLog });
  let json = null;
  const req = { body: { conversationId: CONV_UUID, text: '图片已送达但没有回执' }, headers: { accept: 'application/json' } };
  const res = {
    statusCode: 0,
    headers: {},
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(buffer) {
      if (buffer) json = JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer));
      this.writableEnded = true;
    },
    on() {},
  };
  try {
    await hub.handleSend(req, res);
    assert.equal(res.statusCode, 200, JSON.stringify(json));
    assert.notEqual(json.message.status, 'failed');
    assert.equal(json.message.content_attributes.console_delivery, 'submitted');
    assert.equal(json.message.content_attributes.console_delivery_note, 'accepted_unconfirmed');
    assert.equal(json.message.content_attributes.console_delivery_error, undefined);
  } finally {
    hub.stop();
  }
});

test('R8：只回 commandId 的发送响应，清空内存别名后 SSE 仍复用同一 Chatwoot id', async () => {
  const R8_COMMAND_ID = '77777777-7777-4777-8777-777777777777';
  const R8_MESSAGE_ID = '88888888-8888-4888-8888-888888888888';
  const allbot = createStubAllBot({
    sendResult: { ok: true, commandId: R8_COMMAND_ID, conversationId: CONV_UUID, status: 'accepted', replay: false },
  });

  const sent = await sendViaAllBot({
    body: { content: '只有命令回执', echo_id: 'echo-r8' },
    uuid: CONV_UUID,
    store,
    allbot,
    log: silentLog,
    now: NOW,
  });
  assert.equal(sent.identityUuid, `command:${R8_COMMAND_ID}`);
  assert.equal(sent.chatwootMessageId, toCid(`command:${R8_COMMAND_ID}`));

  // 模拟适配层重启：内存别名全部丢失，只保留 store 持久化映射。
  clearCommandMessageAliases();

  const fromSse = messageToChatwoot({
    messageId: R8_MESSAGE_ID,
    commandId: R8_COMMAND_ID,
    direction: 'outbound',
    text: '只有命令回执',
    segments: [{ type: 'text', text: '只有命令回执' }],
    occurredAt: '2026-12-14T08:20:06.000Z',
  }, {
    conversationUuid: CONV_UUID,
    inboxId: 0,
    chatwootConversationId: CONV_CID,
    store,
  });
  assert.equal(
    fromSse.id,
    sent.chatwootMessageId,
    '重启后带真实 messageId 的 SSE 必须回读 command: 前缀的持久化映射，不能生成第二个 id',
  );
});
