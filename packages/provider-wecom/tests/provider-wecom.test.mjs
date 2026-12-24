import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHub } from '../../core/index.js';
import { createWecomProviders } from '../index.js';
import {
  buildInnerMessageXml,
  buildOuterXml,
  encryptMessage,
  signature,
} from './fake-wecom.mjs';

const MEDIA_DIR = mkdtempSync(join(
  fileURLToPath(new URL('../../../temp/', import.meta.url)),
  'wecom-media-',
));
process.env.ALLBOT_MEDIA_DIR = MEDIA_DIR;
after(() => rmSync(MEDIA_DIR, { recursive: true, force: true }));

const CORP_ID = 'ww-app-corp';
const CORP_SECRET = 'app-secret';
const AGENT_ID = '1000002';
const CALLBACK_TOKEN = 'app-callback-token';
const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const PATH = '/wecom';

function makeAccount(overrides = {}) {
  return {
    id: 'wecom-main',
    corpId: CORP_ID,
    corpSecret: CORP_SECRET,
    agentId: AGENT_ID,
    token: CALLBACK_TOKEN,
    encodingAesKey: AES_KEY,
    port: 0,
    path: PATH,
    ...overrides,
  };
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function binaryResponse(bytes, { contentType = 'application/octet-stream', filename } = {}) {
  return {
    ok: true,
    status: 200,
    headers: {
      get(name) {
        if (name === 'content-type') return contentType;
        if (name === 'content-disposition') {
          return filename ? `attachment; filename="${filename}"` : null;
        }
        return null;
      },
    },
    arrayBuffer: async () => bytes,
  };
}

function setup({ account, sendResponses, fetchImpl: customFetch } = {}) {
  const calls = [];
  let sendIndex = 0;

  const defaultFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/message/send')) {
      const fallback = { errcode: 0, errmsg: 'ok', msgid: 'sent-1' };
      const response = sendResponses?.[Math.min(sendIndex, sendResponses.length - 1)] ?? fallback;
      sendIndex += 1;
      return jsonResponse(response);
    }
    return jsonResponse({ errcode: 0 });
  };
  const fetchImpl = customFetch ?? defaultFetch;

  const provider = createWecomProviders(
    { accounts: [makeAccount(account)] },
    { fetchImpl },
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
  const result = hub.startChannel('wecom', 'wecom-main');
  await waitFor(() => provider.inbound.address('wecom-main')?.port);
  return { result, port: provider.inbound.address('wecom-main').port };
}

async function postMessage(port, overrides = {}) {
  const timestamp = overrides.timestamp ?? '1762900000';
  const nonce = overrides.nonce ?? 'nonce-1';
  const inner = buildInnerMessageXml({
    corpId: CORP_ID,
    fromUser: overrides.fromUser ?? 'user-1',
    content: overrides.content ?? '你好',
    msgType: overrides.msgType ?? 'text',
    msgId: overrides.msgId === undefined ? 'm1' : overrides.msgId,
    agentId: overrides.innerAgentId ?? AGENT_ID,
    extra: overrides.extra ?? '',
  });
  const encrypt = encryptMessage({ encodingAesKey: AES_KEY, corpId: CORP_ID, message: inner });
  const msgSignature = overrides.signature ?? signature(CALLBACK_TOKEN, timestamp, nonce, encrypt);
  const body = buildOuterXml({
    corpId: CORP_ID,
    agentId: overrides.outerAgentId ?? AGENT_ID,
    encrypt,
  });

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

test('wecom：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createWecomProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'wecom');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('wecom：配置账号后注册官方渠道并自描述', () => {
  const { provider } = setup();

  assert.equal(provider.id, 'wecom');
  assert.equal(provider.way, 'official');
  assert.equal(provider.risk, 'none');
  assert.equal(provider.source, '企业微信开放平台');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm']);
});

