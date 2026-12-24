// 微信客服昵称解析与 AMS 媒体完整性测试。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createHub } from '../../core/index.js';
import { createWecomKfProviders } from '../index.js';
import {
  buildInnerEventXml,
  buildOuterXml,
  encryptMessage,
  signature,
} from './fake-wecom.mjs';

const MEDIA_DIR = mkdtempSync(join(tmpdir(), 'wecom-kf-media-'));
process.env.ALLBOT_MEDIA_DIR = MEDIA_DIR;
after(() => rmSync(MEDIA_DIR, { recursive: true, force: true }));

const CORP_ID = 'ww-test-corp';
const CORP_SECRET = 'corp-secret';
const CALLBACK_TOKEN = 'kf-callback-token';
const AES_KEY = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const OPEN_KF_ID = 'wk-test';
const PATH = '/wecom-kf';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => body,
  };
}

function binaryResponse(bytes, mime, filename) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        if (key === 'content-type') return mime;
        if (key === 'content-disposition') return `attachment; filename="${filename}"`;
        return null;
      },
    },
    arrayBuffer: async () => bytes,
  };
}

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

function setup(fetchImpl, account = {}) {
  const provider = createWecomKfProviders(
    { accounts: [makeAccount(account)] },
    { fetchImpl },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages };
}

async function waitFor(predicate, timeout = 3000) {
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
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = `nonce-${Date.now()}`;
  const inner = buildInnerEventXml({
    corpId: CORP_ID,
    token: 'callback-token',
    openKfId: OPEN_KF_ID,
    event: 'kf_msg_or_event',
  });
  const encrypt = encryptMessage({ encodingAesKey: AES_KEY, corpId: CORP_ID, message: inner });
  const msgSignature = signature(CALLBACK_TOKEN, timestamp, nonce, encrypt);
  return fetch(`http://127.0.0.1:${port}${PATH}?msg_signature=${msgSignature}&timestamp=${timestamp}&nonce=${nonce}`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml' },
    body: buildOuterXml({ corpId: CORP_ID, encrypt }),
  });
}

function writeUpload(bucket, { mime, filename, bytes }) {
  const uploadId = `upl_${randomUUID()}`;
  writeFileSync(join(MEDIA_DIR, `${uploadId}.bin`), bytes);
  writeFileSync(join(MEDIA_DIR, `${uploadId}.json`), JSON.stringify({
    uploadId,
    mime,
    filename,
    size: bytes.length,
    createdAt: new Date().toISOString(),
  }));
  bucket.push(uploadId);
  return uploadId;
}

test('wecom_kf media：昵称成功写入 sender.name，失败回退 id', async () => {
  for (const [nickname, expected] of [['小明', '小明'], [null, undefined]]) {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
      if (url.includes('/cgi-bin/kf/customer/batchget')) {
        return jsonResponse({
          errcode: 0,
          customer_list: nickname ? [{ external_userid: 'customer-1', nickname }] : [],
        });
      }
      if (url.includes('/cgi-bin/kf/sync_msg')) {
        return jsonResponse({ errcode: 0, next_cursor: '', has_more: 0, msg_list: [message()] });
      }
      return jsonResponse({ errcode: 0 });
    };
    const { hub, provider, messages } = setup(fetchImpl);
    const { result, port } = await start(hub, provider);

    await postEvent(port);
    await waitFor(() => messages.length === 1);

    assert.equal(messages[0].sender.name, expected);
    assert.equal(messages[0].sender.id, 'customer-1');

    hub.stopChannel('wecom_kf', 'kf-main');
    await result.promise;
  }
});

