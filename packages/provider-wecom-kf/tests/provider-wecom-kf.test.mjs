import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWecomKfProviders } from '../index.js';
import {
  buildInnerEventXml,
  buildOuterXml,
  encryptMessage,
  signature,
} from './fake-wecom.mjs';

const CORP_ID = 'ww-test-corp';
const CORP_SECRET = 'corp-secret';
const CALLBACK_TOKEN = 'kf-callback-token';
const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const OPEN_KF_ID = 'wk-test';
const PATH = '/wecom-kf';

function makeAccount(overrides = {}) {
  return {
    id: 'kf-main',
    corpId: CORP_ID,
    corpSecret: CORP_SECRET,
    token: CALLBACK_TOKEN,
    encodingAesKey: AES_KEY,
    openKfId: OPEN_KF_ID,
    port: 0,
    path: PATH,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function textMessage(overrides = {}) {
  return {
    msgid: 'm1',
    origin: 3,
    external_userid: 'customer-1',
    open_kfid: OPEN_KF_ID,
    send_time: 1762900000,
    msgtype: 'text',
    text: { content: '你好' },
    ...overrides,
  };
}

function setup({
  account,
  syncPages,
  sendResponses,
  syncGate,
  fetchImpl: customFetch,
  store = null,
  retryDelayMs = 0,
} = {}) {
  const calls = [];
  let syncIndex = 0;
  let sendIndex = 0;

  const defaultFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/sync_msg')) {
      if (syncGate) await syncGate;
      const fallback = { errcode: 0, next_cursor: '', has_more: 0, msg_list: [] };
      const page = syncPages?.[Math.min(syncIndex, syncPages.length - 1)] ?? fallback;
      syncIndex += 1;
      return jsonResponse(page);
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      const fallback = { errcode: 0, msgid: 'sent-1' };
      const response = sendResponses?.[Math.min(sendIndex, sendResponses.length - 1)] ?? fallback;
      sendIndex += 1;
      return jsonResponse(response);
    }
    return jsonResponse({ errcode: 0 });
  };
  const fetchImpl = customFetch ?? defaultFetch;

  const provider = createWecomKfProviders(
    { accounts: [makeAccount(account)] },
    { fetchImpl, store, retryDelayMs },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages, calls };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function start(hub, provider) {
  const result = hub.startChannel('wecom_kf', 'kf-main');
  await waitFor(() => provider.inbound.address('kf-main')?.port);
  return { result, port: provider.inbound.address('kf-main').port };
}

async function postEvent(port, overrides = {}) {
  const timestamp = overrides.timestamp ?? '1762900000';
  const nonce = overrides.nonce ?? 'nonce-1';
  const inner = buildInnerEventXml({
    corpId: CORP_ID,
    token: overrides.token ?? CALLBACK_TOKEN,
    openKfId: overrides.openKfId ?? OPEN_KF_ID,
    event: overrides.event ?? 'kf_msg_or_event',
  });
  const encrypt = encryptMessage({ encodingAesKey: AES_KEY, corpId: CORP_ID, message: inner });
  const msgSignature = overrides.signature ?? signature(CALLBACK_TOKEN, timestamp, nonce, encrypt);
  const body = buildOuterXml({ corpId: CORP_ID, encrypt });

  return fetch(`http://127.0.0.1:${port}${PATH}?msg_signature=${msgSignature}&timestamp=${timestamp}&nonce=${nonce}`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml' },
    body,
  });
}

async function getVerify(port, echostr = 'verify-ok') {
  const timestamp = '1762900000';
  const nonce = 'nonce-1';
  const encrypted = encryptMessage({ encodingAesKey: AES_KEY, corpId: CORP_ID, message: echostr });
  const msgSignature = signature(CALLBACK_TOKEN, timestamp, nonce, encrypted);

  return fetch(`http://127.0.0.1:${port}${PATH}?msg_signature=${msgSignature}&timestamp=${timestamp}&nonce=${nonce}&echostr=${encodeURIComponent(encrypted)}`);
}

