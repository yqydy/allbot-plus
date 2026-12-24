// 企业微信应用：补齐声明支持但缺契约覆盖的段类型（位置入站、mention 出站、卡片带链接出站）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWecomProviders } from '../index.js';
import {
  buildInnerMessageXml,
  buildOuterXml,
  encryptMessage,
  signature,
} from './fake-wecom.mjs';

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

// 入站用：gettoken 成功，昵称接口失败（不影响段解析），其余成功。
function inboundFetch() {
  return async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/user/get') || url.includes('/cgi-bin/externalcontact/get')) {
      return jsonResponse({ errcode: 60111, errmsg: 'user not found' });
    }
    return jsonResponse({ errcode: 0 });
  };
}

// 出站用：记录所有请求，message/send 返回成功与 msgid。
function outboundFetch(calls) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/message/send')) {
      return jsonResponse({ errcode: 0, errmsg: 'ok', msgid: 'sent-1' });
    }
    return jsonResponse({ errcode: 0 });
  };
}

function setup({ fetchImpl } = {}) {
  const calls = [];
  const provider = createWecomProviders(
    { accounts: [makeAccount()] },
    { fetchImpl: fetchImpl ?? outboundFetch(calls) },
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
    content: overrides.content ?? '',
    msgType: overrides.msgType ?? 'text',
    msgId: overrides.msgId === undefined ? 'm1' : overrides.msgId,
    agentId: AGENT_ID,
    extra: overrides.extra ?? '',
  });
  const encrypt = encryptMessage({ encodingAesKey: AES_KEY, corpId: CORP_ID, message: inner });
  const msgSignature = signature(CALLBACK_TOKEN, timestamp, nonce, encrypt);
  const body = buildOuterXml({ corpId: CORP_ID, agentId: AGENT_ID, encrypt });

  return fetch(`http://127.0.0.1:${port}${PATH}?msg_signature=${msgSignature}&timestamp=${timestamp}&nonce=${nonce}`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml' },
    body,
  });
}

test('wecom：native 媒体可按需取回字节', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'app-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/get')) {
      return {
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        async arrayBuffer() { return Uint8Array.from(Buffer.from('png-bytes')).buffer; },
      };
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const fetched = await provider.media.fetch({
    accountId: 'wecom-main',
    segment: { media: { kind: 'native', native: { id: 'media-1' } } },
  });
  assert.equal(fetched.mime, 'image/png');
  assert.equal(Buffer.from(fetched.bytes).toString(), 'png-bytes');
});

test('wecom segments：位置消息映射为 AMS location 段（含数字经纬度与标题）', async () => {
  const { hub, provider, messages } = setup({ fetchImpl: inboundFetch() });
  const { result, port } = await start(hub, provider);

  await postMessage(port, {
    msgType: 'location',
    extra: [
      '<Location_X>31.2304</Location_X>',
      '<Location_Y>121.4737</Location_Y>',
      '<Scale>15</Scale>',
      '<Label><![CDATA[上海市黄浦区]]></Label>',
    ].join(''),
  });
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments[0], {
    type: 'location',
    latitude: 31.2304,
    longitude: 121.4737,
    title: '上海市黄浦区',
  });
  assert.equal(messages[0].messageStr, '[位置: 上海市黄浦区]');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom segments：链接消息完整映射 url/title/description/thumbnail', async () => {
  const { hub, provider, messages } = setup({ fetchImpl: inboundFetch() });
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

  assert.deepEqual(messages[0].segments[0], {
    type: 'link',
    url: 'https://example.com/post',
    title: '标题',
    description: '摘要',
    thumbnail: { kind: 'url', url: 'https://example.com/cover.png' },
  });
  assert.equal(messages[0].messageStr, '标题');

  hub.stopChannel('wecom', 'wecom-main');
  await result.promise;
});

test('wecom segments：mention 段与文本合并为 @name 文本发送', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'wecom',
    'wecom-main',
    { messageType: 'dm', id: 'user-9' },
    {
      segments: [
        { type: 'mention', name: '张三' },
        { type: 'text', text: ' 请查收' },
      ],
    },
  );

  assert.equal(result.ok, true);
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'text');
  assert.equal(body.text.content, '@张三 请查收');
});

test('wecom segments：卡片带可跳转 action 时发送为 textcard', async () => {
  const { hub, calls } = setup();

  const result = await hub.send(
    'wecom',
    'wecom-main',
    { messageType: 'dm', id: 'user-9' },
    {
      segments: [{
        type: 'card',
        title: '审批通知',
        fallbackText: '请查看详情',
        actions: [{ id: 'open', label: '打开', url: 'https://example.com/card' }],
      }],
    },
  );

  assert.equal(result.ok, true);
  const send = calls.find((call) => call.url.includes('/cgi-bin/message/send'));
  const body = JSON.parse(send.options.body);
  assert.equal(body.msgtype, 'textcard');
  assert.deepEqual(body.textcard, {
    title: '审批通知',
    description: '请查看详情',
    url: 'https://example.com/card',
  });
});