test('wecom_kf media：同一客户昵称只查一次', async () => {
  let batchCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    if (url.includes('/cgi-bin/kf/customer/batchget')) {
      batchCalls += 1;
      return jsonResponse({ errcode: 0, customer_list: [{ external_userid: 'customer-1', nickname: '小明' }] });
    }
    if (url.includes('/cgi-bin/kf/sync_msg')) {
      return jsonResponse({
        errcode: 0,
        next_cursor: '',
        has_more: 0,
        msg_list: [message({ msgid: 'm1' }), message({ msgid: 'm2' })],
      });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup(fetchImpl);
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 2);

  assert.equal(batchCalls, 1);
  assert.equal(messages[0].sender.name, '小明');
  assert.equal(messages[1].sender.name, '小明');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf media：图片/语音/视频/文件入站下载为 uploadId', async () => {
  const media = {
    'img-1': [Buffer.from('PNGDATA'), 'image/png', 'a.png'],
    'voice-1': [Buffer.from('AMRDATA'), 'audio/amr', 'v.amr'],
    'video-1': [Buffer.from('MP4DATA'), 'video/mp4', 'v.mp4'],
    'file-1': [Buffer.from('FILEDATA'), 'application/pdf', 'doc.pdf'],
  };
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    if (url.includes('/cgi-bin/kf/customer/batchget')) return jsonResponse({ errcode: 0, customer_list: [] });
    if (url.includes('/cgi-bin/media/get')) {
      const id = new URL(url).searchParams.get('media_id');
      const [bytes, mime, filename] = media[id];
      return binaryResponse(bytes, mime, filename);
    }
    if (url.includes('/cgi-bin/kf/sync_msg')) {
      return jsonResponse({
        errcode: 0,
        next_cursor: '',
        has_more: 0,
        msg_list: [
          message({ msgid: 'img', msgtype: 'image', media_id: 'img-1' }),
          message({ msgid: 'voice', msgtype: 'voice', media_id: 'voice-1' }),
          message({ msgid: 'video', msgtype: 'video', media_id: 'video-1' }),
          message({ msgid: 'file', msgtype: 'file', media_id: 'file-1' }),
        ],
      });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup(fetchImpl);
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 4);

  const expected = [
    ['image', 'image/png', 'a.png'],
    ['audio', 'audio/amr', 'v.amr'],
    ['video', 'video/mp4', 'v.mp4'],
    ['file', 'application/pdf', 'doc.pdf'],
  ];
  messages.forEach((item, index) => {
    const [type, mime, filename] = expected[index];
    const segment = item.segments[0];
    assert.equal(segment.type, type);
    assert.equal(segment.media.kind, 'uploadId');
    assert.equal(segment.media.mime, mime);
    assert.equal(segment.media.filename, filename);
    const saved = JSON.parse(readFileSync(join(MEDIA_DIR, `${segment.media.uploadId}.json`), 'utf8'));
    assert.equal(saved.mime, mime);
    assert.equal(saved.filename, filename);
    assert.ok(readFileSync(join(MEDIA_DIR, `${segment.media.uploadId}.bin`)).length > 0);
  });

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf media：入站媒体下载失败回退 native，不阻塞消息', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    if (url.includes('/cgi-bin/kf/customer/batchget')) return jsonResponse({ errcode: 0, customer_list: [] });
    if (url.includes('/cgi-bin/media/get')) return jsonResponse({ errcode: 40007, errmsg: 'invalid media_id' });
    if (url.includes('/cgi-bin/kf/sync_msg')) {
      return jsonResponse({
        errcode: 0,
        next_cursor: '',
        has_more: 0,
        msg_list: [message({ msgid: 'img', msgtype: 'image', media_id: 'bad-media' })],
      });
    }
    return jsonResponse({ errcode: 0 });
  };
  const { hub, provider, messages } = setup(fetchImpl);
  const { result, port } = await start(hub, provider);

  await postEvent(port);
  await waitFor(() => messages.length === 1);

  assert.equal(messages[0].segments[0].media.kind, 'native');
  assert.equal(messages[0].segments[0].media.native.id, 'bad-media');

  hub.stopChannel('wecom_kf', 'kf-main');
  await result.promise;
});

test('wecom_kf media：出站支持 uploadId 与 data 来源', async () => {
  const uploads = [];
  const uploadId = writeUpload(uploads, { mime: 'image/png', filename: 'local.png', bytes: Buffer.from('PNG') });
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    if (url.includes('/cgi-bin/media/upload')) return jsonResponse({ errcode: 0, media_id: `media-${calls.length}` });
    if (url.includes('/cgi-bin/kf/send_msg')) return jsonResponse({ errcode: 0, msgid: 'sent' });
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup(fetchImpl);

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [
      { type: 'image', media: { kind: 'uploadId', uploadId, mime: 'image/png', filename: 'local.png' } },
      { type: 'image', media: { kind: 'data', data: Buffer.from('PNG2').toString('base64'), mime: 'image/png', filename: 'data.png' } },
    ],
  });

  assert.equal(result.ok, true);
  const uploadCalls = calls.filter((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.equal(uploadCalls.length, 2);
  assert.ok(uploadCalls.every((call) => call.url.includes('type=image')));
  const sends = calls.filter((call) => call.url.includes('/cgi-bin/kf/send_msg'));
  assert.equal(sends.length, 2);
  for (const send of sends) {
    assert.equal(JSON.parse(send.options.body).msgtype, 'image');
  }
});

