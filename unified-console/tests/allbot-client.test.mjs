// AllBot 客户端与映射层测试（node:test）。
//
// 单元部分：ids 映射、map 结构、验证码解码、SSE 帧解析（经 subscribe 的真实链路）。
// 集成部分：真实 AllBot 服务（8788 已有则复用，否则自行启动测试专用实例）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  ensureAllBot,
  jsonFetch,
  log,
  logLines,
  postInbound,
  recordEvidence,
  waitFor,
  WORKTREE_ROOT,
} from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const mapUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'map.mjs')).href;
const clientUrl = pathToFileURL(path.join(adapterSrc, 'allbot', 'client.mjs')).href;
const idsUrl = pathToFileURL(path.join(adapterSrc, 'ids.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;

const {
  toEpochSec,
  contactFromSummary,
  conversationToChatwoot,
  inboxFromChannelAccount,
  messageToChatwoot,
  senderUser,
} = await import(mapUrl);
const { createAllBotClient, decodeCaptchaSvg, AllBotError } = await import(clientUrl);
const { toCid } = await import(idsUrl);
const { openStore } = await import(storeUrl);

// ---- 单元：时间 ---------------------------------------------------------

const ISO_1200 = '2026-12-11T12:00:00.000Z';
const EPOCH_1200 = Math.floor(Date.parse(ISO_1200) / 1000);

test('toEpochSec 支持 ISO/毫秒/秒', () => {
  assert.equal(toEpochSec(ISO_1200), EPOCH_1200);
  assert.equal(toEpochSec(EPOCH_1200 * 1000), EPOCH_1200);
  assert.equal(toEpochSec(EPOCH_1200), EPOCH_1200);
  assert.equal(toEpochSec(undefined), 0);
  assert.equal(toEpochSec(null, 7), 7);
  assert.equal(toEpochSec('not-a-date', 3), 3);
  assert.equal(toEpochSec(String(EPOCH_1200)), EPOCH_1200);
  assert.equal(EPOCH_1200, 1796990400, '基准时间戳');
});

// ---- 单元：ID 映射 ------------------------------------------------------

test('ids 映射：同一 uuid 稳定、store 可反查', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'adapter-core-ids-'));
  const store = openStore(dir);
  try {
    const uuid = 'c0ffee00-0000-4000-8000-000000000001';
    const cid = store.idMap('conversation', uuid);
    assert.ok(Number.isInteger(cid) && cid > 0);
    assert.equal(store.idMap('conversation', uuid), cid, '重复调用必须稳定');
    assert.equal(store.uuidOf('conversation', cid), uuid, '必须能反查 uuid');
    assert.equal(store.uuidOf('conversation', cid + 1), null);
    // 不同 kind 的同一 uuid 互不干扰
    assert.equal(store.idMap('contact', uuid), cid);
    assert.equal(toCid(uuid), cid, 'id 必须与 ids.toCid 一致（发消息靠它反查）');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 单元：Chatwoot 映射 ------------------------------------------------

const inboundMessage = {
  messageId: 'msg-in-1',
  direction: 'inbound',
  text: '你好，在吗',
  occurredAt: ISO_1200,
  segments: [{ type: 'text', text: '你好，在吗' }],
  sender: { senderId: 'peer-1', name: '测试用户', isSelf: false, type: 'user' },
};

const outboundMessage = {
  messageId: 'msg-out-1',
  direction: 'outbound',
  text: '在的',
  occurredAt: EPOCH_1200 * 1000,
  segments: [
    { type: 'text', text: '在的' },
    {
      type: 'image',
      media: { kind: 'url', url: 'https://example.invalid/a.png', mime: 'image/png', size: 12, width: 4, height: 5 },
    },
    { type: 'file', media: { kind: 'native', native: { platform: 'http', connectionId: 'http|local', id: 'x' } }, filename: 'r.pdf' },
  ],
  sender: { senderId: 'self', name: '本地管理员', isSelf: true, type: 'user' },
};

test('messageToChatwoot：入站/出站/系统语义与附件', () => {
  const inbound = messageToChatwoot(inboundMessage, {
    conversationUuid: 'conv-1',
    inboxId: 42,
    chatwootConversationId: 9001,
  });
  assert.equal(inbound.message_type, 0);
  assert.equal(inbound.content, '你好，在吗');
  assert.equal(inbound.inbox_id, 42);
  assert.equal(inbound.conversation_id, 9001);
  assert.equal(inbound.sender_type, 'Contact');
  assert.equal(inbound.sender.identifier, 'peer-1');
  assert.equal(inbound.sender.name, '测试用户');
  assert.equal(inbound.sender.id, toCid('peer-1'));
  assert.equal(inbound.created_at, EPOCH_1200);
  assert.deepEqual(inbound.attachments, []);
  assert.equal(inbound.private, false);
  assert.equal(inbound.status, 'sent');

  const outbound = messageToChatwoot(outboundMessage, {
    conversationUuid: 'conv-1',
    inboxId: 42,
    chatwootConversationId: 9001,
  });
  assert.equal(outbound.message_type, 1);
  assert.equal(outbound.sender_type, 'User');
  assert.equal(outbound.sender.id, 1);
  assert.equal(outbound.attachments.length, 2);
  assert.equal(outbound.attachments[0].file_type, 'image');
  assert.equal(outbound.attachments[0].file_url, 'https://example.invalid/a.png');
  assert.equal(outbound.attachments[0].file_size, 12);
  assert.equal(outbound.attachments[1].file_type, 'file');
  assert.equal(outbound.attachments[1].file_url, '', 'native 媒体没有外部直链');
  // 新契约：native 媒体由适配层代理回源（data_url 可访问），不再标 media_unavailable。
  assert.equal(
    outbound.attachments[1].data_url,
    '/api/console/media/message/msg-out-1/2',
    'native 媒体必须给出代理 data_url（下标是段在 segments 里的真实下标）',
  );
  assert.equal(outbound.content_attributes.media_unavailable, false);
  assert.equal(outbound.content_attributes.media_count, undefined, '没有不可用媒体时不带 media_count');

  const system = messageToChatwoot(
    { messageId: 'sys-1', direction: 'system', text: '会话已关闭', occurredAt: EPOCH_1200 },
    { conversationUuid: 'conv-1' },
  );
  assert.equal(system.message_type, 2);
});

test('messageToChatwoot：sender 缺失/对象兜底，绝不出现 [object Object]', () => {
  // 历史缺陷：e2e 用 `from:{...}`，provider-http 把对象塞进 senderId，
  // 最终 UI 显示 `[object Object]`。这里覆盖三种退化形状。
  const cases = [
    { name: 'sender 缺失', message: { messageId: 'm1', direction: 'inbound', text: 'a' }, options: {} },
    { name: 'sender 为空对象', message: { messageId: 'm2', direction: 'inbound', text: 'b', sender: {} }, options: {} },
    {
      name: 'sender.senderId 是对象',
      message: { messageId: 'm3', direction: 'inbound', text: 'c', sender: { senderId: { id: 'x' }, name: { n: 1 } } },
      options: { peerId: 'peer-1', peerName: '测试用户' },
    },
  ];

  for (const item of cases) {
    const mapped = messageToChatwoot(item.message, { conversationUuid: 'conv-x', ...item.options });
    assert.ok(!String(mapped.sender.name).includes('[object Object]'), `${item.name}: name 不能是 [object Object]`);
    assert.ok(!String(mapped.sender.identifier).includes('[object Object]'), `${item.name}: identifier 不能是 [object Object]`);
    assert.ok(mapped.sender.name.length > 0, `${item.name}: name 必须非空`);
    assert.ok(Number.isInteger(mapped.sender.id) && mapped.sender.id > 0, `${item.name}: id 必须是数字`);
  }

  const withPeer = messageToChatwoot(
    { messageId: 'm4', direction: 'inbound', text: 'd', sender: { senderId: { id: 'x' } } },
    { conversationUuid: 'conv-x', peerId: 'peer-1', peerName: '测试用户' },
  );
  assert.equal(withPeer.sender.identifier, 'peer-1', '缺失 senderId 时退回会话 peer');
  assert.equal(withPeer.sender.name, '测试用户');

  const unknown = messageToChatwoot(
    { messageId: 'm5', direction: 'inbound', text: 'e' },
    { conversationUuid: 'conv-x' },
  );
  assert.equal(unknown.sender.identifier, 'unknown', '完全没有 sender 时退回 unknown');
  assert.equal(unknown.sender.name, 'unknown');
});

test('conversationToChatwoot：字段与契约 §2.3 一致', () => {
  const summary = {
    id: 'conv-uuid-1',
    connectionId: 'conn-1',
    providerId: 'http',
    accountId: 'local',
    kind: 'dm',
    nativeId: 'peer-1',
    peerName: '测试用户',
    createdAt: '2026-12-11T11:00:00.000Z',
    lastMessageAt: ISO_1200,
    lastMessage: {
      messageId: 'msg-in-1',
      text: '你好，在吗',
      direction: 'inbound',
      senderName: '测试用户',
      occurredAt: ISO_1200,
      receivedAt: ISO_1200,
      segments: [{ type: 'text', text: '你好，在吗' }],
    },
  };
  const conversation = conversationToChatwoot(summary, { store: null });

  assert.equal(conversation.uuid, 'conv-uuid-1');
  assert.equal(conversation.account_id, 1);
  assert.equal(conversation.status, 'open');
  assert.equal(conversation.priority, null);
  assert.equal(conversation.can_reply, true);
  assert.equal(conversation.unread_count, 0);
  assert.deepEqual(conversation.labels, []);
  assert.equal(conversation.created_at, EPOCH_1200 - 3600);
  assert.equal(conversation.last_message_at, EPOCH_1200);
  assert.equal(conversation.timestamp, EPOCH_1200);
  assert.equal(conversation.meta.sender.identifier, 'peer-1');
  assert.equal(conversation.meta.channel, 'Channel::Api');
  assert.equal(conversation.meta.assignee.id, 1);
  assert.equal(conversation.messages.length, 1);
  assert.equal(conversation.messages[0].content, '你好，在吗');
  assert.equal(conversation.messages[0].conversation_id, conversation.id);
  // inbox_id 由 providerId+accountId 推导
  assert.equal(conversation.inbox_id, toCid('http|local'));

  // 状态覆盖
  const resolved = conversationToChatwoot(summary, {
    store: null,
    state: { status: 'resolved', priority: 'high' },
  });
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.priority, 'high');
});

test('contactFromSummary / inboxFromChannelAccount / senderUser', () => {
  const contact = contactFromSummary({ id: 'c1', nativeId: 'peer-9', peerName: '昵称' });
  assert.deepEqual(Object.keys(contact).sort(), [
    'additional_attributes', 'availability_status', 'avatar_url', 'blocked', 'contact_type',
    'custom_attributes', 'email', 'id', 'identifier', 'name', 'phone_number', 'thumbnail', 'type',
  ].sort());
  assert.equal(contact.identifier, 'peer-9');
  assert.equal(contact.name, '昵称');
  assert.equal(contact.email, '');
  assert.equal(contact.type, 'contact');
  assert.equal(contact.availability_status, 'offline');
  assert.equal(contact.avatar_url, null);

  const inbox = inboxFromChannelAccount('http', 'local', { label: '通用 HTTP webhook', state: 'online' });
  assert.equal(inbox.channel_type, 'Channel::Api');
  assert.equal(inbox.name, '通用 HTTP webhook · local');
  assert.equal(inbox.avatar_url, null);
  assert.equal(inbox.greeting_enabled, false);
  assert.equal(inbox.id, toCid('http|local'));

  const user = senderUser();
  assert.equal(user.id, 1);
  assert.equal(user.name, '本地管理员');
  assert.equal(user.type, 'user');
});

test('decodeCaptchaSvg：从七段 SVG 还原数字', () => {
  const segments = {
    a: [8, 4, 36, 4],
    b: [36, 6, 36, 30],
    c: [36, 34, 36, 58],
    d: [8, 60, 36, 60],
    e: [8, 34, 8, 58],
    f: [8, 6, 8, 30],
    g: [8, 32, 36, 32],
  };
  const digits = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgecd', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' };
  const build = (code) => {
    const glyphs = code.split('').map((digit, index) => {
      const lines = digits[digit].split('').map((key) => {
        const [x1, y1, x2, y2] = segments[key];
        return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#1a1a1a" stroke-width="3"/>`;
      }).join('');
      return `<g transform="translate(${18 + index * 48},${10}) rotate(3 22 32)">${lines}</g>`;
    }).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 80"><rect width="220" height="80" fill="#fff"/><line x1="11" y1="23" x2="140" y2="61" stroke="#000"/><circle cx="80" cy="40" r="1"/><g transform="translate(5,5) rotate(0)"></g>${glyphs}</svg>`;
  };

  assert.equal(decodeCaptchaSvg(build('0123')), '0123');
  assert.equal(decodeCaptchaSvg(build('9867')), '9867');
  assert.equal(decodeCaptchaSvg(build('4444')), '4444');
  assert.throws(() => decodeCaptchaSvg('<svg></svg>'), (error) => error.code === 'CAPTCHA_DECODE_FAILED');
  assert.throws(() => decodeCaptchaSvg(''), (error) => error.code === 'CAPTCHA_DECODE_FAILED');
});

