// 微信客服：补齐声明支持但缺契约覆盖的段类型（位置入站/出站、MP4 视频、AMR 语音、普通文件出站）。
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

function message(overrides = {}) {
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

// 出站：gettoken 成功，媒体上传按 type 返回 media_id，send_msg 成功。
function outboundFetch(calls) {
  return async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/upload')) {
      const type = new URL(url).searchParams.get('type');
      return jsonResponse({ errcode: 0, media_id: `media-${type}` });
    }
    if (url.includes('/cgi-bin/kf/send_msg')) {
      return jsonResponse({ errcode: 0, msgid: 'sent-1' });
    }
    return jsonResponse({ errcode: 0 });
  };
}

function setup({ fetchImpl, syncPages, calls = [] } = {}) {
  const allCalls = calls;
  let syncIndex = 0;
  const defaultFetch = async (url, options = {}) => {
    allCalls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/kf/customer/batchget')) {
      return jsonResponse({ errcode: 0, customer_list: [] });
    }
    if (url.includes('/cgi-bin/kf/sync_msg')) {
      const fallback = { errcode: 0, next_cursor: '', has_more: 0, msg_list: [] };
      const page = syncPages?.[Math.min(syncIndex, syncPages.length - 1)] ?? fallback;
      syncIndex += 1;
      return jsonResponse(page);
    }
    return jsonResponse({ errcode: 0 });
  };

  const provider = createWecomKfProviders(
    { accounts: [makeAccount()] },
    { fetchImpl: fetchImpl ?? defaultFetch },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages, calls: allCalls };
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

async function postEvent(port) {
  const timestamp = '1762900000';
  const nonce = 'nonce-1';
  const inner = buildInnerEventXml({
    corpId: CORP_ID,
    token: CALLBACK_TOKEN,
    openKfId: OPEN_KF_ID,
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

function dataMedia({ mime, filename, text }) {
  return {
    kind: 'data',
    data: Buffer.from(text).toString('base64'),
    mime,
    filename,
    size: Buffer.byteLength(text),
  };
}

function lastSend(calls) {
  const call = calls.filter((item) => item.url.includes('/cgi-bin/kf/send_msg')).at(-1);
  return { call, body: JSON.parse(call.options.body) };
}

test('wecom_kf：native 媒体可按需取回字节', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) {
      return jsonResponse({ errcode: 0, access_token: 'kf-access', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/media/get')) {
      return {
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/jpeg' : null) },
        async arrayBuffer() { return Uint8Array.from(Buffer.from('jpg-bytes')).buffer; },
      };
    }
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup({ fetchImpl });

  const fetched = await provider.media.fetch({
    accountId: 'kf-main',
    segment: { media: { kind: 'native', native: { id: 'media-1' } } },
  });
  assert.equal(fetched.mime, 'image/jpeg');
  assert.equal(Buffer.from(fetched.bytes).toString(), 'jpg-bytes');
});

test('wecom_kf segments：位置消息映射为 AMS location 段（经纬度数值与名称/地址）', async () => {
  const { hub, provider, messages } = setup({
    syncPages: [{
      errcode: 0,
      next_cursor: '',
      has_more: 0,
      msg_list: [message({
        msgid: 'loc-1',
        msgtype: 'location',
        location: {
          latitude: '23.10647',
          longitude: '113.32446',
          name: '企业微信',
          address: '广州市海珠区新港中路397号',
        },
      })],
    }],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments[0], {
    type: 'location',
    latitude: 23.10647,
    longitude: 113.32446,
    title: '企业微信',
    address: '广州市海珠区新港中路397号',
  });
  assert.equal(messages[0].messageStr, '[位置: 企业微信]');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf segments：链接消息完整映射 url/title/description/thumbnail', async () => {
  const { hub, provider, messages } = setup({
    syncPages: [{
      errcode: 0,
      next_cursor: '',
      has_more: 0,
      msg_list: [message({
        msgid: 'link-1',
        msgtype: 'link',
        link: {
          url: 'https://example.com/a',
          title: '文章',
          desc: '摘要',
          pic_url: 'https://example.com/a.png',
        },
      })],
    }],
  });
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 1);

  assert.deepEqual(messages[0].segments[0], {
    type: 'link',
    url: 'https://example.com/a',
    title: '文章',
    description: '摘要',
    thumbnail: { kind: 'url', url: 'https://example.com/a.png' },
  });
  assert.equal(messages[0].messageStr, '文章');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf segments：位置段按 location 出站，title 映射为 name', async () => {
  const calls = [];
  const { provider } = setup({ fetchImpl: outboundFetch(calls) });

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [{
      type: 'location',
      latitude: 23.10647,
      longitude: 113.32446,
      title: '企业微信',
      address: '广州市海珠区新港中路397号',
    }],
  });

  assert.equal(result.ok, true);
  const { body } = lastSend(calls);
  assert.equal(body.msgtype, 'location');
  assert.deepEqual(body.location, {
    latitude: 23.10647,
    longitude: 113.32446,
    name: '企业微信',
    address: '广州市海珠区新港中路397号',
  });
  assert.equal(body.open_kfid, OPEN_KF_ID);
});

test('wecom_kf segments：MP4 视频按 video 上传后发送 media_id', async () => {
  const calls = [];
  const { provider } = setup({ fetchImpl: outboundFetch(calls) });

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [{
      type: 'video',
      media: dataMedia({ mime: 'video/mp4', filename: 'v.mp4', text: 'MP4DATA' }),
    }],
  });

  assert.equal(result.ok, true);
  const upload = calls.find((item) => item.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=video'));
  const { body } = lastSend(calls);
  assert.equal(body.msgtype, 'video');
  assert.deepEqual(body.video, { media_id: 'media-video' });
});

test('wecom_kf segments：AMR 语音按 voice 上传后发送 media_id', async () => {
  const calls = [];
  const { provider } = setup({ fetchImpl: outboundFetch(calls) });

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [{
      type: 'audio',
      audioKind: 'voice',
      media: dataMedia({ mime: 'audio/amr', filename: 'v.amr', text: 'AMRDATA' }),
    }],
  });

  assert.equal(result.ok, true);
  const upload = calls.find((item) => item.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=voice'));
  const { body } = lastSend(calls);
  assert.equal(body.msgtype, 'voice');
  assert.deepEqual(body.voice, { media_id: 'media-voice' });
});

test('wecom_kf segments：普通文件按 file 上传后发送 media_id', async () => {
  const calls = [];
  const { provider } = setup({ fetchImpl: outboundFetch(calls) });

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [{
      type: 'file',
      media: dataMedia({ mime: 'application/pdf', filename: 'a.pdf', text: 'PDFDATA' }),
    }],
  });

  assert.equal(result.ok, true);
  const upload = calls.find((item) => item.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=file'));
  const { body } = lastSend(calls);
  assert.equal(body.msgtype, 'file');
  assert.deepEqual(body.file, { media_id: 'media-file' });
});
