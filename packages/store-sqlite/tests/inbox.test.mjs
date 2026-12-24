// 收件箱查询：会话摘要、用户过滤与事件游标。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../index.js';

function setup() {
  let nowMs = 1_000_000;
  const store = openStore({ now: () => nowMs });
  return {
    store,
    now: () => nowMs,
    advance(ms) { nowMs += ms; },
    cleanup() { store.close(); },
  };
}

function inbound(store, {
  tenantId = 'default',
  userId = 'default',
  providerId = 'http',
  accountId = 'acct-1',
  peerId = 'peer-1',
  messageId = 'msg-1',
  text = 'hello',
  kind = 'dm',
} = {}) {
  return store.recordInbound({
    tenantId,
    userId,
    providerId,
    accountId,
    conversation: { kind, nativeId: peerId },
    message: { nativeId: messageId, text, senderName: 'Peer' },
  });
}

test('收件箱：native MediaRef 落库时归一到真实 connectionId', () => {
  const ctx = setup();
  try {
    const result = ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      conversation: { kind: 'dm', nativeId: 'peer-native' },
      message: {
        nativeId: 'msg-native',
        direction: 'inbound',
        segments: [{
          type: 'image',
          media: {
            kind: 'native',
            native: { platform: 'http', connectionId: 'wrong', id: 'media-1' },
          },
        }],
        media: [{
          kind: 'native',
          native: { platform: 'http', connectionId: 'wrong', id: 'media-1' },
        }],
      },
    });
    assert.equal(result.ok, true);
    const connection = ctx.store.getConnectionByAccount({ providerId: 'http', accountId: 'acct-1' });
    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    const [message] = ctx.store.listMessages({ tenantId: 'default', conversationId: summary.id });
    assert.equal(message.segments[0].media.native.connectionId, connection.id);
    assert.equal(message.media[0].native.connectionId, connection.id);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：replyTo 与 extensions 落库，事件 data 是完整 AMS Message', () => {
  const ctx = setup();
  try {
    const replyTo = { messageId: 'm-0', nativeMessageId: 'n-0', mode: 'quote' };
    const extensions = {
      'http.trace': { description: '回调追踪 ID，用于和平台日志对齐', value: { traceId: 't-1' } },
    };
    const result = ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      conversation: { kind: 'dm', nativeId: 'peer-x' },
      message: {
        nativeId: 'msg-x',
        direction: 'inbound',
        senderId: 'peer-x',
        senderName: 'Peer',
        text: '带引用',
        segments: [{ type: 'text', text: '带引用' }],
        replyTo,
        extensions,
      },
    });

    const [message] = ctx.store.listMessages({ tenantId: 'default', conversationId: result.conversationId });
    assert.deepEqual(message.replyTo, replyTo);
    assert.deepEqual(message.extensions, extensions);

    const created = ctx.store.listEvents({ tenantId: 'default', limit: 10 })
      .find((event) => event.eventType === 'message.created');
    assert.equal(created.payload.data.protocolVersion, '1.0');
    assert.equal(created.payload.data.messageId, message.id);
    assert.equal(created.payload.data.nativeId, 'msg-x');
    assert.equal(created.payload.data.sender.isSelf, false);
    assert.equal(created.payload.data.text, '带引用');
    assert.deepEqual(created.payload.data.replyTo, replyTo);
    assert.deepEqual(created.payload.data.extensions, extensions);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：按同会话同发送者回填 openDingTalkId', () => {
  const ctx = setup();
  try {
    const first = ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'dingtalk',
      accountId: 'ding-1',
      conversation: { kind: 'group', nativeId: 'cid-group' },
      message: {
        nativeId: 'old-msg',
        senderId: 'staff-1',
        senderName: '张三',
        text: '旧消息',
        segments: [{ type: 'text', text: '旧消息' }],
      },
    });
    ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'dingtalk',
      accountId: 'ding-1',
      conversation: { kind: 'group', nativeId: 'cid-group' },
      message: {
        nativeId: 'new-msg',
        senderId: 'staff-1',
        senderName: '张三',
        text: '新消息',
        segments: [{ type: 'text', text: '新消息' }],
        extensions: {
          'dingtalk.sender': {
            description: '钉钉发送者 openDingTalkId 与 staffId，供原生引用回复使用',
            value: { openDingTalkId: '$:open-1', staffId: 'staff-1' },
            visibility: 'private',
          },
        },
      },
    });

    const openId = ctx.store.findSenderOpenDingTalkId({
      tenantId: 'default',
      conversationId: first.conversationId,
      senderId: 'staff-1',
    });
    assert.equal(openId, '$:open-1');
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：出站回复也发 message.created 且 data 为 AMS Message', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-1', text: '你好' });
    ctx.advance(1000);
    const sent = ctx.store.recordOutbound({
      tenantId: 'default',
      conversationId: first.conversationId,
      nativeId: 'out-1',
      text: '收到',
      senderName: '我',
    });
    assert.equal(sent.ok, true);

    const event = ctx.store.listEvents({ tenantId: 'default', limit: 10 })
      .find((item) => item.eventType === 'message.created' && item.messageId === sent.messageId);
    assert.ok(event);
    assert.equal(event.payload.source.channelId, 'http');
    assert.equal(event.payload.data.direction, 'outbound');
    assert.equal(event.payload.data.sender.isSelf, true);
    assert.equal(event.payload.data.sender.name, '我');
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：会话摘要包含渠道、账号与最后一条消息', () => {
  const ctx = setup();
  try {
    const result = inbound(ctx.store, { text: '第一条' });
    ctx.advance(1000);
    inbound(ctx.store, { messageId: 'msg-2', text: '第二条' });

    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.equal(summary.id, result.conversationId);
    assert.equal(summary.providerId, 'http');
    assert.equal(summary.accountId, 'acct-1');
    assert.equal(summary.nativeId, 'peer-1');
    assert.equal(summary.lastMessage.text, '第二条');
    assert.equal(summary.lastMessage.senderName, 'Peer');
    assert.equal(summary.peerName, 'Peer');
    assert.equal(summary.lastMessageAt, ctx.now());
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：最后一条是出站回复时仍保留对方昵称', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-1', text: '你好' });
    ctx.advance(1000);
    ctx.store.recordOutbound({
      tenantId: 'default',
      conversationId: first.conversationId,
      nativeId: 'out-1',
      text: '收到',
      senderName: '我',
    });

    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.equal(summary.lastMessage.direction, 'outbound');
    assert.equal(summary.peerName, 'Peer');
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：按最后消息时间倒序并支持 limit', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { peerId: 'older', messageId: 'm-old', text: 'old' });
    ctx.advance(5000);
    inbound(ctx.store, { peerId: 'newer', messageId: 'm-new', text: 'new' });

    const all = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.deepEqual(all.map((item) => item.nativeId), ['newer', 'older']);

    const limited = ctx.store.listConversationSummaries({ tenantId: 'default', limit: 1 });
    assert.deepEqual(limited.map((item) => item.nativeId), ['newer']);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：按用户过滤会话', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { userId: 'u1', accountId: 'a1', peerId: 'peer-u1', messageId: 'm1', text: 'u1' });
    inbound(ctx.store, { userId: 'u2', accountId: 'a2', peerId: 'peer-u2', messageId: 'm2', text: 'u2' });

    const u1 = ctx.store.listConversationSummaries({ tenantId: 'default', userId: 'u1' });
    const u2 = ctx.store.listConversationSummaries({ tenantId: 'default', userId: 'u2' });
    assert.deepEqual(u1.map((item) => item.nativeId), ['peer-u1']);
    assert.equal(u1[0].lastMessage.text, 'u1');
    assert.deepEqual(u2.map((item) => item.nativeId), ['peer-u2']);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：跨租户不可见', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { tenantId: 'tenant-a', peerId: 'same-peer', messageId: 'm-a' });
    inbound(ctx.store, { tenantId: 'tenant-b', peerId: 'same-peer', messageId: 'm-b' });

    const a = ctx.store.listConversationSummaries({ tenantId: 'tenant-a' });
    const b = ctx.store.listConversationSummaries({ tenantId: 'tenant-b' });
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.notEqual(a[0].id, b[0].id);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：事件游标按用户与租户计算', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { userId: 'u1', accountId: 'a1', messageId: 'm1' });
    inbound(ctx.store, { userId: 'u2', accountId: 'a2', messageId: 'm2' });

    assert.equal(ctx.store.latestEventCursor({ tenantId: 'default' }), 2);
    assert.equal(ctx.store.latestEventCursor({ tenantId: 'default', userId: 'u1' }), 1);
    assert.equal(ctx.store.latestEventCursor({ tenantId: 'default', userId: 'u2' }), 2);
    assert.equal(ctx.store.latestEventCursor({ tenantId: 'other' }), 0);

    const events = ctx.store.listEvents({ tenantId: 'default', userId: 'u2', afterCursor: 0 });
    assert.equal(events.length, 1);
    assert.equal(events[0].cursor, 2);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：出站消息写入 messages 与 event_log', () => {
  const ctx = setup();
  try {
    const seeded = inbound(ctx.store, { text: '来' });
    const before = ctx.store.latestEventCursor({ tenantId: 'default' });
    ctx.advance(1000);

    const result = ctx.store.recordOutbound({
      tenantId: 'default',
      conversationId: seeded.conversationId,
      nativeId: 'command-1',
      text: '回',
      senderId: 'default',
      senderName: '我',
    });
    assert.equal(result.ok, true);

    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: seeded.conversationId,
    });
    assert.equal(messages.length, 2);
    assert.equal(messages[1].direction, 'outbound');
    assert.equal(messages[1].text, '回');
    assert.equal(ctx.store.latestEventCursor({ tenantId: 'default' }), before + 1);

    const duplicate = ctx.store.recordOutbound({
      tenantId: 'default',
      conversationId: seeded.conversationId,
      nativeId: 'command-1',
      text: '回',
    });
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.duplicate, true);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：空库返回空列表与游标 0', () => {
  const ctx = setup();
  try {
    assert.deepEqual(ctx.store.listConversationSummaries({ tenantId: 'default' }), []);
    assert.equal(ctx.store.latestEventCursor({ tenantId: 'default' }), 0);
    assert.deepEqual(ctx.store.listEvents({ tenantId: 'default', userId: 'default' }), []);
  } finally {
    ctx.cleanup();
  }
});