test('wecom：GET URL 验证返回解密后的 echostr', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  const response = await getVerify(port, 'verify-ok');

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'verify-ok');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：加密文本回调转统一草稿', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postMessage(port);
  assert.equal(response.status, 200);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].messageId, 'm1');
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionKey, 'wecom:dm:user-1');
  assert.equal(messages[0].messageStr, '你好');
  assert.equal(messages[0].sender.id, 'user-1');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：回调出现未知 Quote 字段时不伪造 replyTo', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postMessage(port, { extra: '<Quote><Title><![CDATA[原文]]></Title></Quote>' });
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].replyTo ?? null, null);
  assert.equal(messages[0].messageStr, '你好');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：图片消息转成 AMS 媒体段', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'image',
    extra: '<PicUrl><![CDATA[https://example.com/a.png]]></PicUrl><MediaId><![CDATA[m-1]]></MediaId>',
  });
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'image');
  assert.equal(messages[0].segments[0].media.kind, 'url');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：视频消息保留缩略图 media_id', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'video',
    extra: '<MediaId><![CDATA[v-1]]></MediaId><ThumbMediaId><![CDATA[t-1]]></ThumbMediaId>',
  });
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'video');
  assert.equal(segment.media.native.id, 'v-1');
  assert.equal(segment.media.thumbnail.native.id, 't-1');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：链接消息保留封面图 URL', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'link',
    extra: [
      '<Title><![CDATA[标题]]></Title>',
      '<Description><![CDATA[摘要]]></Description>',
      '<Url><![CDATA[https://example.com/post]]></Url>',
      '<PicUrl><![CDATA[https://example.com/cover.png]]></PicUrl>',
    ].join(''),
  });
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'link');
  assert.equal(segment.url, 'https://example.com/post');
  assert.equal(segment.thumbnail.url, 'https://example.com/cover.png');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：位置消息缺少坐标时标记为 unsupported', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'location',
    extra: '<Label><![CDATA[某地]]></Label>',
  });
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'location');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：MsgType=event 的回调直接忽略', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postMessage(port, { msgType: 'event', msgId: null });
  assert.equal(response.status, 200);
  assert.equal(messages.length, 0);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：缺 MsgId 的消息交给 core 拒收', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  await postMessage(port, { msgId: null });
  await waitFor(() => hub.stats().rejected === 1);

  assert.equal(messages.length, 0);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：错误签名返回 401', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postMessage(port, { signature: 'bad-signature' });
  assert.equal(response.status, 401);
  assert.equal(messages.length, 0);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：缺少 token / encodingAesKey 时拒绝回调', async () => {
  const { hub, provider } = setup({ account: { token: '', encodingAesKey: '' } });
  const { result, port } = await start(hub, provider);

  const response = await getVerify(port);
  assert.equal(response.status, 500);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：外层 AgentID 与账号不一致时拒收', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postMessage(port, { outerAgentId: '9999999' });
  assert.equal(response.status, 403);
  assert.equal(messages.length, 0);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：内层 AgentID 与账号不一致时拒收', async () => {
  const { hub, provider, messages } = setup();
  const { result, port } = await start(hub, provider);

  const response = await postMessage(port, { innerAgentId: '9999999' });
  assert.equal(response.status, 403);
  assert.equal(messages.length, 0);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：出站 message/send 带 agentid、touser 与文本', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'wecom',
    'wecom-main',
    { messageType: 'dm', id: 'user-9' },
    { text: '应用回复' },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'sent-1');

  const sendCall = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  assert.ok(sendCall.url.includes('access_token=app-access'));
  assert.deepEqual(JSON.parse(sendCall.options.body), {
    touser: 'user-9',
    msgtype: 'text',
    agentid: Number(AGENT_ID),
    text: { content: '应用回复' },
  });
});

test('wecom：出站引用段编码为引用块文本', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'wecom',
    'wecom-main',
    { messageType: 'dm', id: 'user-9' },
    {
      segments: [
        {
          type: 'custom',
          platform: 'wecom',
          schema: 'wecom.quote.v1',
          description: '引用消息',
          payload: { senderName: '张三', text: '原文' },
          fallbackText: '「引用 张三」原文',
        },
        { type: 'text', text: '收到' },
      ],
      text: '',
    },
  );

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  assert.equal(JSON.parse(sendCall.options.body).text.content, '「引用 张三」原文收到');
});

test('wecom：出站图片先上传临时素材再发 media_id', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/a.png')) {
      return {
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from('png-data'),
      };
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-1' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-media' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const sent = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-1' }, {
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
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'image');
  assert.deepEqual(body.image, { media_id: 'media-1' });
});

