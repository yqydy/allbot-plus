// 微信客服接入加固测试：token 刷新、文本切分、msgid 幂等、link 缩略图、游标持久化与并发拉取。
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
  fetchImpl: customFetch,
  store = null,
  retryDelayMs = 0,
} = {}) {
  const calls = [];
  let syncIndex = 0;

  const defaultFetch = async (urlOptions, options = {}) => {
    calls.push({ url: urlOptions, options });
    if (urlOptions.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (urlOptions.includes('/cgi-bin/kf/sync_msg')) {
      const fallback = { errcode: 0, next_cursor: '', has_more: 0, msg_list: [] };
      const page = syncPages?.[Math.min(syncIndex, syncPages.length - 1)] ?? fallback;
      syncIndex += 1;
      return jsonResponse(page);
    }
    if (urlOptions.includes('/cgi-bin/kf/send_msg')) {
      return jsonResponse({ errcode: 0, msgid: 'sent-1' });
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
    event: 'kf_msg_or_event',
  });
  const encrypt = encryptMessage({ encodingAesKey: AES_KEY, corpId: CORP_ID, message: inner });
  const msgSignature = signature(CALLBACK_TOKEN, timestamp, nonce, encrypt);
  const body = buildOuterXml({ corpId: CORP_ID, encrypt });

  return fetch(`http://127.0.0.1:${port}${PATH}?msg_signature=${msgSignature}&timestamp=${timestamp}&nonce=${nonce}`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml' },
    body,
  });
}

function sendBodies(calls) {
  return calls
    .filter((call) => call.url.includes('/cgi-bin/kf/send_msg'))
    .map((call) => JSON.parse(call.options.body));
}