test('wecom_kf：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createWecomKfProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'wecom_kf');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('wecom_kf：配置账号后注册官方渠道并自描述', () => {
  const { provider } = setup();

  assert.equal(provider.id, 'wecom_kf');
  assert.equal(provider.way, 'official');
  assert.equal(provider.risk, 'none');
  assert.equal(provider.source, '企业微信开放平台');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
});

test('wecom_kf：回调触发 gettoken，并把回调 Token/OpenKfId 传给 sync_msg', async () => {
  const { hub, provider, calls } = setup({
    syncPages: [{ errcode: 0, next_cursor: '', has_more: 0, msg_list: [textMessage()] }],
  });
  const { result, port } = await start(hub, provider);

  const response = await postEvent(port, { token: 'cb-token', openKfId: 'wk-1' });
  assert.equal(response.status, 200);
  await waitFor(() => calls.some((call) => call.url.includes('/kf/sync_msg')));

  const tokenCall = calls.find((call) => call.url.includes('/gettoken'));
  assert.ok(tokenCall);
  assert.ok(tokenCall.url.includes(`corpid=${CORP_ID}`));
  assert.ok(tokenCall.url.includes(`corpsecret=${CORP_SECRET}`));

  const syncCall = calls.find((call) => call.url.includes('/kf/sync_msg'));
  assert.ok(syncCall.url.includes('access_token=kf-access'));
  const body = JSON.parse(syncCall.options.body);
  assert.equal(body.token, 'cb-token');
  assert.equal(body.open_kfid, 'wk-1');
  assert.equal(body.limit, 1000);
  assert.equal(body.voice_format, 0);

  await waitFor(() => hub.stats().inbound === 1);
  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：GET URL 验证返回解密后的 echostr', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  const response = await getVerify(port, 'verify-ok');

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'verify-ok');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：错误签名返回 401 且不调用 sync_msg', async () => {
  const { hub, provider, calls } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postEvent(port, { signature: 'bad-signature' });
  assert.equal(response.status, 401);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(calls.some((call) => call.url.includes('/kf/sync_msg')), false);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：先回 200，再异步 sync_msg', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { hub, provider, messages } = setup({
    syncPages: [{ errcode: 0, next_cursor: '', has_more: 0, msg_list: [textMessage()] }],
    syncGate: gate,
  });
  const { result, port } = await start(hub, provider);

  const response = await postEvent(port);
  assert.equal(response.status, 200);
  assert.equal(messages.length, 0);

  release();
  await waitFor(() => messages.length === 1);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：只转 origin=3 的客户消息', async () => {
  const { hub, provider, messages } = setup({
    syncPages: [{
      errcode: 0,
      next_cursor: '',
      has_more: 0,
      msg_list: [
        textMessage({ msgid: 'customer-msg', origin: 3 }),
        textMessage({ msgid: 'servicer-msg', origin: 5, text: { content: '客服回复' } }),
        textMessage({ msgid: 'system-msg', origin: 4, msgtype: 'event' }),
      ],
    }],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'customer-msg');
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, 'customer-1');
  assert.equal(messages[0].threadId, OPEN_KF_ID);
  assert.equal(messages[0].direction, 'inbound');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：图片消息转成 AMS 媒体段', async () => {
  const { hub, provider, messages } = setup({
    syncPages: [{
      errcode: 0,
      next_cursor: '',
      has_more: 0,
      msg_list: [textMessage({ msgid: 'img-1', msgtype: 'image', media_id: 'media-1' })],
    }],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'image');
  assert.equal(messages[0].segments[0].media.kind, 'native');
  assert.equal(messages[0].segments[0].media.native.id, 'media-1');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：has_more 时用 next_cursor 继续拉取', async () => {
  const { hub, provider, messages, calls } = setup({
    syncPages: [
      { errcode: 0, next_cursor: 'cursor-1', has_more: 1, msg_list: [textMessage({ msgid: 'm1' })] },
      { errcode: 0, next_cursor: 'cursor-2', has_more: 0, msg_list: [textMessage({ msgid: 'm2', text: { content: '第二页' } })] },
    ],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 2);

  const syncCalls = calls.filter((call) => call.url.includes('/kf/sync_msg'));
  assert.equal(syncCalls.length, 2);
  assert.equal(JSON.parse(syncCalls[1].options.body).cursor, 'cursor-1');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：缺 msgid 的消息交给 core 拒收', async () => {
  const { hub, provider, messages } = setup({
    syncPages: [{
      errcode: 0,
      next_cursor: '',
      has_more: 0,
      msg_list: [textMessage({ msgid: undefined })],
    }],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：出站 send_msg 带 open_kfid、touser 与文本', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'wecom_kf',
    'kf-main',
    { messageType: 'dm', id: 'customer-9' },
    { text: '回复内容' },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-1');

  const sendCall = calls.find((call) => call.url.includes('/kf/send_msg'));
  assert.ok(sendCall.url.includes('access_token=kf-access'));
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    touser: 'customer-9',
    open_kfid: OPEN_KF_ID,
    msgtype: 'text',
    text: { content: '回复内容' },
  });
});