test('AllBotError 兼容两种构造方式', () => {
  const a = new AllBotError('ALLBOT_AUTH_FAILED', '登录失败', 401, { transport: true });
  assert.equal(a.code, 'ALLBOT_AUTH_FAILED');
  assert.equal(a.message, '登录失败');
  assert.equal(a.status, 401);
  assert.equal(a.transport, true);

  const b = new AllBotError('上游不可达', { code: 'ALLBOT_UNREACHABLE', status: 503, transport: true });
  assert.equal(b.code, 'ALLBOT_UNREACHABLE');
  assert.equal(b.message, '上游不可达');
  assert.equal(b.status, 503);
  assert.equal(b.transport, true);
});

// ---- 集成：真实 AllBot ---------------------------------------------------

let stack = null;
let client = null;

before(async () => {
  stack = await ensureAllBot();
  client = createAllBotClient(
    { allbot: { baseUrl: stack.baseUrl }, runtimeDir: path.join(WORKTREE_ROOT, 'runtime', 'test', 'allbot-client') },
    null,
  );
});

after(async () => {
  recordEvidence(`allbot-client 测试日志：\n${logLines.join('\n')}`);
  client?.close?.();
  await stack?.stop?.();
});

test('health() 返回 ok 与延迟', async () => {
  const result = await client.health();
  assert.equal(result.ok, true, `health 失败：${result.error ?? ''}`);
  assert.equal(result.reachable, true);
  assert.ok(Number.isFinite(result.latencyMs));
  log(`[test] health ok latencyMs=${result.latencyMs} schema=${result.schemaVersion ?? 'n/a'}`);
});

