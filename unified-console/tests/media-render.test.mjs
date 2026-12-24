// 媒体还原（R1）测试：附件 data_url、媒体代理、引用与富段映射。
//
// 单元：map.mjs 纯函数（四种 media kind、quote custom、replyTo/quoted、console_segments）。
// 真机：真实 AllBot（优先复用 8787）上传 base64 PNG → 8790 x-local 入站 →
//       进程内 adapter 的 Chatwoot 消息拿 attachments[0].data_url → GET 200 image/*；
//       再发 custom quote 消息 → content_attributes.console_quote 正确。
//
// 媒体代理必须在**进程内 adapter**里验证：正在跑的 6180 是旧进程，不会加载新路由；
// 本测试不重启、不停止任何外部服务。

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  ensureAllBot,
  freshDir,
  jsonFetch,
  log,
  logLines,
  postInbound,
  recordEvidence,
  TEST_ROOT,
  waitFor,
  WORKTREE_ROOT,
} from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const mapUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'map.mjs')).href;
const clientUrl = pathToFileURL(path.join(adapterSrc, 'allbot', 'client.mjs')).href;
const mediaUrl = pathToFileURL(path.join(adapterSrc, 'allbot', 'media.mjs')).href;
const configUrl = pathToFileURL(path.join(adapterSrc, 'config.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;
const chatwootUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const eventsUrl = pathToFileURL(path.join(adapterSrc, 'routes', 'events.mjs')).href;
const mediaRouteUrl = pathToFileURL(path.join(adapterSrc, 'routes', 'media.mjs')).href;

const {
  attachmentsFromSegments,
  messageToChatwoot,
} = await import(mapUrl);
const {
  isLoopbackAddress,
  mediaResponseHeaders,
  validateMessageMediaRef,
  validateUploadId,
  upstreamMessageMediaPath,
  upstreamUploadPath,
} = await import(mediaUrl);
const { createAllBotClient } = await import(clientUrl);
const { loadConfig } = await import(configUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);
const { register: registerChatwoot } = await import(chatwootUrl);
const { register: registerEvents } = await import(eventsUrl);
const { register: registerMedia } = await import(mediaRouteUrl);

const UPLOAD_ID = 'upl_11111111-2222-3333-4444-555555555555';
const MESSAGE_UUID = 'msg_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

// 1x1 透明 PNG（68 字节，base64 92 字符）。
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const QUOTE_SEGMENT = {
  type: 'custom',
  platform: 'wechat-ipad',
  schema: 'wechat-ipad.quote.v1',
  description: '微信引用消息：被引用者与被引用原文',
  payload: { quoteUser: '示例用户', quoteText: "示例引用原文" },
  fallbackText: "[引用 示例用户] 示例引用原文",
};

// ---- 单元：附件 ---------------------------------------------------------

test('media headers：白名单 MIME 内联，其余强制 octet-stream + attachment', () => {
  const headersOf = (contentType) => mediaResponseHeaders(
    new Headers({ 'content-type': contentType, 'content-length': '12' }),
    { filename: 'evil.html' },
  );

  // 白名单：原样 content-type，内联，不强制下载。
  for (const [raw, expected] of [
    ['image/png', 'image/png'],
    ['image/jpeg', 'image/jpeg'],
    ['video/mp4', 'video/mp4'],
    ['audio/mp4', 'audio/mp4'],
    ['application/pdf', 'application/pdf'],
    ['text/plain; charset=utf-8', 'text/plain; charset=utf-8'],
    ['application/octet-stream', 'application/octet-stream'],
  ]) {
    const headers = headersOf(raw);
    assert.equal(headers['content-type'], expected, `${raw} 应原样内联`);
    assert.equal(headers['content-disposition'], undefined, `${raw} 不应强制下载`);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['content-security-policy'], 'sandbox');
    assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(headers['content-length'], '12');
  }

  // 非白名单：text/html、SVG、缺失/畸形 MIME 一律 octet-stream + attachment。
  for (const raw of ['text/html', 'application/xhtml+xml', 'image/svg+xml', '', 'not-a-mime', 'text/html; charset=utf-8']) {
    const headers = headersOf(raw);
    assert.equal(headers['content-type'], 'application/octet-stream', `${raw || '(empty)'} 必须改写成二进制`);
    assert.equal(headers['content-disposition'], 'attachment; filename="evil.html"');
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['content-security-policy'], 'sandbox');
    assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
  }

  // 文件名包含非法字符时被清洗，不会注入响应头。
  const injected = mediaResponseHeaders(
    { 'content-type': 'text/html' },
    { filename: 'a"\r\nSet-Cookie: x=1.bin' },
  );
  assert.equal(injected['content-disposition'], 'attachment; filename="a___Set-Cookie__x_1.bin"');
});