test('wecom：45009 / 45033 可重试，40003 不可重试', async () => {
  const { hub } = setup({
    sendResponses: [
      { errcode: 45009, errmsg: 'api freq out of limit' },
      { errcode: 45033, errmsg: 'api request concurrent limit' },
      { errcode: 40003, errmsg: 'invalid userid' },
    ],
  });
  const peer = { messageType: 'dm', id: 'user-9' };

  const rateLimited = await hub.send('wecom', 'wecom-main', peer, { text: 'hi' });
  const concurrentLimited = await hub.send('wecom', 'wecom-main', peer, { text: 'hi' });
  const badUser = await hub.send('wecom', 'wecom-main', peer, { text: 'hi' });

  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.retryable, true);
  assert.equal(concurrentLimited.ok, false);
  assert.equal(concurrentLimited.retryable, true);
  assert.equal(badUser.ok, false);
  assert.equal(badUser.retryable, false);
});

test('wecom：超长文本按 2048 字节拆分后依次发送', async () => {
  const { hub, calls } = setup();
  const text = '中'.repeat(1500);

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, { text });

  assert.equal(result.ok, true);
  const sends = calls.filter((call) => call.url.includes('/cgi-bin/message/send'));
  assert.ok(sends.length >= 3);
  const contents = sends.map((call) => JSON.parse(call.options.body).text.content);
  assert.equal(contents.join(''), text);
  for (const content of contents) {
    assert.ok(Buffer.byteLength(content, 'utf8') <= 2048);
  }
});

test('wecom：超长文本段也按 2048 字节拆分', async () => {
  const { hub, calls } = setup();
  const text = 'a'.repeat(3000);

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{ type: 'text', text }],
    text,
  });

  assert.equal(result.ok, true);
  const sends = calls.filter((call) => call.url.includes('/cgi-bin/message/send'));
  assert.equal(sends.length, 2);
  assert.equal(
    sends.map((call) => JSON.parse(call.options.body).text.content).join(''),
    text,
  );
});

test('wecom：长文本中途失败标记结果未知，避免重复发送已成功部分', async () => {
  let sends = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/message/send')) {
      sends += 1;
      if (sends === 1) return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'part-1' });
      return jsonResponse({ errcode: 45009, errmsg: 'api freq out of limit' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    text: 'a'.repeat(3000),
  });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.equal(result.outcomeKnown, false);
  assert.equal(sends, 2);
});

test('wecom：access_token 失效时刷新并重试一次', async () => {
  let tokenCalls = 0;
  const sends = [];
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/cgi-bin/gettoken')) {
      tokenCalls += 1;
      return jsonResponse({
        errcode: 0,
        access_token: tokenCalls === 1 ? 'old-token' : 'new-token',
        expires_in: 7200,
      });
    }
    if (url.includes('/cgi-bin/message/send')) {
      sends.push({ url, body: JSON.parse(options.body) });
      if (url.includes('access_token=old-token')) {
        return jsonResponse({ errcode: 42001, errmsg: 'access_token expired' });
      }
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-refreshed' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, { text: 'hi' });

  assert.equal(result.ok, true);
  assert.equal(tokenCalls, 2);
  assert.equal(sends.length, 2);
  assert.ok(sends[1].url.includes('access_token=new-token'));
});

test('wecom：上传素材时 access_token 失效也会刷新重试', async () => {
  let tokenCalls = 0;
  let uploadCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      tokenCalls += 1;
      return jsonResponse({
        errcode: 0,
        access_token: tokenCalls === 1 ? 'old-token' : 'new-token',
        expires_in: 7200,
      });
    }
    if (url.includes('example.com/a.png')) {
      return {
        ok: true,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => Buffer.from('png-data'),
      };
    }
    if (url.includes('/cgi-bin/media/upload')) {
      uploadCalls += 1;
      if (url.includes('access_token=old-token')) {
        return jsonResponse({ errcode: 42001, errmsg: 'access_token expired' });
      }
      return jsonResponse({ errcode: 0, media_id: 'media-refreshed' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: 'https://example.com/a.png', mime: 'image/png' },
    }],
    text: '[图片]',
  });

  assert.equal(result.ok, true);
  assert.equal(tokenCalls, 2);
  assert.equal(uploadCalls, 2);
});