test('ensureSession 完成本地账号引导（含验证码）并可访问受保护接口', async () => {
  await client.ensureSession();
  const info = await client.info();
  assert.equal(info.authenticated, true);

  const me = await client.get('/api/auth/me');
  assert.equal(me.ok, true);
  assert.ok(me.user?.id, '必须返回登录用户');

  const channels = await client.channels();
  assert.equal(channels.ok, true);
  assert.ok(Array.isArray(channels.channels));
  assert.ok(channels.channels.length >= 1);
  // 注意：AllBot 的 /api/channels 会隐藏 http/openim（webVisible=false 的渠道），
  // 渠道账号全量要用 /api/accounts。
  const accounts = await client.accounts();
  assert.equal(accounts.ok, true);
  const inboundChannel = accounts.channels.find((item) => item.id === stack.inboundChannelId);
  assert.ok(inboundChannel, `/api/accounts 必须包含 ${stack.inboundChannelId} 渠道`);
  assert.ok(
    inboundChannel.accounts.some((item) => item.id === stack.inboundAccountId),
    `/api/accounts 的 ${stack.inboundChannelId} 必须包含 ${stack.inboundAccountId} 账号`,
  );
  const inboundAccount = inboundChannel.accounts.find((item) => item.id === stack.inboundAccountId);
  assert.equal(typeof inboundAccount.status?.state, 'string');

  log(`[test] 已登录 AllBot 账号：${info.email ?? '(运行期生成)'}，/api/channels ${channels.channels.length} 个，/api/accounts ${accounts.channels.length} 个`);
});