test('attachments：url/uploadId/native/data 四种 media 都解析出 data_url', () => {
  const segments = [
    { type: 'text', text: '看附件' },
    {
      type: 'image',
      filename: 'pixel.png',
      media: { kind: 'url', url: 'https://example.invalid/pixel.png', mime: 'image/png', size: 68, width: 1, height: 1 },
    },
    { type: 'video', media: { kind: 'uploadId', uploadId: UPLOAD_ID, mime: 'video/mp4', size: 2048 } },
    {
      type: 'audio',
      media: { kind: 'native', native: { platform: 'http', connectionId: 'http|local', id: 'n-1' } },
      durationMs: 3200,
      audioKind: 'voice',
    },
    { type: 'file', media: { kind: 'data', data: 'QUJD', mime: 'text/plain' }, filename: 'a.txt' },
  ];
  const attachments = attachmentsFromSegments(segments, MESSAGE_UUID);
  assert.equal(attachments.length, 4, 'text 段不产出 attachment');

  const [image, video, audio, file] = attachments;

  assert.equal(image.file_type, 'image');
  assert.equal(image.data_url, 'https://example.invalid/pixel.png');
  assert.equal(image.file_url, 'https://example.invalid/pixel.png', 'url 类保留直链兼容');
  assert.equal(image.external_url, 'https://example.invalid/pixel.png');
  assert.equal(image.file_size, 68);
  assert.equal(image.filename, 'pixel.png');
  assert.equal(image.content_type, 'image/png');
  assert.equal(image.width, 1);
  assert.equal(image.height, 1);

  assert.equal(video.file_type, 'video');
  assert.equal(video.data_url, `/api/console/media/upload/${UPLOAD_ID}`);
  assert.equal(video.file_url, '', '代理媒体没有外部直链');
  assert.equal(video.external_url, `/api/console/media/upload/${UPLOAD_ID}`);
  assert.equal(video.content_type, 'video/mp4');

  assert.equal(audio.file_type, 'audio');
  // native 的 index 必须是段在 segments 里的真实下标（text=0, image=1, video=2, audio=3）。
  assert.equal(audio.data_url, `/api/console/media/message/${MESSAGE_UUID}/3`);
  assert.equal(audio.duration_ms, 3200);
  assert.equal(audio.audio_kind, 'voice');

  assert.equal(file.file_type, 'file');
  assert.equal(file.data_url, 'data:text/plain;base64,QUJD');
  assert.equal(file.filename, 'a.txt');
  assert.equal(file.content_type, 'text/plain');

  const required = ['file_type', 'data_url', 'thumb_url', 'file_size', 'filename', 'content_type', 'external_url', 'file_url'];
  for (const attachment of attachments) {
    for (const key of required) {
      assert.ok(Object.hasOwn(attachment, key), `attachment 缺少字段 ${key}`);
    }
  }
});

test('attachments：非法 URL / 超大 data 不给 data_url，并带原因', () => {
  const attachments = attachmentsFromSegments([
    { type: 'image', media: { kind: 'url', url: 'javascript:alert(1)' } },
    { type: 'image', media: { kind: 'data', data: 'A'.repeat(349527), mime: 'image/png' } },
    { type: 'file', media: { kind: 'data', data: '', mime: 'text/plain' } },
    { type: 'image', media: { kind: 'native', native: { platform: 'x', connectionId: 'c', id: '1' } } },
  ], '');

  assert.equal(attachments[0].data_url, null);
  assert.equal(attachments[0].media_unavailable_reason, 'MEDIA_URL_INVALID');
  assert.equal(attachments[1].data_url, null);
  assert.equal(attachments[1].media_unavailable_reason, 'MEDIA_DATA_TOO_LARGE');
  assert.equal(attachments[2].data_url, null);
  assert.equal(attachments[2].media_unavailable_reason, 'MEDIA_DATA_MISSING');
  assert.equal(attachments[3].data_url, null, '没有 messageUuid 时 native 无法回源');
  assert.equal(attachments[3].media_unavailable_reason, 'MEDIA_MESSAGE_UUID_MISSING');

  const mapped = messageToChatwoot(
    { messageId: 'm-unavailable', direction: 'inbound', segments: [
      { type: 'image', media: { kind: 'url', url: 'javascript:alert(1)' } },
    ] },
    { conversationUuid: 'conv-u' },
  );
  assert.equal(mapped.content_attributes.media_unavailable, true);
  assert.equal(mapped.content_attributes.media_count, 1);
  assert.deepEqual(mapped.content_attributes.media_types, ['image']);
});