test('wecom_kf：access_token 失效后强制刷新并重试一次', async () => {
  let tokenIndex = 0;
  let sendIndex = 0;
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      tokenIndex += 1;
      return jsonResponse({ errcode: 0, access_token: `token-${tokenIndex}`, expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      sendIndex += 1;
      return sendIndex === 1
        ? jsonResponse({ errcode: 42001, errmsg: 'access_token expired' })
        : jsonResponse({ errcode: 0, msgid: 'sent-retry' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'wecom_kf',
    'kf-main',
    { messageType: 'dm', id: 'customer-9' },
    { text: '重试' },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-retry');
  assert.equal(calls.filter((call) => call.url.includes('/cgi-bin/gettoken')).length, 2);
  const lastSend = calls.filter((call) => call.url.includes('/cgi-bin/kf/send_msg')).at(-1);
  assert.ok(lastSend.url.includes('access_token=token-2'));
});

test('wecom_kf：出站引用段编码为引用块文本', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'wecom_kf',
    'kf-main',
    { messageType: 'dm', id: 'customer-9' },
    {
      segments: [
        {
          type: 'custom',
          platform: 'wecom_kf',
          schema: 'wecom-kf.quote.v1',
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
        },
        { type: 'text', text: '收到' },
      ],
      text: '',
    },
  );

  assert.equal(result.ok, true);
  const send = calls.filter((call) => call.url.includes('/cgi-bin/kf/send_msg')).at(-1);
  assert.equal(JSON.parse(send.options.body).text.content, '「引用 张三」原文收到');
});

test('wecom_kf：并发发送只请求一次 access_token', async () => {
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      tokenCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ errcode: 0, access_token: 'shared-token', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      return jsonResponse({ errcode: 0, msgid: 'sent' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  await Promise.all([
    hub.send('wecom_kf', 'kf-main', { messageType: 'dm', id: 'customer-1' }, { text: 'a' }),
    hub.send('wecom_kf', 'kf-main', { messageType: 'dm', id: 'customer-2' }, { text: 'b' }),
  ]);

  assert.equal(tokenCalls, 1);
});

test('wecom_kf：超长文本按 2048 字节切分且不破坏多字节字符', async () => {
  const { provider, calls } = setup();
  const text = '😀中'.repeat(700);

  const result = await provider.outbound.send(
    'kf-main',
    { messageType: 'dm', id: 'customer-1' },
    { segments: [{ type: 'text', text }], idempotencyKey: 'idem-split' },
  );

  assert.equal(result.ok, true);
  const sent = sendBodies(calls);
  assert.ok(sent.length >= 3);
  for (const body of sent) {
    assert.ok(Buffer.byteLength(body.text.content, 'utf8') <= 2048);
    assert.equal(body.text.content.includes('�'), false);
  }
  assert.equal(sent.map((body) => body.text.content).join(''), text);
});

test('wecom_kf：出站带 msgid 幂等键，分片各自唯一', async () => {
  const { provider, calls } = setup();

  await provider.outbound.send(
    'kf-main',
    { messageType: 'dm', id: 'customer-1' },
    {
      segments: [
        { type: 'text', text: 'a'.repeat(3000) },
        { type: 'text', text: 'b'.repeat(1100) },
      ],
      idempotencyKey: 'idem-key-1',
    },
  );

  const bodies = sendBodies(calls);
  assert.ok(bodies.length >= 3);
  const msgids = bodies.map((body) => body.msgid);
  assert.equal(new Set(msgids).size, msgids.length);
  for (const msgid of msgids) {
    assert.match(msgid, /^[0-9a-zA-Z_-]{1,32}$/);
  }
});

test('wecom_kf：link 消息先上传缩略图再发 thumb_media_id', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('thumb.example.com/t.png')) {
      return {
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from('thumb'),
      };
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-thumb' });
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      return jsonResponse({ errcode: 0, msgid: 'sent-link' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const result = await provider.outbound.send(
    'kf-main',
    { messageType: 'dm', id: 'customer-1' },
    {
      segments: [{
        type: 'link',
        url: 'https://example.com/page',
        title: '标题',
        description: '描述',
        thumbnail: { kind: 'url', url: 'https://thumb.example.com/t.png', mime: 'image/png' },
      }],
    },
  );

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=image'));
  const body = JSON.parse(
    calls.find((call) => call.url.includes('/cgi-bin/kf/send_msg')).options.body,
  );
  assert.equal(body.msgtype, 'link');
  assert.equal(body.link.thumb_media_id, 'media-thumb');
  assert.equal(body.link.title, '标题');
  assert.equal(body.link.desc, '描述');
  assert.equal(body.link.pic_url, undefined);
});

test('wecom_kf：link 缺缩略图时明确失败且不发请求', async () => {
  const { provider, calls } = setup();

  const result = await provider.outbound.send(
    'kf-main',
    { messageType: 'dm', id: 'customer-1' },
    { segments: [{ type: 'link', url: 'https://example.com/page', title: '标题' }] },
  );

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.match(result.error, /缩略图/);
  assert.equal(calls.some((call) => call.url.includes('/cgi-bin/kf/send_msg')), false);
});

test('wecom_kf：游标持久化到 store，回调重启后从上次位置继续', async () => {
  const saved = [];
  const store = {
    getCursor: ({ connectionId } = {}) => saved.findLast((item) => item.connectionId === connectionId)?.cursor ?? null,
    saveCursor: (input) => {
      saved.push(input);
      return input;
    },
  };
  const { hub, provider, calls } = setup({
    store,
    syncPages: [
      { errcode: 0, next_cursor: 'cursor-1', has_more: 1, msg_list: [textMessage({ msgid: 'm1' })] },
      { errcode: 0, next_cursor: 'cursor-2', has_more: 0, msg_list: [textMessage({ msgid: 'm2' })] },
    ],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => saved.length >= 2);
  assert.equal(saved[0].connectionId, `wecom_kf|kf-main|${OPEN_KF_ID}`);
  assert.equal(saved.at(-1).cursor, 'cursor-2');

  const before = calls.filter((call) => call.url.includes('/kf/sync_msg')).length;
  await postEvent(port);
  await waitFor(() => calls.filter((call) => call.url.includes('/kf/sync_msg')).length > before);
  const nextSync = calls.filter((call) => call.url.includes('/kf/sync_msg'))[before];
  assert.equal(JSON.parse(nextSync.options.body).cursor, 'cursor-2');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：同一客服账号的并发回调串行拉取，避免游标回退', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let syncCount = 0;
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/sync_msg')) {
      syncCount += 1;
      if (syncCount === 1) await gate;
      return jsonResponse({ errcode: 0, next_cursor: 'serial-1', has_more: 0, msg_list: [] });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => syncCount === 1);
  await postEvent(port);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(syncCount, 1);

  release();
  await waitFor(() => syncCount === 2);
  const syncBodies = calls
    .filter((call) => call.url.includes('/cgi-bin/kf/sync_msg'))
    .map((call) => JSON.parse(call.options.body));
  assert.equal(syncBodies[1].cursor, 'serial-1');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：account.secret 兼容官方“微信客服 Secret”叫法', async () => {
  const { hub, calls } = setup({ account: { corpSecret: undefined, secret: 'kf-secret' } });

  const result = await hub.send(
    'wecom_kf',
    'kf-main',
    { messageType: 'dm', id: 'customer-9' },
    { text: 'hi' },
  );

  assert.equal(result.ok, true);
  const tokenCall = calls.find((call) => call.url.includes('/cgi-bin/gettoken'));
  assert.ok(tokenCall.url.includes('corpsecret=kf-secret'));
});

test('wecom_kf：回调不带 OpenKfId 时使用账号配置', async () => {
  const { hub, provider, calls } = setup();
  const { result, port } = await start(hub, provider);

  await postEvent(port, { openKfId: '' });
  await waitFor(() => calls.some((call) => call.url.includes('/kf/sync_msg')));

  const syncCall = calls.find((call) => call.url.includes('/kf/sync_msg'));
  assert.equal(JSON.parse(syncCall.options.body).open_kfid, OPEN_KF_ID);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：入站 link 保留缩略图，名片/小程序标记 unsupported', async () => {
  const { hub, provider, messages } = setup({
    syncPages: [{
      errcode: 0,
      next_cursor: '',
      has_more: 0,
      msg_list: [
        textMessage({
          msgid: 'link-1',
          msgtype: 'link',
          link: {
            title: '文章',
            desc: '摘要',
            url: 'https://example.com/a',
            pic_url: 'https://example.com/a.png',
          },
        }),
        textMessage({ msgid: 'mini-1', msgtype: 'miniprogram', miniprogram: { title: '小程序' } }),
        textMessage({ msgid: 'card-1', msgtype: 'business_card', business_card: { userid: 'u1' } }),
      ],
    }],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 3);

  assert.deepEqual(messages[0].segments[0].thumbnail, {
    kind: 'url',
    url: 'https://example.com/a.png',
  });
  assert.equal(messages[0].threadId, OPEN_KF_ID);
  assert.equal(messages[1].segments[0].type, 'unsupported');
  assert.equal(messages[1].segments[0].nativeType, 'miniprogram');
  assert.equal(messages[2].segments[0].type, 'unsupported');
  assert.equal(messages[2].segments[0].nativeType, 'business_card');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：GET 错误签名返回 401', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  const response = await fetch(
    `http://127.0.0.1:${port}${PATH}?msg_signature=bad&timestamp=1&nonce=2&echostr=x`,
  );

  assert.equal(response.status, 401);

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf：link 缺缩略图返回 MEDIA_UNRESOLVED', async () => {
  const { provider } = setup({});
  const result = await provider.outbound.send(
    'kf-main',
    { messageType: 'dm', id: 'customer-1' },
    { segments: [{ type: 'link', url: 'https://example.com/page', title: '标题' }] },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
});