test('wecom：GIF 图片无法按 image 上传时降级为文件发送', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/a.gif')) {
      return {
        ok: true,
        headers: { get: () => 'image/gif' },
        arrayBuffer: async () => Buffer.from('gif-data'),
      };
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-gif' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-gif' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'image',
      media: { kind: 'url', url: 'https://example.com/a.gif', mime: 'image/gif' },
    }],
    text: '[图片]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=file'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'file');
  assert.deepEqual(body.file, { media_id: 'media-gif' });
});

test('wecom：AMR 音频按 URL 后缀识别为语音', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/a.amr')) {
      return {
        ok: true,
        headers: { get: () => 'application/octet-stream' },
        arrayBuffer: async () => Buffer.from('amr-data'),
      };
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-amr' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-amr' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'audio',
      media: {
        kind: 'url',
        url: 'https://example.com/a.amr',
        mime: 'application/octet-stream',
        size: 3,
      },
    }],
    text: '[语音]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=voice'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  assert.equal(JSON.parse(send.options.body).msgtype, 'voice');
});

test('wecom：卡片没有跳转链接时降级为文本', async () => {
  const { hub, calls } = setup();

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{ type: 'card', title: '通知', fallbackText: '正文内容' }],
    text: '正文内容',
  });

  assert.equal(result.ok, true);
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'text');
  assert.ok(body.text.content.includes('通知'));
  assert.ok(body.text.content.includes('正文内容'));
});

test('wecom：链接段带缩略图时写入 news.picurl', async () => {
  const { hub, calls } = setup();

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'link',
      url: 'https://example.com/post',
      title: '标题',
      thumbnail: {
        kind: 'url',
        url: 'https://example.com/cover.png',
        mime: 'image/png',
        size: 1024,
      },
    }],
    text: 'https://example.com/post',
  });

  assert.equal(result.ok, true);
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const article = JSON.parse(send.options.body).news.articles[0];
  assert.equal(article.picurl, 'https://example.com/cover.png');
});

test('wecom：图文消息标题按 128 字节上限截断', async () => {
  const { hub, calls } = setup();
  const title = '标'.repeat(100);

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{ type: 'link', url: 'https://example.com/post', title }],
    text: 'https://example.com/post',
  });

  assert.equal(result.ok, true);
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const article = JSON.parse(send.options.body).news.articles[0];
  assert.equal(article.title, '标'.repeat(42));
});

test('wecom：链接段发送为图文消息', async () => {
  const { hub, calls } = setup();

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'link',
      url: 'https://example.com/post',
      title: '标题',
      description: '摘要',
    }],
    text: 'https://example.com/post',
  });

  assert.equal(result.ok, true);
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'news');
  assert.deepEqual(body.news.articles, [{
    title: '标题',
    description: '摘要',
    url: 'https://example.com/post',
  }]);
});

test('wecom：停止后端口释放', async () => {
  const { hub, provider } = setup();
  const { result, port } = await start(hub, provider);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;

  await assert.rejects(fetch(`http://127.0.0.1:${port}${PATH}`));
});

test('wecom accounts：describe 只展示非敏感字段', () => {
  const { provider } = setup();
  const described = provider.accounts.describe('wecom-main');
  assert.equal(described.id, 'wecom-main');
  assert.match(described.detail, /ww-app-corp/);
  assert.match(described.detail, /1000002/);
  const text = JSON.stringify(described);
  assert.ok(!text.includes(CORP_SECRET));
  assert.ok(!text.includes(CALLBACK_TOKEN));
  assert.ok(!text.includes(AES_KEY));
});

test('wecom accounts：configPath 指向 wecom.accounts', () => {
  const { provider } = setup();
  assert.deepEqual(provider.accounts.configPath('wecom-main'), ['wecom', 'accounts']);
});

test('wecom accounts：gettoken 成功映射 online', async () => {
  const { provider } = setup();
  const status = await provider.accounts.status('wecom-main');
  assert.equal(status.state, 'online');
});