test('会话名：provider 补名后写入摘要并优先于历史消息', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-1', text: '你好' });
    const saved = ctx.store.setConversationPeerName({
      tenantId: 'default',
      conversationId: first.conversationId,
      peerName: '补全昵称',
    });
    assert.equal(saved.ok, true);

    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.equal(summary.peerName, '补全昵称');
  } finally {
    ctx.cleanup();
  }
});

test('会话名：列出没有昵称的会话供启动补全', () => {
  const ctx = setup();
  try {
    const named = ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      message: { nativeId: 'm-1', text: 'hi', senderName: null },
    });
    const missing = ctx.store.listConversationsMissingPeerName({ tenantId: 'default' });
    assert.deepEqual(missing.map((row) => row.id), [named.conversationId]);
    assert.equal(missing[0].providerId, 'http');
    assert.equal(missing[0].nativeId, 'peer-1');

    ctx.store.setConversationPeerName({
      tenantId: 'default',
      conversationId: named.conversationId,
      peerName: 'Peer',
    });
    assert.deepEqual(ctx.store.listConversationsMissingPeerName({ tenantId: 'default' }), []);
  } finally {
    ctx.cleanup();
  }
});

test('会话名：provider 用 ID 回退时不写入昵称', () => {
  const ctx = setup();
  try {
    const result = ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      conversation: { kind: 'dm', nativeId: 'peer-9' },
      message: { nativeId: 'm-1', text: 'hi', senderId: 'peer-9', senderName: 'peer-9' },
    });
    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.equal(summary.peerName, 'peer-9');
    const missing = ctx.store.listConversationsMissingPeerName({ tenantId: 'default' });
    assert.equal(missing[0]?.id, result.conversationId);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：kook 自身回显先于出站完成到达时合并为一条', () => {
  const ctx = setup();
  try {
    const connection = ctx.store.ensureConnection({
      tenantId: 'default',
      userId: 'default',
      providerId: 'kook',
      accountId: 'kook-main',
    });
    const conversation = ctx.store.ensureConversation({
      tenantId: 'default',
      connectionId: connection.id,
      kind: 'group',
      nativeId: 'channel-1',
    });
    const sent = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'web',
      idempotencyKey: 'kook-send-1',
      action: 'message.send',
      target: { connectionId: connection.id, conversationId: conversation.id },
      payload: { segments: [{ type: 'text', text: '我会的' }] },
      outboundMessage: { senderId: 'default', text: '我会的' },
    });
    const [attempt] = ctx.store.claimOutbox({ tenantId: 'default' });

    // KOOK 先回显机器人自己的消息，随后发送调用才返回 platformMessageId。
    ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'kook',
      accountId: 'kook-main',
      conversation: { kind: 'group', nativeId: 'channel-1' },
      message: {
        nativeId: 'platform-kook-1',
        direction: 'outbound',
        senderId: '2524042684',
        senderName: '阿斯顿撒',
        text: '我会的',
      },
    });
    ctx.store.completeAttempt({
      commandId: sent.commandId,
      attemptNo: attempt.attemptNo,
      ok: true,
      platformMessageId: 'platform-kook-1',
    });

    const rows = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: conversation.id,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, sent.messageId);
    assert.equal(rows[0].nativeId, 'platform-kook-1');
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：出站消息带 Outbox 投递状态', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'in-1', text: '你好' });
    const conversation = ctx.store.getConversationById({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    const { commandId } = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'web',
      idempotencyKey: 'send-1',
      action: 'message.send',
      target: { connectionId: conversation.connectionId, conversationId: conversation.id },
      payload: { text: '回复' },
    });
    ctx.store.claimOutbox({ tenantId: 'default' });
    ctx.store.completeAttempt({
      commandId,
      ok: false,
      error: 'send msg time limit',
      retryable: false,
      outcomeKnown: true,
    });
    ctx.store.recordOutbound({
      tenantId: 'default',
      conversationId: conversation.id,
      nativeId: commandId,
      text: '回复',
      senderName: '我',
    });

    const messages = ctx.store.listMessages({ tenantId: 'default', conversationId: conversation.id });
    const outbound = messages.find((message) => message.direction === 'outbound');
    assert.equal(outbound.delivery.status, 'failed');
    assert.equal(outbound.delivery.error, 'send msg time limit');
  } finally {
    ctx.cleanup();
  }
});