test('wecom_kf media：格式不支持时降级为文件发送', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    if (url.includes('/cgi-bin/media/upload')) return jsonResponse({ errcode: 0, media_id: 'media-file' });
    if (url.includes('/cgi-bin/kf/send_msg')) return jsonResponse({ errcode: 0, msgid: 'sent' });
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup(fetchImpl);

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [
      { type: 'image', media: { kind: 'data', data: Buffer.from('GIF').toString('base64'), mime: 'image/gif', filename: 'a.gif' } },
      { type: 'audio', media: { kind: 'data', data: Buffer.from('MP3').toString('base64'), mime: 'audio/mpeg', filename: 'a.mp3' } },
      { type: 'video', media: { kind: 'data', data: Buffer.from('MOV').toString('base64'), mime: 'video/quicktime', filename: 'a.mov' } },
    ],
  });

  assert.equal(result.ok, true);
  const uploadCalls = calls.filter((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.equal(uploadCalls.length, 3);
  assert.ok(uploadCalls.every((call) => call.url.includes('type=file')));
  const sends = calls.filter((call) => call.url.includes('/cgi-bin/kf/send_msg'));
  assert.equal(sends.length, 3);
  assert.ok(sends.every((send) => JSON.parse(send.options.body).msgtype === 'file'));
});

test('wecom_kf media：超过类型上限但不超过文件上限时降级为文件', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    if (url.includes('/cgi-bin/media/upload')) return jsonResponse({ errcode: 0, media_id: 'media-file' });
    if (url.includes('/cgi-bin/kf/send_msg')) return jsonResponse({ errcode: 0, msgid: 'sent' });
    return jsonResponse({ errcode: 0 });
  };
  const { provider } = setup(fetchImpl);
  const big = Buffer.alloc(11 * 1024 * 1024, 1);

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [{
      type: 'image',
      media: {
        kind: 'data',
        data: big.toString('base64'),
        mime: 'image/png',
        filename: 'big.png',
      },
    }],
  });

  assert.equal(result.ok, true);
  const upload = calls.find((call) => call.url.includes('/cgi-bin/media/upload'));
  assert.ok(upload.url.includes('type=file'));
  const send = calls.find((call) => call.url.includes('/cgi-bin/kf/send_msg'));
  assert.equal(JSON.parse(send.options.body).msgtype, 'file');
});

test('wecom_kf media：超过文件上限返回不可重试错误', async () => {
  const { provider } = setup(async (url) => {
    if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
    return jsonResponse({ errcode: 0, media_id: 'never' });
  });
  const tooBig = Buffer.alloc(20 * 1024 * 1024 + 1, 1);

  const result = await provider.outbound.send('kf-main', { id: 'customer-1' }, {
    segments: [{
      type: 'file',
      media: {
        kind: 'data',
        data: tooBig.toString('base64'),
        mime: 'application/octet-stream',
        filename: 'huge.bin',
      },
    }],
  });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, false);
  assert.equal(result.code, 'MEDIA_TOO_LARGE');
});

test('wecom_kf media：48 小时/5 条窗口错误不可重试', async () => {
  for (const [errcode, pattern] of [[95018, /48 小时/], [95001, /5 条/]]) {
    const { provider } = setup(async (url) => {
      if (url.includes('/cgi-bin/gettoken')) return jsonResponse({ errcode: 0, access_token: 'token', expires_in: 7200 });
      if (url.includes('/cgi-bin/kf/send_msg')) return jsonResponse({ errcode, errmsg: 'window closed' });
      return jsonResponse({ errcode: 0 });
    });

    const result = await provider.outbound.sendText(
      'kf-main',
      { id: 'customer-1' },
      { text: 'hi' },
    );

    assert.equal(result.ok, false);
    assert.equal(result.retryable, false);
    assert.equal(result.code, String(errcode));
    assert.match(result.error, pattern);
  }
});