test('wecom accounts：gettoken 凭据错误映射 expired', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/gettoken')) return jsonResponse({ errcode: 40001, errmsg: 'invalid credential' });
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });
  const status = await provider.accounts.status('wecom-main');
  assert.equal(status.state, 'expired');
  assert.match(status.detail, /invalid credential/);
});

test('wecom accounts：网络错误映射 offline', async () => {
  const fetchImpl = async () => { throw new Error('connect ECONNREFUSED'); };
  const { provider } = setup({ fetchImpl });
  const status = await provider.accounts.status('wecom-main');
  assert.equal(status.state, 'offline');
  assert.match(status.detail, /ECONNREFUSED/);
});

test('wecom accounts：超时映射 unknown', async () => {
  const fetchImpl = async () => {
    throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  };
  const { provider } = setup({ fetchImpl });
  const status = await provider.accounts.status('wecom-main');
  assert.equal(status.state, 'unknown');
});

test('wecom accounts：logout 清理缓存的 access token', async () => {
  let tokenCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/gettoken')) {
      tokenCalls += 1;
      return jsonResponse({ errcode: 0, access_token: `token-${tokenCalls}`, expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider, hub } = setup({ fetchImpl });
  const peer = { messageType: 'dm', id: 'user-9' };

  await provider.accounts.status('wecom-main');
  assert.equal(tokenCalls, 1);
  await hub.send('wecom', 'wecom-main', peer, { text: 'cached' });
  assert.equal(tokenCalls, 1);

  await provider.accounts.logout('wecom-main');
  await hub.send('wecom', 'wecom-main', peer, { text: 'fresh' });
  assert.equal(tokenCalls, 2);
});

test('wecom accounts login：start 返回表单字段', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });

  assert.equal(flow.kind, 'form');
  assert.equal(flow.state, 'pending');
  assert.deepEqual(flow.fields.map((field) => field.name), [
    'corpId', 'corpSecret', 'agentId', 'token', 'encodingAesKey', 'port', 'path',
  ]);
  assert.equal(flow.fields.find((field) => field.name === 'corpSecret').type, 'password');
  assert.equal(flow.fields.find((field) => field.name === 'encodingAesKey').type, 'password');
  for (const name of ['corpId', 'corpSecret', 'agentId', 'token', 'encodingAesKey']) {
    assert.equal(flow.fields.find((field) => field.name === name).required, true);
  }
});

test('wecom accounts login：新账号校验成功后返回写回配置', async () => {
  const { provider, calls } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });
  const submitted = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-new',
    corpSecret: 'new-secret',
    agentId: '1000003',
    token: 'new-token',
    encodingAesKey: 'B'.repeat(43),
    port: '8793',
    path: 'wecom-new',
  });

  assert.equal(submitted.state, 'success');
  assert.deepEqual(submitted.result.config.path, ['wecom', 'accounts']);
  const account = submitted.result.config.account;
  assert.equal(account.id, 'wecom-2');
  assert.equal(account.corpId, 'ww-new');
  assert.equal(account.corpSecret, 'new-secret');
  assert.equal(account.agentId, '1000003');
  assert.equal(account.token, 'new-token');
  assert.equal(account.encodingAesKey, 'B'.repeat(43));
  assert.equal(account.port, 8793);
  assert.equal(account.path, '/wecom-new');
  const tokenCall = calls.find((call) => call.url.includes('/gettoken'));
  assert.ok(tokenCall.url.includes('corpid=ww-new'));
});

test('wecom accounts login：重新登录保留现有 port/path', async () => {
  const { provider } = setup({ account: { port: 8899, path: '/custom' } });
  const flow = await provider.accounts.login.start({ accountId: 'wecom-main' });
  const submitted = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-updated',
    corpSecret: 'updated-secret',
    agentId: '1000004',
    token: 'updated-token',
    encodingAesKey: 'C'.repeat(43),
  });

  assert.equal(submitted.state, 'success');
  const account = submitted.result.config.account;
  assert.equal(account.id, 'wecom-main');
  assert.equal(account.corpId, 'ww-updated');
  assert.equal(account.port, 8899);
  assert.equal(account.path, '/custom');
});