test('换绑合并：孤儿连接的会话并回当前账号，消息不丢', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { providerId: 'dingtalk', accountId: 'old', peerId: 'p1', messageId: 'm1', text: '旧消息一' });
    ctx.advance(1000);
    inbound(ctx.store, { providerId: 'dingtalk', accountId: 'old', peerId: 'p2', messageId: 'm2', text: '旧消息二' });
    ctx.advance(1000);
    inbound(ctx.store, { providerId: 'dingtalk', accountId: 'new', peerId: 'p1', messageId: 'm3', text: '新消息' });

    const oldConnection = ctx.store.getConnectionByAccount({ providerId: 'dingtalk', accountId: 'old' });
    const oldP2 = ctx.store.listConversationSummaries({ tenantId: 'default' })
      .find((summary) => summary.nativeId === 'p2');
    const queued = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'test',
      idempotencyKey: 'rebind-outbox-1',
      action: 'message.send',
      target: { connectionId: oldConnection.id, conversationId: oldP2.id },
      payload: { segments: [{ type: 'text', text: '换绑前排队' }] },
    });
    assert.equal(queued.ok, true);

    const result = ctx.store.mergeOrphanedConnections({ providerId: 'dingtalk', accountIds: ['new'] });
    assert.equal(result.ok, true);
    assert.equal(result.merged, 2);
    assert.equal(result.connections, 1);

    const summaries = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.equal(summaries.length, 2);
    assert.ok(summaries.every((summary) => summary.accountId === 'new'));

    const p1 = summaries.find((summary) => summary.nativeId === 'p1');
    const messages = ctx.store.listMessages({ tenantId: 'default', conversationId: p1.id });
    assert.equal(messages.length, 2);
    assert.deepEqual(messages.map((message) => message.text), ['旧消息一', '新消息']);

    const migrated = ctx.store.listOutbox({ tenantId: 'default' })
      .find((row) => row.commandId === queued.commandId);
    assert.equal(migrated.connectionId, ctx.store.getConnectionByAccount({ providerId: 'dingtalk', accountId: 'new' }).id);
  } finally {
    ctx.cleanup();
  }
});