// ---- 单元：引用 ---------------------------------------------------------

test('quote：custom quote → console_quote，正文不重复 fallback', () => {
  const message = messageToChatwoot({
    messageId: 'm-quote',
    direction: 'inbound',
    text: "示例正文[引用 示例用户] 示例引用原文",
    segments: [
      { type: 'text', text: '示例正文' },
      QUOTE_SEGMENT,
    ],
  }, { conversationUuid: 'conv-q' });

  assert.equal(message.content, '示例正文', 'custom 的 fallback 不重复进 content');
  assert.deepEqual(message.content_attributes.console_quote, {
    schema: 'wechat-ipad.quote.v1',
    user: '示例用户',
    text: "示例引用原文",
    fallback: "[引用 示例用户] 示例引用原文",
  });
  assert.equal(message.content_attributes.console_segments, undefined, 'quote 段不重复进 console_segments');
  assert.equal(message.content_attributes.in_reply_to, undefined);
});

test('quote：quoteText 缺失/是对象时降级 fallbackText', () => {
  const message = messageToChatwoot({
    messageId: 'm-quote-degrade',
    direction: 'inbound',
    segments: [
      { type: 'text', text: '正文' },
      { ...QUOTE_SEGMENT, payload: { quoteUser: { name: '对象' }, quoteText: { bad: true } } },
    ],
  }, { conversationUuid: 'conv-q2' });
  assert.equal(message.content_attributes.console_quote.user, null, '对象用户不会是 [object Object]');
  assert.equal(
    message.content_attributes.console_quote.text,
    "[引用 示例用户] 示例引用原文",
  );
});

test('quoted：store.idMap 映射为 in_reply_to', () => {
  const calls = [];
  const store = {
    idMap(kind, uuid) {
      calls.push([kind, uuid]);
      return 1234567890;
    },
  };
  const message = messageToChatwoot({
    messageId: 'm-reply',
    direction: 'inbound',
    segments: [{ type: 'text', text: '收到' }],
    // replyTo.messageId 可能只是平台消息 ID；只有 AllBot 解析出的 quoted 内部
    // messageId 才能作为 in_reply_to 目标（见 tests/quote-fallback.test.mjs）。
    quoted: { messageId: 'm-target' },
  }, { conversationUuid: 'conv-r', store });

  assert.ok(
    calls.some(([kind, uuid]) => kind === 'message' && uuid === 'm-target'),
    `引用目标必须走 store.idMap('message', 'm-target')，实际：${JSON.stringify(calls)}`,
  );
  assert.equal(message.content_attributes.in_reply_to, 1234567890);
  assert.equal(
    message.content_attributes.console_quote,
    undefined,
    'replyTo 没有可读原文时不写静态引用（没有可兜底内容）',
  );
});

test('replyTo + quoted（AllBot 已解析预览）：优先 quoted 的内部 messageId 与原文', () => {
  const calls = [];
  const store = {
    idMap(kind, uuid) {
      calls.push([kind, uuid]);
      return kind === 'message' ? 987654 : 1;
    },
  };
  const message = messageToChatwoot({
    messageId: 'm-onebot-reply',
    direction: 'inbound',
    segments: [{ type: 'text', text: '回复正文' }],
    // OneBot 入站 replyTo.messageId 暂填平台消息 ID，nativeMessageId 才是平台引用 ID
    replyTo: { messageId: '455520127', nativeMessageId: '455520127', mode: 'quote' },
    // AllBot 会话接口已按同会话解析出的引用预览（内部 messageId + 原文摘要）
    quoted: {
      messageId: 'cbb04be3-0b9f-4a8a-8725-28ac8a97e296',
      nativeId: '455520127',
      direction: 'outbound',
      senderName: '示例用户',
      text: '示例引用原文',
      segments: [{ type: 'text', text: '示例引用原文' }],
    },
  }, { conversationUuid: 'conv-quote', store });

  assert.ok(
    calls.some(([kind, uuid]) =>
      kind === 'message' && uuid === 'cbb04be3-0b9f-4a8a-8725-28ac8a97e296'),
    `in_reply_to 应使用 quoted 的内部 messageId，实际调用：${JSON.stringify(calls)}`,
  );
  assert.equal(
    calls.some(([kind, uuid]) => kind === 'message' && uuid === '455520127'),
    false,
    '不能把平台消息 ID 当内部 messageId 映射',
  );
  assert.equal(message.content_attributes.in_reply_to, 987654);
  assert.deepEqual(message.content_attributes.console_quote, {
    user: '示例用户',
    text: '示例引用原文',
    fallback: '示例引用原文',
  });
});