test('wecom accounts login：重新登录五项可留空', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: 'wecom-main' });

  for (const name of ['corpId', 'corpSecret', 'agentId', 'token', 'encodingAesKey']) {
    const field = flow.fields.find((item) => item.name === name);
    assert.equal(field.required, false);
    assert.equal(field.placeholder, '已保存，留空沿用');
    assert.match(field.help, /留空沿用已保存值/);
  }
  assert.equal(flow.fields.find((item) => item.name === 'port').required, false);
  assert.equal(flow.fields.find((item) => item.name === 'path').required, false);
});

test('wecom accounts login：重新登录空值沿用已保存字段', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: 'wecom-main' });
  const submitted = await provider.accounts.login.submit(flow.flowId, {
    corpId: '',
    corpSecret: '',
    agentId: '',
    token: '',
    encodingAesKey: '',
  });

  assert.equal(submitted.state, 'success');
  const account = submitted.result.config.account;
  assert.equal(account.id, 'wecom-main');
  assert.equal(account.corpId, CORP_ID);
  assert.equal(account.corpSecret, CORP_SECRET);
  assert.equal(account.agentId, AGENT_ID);
  assert.equal(account.token, CALLBACK_TOKEN);
  assert.equal(account.encodingAesKey, AES_KEY);
  assert.equal(account.port, 0);
  assert.equal(account.path, PATH);
});

test('wecom accounts login：重新登录只改 Secret 其余沿用', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: 'wecom-main' });
  const submitted = await provider.accounts.login.submit(flow.flowId, {
    corpSecret: 'rotated-secret',
  });

  assert.equal(submitted.state, 'success');
  const account = submitted.result.config.account;
  assert.equal(account.corpSecret, 'rotated-secret');
  assert.equal(account.corpId, CORP_ID);
  assert.equal(account.agentId, AGENT_ID);
  assert.equal(account.token, CALLBACK_TOKEN);
  assert.equal(account.encodingAesKey, AES_KEY);
});

test('wecom accounts login：gettoken 失败返回 failed 且不写回', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/gettoken')) return jsonResponse({ errcode: 40001, errmsg: 'invalid credential' });
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });
  const flow = await provider.accounts.login.start({ accountId: null });
  const submitted = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-bad',
    corpSecret: 'bad-secret',
    agentId: '1000005',
    token: 'bad-token',
    encodingAesKey: 'D'.repeat(43),
    port: '8794',
    path: '/bad',
  });

  assert.equal(submitted.state, 'failed');
  assert.match(submitted.message, /invalid credential/);
  assert.equal(submitted.result, undefined);
});

test('wecom accounts login：缺少字段或 Key 长度错误直接 failed', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });

  const missing = await provider.accounts.login.submit(flow.flowId, {
    corpId: '',
    corpSecret: 'x',
    agentId: '1',
    token: 't',
    encodingAesKey: 'A'.repeat(43),
  });
  assert.equal(missing.state, 'failed');
  assert.match(missing.message, /企业ID/);

  const badKey = await provider.accounts.login.submit(flow.flowId, {
    corpId: 'ww-x',
    corpSecret: 'x',
    agentId: '1',
    token: 't',
    encodingAesKey: 'short',
  });
  assert.equal(badKey.state, 'failed');
  assert.match(badKey.message, /43 位/);
});

test('wecom accounts login：cancel 后流程不可提交', async () => {
  const { provider } = setup();
  const flow = await provider.accounts.login.start({ accountId: null });
  await provider.accounts.login.cancel(flow.flowId);

  const polled = await provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'failed');
  const submitted = await provider.accounts.login.submit(flow.flowId, {});
  assert.equal(submitted.state, 'failed');
});