test('换绑合并：新账号还没有连接时先建连接再并入', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { providerId: 'onebot', accountId: 'old', peerId: 'p1', messageId: 'm1', text: '旧消息' });
    assert.equal(ctx.store.getConnectionByAccount({ providerId: 'onebot', accountId: 'new' }), null);

    const result = ctx.store.mergeOrphanedConnections({ providerId: 'onebot', accountIds: ['new'] });
    assert.equal(result.merged, 1);
    const summaries = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.ok(summaries.every((summary) => summary.accountId === 'new'));
    assert.ok(ctx.store.getConnectionByAccount({ providerId: 'onebot', accountId: 'new' }));
  } finally {
    ctx.cleanup();
  }
});

test('换绑合并：同时有多个在用账号时不动数据', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { providerId: 'dingtalk', accountId: 'old', peerId: 'p1', messageId: 'm1' });
    inbound(ctx.store, { providerId: 'dingtalk', accountId: 'a', peerId: 'p2', messageId: 'm2' });
    inbound(ctx.store, { providerId: 'dingtalk', accountId: 'b', peerId: 'p3', messageId: 'm3' });

    const result = ctx.store.mergeOrphanedConnections({ providerId: 'dingtalk', accountIds: ['a', 'b'] });
    assert.equal(result.merged, 0);
    assert.equal(result.skipped, 'AMBIGUOUS');
    assert.equal(ctx.store.listConversationSummaries({ tenantId: 'default' }).length, 3);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：message.deleted 给对应消息补 deletedAt', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-1', text: '说错的话' });
    ctx.advance(1000);
    inbound(ctx.store, { messageId: 'm-2', text: '还在' });
    ctx.advance(1000);

    const recalled = ctx.store.recordEvent({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      eventId: 'recall-m-1',
      eventType: 'message.deleted',
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      messageRef: { nativeId: 'm-1' },
      occurredAt: '2026-12-11T10:00:00.000Z',
    });
    assert.equal(recalled.ok, true);
    assert.equal(recalled.messageId, first.messageId);

    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    assert.equal(messages[0].deletedAt, '2026-12-11T10:00:00.000Z');
    // 墓碑只加标记，原消息内容仍然保留，由展示层决定是否隐藏。
    assert.equal(messages[0].text, '说错的话');
    assert.equal(messages[1].deletedAt, undefined);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：最后一条消息撤回后摘要带 deletedAt', () => {
  const ctx = setup();
  try {
    inbound(ctx.store, { messageId: 'm-1', text: '最后一条' });
    ctx.store.recordEvent({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      eventId: 'recall-last',
      eventType: 'message.deleted',
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      messageRef: { nativeId: 'm-1' },
      occurredAt: '2026-12-11T10:00:00.000Z',
    });
    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    assert.equal(summary.lastMessage.deletedAt, '2026-12-11T10:00:00.000Z');
  } finally {
    ctx.cleanup();
  }
});