test('subscribe 收到 message.created 事件（真实入站）', async () => {
  const received = [];
  const subscription = client.subscribe((payload) => {
    received.push(payload);
  });
  try {
    await waitFor(() => subscription.connected, { timeoutMs: 15000, label: 'SSE 连接建立' });

    const response = await postInbound(stack, {
      messageId: `live-${Date.now()}`,
      sessionId: 'peer-subscribe',
      sender: { id: 'peer-subscribe', name: '订阅测试' },
      text: '订阅事件测试',
      direction: 'inbound',
    });
    assert.equal(response.status, 200, `入站 POST 失败：${response.text}`);

    const event = await waitFor(
      () => received.find((item) => item.event === 'message.created' && item.data?.data?.text === '订阅事件测试'),
      { timeoutMs: 15000, label: 'SSE message.created' },
    );
    assert.equal(event.data.eventType, 'message.created');
    assert.ok(Number.isInteger(event.eventId), '事件必须带数字游标');
    assert.equal(event.data.data.direction, 'inbound');
    log(`[test] SSE 收到 message.created，cursor=${event.eventId}`);
  } finally {
    subscription.stop();
  }
  assert.equal(subscription.connected, false);
});

test('accounts/inbox/conversation 便捷方法可用', async () => {
  const inbox = await client.inbox({ limit: 10 });
  assert.equal(inbox.ok, true);
  assert.ok(Array.isArray(inbox.conversations));
  const summary = inbox.conversations.find((item) => item.nativeId === 'peer-subscribe');
  assert.ok(summary, '入站会话必须出现在收件箱');

  const detail = await client.conversation(summary.id, { limit: 10 });
  assert.equal(detail.ok, true);
  assert.equal(detail.connection.providerId, stack.inboundChannelId);
  assert.equal(detail.connection.accountId, stack.inboundAccountId);
  assert.ok(detail.messages.some((message) => message.direction === 'inbound'));
  log(`[test] 会话 ${summary.id} 消息数 ${detail.messages.length}`);
});