test('wecom：user/get 成功写入 sender.name', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 0, userid: 'user-1', name: '张三' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postMessage(port);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].sender.id, 'user-1');
  assert.equal(messages[0].sender.name, '张三');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：user/get 失败时回退 id，不阻塞入站', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postMessage(port);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].sender.id, 'user-1');
  assert.equal(messages[0].sender.name, undefined);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：入站图片下载后转 uploadId 媒体', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    if (url.includes('example.com/a.png')) {
      return binaryResponse(Buffer.from('png-data'), { contentType: 'image/png', filename: 'a.png' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'image',
    extra: '<PicUrl><![CDATA[https://example.com/a.png]]></PicUrl><MediaId><![CDATA[m-1]]></MediaId>',
  });
  await waitFor(() => messages.length === 1);

  const media = messages[0].segments[0].media;
  assert.equal(media.kind, 'uploadId');
  assert.ok(media.uploadId.startsWith('upl_'));
  assert.equal(media.mime, 'image/png');
  assert.equal(media.filename, 'a.png');
  assert.equal(media.size, 8);

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：入站语音下载后转 uploadId 媒体', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    if (url.includes('/cgi-bin/media/get') && url.includes('media_id=a-1')) {
      return binaryResponse(Buffer.from('amr-data'), { contentType: 'audio/amr', filename: 'voice.amr' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'voice',
    extra: '<MediaId><![CDATA[a-1]]></MediaId><Format><![CDATA[amr]]></Format>',
  });
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'audio');
  assert.equal(segment.audioKind, 'voice');
  assert.equal(segment.media.kind, 'uploadId');
  assert.equal(segment.media.mime, 'audio/amr');
  assert.equal(segment.media.filename, 'voice.amr');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：入站视频与缩略图都下载为 uploadId', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    if (url.includes('/cgi-bin/media/get') && url.includes('media_id=v-1')) {
      return binaryResponse(Buffer.from('video-data'), { contentType: 'video/mp4', filename: 'video.mp4' });
    }
    if (url.includes('/cgi-bin/media/get') && url.includes('media_id=t-1')) {
      return binaryResponse(Buffer.from('thumb-data'), { contentType: 'image/jpeg', filename: 'thumb.jpg' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'video',
    extra: '<MediaId><![CDATA[v-1]]></MediaId><ThumbMediaId><![CDATA[t-1]]></ThumbMediaId>',
  });
  await waitFor(() => messages.length === 1);

  const media = messages[0].segments[0].media;
  assert.equal(media.kind, 'uploadId');
  assert.equal(media.mime, 'video/mp4');
  assert.equal(media.thumbnail.kind, 'uploadId');
  assert.equal(media.thumbnail.mime, 'image/jpeg');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：入站文件下载后保留文件名', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    if (url.includes('/cgi-bin/media/get') && url.includes('media_id=f-1')) {
      return binaryResponse(Buffer.from('pdf-data'), { contentType: 'application/pdf', filename: '合同.pdf' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup({ fetchImpl });
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'file',
    extra: '<MediaId><![CDATA[f-1]]></MediaId><FileName><![CDATA[合同.pdf]]></FileName>',
  });
  await waitFor(() => messages.length === 1);

  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'file');
  assert.equal(segment.media.kind, 'uploadId');
  assert.equal(segment.media.mime, 'application/pdf');
  assert.equal(segment.media.filename, '合同.pdf');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom：出站 uploadId 图片先上传再发送', async () => {
  const uploadId = 'upl_12345678-1234-4234-8234-123456789012';
  const bytes = Buffer.from('png-data');
  writeFileSync(join(MEDIA_DIR, `${uploadId}.bin`), bytes);
  writeFileSync(join(MEDIA_DIR, `${uploadId}.json`), JSON.stringify({
    uploadId,
    filename: 'a.png',
    mime: 'image/png',
    size: bytes.length,
  }));

  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-upload-id' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-upload-id' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'uploadId',
        uploadId,
        mime: 'image/png',
        size: bytes.length,
        width: 1,
        height: 1,
        filename: 'a.png',
      },
    }],
    text: '[图片]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=image'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  assert.equal(JSON.parse(send.options.body).msgtype, 'image');
});

test('wecom：出站 data 图片先上传再发送', async () => {
  const bytes = Buffer.from('hello!');
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-data' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-data' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: bytes.toString('base64'),
        mime: 'image/png',
        size: bytes.length,
        width: 1,
        height: 1,
      },
    }],
    text: '[图片]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=image'));
});