test('消息列表：超过 limit 时返回最新消息并保持时间正序', () => {
  const ctx = setup();
  try {
    for (let index = 1; index <= 60; index += 1) {
      inbound(ctx.store, { messageId: `m-${index}`, text: `消息 ${index}` });
      ctx.advance(1000);
    }
    const [summary] = ctx.store.listConversationSummaries({ tenantId: 'default' });
    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: summary.id,
      limit: 50,
    });
    assert.equal(messages.length, 50);
    assert.equal(messages[0].text, '消息 11');
    assert.equal(messages[49].text, '消息 60');
  } finally {
    ctx.cleanup();
  }
});

test('事件：没有 conversation 时按 messageRef 反查消息与会话', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-ref', text: '待撤回' });
    const result = ctx.store.recordEvent({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'acct-1',
      eventId: 'recall-by-ref',
      eventType: 'message.deleted',
      messageRef: { nativeId: 'm-ref' },
      occurredAt: '2026-12-11T10:00:00.000Z',
    });
    assert.equal(result.ok, true);
    assert.equal(result.messageId, first.messageId);
    assert.equal(result.conversationId, first.conversationId);

    const messages = ctx.store.listMessages({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    assert.equal(messages[0].deletedAt, '2026-12-11T10:00:00.000Z');
  } finally {
    ctx.cleanup();
  }
});

function enqueueOutbound(store, conversation, { key, text = '回复' }) {
  return store.enqueueCommand({
    tenantId: 'default',
    botAppId: 'test-delivery',
    idempotencyKey: key,
    action: 'message.send',
    target: { connectionId: conversation.connectionId, conversationId: conversation.id },
    payload: { segments: [{ type: 'text', text }] },
    outboundMessage: { senderId: 'default', senderName: '我', text },
  });
}