test('replyTo/quoted：拿不到目标 id 时用 console_quote 兜底', () => {
  const noTarget = messageToChatwoot({
    messageId: 'm-reply-2',
    direction: 'inbound',
    segments: [{ type: 'text', text: '收到' }],
    replyTo: { mode: 'quote', fallbackText: '上一条内容' },
  }, { conversationUuid: 'conv-r2' });
  assert.equal(noTarget.content_attributes.in_reply_to, undefined);
  assert.equal(noTarget.content_attributes.console_quote.text, '上一条内容');

  const quoted = messageToChatwoot({
    messageId: 'm-quoted',
    direction: 'inbound',
    segments: [{ type: 'text', text: '收到' }],
    quoted: {
      messageId: 'm-quoted-target',
      senderName: '用户 A',
      text: '被引用的旧消息',
      segments: [{ type: 'text', text: '被引用的旧消息' }],
    },
  }, { conversationUuid: 'conv-r3' });
  assert.equal(typeof quoted.content_attributes.in_reply_to, 'number');
  // 有目标 uuid 也写 console_quote：目标不在窗口/被删除时前端仍能显示引用原文。
  assert.deepEqual(quoted.content_attributes.console_quote, {
    user: '用户 A',
    text: '被引用的旧消息',
    fallback: '被引用的旧消息',
  });

  const quotedNoTarget = messageToChatwoot({
    messageId: 'm-quoted-2',
    direction: 'inbound',
    segments: [{ type: 'text', text: '收到' }],
    quoted: { senderName: '用户 A', text: '被引用的旧消息' },
  }, { conversationUuid: 'conv-r4' });
  assert.equal(quotedNoTarget.content_attributes.in_reply_to, undefined);
  assert.equal(quotedNoTarget.content_attributes.console_quote.user, '用户 A');
  assert.equal(quotedNoTarget.content_attributes.console_quote.text, '被引用的旧消息');
});

test('custom quote：各渠道 *.quote.v1 的 senderName/text 与 quoteUser/quoteText 都能映射为引用块', () => {
  const cases = [
    { schema: 'qqbot.quote.v1', payload: { senderName: '', text: '示例引用原文' }, user: null },
    { schema: 'dingtalk.quote.v1', payload: { senderName: '示例用户', text: '示例引用原文' }, user: '示例用户' },
    { schema: 'wecom.quote.v1', payload: { senderName: '示例用户', text: '示例引用原文' }, user: '示例用户' },
    { schema: 'wechat-selkies.quote.v1', payload: { quoteUser: '示例用户', quoteText: '示例引用原文' }, user: '示例用户' },
  ];
  for (const item of cases) {
    const message = messageToChatwoot({
      messageId: `m-${item.schema}`,
      direction: 'inbound',
      segments: [{
        type: 'custom',
        platform: item.schema.split('.')[0],
        schema: item.schema,
        payload: item.payload,
        fallbackText: `[引用] ${item.payload.text ?? item.payload.quoteText ?? ''}`,
      }, { type: 'text', text: '示例正文' }],
    }, { conversationUuid: 'conv-custom-quote' });
    const quote = message.content_attributes.console_quote;
    assert.ok(quote, `${item.schema} 未映射出 console_quote`);
    assert.equal(quote.text, '示例引用原文', `${item.schema} 引用原文`);
    assert.equal(quote.user, item.user, `${item.schema} 引用用户`);
    assert.equal(message.content_attributes.console_segments, undefined, 'quote 段不重复进 console_segments');
    assert.equal(message.content, '示例正文', '引用原文不混入正文字段');
  }
});

// ---- 单元：富段 ---------------------------------------------------------