test('wecom：出站视频上传后按 video 发送', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/v.mp4')) {
      return binaryResponse(Buffer.from('video-data'), { contentType: 'video/mp4', filename: 'v.mp4' });
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-video' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-video' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'video',
      media: {
        kind: 'url',
        url: 'https://example.com/v.mp4',
        mime: 'video/mp4',
        size: 10,
        width: 10,
        height: 10,
        durationMs: 1000,
      },
    }],
    text: '[视频]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=video'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'video');
  assert.equal(body.video.media_id, 'media-video');
});

test('wecom：出站文件上传后按 file 发送', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/a.pdf')) {
      return binaryResponse(Buffer.from('pdf-data'), { contentType: 'application/pdf', filename: 'a.pdf' });
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-file' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-file' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'file',
      media: {
        kind: 'url',
        url: 'https://example.com/a.pdf',
        mime: 'application/pdf',
        size: 8,
        filename: 'a.pdf',
      },
    }],
    text: '[文件]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=file'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  assert.equal(JSON.parse(send.options.body).msgtype, 'file');
});

test('wecom：超过图片 10MB 时降级为文件发送', async () => {
  const big = Buffer.alloc(11 * 1024 * 1024, 1);
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('example.com/big.png')) {
      return binaryResponse(big, { contentType: 'image/png', filename: 'big.png' });
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      return jsonResponse({ errcode: 0, media_id: 'media-big' });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-big' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'url',
        url: 'https://example.com/big.png',
        mime: 'image/png',
        size: big.length,
        width: 1,
        height: 1,
      },
    }],
    text: '[图片]',
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=file'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  assert.equal(JSON.parse(send.options.body).msgtype, 'file');
});

test('wecom：文件超过 20MB 时直接失败', async () => {
  const big = Buffer.alloc(21 * 1024 * 1024, 1);
  const fetchImpl = async (url) => {
    if (url.includes('example.com/too-big.pdf')) {
      return binaryResponse(big, { contentType: 'application/pdf', filename: 'too-big.pdf' });
    }
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('wecom', 'wecom-main', { messageType: 'dm', id: 'user-9' }, {
    segments: [{
      type: 'file',
      media: {
        kind: 'url',
        url: 'https://example.com/too-big.pdf',
        mime: 'application/pdf',
        size: big.length,
        filename: 'too-big.pdf',
      },
    }],
    text: '[文件]',
  });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.match(result.error, /20 MB/);
});

test('wecom resolvePeerName：内部成员走 user/get', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 0, userid: 'user-1', name: '张三' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const name = await provider.accounts.resolvePeerName('wecom-main', { kind: 'dm', nativeId: 'user-1' });

  assert.equal(name, '张三');
  assert.ok(!calls.some((url) => url.includes('/cgi-bin/externalcontact/get')));
});

test('wecom resolvePeerName：外部联系人走 externalcontact/get', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    if (url.includes('/cgi-bin/externalcontact/get')) {
      return jsonResponse({ errcode: 0, external_contact: { name: '外部客户' } });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const name = await provider.accounts.resolvePeerName('wecom-main', { kind: 'dm', nativeId: 'ext-1' });

  assert.equal(name, '外部客户');
});

test('wecom resolvePeerName：无权限返回 null', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      return jsonResponse({ errcode: 60011, errmsg: 'no privilege' });
    }
    if (url.includes('/cgi-bin/externalcontact/get')) {
      return jsonResponse({ errcode: 60011, errmsg: 'no privilege' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const name = await provider.accounts.resolvePeerName('wecom-main', { kind: 'dm', nativeId: 'unknown-1' });

  assert.equal(name, null);
});

test('wecom resolvePeerName：group 直接返回 null 且不发请求', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const name = await provider.accounts.resolvePeerName('wecom-main', { kind: 'group', nativeId: 'group-1' });

  assert.equal(name, null);
  assert.equal(calls.length, 0);
});

test('wecom resolvePeerName：重复查询命中缓存', async () => {
  let memberCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get')) {
      memberCalls += 1;
      return jsonResponse({ errcode: 0, userid: 'user-1', name: '张三' });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  await provider.accounts.resolvePeerName('wecom-main', { kind: 'dm', nativeId: 'user-1' });
  await provider.accounts.resolvePeerName('wecom-main', { kind: 'dm', nativeId: 'user-1' });

  assert.equal(memberCalls, 1);
});