test('收件箱：delivery 暴露最近一次成功 attempt 的 note/nativeQuote', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-delivery', text: '你好' });
    const conversation = ctx.store.getConversationById({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    const { commandId } = enqueueOutbound(ctx.store, conversation, { key: 'delivery-1' });
    ctx.store.claimOutbox({ tenantId: 'default' });
    ctx.store.completeAttempt({
      commandId,
      ok: true,
      platformMessageId: 'p-quote-9',
      note: 'rpa_native_quote',
      nativeQuote: true,
    });

    const messages = ctx.store.listMessages({ tenantId: 'default', conversationId: conversation.id });
    const outbound = messages.find((message) => message.direction === 'outbound');
    assert.deepEqual(outbound.delivery, {
      status: 'submitted',
      error: null,
      note: 'rpa_native_quote',
      nativeQuote: true,
    });
    assert.deepEqual(
      ctx.store.getMessageById({ tenantId: 'default', messageId: outbound.id }).delivery,
      outbound.delivery,
    );
    const detail = ctx.store.getCommand({ tenantId: 'default', commandId });
    assert.equal(detail.attempts[0].result.note, 'rpa_native_quote');
    assert.equal(detail.attempts[0].result.nativeQuote, true);
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：失败 attempt 不暴露 note/nativeQuote，重试成功后取最新成功 attempt', () => {
  const ctx = setup();
  try {
    const first = inbound(ctx.store, { messageId: 'm-retry', text: '你好' });
    const conversation = ctx.store.getConversationById({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    const { commandId } = enqueueOutbound(ctx.store, conversation, { key: 'delivery-retry' });
    ctx.store.claimOutbox({ tenantId: 'default' });
    ctx.store.completeAttempt({
      commandId,
      ok: false,
      error: 'RPA_QUOTE_FAILED',
      retryable: true,
      outcomeKnown: true,
      note: 'stale_note',
      nativeQuote: false,
    });

    let messages = ctx.store.listMessages({ tenantId: 'default', conversationId: conversation.id });
    assert.deepEqual(
      messages.find((message) => message.direction === 'outbound').delivery,
      { status: 'retry_wait', error: 'RPA_QUOTE_FAILED' },
    );

    ctx.advance(1000);
    ctx.store.claimOutbox({ tenantId: 'default' });
    ctx.store.completeAttempt({
      commandId,
      ok: true,
      platformMessageId: 'p-quote-10',
      note: 'rpa_native_quote',
      nativeQuote: true,
    });

    messages = ctx.store.listMessages({ tenantId: 'default', conversationId: conversation.id });
    assert.deepEqual(
      messages.find((message) => message.direction === 'outbound').delivery,
      {
        status: 'submitted',
        error: null,
        note: 'rpa_native_quote',
        nativeQuote: true,
      },
    );
  } finally {
    ctx.cleanup();
  }
});

test('收件箱：旧库 result_json 缺 note/nativeQuote 时 delivery 保持旧形状', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-delivery-'));
  const path = join(dir, 'legacy.db');
  let store;
  try {
    store = openStore({ path, now: () => 1_000_000 });
    const first = inbound(store, { messageId: 'm-legacy', text: '你好' });
    const conversation = store.getConversationById({
      tenantId: 'default',
      conversationId: first.conversationId,
    });
    const { commandId } = enqueueOutbound(store, conversation, { key: 'legacy-1' });
    store.claimOutbox({ tenantId: 'default' });
    store.completeAttempt({
      commandId,
      ok: true,
      platformMessageId: 'legacy-p',
      note: 'rpa_native_quote',
      nativeQuote: true,
    });
    store.close();

    // 模拟旧版本写入的 result_json：只有既有字段，没有 note/nativeQuote。
    const db = new DatabaseSync(path);
    try {
      db.prepare('UPDATE attempts SET result_json = ? WHERE command_id = ?').run(
        JSON.stringify({
          ok: true,
          platformMessageId: 'legacy-p',
          error: null,
          retryable: false,
          outcomeKnown: true,
          retryAfterMs: 0,
        }),
        commandId,
      );
    } finally {
      db.close();
    }

    store = openStore({ path });
    const messages = store.listMessages({ tenantId: 'default', conversationId: conversation.id });
    const outbound = messages.find((message) => message.direction === 'outbound');
    assert.deepEqual(outbound.delivery, { status: 'submitted', error: null });
    assert.deepEqual(
      store.getMessageById({ tenantId: 'default', messageId: outbound.id }).delivery,
      { status: 'submitted', error: null },
    );
  } finally {
    try { store?.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