test('console_segments：link/location/emoji/card/custom/unsupported 规范化', () => {
  const message = messageToChatwoot({
    messageId: 'm-rich',
    direction: 'inbound',
    segments: [
      { type: 'text', text: '看这些' },
      { type: 'mention', userId: 'u2', name: '小王', kind: 'user' },
      { type: 'mention_all', scope: 'all' },
      { type: 'link', url: 'https://example.com/a', title: '示例' },
      { type: 'link', url: 'javascript:alert(1)', title: '坏链接' },
      { type: 'location', latitude: 31.23, longitude: 121.47, title: '上海' },
      { type: 'sticker', kind: 'emoji', alt: '😀' },
      {
        type: 'card',
        title: '卡片',
        text: '正文',
        fields: [{ label: '订单', value: 'A1' }],
        url: 'https://example.com/card',
        fallbackText: '[卡片: 卡片]',
      },
      {
        type: 'custom',
        platform: 'wechat-ipad',
        schema: 'wechat-ipad.link.v1',
        description: '未知 custom 段',
        payload: { title: '链接卡片', data: 'A'.repeat(500), nested: { bytes: 'AA' } },
        fallbackText: '[链接卡片]',
      },
      { type: 'unsupported', nativeType: 'wechat.channel', summary: '视频号消息' },
      { type: 'image', media: { kind: 'uploadId', uploadId: UPLOAD_ID, mime: 'image/png', size: 68 } },
    ],
  }, { conversationUuid: 'conv-rich' });

  assert.equal(message.content, '看这些@小王@所有人');
  assert.equal(message.content_attributes.console_quote, undefined);
  assert.equal(message.attachments.length, 1, '媒体段只进 attachments');

  const segments = message.content_attributes.console_segments;
  assert.ok(Array.isArray(segments));
  const byType = (type) => segments.find((segment) => segment.type === type);

  assert.equal(byType('link').url, 'https://example.com/a');
  assert.equal(byType('link').title, '示例');

  const badLink = segments.find((segment) => segment.nativeType === 'link');
  assert.equal(badLink.type, 'unsupported', '非 http(s) 链接降级');
  assert.equal(badLink.summary, '坏链接');

  const location = byType('location');
  assert.equal(location.latitude, 31.23);
  assert.equal(location.longitude, 121.47);
  assert.equal(location.fallbackText, '[位置: 上海]');

  const emoji = byType('emoji');
  assert.equal(emoji.alt, '😀');

  const card = byType('card');
  assert.equal(card.title, '卡片');
  assert.deepEqual(card.fields, [{ label: '订单', value: 'A1' }]);
  assert.equal(card.actions, undefined);

  const custom = byType('custom');
  assert.equal(custom.schema, 'wechat-ipad.link.v1');
  assert.equal(custom.payload.data, undefined, '二进制/大块 data 必须丢弃');
  assert.equal(custom.payload.nested.bytes, undefined);
  assert.equal(typeof custom.payload.title, 'string');

  const unsupported = segments.find((segment) => segment.type === 'unsupported' && segment.nativeType === 'wechat.channel');
  assert.equal(unsupported.summary, '视频号消息');
  assert.equal(unsupported.fallbackText, '视频号消息');
});

test('deletedAt → content_attributes.deleted，正文保留', () => {
  const message = messageToChatwoot({
    messageId: 'm-deleted',
    direction: 'inbound',
    deletedAt: '2026-12-12T10:00:00.000Z',
    segments: [{ type: 'text', text: '被撤回的内容' }],
  }, { conversationUuid: 'conv-d' });
  assert.equal(message.content, '被撤回的内容');
  assert.equal(message.content_attributes.deleted, true);
});

// ---- 单元：代理参数 -----------------------------------------------------

test('媒体代理参数校验与路径构造', () => {
  assert.equal(upstreamUploadPath(UPLOAD_ID), `/api/media/${UPLOAD_ID}`);
  assert.equal(
    upstreamMessageMediaPath(MESSAGE_UUID, 3),
    `/api/messages/${encodeURIComponent(MESSAGE_UUID)}/media/3`,
  );
  assert.equal(validateUploadId(UPLOAD_ID), UPLOAD_ID);
  assert.throws(() => validateUploadId('bad'), { code: 'INVALID_UPLOAD_ID', status: 400 });
  assert.deepEqual(validateMessageMediaRef(MESSAGE_UUID, '2'), { messageUuid: MESSAGE_UUID, index: 2 });
  assert.throws(() => validateMessageMediaRef(MESSAGE_UUID, 'x'), { code: 'INVALID_MEDIA_INDEX' });
  assert.throws(() => validateMessageMediaRef('../etc', '0'), { code: 'INVALID_MESSAGE_ID' });

  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.5'), false);
  assert.equal(isLoopbackAddress('0.0.0.0'), false);
});