// ---- 发送侧：upload / 幂等键 / AMS segments 透传（真实 AllBot） ------------

// 1x1 PNG，与 outbound-parity.test.mjs 使用同一份测试图。
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('upload：JSON(base64) 上传返回 uploadId / url / size', async () => {
  const bytes = Buffer.from(TINY_PNG, 'base64');
  const result = await client.upload({
    filename: 't2-client.png',
    mime: 'image/png',
    data: TINY_PNG,
    width: 1,
    height: 1,
  });
  assert.equal(result.ok, true);
  assert.match(result.upload.uploadId, /^upl_[0-9a-f-]{36}$/);
  assert.equal(result.upload.filename, 't2-client.png');
  assert.equal(result.upload.mime, 'image/png');
  assert.equal(result.upload.size, bytes.length);
  assert.equal(result.upload.width, 1);
  assert.equal(result.upload.height, 1);
  assert.match(result.upload.url, /^\/api\/media\/upl_/);
  log(`[test] upload ok uploadId=${result.upload.uploadId} size=${result.upload.size}`);
});

test('sendMessage：segments（image+uploadId）原样透传，AllBot 接受 AMS 段', async () => {
  const bytes = Buffer.from(TINY_PNG, 'base64');
  const upload = await client.upload({
    filename: 't2-segment.png',
    mime: 'image/png',
    data: TINY_PNG,
    width: 1,
    height: 1,
  });
  const peerId = `peer-segment-${Date.now()}`;
  const sent = await client.sendMessage({
    channel: stack.inboundChannelId,
    accountId: stack.inboundAccountId,
    peerId,
    segments: [
      { type: 'text', text: '图片段透传测试' },
      {
        type: 'image',
        media: {
          kind: 'uploadId',
          uploadId: upload.upload.uploadId,
          mime: 'image/png',
          size: bytes.length,
          width: 1,
          height: 1,
        },
      },
    ],
  });
  assert.equal(sent.ok, true, `发送失败：${sent.code ?? ''}`);
  assert.ok(sent.commandId, '必须返回 commandId');
  assert.ok(sent.messageId, '必须返回 messageId');
  assert.equal(sent.replay, false);
  log(`[test] segments 发送 ok messageId=${sent.messageId} conversation=${sent.conversationId}`);
});

