// T4 发送前状态门禁 + 投递失败回执（桩 AllBot，不起服务）。
//
// 覆盖任务书四条必测：
//   1. 账号 offline / expired → 409 ACCOUNT_OFFLINE，且 AllBot 未收到 send 调用
//   2. 账号 online → 放行并正常发送
//   3. command.status failed → message.updated，status='failed' 且带 console_delivery_error
//   4. command.status submitted → status='sent'
//
// 另覆盖：unknown + statusSupported=true 放行但响应标记 console_delivery='unknown'、
// 状态强制 refresh（不读 TTL 旧快照）、上游不可达绝不当作 online、失败消息经
// message.created 缓存可保留原始内容、map.mjs 的 deliveryStatus → Chatwoot status 映射。

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const routesUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const mapUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'map.mjs')).href;
const eventsUrl = pathToFileURL(path.join(adapterSrc, 'routes', 'events.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;
const idsUrl = pathToFileURL(path.join(adapterSrc, 'ids.mjs')).href;
const clientUrl = pathToFileURL(path.join(adapterSrc, 'allbot', 'client.mjs')).href;

const { register: registerChatwoot } = await import(routesUrl);
const {
  clearCommandMessageAliases,
  messageToChatwoot,
  rememberCommandMessageId,
} = await import(mapUrl);
const { createEventHub } = await import(eventsUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);
const { toCid } = await import(idsUrl);
const { AllBotError } = await import(clientUrl);

// ---- 常量与桩件 ---------------------------------------------------------

const CONV_UUID = '11111111-1111-4111-8111-111111111111';
const CONV_CID = toCid(CONV_UUID);
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_CID = toCid(MESSAGE_ID);
const COMMAND_ID = '44444444-4444-4444-8444-444444444444';
const CHANNEL_ID = 'x-test';
const ACCOUNT_ID = 'local';
const GATE_MESSAGE = '账号已离线/已过期，请先重新登录';
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const HYDRATED_MESSAGE_TEXT = '会被平台拒绝的消息';

const silentLog = { info() {}, warn() {}, error() {} };

function summaryFixture() {
  return {
    id: CONV_UUID,
    providerId: CHANNEL_ID,
    accountId: ACCOUNT_ID,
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

/**
 * 可调状态的 AllBot 桩：
 * - get('/api/accounts?refresh=1') 返回账号状态快照（支持把 state 改成 offline/expired/unknown）；
 * - sendMessage 记录调用，默认回 accepted。
 */
function createStubAllBot({
  state = 'online',
  statusSupported = true,
  detail = null,
  statusError = null,
} = {}) {
  const calls = { sends: [], uploads: [], inbox: 0, getPaths: [] };
  const allbot = {
    calls,
    get: async (target) => {
      calls.getPaths.push(String(target));
      if (statusError) throw statusError;
      return {
        ok: true,
        channels: [{
          id: CHANNEL_ID,
          label: '测试渠道',
          statusSupported,
          accounts: [{
            id: ACCOUNT_ID,
            label: '本地账号',
            status: {
              state,
              ...(detail === null ? {} : { detail }),
              checkedAt: '2026-12-14T08:20:00.000Z',
            },
          }],
        }],
      };
    },
    inbox: async () => {
      calls.inbox += 1;
      return { ok: true, conversations: [summaryFixture()] };
    },
    accounts: async () => ({
      ok: true,
      channels: [{ id: CHANNEL_ID, label: '测试渠道', accounts: [{ id: ACCOUNT_ID }] }],
    }),
    channels: async () => ({ ok: true, channels: [] }),
    conversation: async () => ({ ok: true, messages: [] }),
    upload: async () => ({ ok: true, upload: { uploadId: 'upl_test' } }),
    sendMessage: async (payload) => {
      calls.sends.push(payload);
      return {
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

function hydratedMessageFixture() {
  return {
    messageId: MESSAGE_ID,
    commandId: COMMAND_ID,
    direction: 'outbound',
    sender: { senderId: 'self', name: '本地管理员' },
    segments: [{ type: 'text', text: HYDRATED_MESSAGE_TEXT }],
    text: HYDRATED_MESSAGE_TEXT,
    delivery: { status: 'sending', error: null },
    occurredAt: '2026-12-14T08:20:06.000Z',
    receivedAt: '2026-12-14T08:20:06.000Z',
  };
}

/**
 * 事件流桩：提供 inbox（摘要索引）、conversation（command.status 水合回读）与 subscribe。
 * command.status 只带状态不带正文，必须能回读到完整消息才会推 message.updated。
 */
function createEventStubAllBot({
  messages = [hydratedMessageFixture()],
  conversationError = null,
} = {}) {
  return {
    inbox: async () => ({ ok: true, conversations: [summaryFixture()] }),
    conversation: async () => {
      if (conversationError) throw conversationError;
      return { ok: true, messages };
    },
    subscribe: () => ({ connected: false, stop() {} }),
  };
}

// ---- 路由集成：真实 router + 桩 AllBot -----------------------------------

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

async function getJson(baseUrl, suffix) {
  const response = await fetch(`${baseUrl}${suffix}`, { headers: { accept: 'application/json' } });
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

const MESSAGES_PATH = `/api/v1/accounts/1/conversations/${CONV_CID}/messages`;

/** 走真实 HTTP 路由发一条消息。 */
async function sendMessage(allbot, body = { content: '你好' }) {
  const harness = await startRouteHarness({ store, allbot });
  try {
    return await postJson(harness.baseUrl, MESSAGES_PATH, body);
  } finally {
    await harness.stop();
  }
}

// ---- 事件流读取 ----------------------------------------------------------

function readHubEvents(hub, after = 0) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const req = {
      headers: { accept: 'application/json' },
      query: { wait: '0', after: String(after) },
      on() {},
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        this.writableEnded = true;
        try {
          resolve({
            status: this.status,
            headers: this.headers,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        } catch (error) {
          reject(error);
        }
      },
    };
    Promise.resolve(hub.handleEvents(req, res)).catch(reject);
  });
}

function commandStatusEnvelope({ eventId, status, error, messageId = MESSAGE_ID, commandId = COMMAND_ID }) {
  return {
    event: 'command.status',
    eventId,
    data: {
      protocolVersion: '1.0',
      eventType: 'command.status',
      eventId: `evt-${eventId}`,
      conversationId: CONV_UUID,
      messageId,
      source: { channelId: CHANNEL_ID, connectionId: 'conn-1' },
      data: {
        commandId,
        messageId,
        nativeId: 'native-1',
        status,
        ...(error === undefined ? {} : { error: { code: error } }),
      },
    },
  };
}

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 't4-message-gate-'));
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

// ---- 发送前状态门禁 ------------------------------------------------------

test('offline 账号：409 ACCOUNT_OFFLINE，且 AllBot 未收到 send 调用', async () => {
  const allbot = createStubAllBot({ state: 'offline', detail: '账号已登出' });
  const result = await sendMessage(allbot, { content: '离线时不能发' });
  assert.equal(result.status, 409, result.text);
  assert.deepEqual(result.json, {
    ok: false,
    code: 'ACCOUNT_OFFLINE',
    message: GATE_MESSAGE,
    channelId: CHANNEL_ID,
    accountId: ACCOUNT_ID,
    state: 'offline',
    detail: '账号已登出',
  });
  assert.equal(allbot.calls.sends.length, 0, '被门禁拦截时绝不能调用 AllBot 发送');
  assert.ok(
    allbot.calls.getPaths.includes('/api/accounts?refresh=1'),
    '门禁必须 refresh=true，不能读 15s 内的旧快照',
  );
});

test('expired 账号：同样 409 ACCOUNT_OFFLINE，且 AllBot 未收到 send 调用', async () => {
  const allbot = createStubAllBot({ state: 'expired' });
  const result = await sendMessage(allbot, { content: '过期时不能发' });
  assert.equal(result.status, 409, result.text);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.code, 'ACCOUNT_OFFLINE');
  assert.equal(result.json.message, GATE_MESSAGE);
  assert.equal(result.json.channelId, CHANNEL_ID);
  assert.equal(result.json.accountId, ACCOUNT_ID);
  assert.equal(result.json.state, 'expired');
  assert.ok('detail' in result.json, '409 响应必须带 detail 字段');
  assert.equal(allbot.calls.sends.length, 0);
});

test('online 账号：放行并正常发送', async () => {
  const allbot = createStubAllBot({ state: 'online', detail: '账号已登录' });
  const result = await sendMessage(allbot, { content: '在线时发送' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.status, 'sent');
  assert.equal(result.json.content, '在线时发送');
  assert.equal(result.json.content_attributes.console_delivery, 'submitted');
  assert.equal(allbot.calls.sends.length, 1);
  assert.equal(allbot.calls.sends[0].conversationId, CONV_UUID);
  assert.equal(allbot.calls.sends[0].text, '在线时发送');
  assert.ok(allbot.calls.sends[0].idempotencyKey, '发送请求仍需带确定性幂等键');
});

test('unknown + statusSupported=true：放行但响应标记 console_delivery=unknown', async () => {
  const allbot = createStubAllBot({
    state: 'unknown',
    statusSupported: true,
    detail: '状态探测超时',
  });
  const result = await sendMessage(allbot, { content: '未确认状态也放行' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.status, 'sent');
  assert.equal(result.json.content_attributes.console_delivery, 'unknown');
  assert.equal(allbot.calls.sends.length, 1);
});

test('渠道不支持状态检测：放行且不伪造 unknown 标记', async () => {
  const allbot = createStubAllBot({
    state: 'unknown',
    statusSupported: false,
    detail: '该渠道暂未提供在线状态检测',
  });
  const result = await sendMessage(allbot, { content: '不支持检测也放行' });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.content_attributes.console_delivery, 'submitted');
  assert.equal(allbot.calls.sends.length, 1);
});

test('状态从 offline 恢复 online 后：下一次发送立即放行（refresh=true 不吃旧快照）', async () => {
  const allbot = createStubAllBot({ state: 'offline' });
  const blocked = await sendMessage(allbot, { content: '第一次被拦截' });
  assert.equal(blocked.status, 409, blocked.text);
  assert.equal(allbot.calls.sends.length, 0);

  // 桩状态恢复：第二次请求必须重新读取（refresh=true），不能复用第一次的 offline 快照。
  const originalGet = allbot.get;
  allbot.get = async (target) => {
    const body = await originalGet(target);
    body.channels[0].accounts[0].status = { state: 'online', detail: '账号已登录' };
    return body;
  };
  const allowed = await sendMessage(allbot, { content: '恢复后放行' });
  assert.equal(allowed.status, 200, allowed.text);
  assert.equal(allbot.calls.sends.length, 1);
  assert.equal(allbot.calls.getPaths.filter((item) => item === '/api/accounts?refresh=1').length, 2);
});

test('getOne 抛 ALLBOT_UNREACHABLE：返回 503，不当作 online 发送', async () => {
  const allbot = createStubAllBot({
    statusError: new AllBotError('ALLBOT_UNREACHABLE', 'AllBot 不可达', 503, { transport: true }),
  });
  const result = await sendMessage(allbot, { content: '上游不可达' });
  assert.equal(result.status, 503, result.text);
  assert.equal(result.json.ok, false);
  assert.equal(result.json.code, 'ALLBOT_UNREACHABLE');
  assert.equal(allbot.calls.sends.length, 0, '状态不可达时绝不能发送');
});

test('私密备注是本地行为：账号 offline 也不被发送门禁拦截，且不调用 AllBot 发送', async () => {
  const allbot = createStubAllBot({ state: 'offline' });
  const result = await sendMessage(allbot, { content: '内部备注', private: true });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.private, true, 'Chatwoot 私密备注回显必须带 private:true');
  assert.equal(result.json.content, '内部备注');
  assert.equal(allbot.calls.sends.length, 0);
});

test('私密备注带附件（JSON）→ 422 ATTACHMENT_NOT_SUPPORTED_FOR_PRIVATE_NOTE 且不发送', async () => {
  const allbot = createStubAllBot({ state: 'offline' });
  const result = await sendMessage(allbot, {
    content: '内部备注',
    private: true,
    echo_id: 'echo-private-attachment',
    attachments: [{ filename: 'note.png', content_type: 'image/png', data: TINY_PNG_BASE64 }],
  });
  assert.equal(result.status, 422, result.text);
  assert.equal(result.json.code, 'ATTACHMENT_NOT_SUPPORTED_FOR_PRIVATE_NOTE');
  assert.match(result.json.error ?? result.json.message ?? '', /私密备注暂不支持附件/);
  assert.equal(allbot.calls.sends.length, 0);
  assert.equal(allbot.calls.uploads.length, 0);
});

test('私密备注带附件（multipart）→ 422，附件不得被静默吞掉', async () => {
  const allbot = createStubAllBot({ state: 'offline' });
  const harness = await startRouteHarness({ store, allbot });
  try {
    const boundary = '----t4privateboundary';
    const payload = multipartBody({
      boundary,
      fields: { content: '内部备注', private: 'true', echo_id: 'echo-private-mp' },
      files: [{
        name: 'attachments[]',
        filename: 'note.png',
        mime: 'image/png',
        data: Buffer.from(TINY_PNG_BASE64, 'base64'),
      }],
    });
    const response = await fetch(`${harness.baseUrl}${MESSAGES_PATH}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: payload,
    });
    const text = await response.text();
    assert.equal(response.status, 422, text);
    const json = JSON.parse(text);
    assert.equal(json.code, 'ATTACHMENT_NOT_SUPPORTED_FOR_PRIVATE_NOTE');
    assert.match(json.error ?? json.message ?? '', /私密备注暂不支持附件/);
    assert.equal(allbot.calls.sends.length, 0);
    assert.equal(allbot.calls.uploads.length, 0);
  } finally {
    await harness.stop();
  }
});

test('私密备注（无附件）回显 private:true、echo_id，且不发往渠道', async () => {
  const allbot = createStubAllBot({ state: 'offline' });
  const result = await sendMessage(allbot, {
    content: '内部备注',
    private: true,
    echo_id: 'echo-private-note',
  });
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.private, true);
  assert.equal(result.json.content, '内部备注');
  assert.equal(result.json.echo_id, 'echo-private-note');
  assert.equal(allbot.calls.sends.length, 0);
});

test('map：messageToChatwoot 支持 private 选项与消息字段', () => {
  const base = {
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '备注',
    segments: [{ type: 'text', text: '备注' }],
  };
  assert.equal(messageToChatwoot({ ...base }, { private: true }).private, true);
  assert.equal(messageToChatwoot({ ...base, private: true }).private, true);
  assert.equal(messageToChatwoot({ ...base, isPrivate: true }).private, true);
  assert.equal(messageToChatwoot({ ...base }).private, false);
});

// ---- map.mjs 投递状态映射 ------------------------------------------------

test('map：deliveryStatus failed → status failed + console_delivery_error', () => {
  const failed = messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '发送失败的消息',
    segments: [{ type: 'text', text: '发送失败的消息' }],
    delivery: { status: 'failed', error: 'PROVIDER_SEND_FAILED' },
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.content_attributes.console_delivery, 'failed');
  assert.equal(failed.content_attributes.console_delivery_error, 'PROVIDER_SEND_FAILED');

  const noReason = messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '没有原因',
    deliveryStatus: 'failed',
  });
  assert.equal(noReason.status, 'failed');
  assert.equal(noReason.content_attributes.console_delivery_error, '发送失败');
});

test('map：submitted/unknown(无error→submitted)/retry_wait/sending 投递语义与兼容层', () => {
  const make = (deliveryStatus) => messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '状态映射',
    deliveryStatus,
  });

  assert.equal(make('submitted').status, 'sent');
  assert.equal(make('submitted').content_attributes.console_delivery, 'submitted');

  const unknown = make('unknown');
  assert.equal(unknown.status, 'sent');
  assert.notEqual(unknown.status, 'failed', 'unknown 绝不能显示成发送失败');
  assert.equal(
    unknown.content_attributes.console_delivery,
    'submitted',
    'unknown 且无 error = 已接收但无回执，应显示平台已接受',
  );
  assert.equal(unknown.content_attributes.console_delivery_note, 'accepted_unconfirmed');
  assert.equal(unknown.content_attributes.console_delivery_error, undefined);

  const retry = make('retry_wait');
  assert.equal(retry.status, 'sent');
  assert.equal(retry.content_attributes.console_delivery, 'retry_wait');

  const sending = make('sending');
  assert.equal(sending.status, 'sent');
  assert.equal(sending.content_attributes.console_delivery, 'sending');
});

test('map：unknown + error=fetch failed 保留 unknown 与错误原因，status 不是 failed', () => {
  const unknown = messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '结果未知',
    segments: [{ type: 'text', text: '结果未知' }],
    delivery: { status: 'unknown', error: 'fetch failed' },
  });
  assert.equal(unknown.status, 'sent');
  assert.notEqual(unknown.status, 'failed');
  assert.equal(unknown.content_attributes.console_delivery, 'unknown');
  assert.equal(unknown.content_attributes.console_delivery_error, 'fetch failed');
});

test('map：unknown 且 error 为空 → submitted + accepted_unconfirmed，不写 error', () => {
  for (const delivery of [
    { status: 'unknown', error: null },
    { status: 'unknown' },
    { status: 'unknown', error: '' },
  ]) {
    const accepted = messageToChatwoot({
      messageId: MESSAGE_ID,
      direction: 'outbound',
      text: '图片已送达但没有回执',
      delivery,
    });
    assert.equal(accepted.status, 'sent');
    assert.equal(accepted.content_attributes.console_delivery, 'submitted');
    assert.equal(accepted.content_attributes.console_delivery_note, 'accepted_unconfirmed');
    assert.equal(accepted.content_attributes.console_delivery_error, undefined);
  }
});

test('map：queued/sending/retry_wait/submitted/expired/accepted 各自映射正确', () => {
  const make = (delivery) => messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '状态映射',
    ...(typeof delivery === 'string' ? { deliveryStatus: delivery } : { delivery }),
  });

  const queued = make({ status: 'queued' });
  assert.equal(queued.status, 'sent');
  assert.equal(queued.content_attributes.console_delivery, 'queued');

  const sending = make('sending');
  assert.equal(sending.status, 'sent');
  assert.equal(sending.content_attributes.console_delivery, 'sending');

  const retry = make({ status: 'retry_wait', error: { code: 'PROVIDER_TIMEOUT' } });
  assert.equal(retry.status, 'sent');
  assert.equal(retry.content_attributes.console_delivery, 'retry_wait');
  assert.equal(retry.content_attributes.console_delivery_error, 'PROVIDER_TIMEOUT');

  const submitted = make({ status: 'submitted', error: 'SHOULD_NOT_SHOW' });
  assert.equal(submitted.status, 'sent');
  assert.equal(submitted.content_attributes.console_delivery, 'submitted');
  assert.equal(submitted.content_attributes.console_delivery_error, undefined);

  const accepted = make('accepted');
  assert.equal(accepted.status, 'sent');
  assert.equal(accepted.content_attributes.console_delivery, 'submitted');

  const expired = make({ status: 'expired' });
  assert.equal(expired.status, 'failed');
  assert.equal(expired.content_attributes.console_delivery, 'expired');
  assert.equal(expired.content_attributes.console_delivery_error, '发送失败');

  const expiredWithError = make({ status: 'expired', error: 'COMMAND_EXPIRED' });
  assert.equal(expiredWithError.content_attributes.console_delivery, 'expired');
  assert.equal(expiredWithError.content_attributes.console_delivery_error, 'COMMAND_EXPIRED');
});

test('map：message.delivery 为字符串、error 来自 deliveryError/console_delivery_error 也兼容', () => {
  const stringDelivery = messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '字符串投递状态',
    delivery: 'unknown',
    deliveryError: 'fetch failed',
  });
  assert.equal(stringDelivery.status, 'sent');
  assert.equal(stringDelivery.content_attributes.console_delivery, 'unknown');
  assert.equal(stringDelivery.content_attributes.console_delivery_error, 'fetch failed');

  const attrError = messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '属性里的错误',
    deliveryStatus: 'queued',
    console_delivery_error: 'socket hang up',
  });
  assert.equal(attrError.content_attributes.console_delivery, 'queued');
  assert.equal(attrError.content_attributes.console_delivery_error, 'socket hang up');

  const unknownValue = messageToChatwoot({
    messageId: MESSAGE_ID,
    direction: 'outbound',
    text: '不认识的枚举',
    deliveryStatus: 'weird_state',
  });
  assert.equal(unknownValue.content_attributes.console_delivery, undefined);
  assert.equal(unknownValue.status, 'sent');
});

// ---- command.status → message.updated ------------------------------------

test('command.status failed → message.updated failed + console_delivery_error', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'failed',
      error: 'PROVIDER_SEND_FAILED',
    }));
    const { status, json } = await readHubEvents(hub, 0);
    assert.equal(status, 200);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event, 'command.status failed 必须映射成 message.updated');
    assert.equal(event.data.conversation_id, CONV_CID);
    assert.equal(event.data.message.id, MESSAGE_CID);
    assert.equal(event.data.message.status, 'failed');
    assert.equal(event.data.message.content_attributes.console_delivery, 'failed');
    assert.equal(event.data.message.content_attributes.console_delivery_error, 'PROVIDER_SEND_FAILED');
    assert.equal(event.data.message.content, HYDRATED_MESSAGE_TEXT, '水合回读必须保留完整正文');
    assert.equal(event.data.message.message_type, 1);
    assert.ok(event.data.message.sender?.id, '水合回读必须保留 sender');
  } finally {
    hub.stop();
  }
});

test('command.status 无缓存且回读失败：跳过推送，不发冲掉正文的最小 message.updated', async () => {
  const warnings = [];
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot({ conversationError: new Error('conversation read failed') }),
    log: { info() {}, warn: (line) => warnings.push(String(line)), error() {} },
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'failed',
      error: 'PROVIDER_SEND_FAILED',
    }));
    const { status, json } = await readHubEvents(hub, 0);
    assert.equal(status, 200);
    const updated = json.events.find((item) => item.type === 'message.updated');
    assert.equal(updated, undefined, '水合失败时绝不发半成品 message.updated');
    assert.equal(json.events.length, 0, '水合失败时没有任何可安全推送的事件');
    assert.ok(
      warnings.some((line) => line.includes('command.status') && line.includes('跳过推送')),
      `必须 log.warn 记录跳过原因，实际日志：${warnings.join(' | ')}`,
    );
  } finally {
    hub.stop();
  }
});

test('command.status failed 但缺 error.code → console_delivery_error 回退 "发送失败"', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({ eventId: 1, status: 'failed' }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'failed');
    assert.equal(event.data.message.content_attributes.console_delivery_error, '发送失败');
  } finally {
    hub.stop();
  }
});

test('command.status submitted → message.updated status sent', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({ eventId: 1, status: 'submitted' }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.id, MESSAGE_CID);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'submitted');
  } finally {
    hub.stop();
  }
});

test('command.status unknown（带 error.code）→ status sent、console_delivery=unknown 且写入错误原因（不误判 failed）', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'unknown',
      error: 'LEASE_EXPIRED',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(event.data.message.content_attributes.console_delivery_error, 'LEASE_EXPIRED');
  } finally {
    hub.stop();
  }
});

test('command.status 复用 commandId 别名：发送响应与失败回执是同一个 Chatwoot id', async () => {
  // 模拟「发送响应只看到 commandId」的别名场景：id 由 commandId 决定，与真实 messageId 无关。
  const aliasCid = toCid(`command:${COMMAND_ID}`);
  rememberCommandMessageId(COMMAND_ID, aliasCid, MESSAGE_ID);

  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'failed',
      error: 'PROVIDER_SEND_FAILED',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.id, aliasCid, '必须使用发送响应登记的别名 id，否则 UI 认不出同一条消息');
    // 适配层保持标准 Chatwoot 嵌套形状（{conversation_id, message}），由 UI 侧解包。
    assert.equal(event.data.id, undefined);
    assert.equal(event.data.status, undefined);
  } finally {
    hub.stop();
  }
});

test('message.created 之后再收到 command.status failed：保留原消息内容并按同 id 替换', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    const envelope = {
      event: 'message.created',
      eventId: 1,
      data: {
        protocolVersion: '1.0',
        eventType: 'message.created',
        eventId: 'evt-created',
        conversationId: CONV_UUID,
        messageId: MESSAGE_ID,
        data: {
          messageId: MESSAGE_ID,
          commandId: COMMAND_ID,
          direction: 'outbound',
          sender: { senderId: 'self', name: '本地管理员' },
          segments: [{ type: 'text', text: '会被平台拒绝的消息' }],
          text: '会被平台拒绝的消息',
          delivery: { status: 'sending', error: null },
          occurredAt: '2026-12-14T08:20:06.000Z',
          receivedAt: '2026-12-14T08:20:06.000Z',
        },
      },
    };
    await hub.inject(envelope);
    const created = await readHubEvents(hub, 0);
    const createdEvent = created.json.events.find((item) => item.type === 'message.created');
    assert.ok(createdEvent, '前置 message.created 必须产出');
    const createdId = createdEvent.data.message.id;

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      status: 'failed',
      error: 'PROVIDER_SEND_FAILED',
    }));
    const updated = await readHubEvents(hub, 1);
    const updatedEvent = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(updatedEvent, 'command.status failed 必须产出 message.updated');
    assert.equal(updatedEvent.data.message.id, createdId, '失败回执必须复用 message.created 的 id');
    assert.equal(updatedEvent.data.message.content, '会被平台拒绝的消息', '失败回执不能丢掉原消息内容');
    assert.equal(updatedEvent.data.message.message_type, 1);
    assert.equal(updatedEvent.data.message.status, 'failed');
    assert.equal(updatedEvent.data.message.content_attributes.console_delivery, 'failed');
    assert.equal(updatedEvent.data.message.content_attributes.console_delivery_error, 'PROVIDER_SEND_FAILED');
  } finally {
    hub.stop();
  }
});

// ---- R12：SSE 不能用泛化公开码覆盖详细投递原因 -----------------------------

function messageCreatedEnvelope({ eventId, delivery }) {
  return {
    event: 'message.created',
    eventId,
    data: {
      protocolVersion: '1.0',
      eventType: 'message.created',
      eventId: `evt-created-${eventId}`,
      conversationId: CONV_UUID,
      messageId: MESSAGE_ID,
      data: {
        messageId: MESSAGE_ID,
        commandId: COMMAND_ID,
        direction: 'outbound',
        sender: { senderId: 'self', name: '本地管理员' },
        segments: [{ type: 'text', text: '会被平台拒绝的消息' }],
        text: '会被平台拒绝的消息',
        delivery,
        occurredAt: '2026-12-14T08:20:06.000Z',
        receivedAt: '2026-12-14T08:20:06.000Z',
      },
    },
  };
}

test('R12：command.status unknown + OUTCOME_UNKNOWN 保留缓存里已有的详细 fetch failed', async () => {
  const allbot = createEventStubAllBot({
    messages: [{
      ...hydratedMessageFixture(),
      delivery: { status: 'unknown', error: 'SHOULD_NOT_BE_USED' },
    }],
  });
  let conversationCalls = 0;
  const originalConversation = allbot.conversation;
  allbot.conversation = async (...args) => {
    conversationCalls += 1;
    return originalConversation(...args);
  };
  const hub = createEventHub({ store, allbot, log: silentLog });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      delivery: { status: 'unknown', error: 'fetch failed' },
    }));
    const created = await readHubEvents(hub, 0);
    assert.ok(created.json.events.find((item) => item.type === 'message.created'));

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const updated = await readHubEvents(hub, 1);
    const event = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(
      event.data.message.content_attributes.console_delivery_error,
      'fetch failed',
      '缓存里已有的详细原因必须保留，不能被泛化码 OUTCOME_UNKNOWN 覆盖',
    );
    assert.equal(conversationCalls, 0, '缓存已有详细原因时无需回读会话');
  } finally {
    hub.stop();
  }
});

test('R12：command.status unknown + OUTCOME_UNKNOWN 缓存为空时回读取 delivery.error=fetch failed', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot({
      messages: [{
        ...hydratedMessageFixture(),
        delivery: { status: 'unknown', error: 'fetch failed' },
      }],
    }),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(event.data.message.content_attributes.console_delivery_error, 'fetch failed');
  } finally {
    hub.stop();
  }
});

test('R12：command.status unknown + OUTCOME_UNKNOWN 拿不到详细原因时回退泛化码，不缺失', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(
      event.data.message.content_attributes.console_delivery_error,
      'OUTCOME_UNKNOWN',
      '连会话回读都没有详细原因时才允许展示泛化码',
    );
  } finally {
    hub.stop();
  }
});

test('R12：command.status 命中缓存但缺详细 error 时强制回读会话补齐', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot({
      messages: [{
        ...hydratedMessageFixture(),
        delivery: { status: 'unknown', error: 'fetch failed' },
      }],
    }),
    log: silentLog,
  });
  try {
    await hub.inject(messageCreatedEnvelope({ eventId: 1, delivery: { status: 'sending', error: null } }));
    const created = await readHubEvents(hub, 0);
    assert.ok(created.json.events.find((item) => item.type === 'message.created'));

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const updated = await readHubEvents(hub, 1);
    const event = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(
      event.data.message.content_attributes.console_delivery_error,
      'fetch failed',
      '缓存消息没有详细原因时，回读会话得到的 delivery.error 必须补上',
    );
  } finally {
    hub.stop();
  }
});

test('R12：command.status retry_wait + SEND_RETRY 保持 retry_wait 并保留详细 error', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot(),
    log: silentLog,
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      delivery: { status: 'retry_wait', error: 'socket hang up' },
    }));
    const created = await readHubEvents(hub, 0);
    assert.ok(created.json.events.find((item) => item.type === 'message.created'));

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      status: 'retry_wait',
      error: 'SEND_RETRY',
    }));
    const updated = await readHubEvents(hub, 1);
    const event = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'retry_wait');
    assert.equal(event.data.message.content_attributes.console_delivery_error, 'socket hang up');
  } finally {
    hub.stop();
  }
});

// ---- unknown 且无 error = 平台已接受但无回执（2026-12-14 二次修正）--------

test('未知投递：command.status unknown + OUTCOME_UNKNOWN，水合 delivery 为 unknown/无 error → submitted', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot({
      messages: [{
        ...hydratedMessageFixture(),
        delivery: { status: 'unknown', error: null },
      }],
    }),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(
      event.data.message.content_attributes.console_delivery,
      'submitted',
      'outbox 已接收但无回执（unknown 且无 error）必须显示平台已接受',
    );
    assert.equal(event.data.message.content_attributes.console_delivery_note, 'accepted_unconfirmed');
    assert.equal(event.data.message.content_attributes.console_delivery_error, undefined);
  } finally {
    hub.stop();
  }
});

test('未知投递：command.status unknown + OUTCOME_UNKNOWN，水合 delivery 带 fetch failed → 仍 unknown + 原因', async () => {
  const hub = createEventHub({
    store,
    allbot: createEventStubAllBot({
      messages: [{
        ...hydratedMessageFixture(),
        delivery: { status: 'unknown', error: 'fetch failed' },
      }],
    }),
    log: silentLog,
  });
  try {
    await hub.inject(commandStatusEnvelope({
      eventId: 1,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(event.data.message.content_attributes.console_delivery_error, 'fetch failed');
    assert.equal(event.data.message.content_attributes.console_delivery_note, undefined);
  } finally {
    hub.stop();
  }
});

test('未知投递：缓存没有 delivery 信息且回读失败 → 保守保留 unknown + OUTCOME_UNKNOWN', async () => {
  const allbot = createEventStubAllBot();
  allbot.conversation = async () => {
    throw new Error('conversation read failed');
  };
  const hub = createEventHub({ store, allbot, log: silentLog });
  try {
    await hub.inject(messageCreatedEnvelope({ eventId: 1, delivery: { status: 'sending', error: null } }));
    const created = await readHubEvents(hub, 0);
    assert.ok(created.json.events.find((item) => item.type === 'message.created'));

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const updated = await readHubEvents(hub, 1);
    const event = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'unknown');
    assert.equal(event.data.message.content_attributes.console_delivery_error, 'OUTCOME_UNKNOWN');
    assert.equal(event.data.message.content_attributes.console_delivery_note, undefined);
  } finally {
    hub.stop();
  }
});

// ---- 会话 show：最后一条消息必须带投递状态 --------------------------------

function showSummaryFixture({ text = '最后一条测试消息', messageId = MESSAGE_ID } = {}) {
  const summary = summaryFixture();
  return {
    ...summary,
    lastMessage: {
      // AllBot 会话摘要的 lastMessage 天然没有 delivery：show 必须自己回读补齐。
      messageId,
      direction: 'outbound',
      text,
      segments: [{ type: 'text', text }],
      occurredAt: '2026-12-14T08:20:06.000Z',
    },
  };
}

function upstreamShowMessage({ text = '最后一条测试消息', delivery, commandId = COMMAND_ID } = {}) {
  return {
    messageId: MESSAGE_ID,
    ...(commandId ? { commandId } : {}),
    direction: 'outbound',
    sender: { senderId: 'self', name: '本地管理员' },
    text,
    segments: [{ type: 'text', text }],
    occurredAt: '2026-12-14T08:20:06.000Z',
    ...(delivery === undefined ? {} : { delivery }),
  };
}

async function showConversation(allbot) {
  const harness = await startRouteHarness({ store, allbot });
  try {
    return await getJson(harness.baseUrl, `/api/v1/accounts/1/conversations/${CONV_CID}`);
  } finally {
    await harness.stop();
  }
}

test('会话 show：摘要 lastMessage 为 unknown 时回读并补齐 console_delivery_error', async () => {
  const text = '结果未知的最后一条';
  const allbot = createStubAllBot();
  allbot.inbox = async () => ({ ok: true, conversations: [showSummaryFixture({ text })] });
  allbot.conversation = async () => ({
    ok: true,
    messages: [upstreamShowMessage({ text, delivery: { status: 'unknown', error: 'fetch failed' } })],
  });

  const result = await showConversation(allbot);
  assert.equal(result.status, 200, result.text);
  assert.ok(Array.isArray(result.json.messages) && result.json.messages.length === 1);
  const message = result.json.messages[0];
  assert.equal(message.content, text);
  assert.equal(message.content_attributes.console_delivery, 'unknown');
  assert.equal(message.content_attributes.console_delivery_error, 'fetch failed');
  assert.equal(message.status, 'sent', 'unknown 的兼容层仍是 sent，不能误报失败');
});

test('会话 show：摘要 lastMessage 为 submitted 时回读并补齐 console_delivery', async () => {
  const text = '平台已接受的最后一条';
  const allbot = createStubAllBot();
  allbot.inbox = async () => ({ ok: true, conversations: [showSummaryFixture({ text })] });
  allbot.conversation = async () => ({
    ok: true,
    messages: [upstreamShowMessage({ text, delivery: { status: 'submitted', error: null } })],
  });

  const result = await showConversation(allbot);
  assert.equal(result.status, 200, result.text);
  const message = result.json.messages[0];
  assert.equal(message.content, text);
  assert.equal(message.content_attributes.console_delivery, 'submitted');
  assert.equal(message.content_attributes.console_delivery_error, undefined);
  assert.equal(message.status, 'sent');
});

test('会话 show：回读失败时退回原有 preview，不抛错也不影响 show', async () => {
  const text = '回读失败时的预览';
  const allbot = createStubAllBot();
  allbot.inbox = async () => ({ ok: true, conversations: [showSummaryFixture({ text })] });
  allbot.conversation = async () => {
    throw new Error('conversation read failed');
  };

  const result = await showConversation(allbot);
  assert.equal(result.status, 200, result.text);
  assert.ok(Array.isArray(result.json.messages) && result.json.messages.length === 1);
  const message = result.json.messages[0];
  assert.equal(message.content, text, '回读失败仍必须返回摘要 preview');
  assert.equal(message.content_attributes.console_delivery, undefined);
  assert.equal(message.status, 'sent');
});
