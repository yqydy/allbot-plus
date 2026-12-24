// 附件上传与媒体读取：鉴权、CSRF、落盘、读取与出站引用。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fakeProvider,
  loginRequest,
  makeClient,
  registerUser,
  startApp,
} from './helpers.mjs';

async function signIn(ctx) {
  await registerUser(ctx.client);
  const login = await loginRequest(ctx.client);
  assert.equal(login.status, 200, login.text);
}

function csrfHeaders(ctx) {
  return { 'x-csrf-token': ctx.client.csrf() };
}

test('uploads：未登录不能上传', async () => {
  const ctx = await startApp();
  try {
    const response = await ctx.client.request('POST', '/api/uploads', {
      body: { filename: 'a.txt', mime: 'text/plain', data: Buffer.from('hi').toString('base64') },
    });
    assert.equal(response.status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('uploads：上传后可通过 /api/media 读取', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const data = Buffer.from('hello upload').toString('base64');
    const uploaded = await ctx.client.request('POST', '/api/uploads', {
      headers: csrfHeaders(ctx),
      body: { filename: 'hello.txt', mime: 'text/plain', data },
    });
    assert.equal(uploaded.status, 201, uploaded.text);
    assert.equal(uploaded.json.upload.filename, 'hello.txt');
    assert.equal(uploaded.json.upload.mime, 'text/plain');
    assert.equal(uploaded.json.upload.size, 12);
    assert.match(uploaded.json.upload.url, /^\/api\/media\/upl_/);

    const fetched = await ctx.client.request('GET', uploaded.json.upload.url);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.text, 'hello upload');
    assert.match(fetched.headers.get('content-type'), /text\/plain/);

    const anonymous = makeClient(ctx.base);
    assert.equal((await anonymous.request('GET', uploaded.json.upload.url)).status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('uploads：非法 MIME 被拒绝', async () => {
  const ctx = await startApp();
  try {
    await signIn(ctx);
    const response = await ctx.client.request('POST', '/api/uploads', {
      headers: csrfHeaders(ctx),
      body: { filename: 'a.txt', mime: 'not-a-mime', data: Buffer.from('x').toString('base64') },
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.code, 'INVALID_MIME');
  } finally {
    await ctx.cleanup();
  }
});

test('uploads：uploadId 可随消息入队并保留在段里', async () => {
  const ctx = await startApp({ providers: [fakeProvider({ sendSegments: ['text', 'image'] })] });
  try {
    await signIn(ctx);
    const uploaded = await ctx.client.request('POST', '/api/uploads', {
      headers: csrfHeaders(ctx),
      body: { filename: 'a.png', mime: 'image/png', data: Buffer.from('png').toString('base64'), width: 10, height: 10 },
    });
    assert.equal(uploaded.status, 201, uploaded.text);
    const { uploadId, mime, size, width, height } = uploaded.json.upload;

    const sent = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        channel: 'http',
        accountId: 'local',
        kind: 'dm',
        peerId: 'peer-upload',
        segments: [
          { type: 'text', text: '看图' },
          { type: 'image', media: { kind: 'uploadId', uploadId, mime, size, width, height } },
        ],
      },
    });
    assert.equal(sent.status, 202, sent.text);

    const conversation = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: sent.json.conversationId,
    });
    const message = conversation.find((item) => item.direction === 'outbound');
    assert.equal(message.segments[1].media.kind, 'uploadId');
    assert.equal(message.segments[1].media.uploadId, uploadId);
  } finally {
    await ctx.cleanup();
  }
});