test('wecom_kf：出站图片先上传临时素材再发 media_id', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/a.png')) {
      return {
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from('x'),
      };
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-kf' });
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      return jsonResponse({ errcode: 0, msgid: 'sent-media' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const sent = await hub.send('wecom_kf', 'kf-main', { messageType: 'dm', id: 'customer-1' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'url',
        url: 'https://example.com/a.png',
        mime: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
      },
    }],
    text: '[图片]',
  });

  assert.equal(sent.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=image'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/kf/send_msg'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'image');
  assert.deepEqual(body.image, { media_id: 'media-kf' });
  assert.equal(body.open_kfid, OPEN_KF_ID);
});

test('wecom_kf：45009 频率限制可重试', async () => {
  const { hub } = setup({
    sendResponses: [{ errcode: 45009, errmsg: 'api freq out of limit' }],
  });

  const result = await hub.send('wecom_kf', 'kf-main', { messageType: 'dm', id: 'customer-9' }, { text: 'hi' });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
});

test('wecom_kf：40003 参数错误不可重试', async () => {
  const { hub } = setup({
    sendResponses: [{ errcode: 40003, errmsg: 'invalid userid' }],
  });

  const result = await hub.send('wecom_kf', 'kf-main', { messageType: 'dm', id: 'customer-9' }, { text: 'hi' });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
});

test('wecom_kf：重复 msgid 被 core 去重', async () => {
  const { hub, provider } = setup({
    syncPages: [
      { errcode: 0, next_cursor: 'cursor-1', has_more: 1, msg_list: [textMessage({ msgid: 'dup' })] },
      { errcode: 0, next_cursor: 'cursor-2', has_more: 0, msg_list: [textMessage({ msgid: 'dup' })] },
    ],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => hub.stats().deduped === 1);

  assert.equal(hub.stats().inbound, 1);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：停止后端口释放', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;

  await assert.rejects(fetch(`http://127.0.0.1:${port}${PATH}`));
});

test('wecom_kf：sync_msg 的 user_recall_msg 转 message.deleted 事件', async () => {
  const { hub, provider } = setup({
    syncPages: [{ errcode: 0, next_cursor: '', has_more: 0, msg_list: [recallItem()] }],
  });
  const events = [];
  hub.onEvent((event) => events.push(event));
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => events.length === 1);

  assert.equal(events[0].eventType, 'message.deleted');
  assert.equal(events[0].messageRef.nativeId, 'm1');
  assert.equal(events[0].conversation.kind, 'dm');
  assert.equal(events[0].conversation.nativeId, 'customer-1');
  assert.equal(events[0].conversation.threadId, OPEN_KF_ID);
  assert.match(events[0].eventId, /user_recall_msg/);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

function recallItem(overrides = {}) {
  return {
    msgid: 'recall-event-1',
    origin: 4,
    external_userid: 'customer-1',
    open_kfid: OPEN_KF_ID,
    send_time: 1762900100,
    msgtype: 'event',
    event: { event_type: 'user_recall_msg', recall_msgid: 'm1' },
    ...overrides,
  };
}