test('sendMessage：idempotencyKey 透传，同键重发命中重放', async () => {
  const idempotencyKey = `test-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const request = {
    channel: stack.inboundChannelId,
    accountId: stack.inboundAccountId,
    peerId: `peer-idem-${Date.now()}`,
    text: '幂等透传测试',
    idempotencyKey,
  };
  const first = await client.sendMessage(request);
  assert.equal(first.ok, true);
  assert.ok(first.commandId);
  assert.ok(first.messageId);
  assert.equal(first.replay, false);

  const second = await client.sendMessage(request);
  assert.equal(second.replay, true, '同一 idempotencyKey 必须命中 AllBot 重放');
  assert.equal(second.commandId, first.commandId);
  assert.equal(second.messageId, first.messageId);
  log(`[test] idempotency replay ok command=${first.commandId} message=${first.messageId}`);
});

test('sendMessage：replyTo（mode=quote）指向有平台回执的消息 → 被接受且引用原样保留', async () => {
  const nativeId = `live-quote-${Date.now()}`;
  const peerId = `peer-quote-${Date.now()}`;
  const inbound = await postInbound(stack, {
    messageId: nativeId,
    nativeId,
    sessionId: peerId,
    sender: { id: peerId, name: '引用测试' },
    text: '被引用的入站消息',
    direction: 'inbound',
  });
  assert.equal(inbound.status, 200, `入站 POST 失败：${inbound.text}`);

  const summary = await waitFor(async () => {
    const box = await client.inbox({ limit: 20 });
    return (box.conversations ?? []).find((item) => item.nativeId === peerId) ?? null;
  }, { timeoutMs: 15000, intervalMs: 300, label: '引用测试会话出现在收件箱' });
  const detail = await client.conversation(summary.id, { limit: 10 });
  const target = (detail.messages ?? []).find(
    (message) => message.direction === 'inbound' && message.text === '被引用的入站消息',
  );
  assert.ok(target, '入站消息必须在会话时间线里');
  assert.equal(target.nativeId, nativeId, '入站消息必须带平台 nativeId（原生引用依赖它）');

  const sent = await client.sendMessage({
    conversationId: summary.id,
    text: '引用回复测试',
    replyTo: { messageId: target.messageId, mode: 'quote' },
  });
  assert.equal(sent.ok, true, `引用发送失败：${sent.code ?? ''}`);
  assert.ok(sent.messageId);
  assert.ok(sent.commandId);

  const stored = await waitFor(async () => {
    const current = await client.conversation(summary.id, { limit: 10 });
    return (current.messages ?? []).find((message) => message.messageId === sent.messageId) ?? null;
  }, { timeoutMs: 15000, intervalMs: 300, label: '引用回复出现在时间线' });
  assert.equal(stored.replyTo?.messageId, target.messageId, '引用目标必须保留，不能被降级或丢弃');
  assert.equal(stored.replyTo?.mode, 'quote');
  log(`[test] replyTo 透传 ok replyTo.messageId=${stored.replyTo?.messageId}`);
});

test('凭证落盘且可复用登录', async () => {
  const { existsSync } = await import('node:fs');
  const credentialsPath = client.credentialsPath;
  assert.ok(existsSync(credentialsPath), `凭证文件必须存在：${credentialsPath}`);

  const second = createAllBotClient(
    { allbot: { baseUrl: stack.baseUrl }, runtimeDir: path.dirname(credentialsPath) },
    null,
  );
  await second.ensureSession();
  const me = await second.get('/api/auth/me');
  assert.equal(me.ok, true);
  second.close();
  log(`[test] 重启后用 ${credentialsPath} 复用了会话`);
});