// ---- 真机：上传 → 入站 → adapter 消息 → 媒体代理 200 --------------------

let stack = null;
let mediaAdapter = null;

/** 进程内 adapter：chatwoot + events + media 三条路由，随机端口，不碰外部服务。 */
async function startMediaAdapter({ allbotBaseUrl, credentialsSource = null }) {
  const baseConfig = loadConfig({ rootDir: WORKTREE_ROOT });
  mkdirSync(TEST_ROOT, { recursive: true });
  const root = freshDir(path.join(TEST_ROOT, 'media-adapter'), 'run');
  const config = {
    ...baseConfig,
    allbot: { ...baseConfig.allbot, baseUrl: allbotBaseUrl },
    runtimeDir: path.join(root, 'runtime'),
    paths: {
      ...baseConfig.paths,
      runtimeDir: path.join(root, 'runtime'),
      logsDir: path.join(root, 'logs'),
      pidsDir: path.join(root, 'pids'),
    },
  };
  mkdirSync(config.runtimeDir, { recursive: true });
  mkdirSync(config.paths.logsDir, { recursive: true });
  // 复用真实 8787 时把它的登录凭据复制进测试运行时，绝不覆盖正式 runtime/。
  if (credentialsSource && existsSync(credentialsSource)) {
    copyFileSync(credentialsSource, path.join(config.runtimeDir, 'allbot-credentials.json'));
  }

  const store = openStore(config.runtimeDir);
  const allbot = createAllBotClient(config, store);
  const router = createRouter();
  const logObj = {
    info: (message) => log(`[media-adapter] ${message}`),
    warn: (message) => log(`[media-adapter:warn] ${message}`),
    error: (message) => log(`[media-adapter:error] ${message}`),
    log: (message) => log(`[media-adapter] ${message}`),
  };
  const ctx = { route: router.route, config, store, allbot, skybot: null, log: logObj };

  await registerChatwoot(ctx);
  const hub = await registerEvents(ctx);
  await registerMedia(ctx);

  const server = http.createServer((req, res) => {
    router.handle(req, res, ctx).catch((error) => {
      log(`[media-adapter:error] ${error?.stack ?? error}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'INTERNAL', message: '服务器内部错误' }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    config,
    store,
    allbot,
    hub,
    async stop() {
      hub?.stop?.();
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      try {
        store.close();
      } catch {
        // 已关闭
      }
    },
  };
}

function assertQuoteAndRichSegments(message) {
  assert.equal(message.content, '示例正文', 'quote fallback 不重复进正文');
  assert.deepEqual(message.content_attributes.console_quote, {
    schema: 'wechat-ipad.quote.v1',
    user: '示例用户',
    text: "示例引用原文",
    fallback: "[引用 示例用户] 示例引用原文",
  });
  const richTypes = (message.content_attributes.console_segments ?? []).map((segment) => segment.type);
  assert.deepEqual(richTypes, ['link', 'location']);
}

/**
 * AllBot 的 `conversationId` 是内部 uuid；入站 body 里的 `conversationId` 只是
 * 平台会话 nativeId。必须先按 nativeId 找到会话，再拿内部 id 映射 Chatwoot cid。
 */
async function resolveConversation(nativeId) {
  const summary = await waitFor(async () => {
    const body = await mediaAdapter.allbot.inbox({ limit: 100 });
    const list = Array.isArray(body?.conversations) ? body.conversations : [];
    return list.find((item) => item.nativeId === nativeId) ?? null;
  }, { label: `会话 ${nativeId}`, timeoutMs: 30000 });
  return { summary, cid: mediaAdapter.store.idMap('conversation', summary.id) };
}

before(async () => {
  // 本仓正式栈是 8787（x-local 入站在 8790）；显式指定优先端口，别误连 8788 旧实例。
  stack = await ensureAllBot({ preferPort: 8787 });
  mediaAdapter = await startMediaAdapter({
    allbotBaseUrl: stack.baseUrl,
    credentialsSource: stack.reused
      ? path.join(WORKTREE_ROOT, 'runtime', 'allbot-credentials.json')
      : null,
  });
  log(`[test] 真机栈：allbot=${stack.baseUrl}（${stack.reused ? '复用' : '自启'}），adapter=${mediaAdapter.baseUrl}`);
}, { timeout: 120000 });

after(async () => {
  recordEvidence(`media-render 测试日志：\n${logLines.join('\n')}`);
  await mediaAdapter?.stop?.();
  await stack?.stop?.();
});

test('真机：上传 PNG → x-local 入站 → attachments.data_url → GET 200 image/*', { timeout: 120000 }, async () => {
  const upload = await mediaAdapter.allbot.post('/api/uploads', {
    body: { filename: 'pixel.png', mime: 'image/png', data: PNG_BASE64 },
  });
  assert.equal(upload?.ok, true);
  const uploadId = upload?.upload?.uploadId;
  assert.match(uploadId, /^upl_[0-9a-f-]{36}$/);

  const stamp = `${Date.now()}-${process.pid}`;
  const conversationId = `conv-media-${stamp}`;
  const messageId = `m-img-${stamp}`;
  const inbound = await postInbound(stack, {
    messageId,
    conversationId,
    sender: { id: 'u-media', name: '媒体测试' },
    segments: [{
      type: 'image',
      media: {
        kind: 'uploadId',
        uploadId,
        mime: 'image/png',
        filename: 'pixel.png',
        size: PNG_BYTES.length,
      },
    }],
  });
  assert.ok(inbound.status === 200 || inbound.status === 202, `入站失败：${inbound.status} ${inbound.text}`);

  const { cid } = await resolveConversation(conversationId);
  const messages = await waitFor(async () => {
    const result = await jsonFetch(`${mediaAdapter.baseUrl}/api/v1/accounts/1/conversations/${cid}/messages`);
    if (result.status !== 200) return null;
    const list = result.json?.payload;
    return Array.isArray(list) && list.length > 0 ? list : null;
  }, { label: 'adapter 会话消息', timeoutMs: 30000 });

  const imageMessage = messages.find((message) => Array.isArray(message.attachments) && message.attachments.length > 0);
  assert.ok(imageMessage, `未找到带附件的消息：${JSON.stringify(messages)}`);
  const attachment = imageMessage.attachments[0];
  assert.equal(attachment.file_type, 'image');
  assert.equal(attachment.data_url, `/api/console/media/upload/${uploadId}`);
  assert.equal(attachment.external_url, `/api/console/media/upload/${uploadId}`);
  assert.equal(attachment.file_url, '');
  assert.equal(attachment.content_type, 'image/png');
  assert.equal(attachment.file_size, PNG_BYTES.length, 'file_size 必须来自 AMS media.size');
  assert.equal(imageMessage.content_attributes.media_unavailable, false);

  const mediaResponse = await fetch(`${mediaAdapter.baseUrl}${attachment.data_url}`, {
    signal: AbortSignal.timeout(15000),
  });
  const bytes = Buffer.from(await mediaResponse.arrayBuffer());
  const mediaEvidence = {
    url: attachment.data_url,
    status: mediaResponse.status,
    contentType: mediaResponse.headers.get('content-type'),
    contentLength: mediaResponse.headers.get('content-length'),
    bytes: bytes.length,
  };
  log(`[evidence] GET ${JSON.stringify(mediaEvidence)}`);
  recordEvidence(`R1 媒体代理：GET ${JSON.stringify(mediaEvidence)}`);
  assert.equal(mediaResponse.status, 200);
  assert.match(mediaResponse.headers.get('content-type') ?? '', /^image\//);
  assert.ok(bytes.length > 0);
  assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE, '返回的必须是上传的 PNG 字节');
  assert.equal(Number(mediaResponse.headers.get('content-length')), bytes.length);

  // 404：不存在的 uploadId → 契约错误
  const notFound = await jsonFetch(
    `${mediaAdapter.baseUrl}/api/console/media/upload/upl_00000000-0000-0000-0000-000000000000`,
  );
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json?.code, 'MEDIA_NOT_FOUND');

  // 400：非法 uploadId
  const invalid = await jsonFetch(`${mediaAdapter.baseUrl}/api/console/media/upload/not-a-valid-id`);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json?.code, 'INVALID_UPLOAD_ID');

  // native 代理路径已接线：image 段的 media 不是 native → AllBot 404 → MEDIA_NOT_FOUND
  const nativeMiss = await jsonFetch(
    `${mediaAdapter.baseUrl}/api/console/media/message/${encodeURIComponent(messageId)}/0`,
  );
  assert.equal(nativeMiss.status, 404);
  assert.equal(nativeMiss.json?.code, 'MEDIA_NOT_FOUND');

  // 只接受本机同源：跨站 Origin 必须 403
  const forbidden = await jsonFetch(`${mediaAdapter.baseUrl}/api/console/media/upload/${uploadId}`, {
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json?.code, 'MEDIA_FORBIDDEN');
});

test('真机：伪造 text/html 的 uploadId 被强制下载，不在本机 origin 内联执行', { timeout: 120000 }, async () => {
  const html = Buffer.from(
    '<!doctype html><html><body><script>window.__consoleXss = 1</script></body></html>',
    'utf8',
  );
  const upload = await mediaAdapter.allbot.post('/api/uploads', {
    body: { filename: 'evil.html', mime: 'text/html', data: html.toString('base64') },
  });
  assert.equal(upload?.ok, true, `上传 text/html 失败：${JSON.stringify(upload)}`);
  const uploadId = upload.upload.uploadId;

  const response = await fetch(`${mediaAdapter.baseUrl}/api/console/media/upload/${uploadId}`, {
    signal: AbortSignal.timeout(15000),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const evidence = {
    status: response.status,
    contentType: response.headers.get('content-type'),
    contentDisposition: response.headers.get('content-disposition'),
    nosniff: response.headers.get('x-content-type-options'),
    csp: response.headers.get('content-security-policy'),
    corp: response.headers.get('cross-origin-resource-policy'),
    bytes: bytes.length,
  };
  log(`[evidence] GET text/html upload=${JSON.stringify(evidence)}`);
  recordEvidence(`R1 媒体代理：伪造 text/html 被强制下载 ${JSON.stringify(evidence)}`);
  assert.equal(evidence.status, 200, '字节仍需可下载');
  assert.equal(evidence.contentType, 'application/octet-stream', 'HTML 不得以 text/html 返回');
  assert.match(evidence.contentDisposition ?? '', /^attachment; filename="/, '必须带 attachment');
  assert.equal(evidence.nosniff, 'nosniff');
  assert.equal(evidence.csp, 'sandbox');
  assert.equal(evidence.corp, 'same-origin');
  assert.ok(bytes.length > 0);

  // HEAD 与 GET 走同一套响应头（下载器/预览器常用 HEAD 探测类型）。
  const head = await fetch(`${mediaAdapter.baseUrl}/api/console/media/upload/${uploadId}`, {
    method: 'HEAD',
    signal: AbortSignal.timeout(15000),
  });
  await head.arrayBuffer().catch(() => {});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'application/octet-stream');
  assert.match(head.headers.get('content-disposition') ?? '', /^attachment; filename="/);
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
});

test('真机：custom quote + 富段 → content_attributes 契约', { timeout: 120000 }, async () => {
  const stamp = `${Date.now()}-${process.pid}`;
  const conversationId = `conv-quote-${stamp}`;
  const messageId = `m-quote-${stamp}`;
  const inbound = await postInbound(stack, {
    messageId,
    conversationId,
    sender: { id: 'u-quote', name: '引用测试' },
    segments: [
      { type: 'text', text: '示例正文' },
      QUOTE_SEGMENT,
      { type: 'link', url: 'https://example.com/fidelity', title: '示例链接' },
      { type: 'location', latitude: 31.23, longitude: 121.47, title: '上海' },
    ],
  });
  assert.ok(inbound.status === 200 || inbound.status === 202, `入站失败：${inbound.status} ${inbound.text}`);

  const { cid } = await resolveConversation(conversationId);
  const messages = await waitFor(async () => {
    const result = await jsonFetch(`${mediaAdapter.baseUrl}/api/v1/accounts/1/conversations/${cid}/messages`);
    if (result.status !== 200) return null;
    const list = result.json?.payload;
    return Array.isArray(list) && list.some((message) => message.content === '示例正文') ? list : null;
  }, { label: 'adapter quote 消息', timeoutMs: 30000 });

  const message = messages.find((item) => item.content === '示例正文');
  const evidence = {
    messageId,
    conversationId,
    content: message.content,
    content_attributes: message.content_attributes,
  };
  log(`[evidence] quote message=${JSON.stringify(evidence)}`);
  recordEvidence(`R1 quote 映射：${JSON.stringify(evidence)}`);
  assertQuoteAndRichSegments(message);
});
