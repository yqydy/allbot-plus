// 实时事件链路（WP-REALTIME）：
// - summaryFor 在缓存 miss / 摘要不完整时必须回读索引或会话详情，不能产出
//   inbox_id=0 / meta.sender=会话 uuid 的退化 conversation 快照；
// - message.created 仍推送消息本身，失败时不把原始上游载荷当正常事件；
// - command.status → message.updated 保留源头自定义投递备注（如 rpa_native_quote）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const eventsUrl = pathToFileURL(path.join(adapterSrc, 'routes', 'events.mjs')).href;
const mapUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'map.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;
const { createEventHub } = await import(eventsUrl);
const { inboxIdFor, inboxUuid } = await import(mapUrl);
const { openStore } = await import(storeUrl);

const silentLog = { info() {}, warn() {}, error() {} };
const CONV_A = '11111111-1111-4111-8111-111111111111';
const CONV_B = '22222222-2222-4222-8222-222222222222';
const MSG_A = '33333333-3333-4333-8333-333333333333';
const MSG_B = '44444444-4444-4444-8444-444444444444';
const MSG_B2 = '55555555-5555-4555-8555-555555555555';
const NOW_ISO = '2026-12-15T08:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const NOW_SEC = Math.floor(NOW_MS / 1000);

function summaryFixture(overrides = {}) {
  return {
    id: CONV_A,
    providerId: 'x-test',
    accountId: 'local',
    connectionId: 'conn-1',
    kind: 'dm',
    nativeId: 'peer-a',
    peerId: 'peer-a',
    peerName: '示例用户甲',
    createdAt: '2026-12-15T07:00:00.000Z',
    lastMessageAt: NOW_ISO,
    lastMessage: {
      messageId: MSG_A,
      text: '示例消息',
      direction: 'inbound',
      senderName: '示例用户甲',
      occurredAt: NOW_ISO,
      receivedAt: NOW_ISO,
      segments: [{ type: 'text', text: '示例消息' }],
    },
    ...overrides,
  };
}

function messageData({
  messageUuid = MSG_A,
  conversationUuid = CONV_A,
  direction = 'inbound',
  senderId = 'peer-a',
  senderName = '示例用户甲',
  text = '示例消息',
  occurredAt = NOW_ISO,
  delivery,
  segments,
  replyTo = null,
} = {}) {
  return {
    protocolVersion: '1.0',
    messageId: messageUuid,
    nativeId: `native-${messageUuid}`,
    direction,
    connectionId: 'conn-1',
    conversation: {
      conversationId: conversationUuid,
      kind: 'dm',
      nativeId: direction === 'outbound' ? 'peer-a' : (senderId === 'self' ? 'peer-a' : senderId),
      threadId: null,
    },
    sender: {
      senderId,
      ...(senderId && senderId !== 'self' ? { nativeId: senderId } : {}),
      ...(senderName ? { name: senderName } : {}),
      isSelf: direction === 'outbound',
      type: 'user',
    },
    segments: segments ?? [{ type: 'text', text }],
    text,
    replyTo,
    occurredAt,
    receivedAt: occurredAt,
    ...(delivery === undefined ? {} : { delivery }),
    extensions: {},
    rawRef: null,
  };
}

function messageCreatedEnvelope({
  eventId,
  conversationUuid = CONV_A,
  messageUuid = MSG_A,
  ...messageOptions
} = {}) {
  return {
    event: 'message.created',
    eventId,
    data: {
      protocolVersion: '1.0',
      eventId: `evt-${eventId}`,
      eventType: 'message.created',
      source: { channelId: 'x-test', connectionId: 'conn-1' },
      occurredAt: messageOptions.occurredAt ?? NOW_ISO,
      receivedAt: messageOptions.occurredAt ?? NOW_ISO,
      cursor: eventId,
      conversationId: conversationUuid,
      messageId: messageUuid,
      data: messageData({ messageUuid, conversationUuid, ...messageOptions }),
    },
  };
}

function commandStatusEnvelope({
  eventId,
  conversationUuid = CONV_A,
  messageUuid = MSG_A,
  commandId,
  status,
  error,
} = {}) {
  return {
    event: 'command.status',
    eventId,
    data: {
      protocolVersion: '1.0',
      eventType: 'command.status',
      eventId: `cmd-evt-${eventId}`,
      conversationId: conversationUuid,
      messageId: messageUuid,
      source: { channelId: 'x-test', connectionId: 'conn-1' },
      data: {
        ...(commandId ? { commandId } : {}),
        messageId: messageUuid,
        status,
        ...(error === undefined ? {} : { error: { code: error } }),
      },
    },
  };
}

function readHubEvents(hub, after = 0) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const req = {
      headers: { accept: 'application/json' },
      query: { wait: '0', after: String(after) },
      on() {},
    };
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.status = status;
        this.headers = headers;
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        this.writableEnded = true;
        try {
          resolve({
            status: this.status,
            headers: this.headers,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        } catch (error) {
          reject(error);
        }
      },
    };
    Promise.resolve(hub.handleEvents(req, res)).catch(reject);
  });
}

function stubAllBot(overrides = {}) {
  return {
    inbox: async () => ({ ok: true, conversations: [] }),
    conversation: async () => {
      throw new Error('conversation detail should not be read');
    },
    subscribe: () => ({ connected: false, stop() {} }),
    ...overrides,
  };
}

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'wp-realtime-events-'));
  store = openStore(dir);
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const expectedInboxId = () => store.idMap('inbox', inboxUuid('x-test', 'local'));

test('message.created 在 TTL 内缓存 miss 时强制回读索引，会话快照字段完整', async () => {
  const otherSummary = summaryFixture({
    id: CONV_A,
    nativeId: 'peer-a',
    peerId: 'peer-a',
    peerName: '示例用户甲',
  });
  const targetSummary = summaryFixture({
    id: CONV_B,
    nativeId: 'peer-b',
    peerId: 'peer-b',
    peerName: '示例用户乙',
    lastMessage: {
      messageId: MSG_B,
      text: '首条消息',
      direction: 'inbound',
      senderName: '示例用户乙',
      occurredAt: NOW_ISO,
      receivedAt: NOW_ISO,
      segments: [{ type: 'text', text: '首条消息' }],
    },
  });
  let inboxCalls = 0;
  let detailCalls = 0;
  const hub = createEventHub({
    store,
    log: silentLog,
    allbot: stubAllBot({
      inbox: async () => {
        inboxCalls += 1;
        return {
          ok: true,
          conversations: inboxCalls === 1 ? [otherSummary] : [otherSummary, targetSummary],
        };
      },
      conversation: async () => {
        detailCalls += 1;
        throw new Error('摘要回读成功时不应读到详情');
      },
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_A,
      messageUuid: MSG_A,
    }));
    await hub.inject(messageCreatedEnvelope({
      eventId: 2,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      senderId: 'peer-b',
      senderName: '示例用户乙',
      text: '首条消息',
    }));
    const { json } = await readHubEvents(hub, 1);
    const event = json.events.find((item) => item.eventId === 2);
    assert.ok(event, '目标 message.created 必须被推送');
    assert.equal(event.type, 'message.created');
    assert.equal(inboxCalls, 2, 'TTL 内 miss 必须触发一次强制回读，且仅一次');
    assert.equal(detailCalls, 0, '索引回读成功时不应再回读会话详情');

    const conversation = event.data.conversation;
    assert.ok(conversation, '首次出现的会话必须带完整 conversation 快照');
    assert.equal(conversation.uuid, CONV_B);
    assert.equal(conversation.id, store.idMap('conversation', CONV_B));
    assert.equal(conversation.inbox_id, expectedInboxId());
    assert.ok(conversation.inbox_id > 0, 'inbox_id 不允许退化成 0');
    assert.equal(conversation.inbox_id, inboxIdFor(targetSummary, store));
    assert.equal(conversation.status, 'open');
    assert.equal(conversation.meta.sender.name, '示例用户乙');
    assert.equal(conversation.meta.sender.identifier, 'peer-b');
    // 入站消息且该会话从未标记已读：控制台按未读计（「未处理」= 未读会话）。
    assert.equal(conversation.unread_count, 1);
    assert.equal(conversation.last_activity_at, NOW_SEC);
    assert.equal(conversation.timestamp, NOW_SEC);
    assert.equal(conversation.last_message_at, NOW_SEC);
    assert.equal(conversation.updated_at, NOW_SEC);
    // 与列表接口一致的字段集合。
    for (const key of [
      'id', 'account_id', 'inbox_id', 'uuid', 'status', 'unread_count', 'labels',
      'priority', 'muted', 'snoozed_until', 'can_reply', 'created_at', 'updated_at',
      'timestamp', 'last_activity_at', 'last_message_at', 'additional_attributes',
      'custom_attributes', 'meta', 'messages',
    ]) {
      assert.ok(key in conversation, `conversation 缺少列表接口字段 ${key}`);
    }
    assert.equal(conversation.messages.length, 1);
    assert.equal(conversation.messages[0].content, '首条消息');
    // 内嵌消息与顶层 message 都带同一份 conversation，避免 UI 解包时丢快照。
    assert.deepEqual(event.data.message.conversation, conversation);
    assert.equal(event.data.message.conversation_id, conversation.id);
    assert.ok(event.data.message.id > 0);
  } finally {
    hub.stop();
  }
});

test('会话摘要仍缺失时回读 allbot.conversation，inbox_id 与 sender 不退化', async () => {
  let inboxCalls = 0;
  let detailCalls = 0;
  const hub = createEventHub({
    store,
    log: silentLog,
    allbot: stubAllBot({
      inbox: async () => {
        inboxCalls += 1;
        return { ok: true, conversations: [] };
      },
      conversation: async () => {
        detailCalls += 1;
        return {
          ok: true,
          conversation: {
            id: CONV_B,
            connectionId: 'conn-1',
            kind: 'dm',
            nativeId: 'peer-b',
            threadId: null,
          },
          connection: {
            providerId: 'x-test',
            accountId: 'local',
            connectionId: 'conn-1',
          },
          messages: [{
            messageId: MSG_B,
            direction: 'inbound',
            senderId: 'peer-b',
            senderName: '示例用户乙',
            text: '首条消息',
            segments: [{ type: 'text', text: '首条消息' }],
            occurredAt: NOW_ISO,
            receivedAt: NOW_ISO,
          }],
        };
      },
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      senderId: 'peer-b',
      senderName: '示例用户乙',
      text: '首条消息',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.created');
    assert.ok(event, 'message.created 事件本身不能被丢弃');
    assert.equal(inboxCalls, 1);
    assert.equal(detailCalls, 1, '摘要缺失时必须回读一次会话详情兜底');

    const conversation = event.data.conversation;
    assert.ok(conversation, '详情兜底后必须带 conversation 快照');
    assert.equal(conversation.inbox_id, expectedInboxId());
    assert.ok(conversation.inbox_id > 0);
    assert.equal(conversation.meta.sender.identifier, 'peer-b');
    assert.equal(conversation.meta.sender.name, '示例用户乙');
    assert.equal(conversation.last_activity_at, NOW_SEC);
    assert.equal(conversation.timestamp, NOW_SEC);
    assert.equal(conversation.messages.length, 1);
    assert.equal(conversation.messages[0].content, '首条消息');
    assert.deepEqual(event.data.message.conversation, conversation);
  } finally {
    hub.stop();
  }
});

test('摘要与详情都失败：仍推送消息事件，但不带退化的 conversation 快照', async () => {
  const warnings = [];
  const hub = createEventHub({
    store,
    log: { info() {}, warn: (line) => warnings.push(String(line)), error() {} },
    allbot: stubAllBot({
      inbox: async () => ({ ok: true, conversations: [] }),
      conversation: async () => {
        throw new Error('conversation read failed');
      },
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      senderId: 'peer-b',
      senderName: '示例用户乙',
      text: '首条消息',
    }));
    const { json } = await readHubEvents(hub, 0);
    const event = json.events.find((item) => item.type === 'message.created');
    assert.ok(event, '摘要失败不能丢消息事件本身');
    assert.equal(event.data.conversation, undefined, '摘要不可用时不能发 inbox_id=0 的退化快照');
    assert.equal(event.data.message.conversation, undefined);
    assert.equal(event.data.message.content, '首条消息');
    assert.ok(event.data.message.id > 0);
    assert.equal(event.data.conversation_id, store.idMap('conversation', CONV_B));
    assert.ok(
      warnings.some((line) => line.includes('会话摘要回读失败')),
      '详情回读失败必须记录告警',
    );
    assert.ok(
      warnings.some((line) => line.includes('缺少可用会话摘要')),
      '缺少可用摘要必须记录告警',
    );
  } finally {
    hub.stop();
  }
});

test('并发 miss 共用同一个在途索引回读请求（in-flight 合并）', async () => {
  const otherSummary = summaryFixture({ id: CONV_A });
  const targetSummary = summaryFixture({
    id: CONV_B,
    nativeId: 'peer-b',
    peerId: 'peer-b',
    peerName: '示例用户乙',
  });
  let inboxCalls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const hub = createEventHub({
    store,
    log: silentLog,
    allbot: stubAllBot({
      inbox: async () => {
        inboxCalls += 1;
        if (inboxCalls === 1) return { ok: true, conversations: [otherSummary] };
        await gate;
        return { ok: true, conversations: [otherSummary, targetSummary] };
      },
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_A,
      messageUuid: MSG_A,
    }));
    const first = hub.inject(messageCreatedEnvelope({
      eventId: 2,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      senderId: 'peer-b',
      senderName: '示例用户乙',
    }));
    const second = hub.inject(messageCreatedEnvelope({
      eventId: 3,
      conversationUuid: CONV_B,
      messageUuid: MSG_B2,
      senderId: 'peer-b',
      senderName: '示例用户乙',
      text: '第二条消息',
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(inboxCalls, 2, '两个并发 miss 只能触发一次回读');
    release();
    await Promise.all([first, second]);
    const { json } = await readHubEvents(hub, 1);
    const events = json.events.filter((item) => item.type === 'message.created');
    assert.equal(events.length, 2);
    for (const event of events) {
      assert.ok(event.data.conversation, '并发 miss 的事件都要拿到完整会话快照');
      assert.equal(event.data.conversation.inbox_id, expectedInboxId());
      assert.equal(event.data.conversation.meta.sender.identifier, 'peer-b');
    }
  } finally {
    hub.stop();
  }
});

test('事件映射异常时不把原始上游载荷当正常事件推送', async () => {
  const warnings = [];
  const throwingStore = {
    ...store,
    idMap(kind, key) {
      if (kind === 'conversation') throw new Error('id map exploded');
      return store.idMap(kind, key);
    },
  };
  const hub = createEventHub({
    store: throwingStore,
    log: { info() {}, warn: (line) => warnings.push(String(line)), error() {} },
    allbot: stubAllBot({
      inbox: async () => ({ ok: true, conversations: [summaryFixture()] }),
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_A,
      messageUuid: MSG_A,
    }));
    const { json } = await readHubEvents(hub, 0);
    assert.equal(json.events.length, 0, '映射失败不能把缺少 account_id 的原始载荷推给 UI');
    assert.ok(
      warnings.some((line) => line.includes('事件映射失败')),
      '映射失败必须记录告警',
    );
  } finally {
    hub.stop();
  }
});

test('command.status submitted 保留源头 rpa_native_quote，不覆盖成 accepted_unconfirmed', async () => {
  let conversationCalls = 0;
  const quoteSegments = [
    { type: 'text', text: '引用回复正文' },
    {
      type: 'custom',
      platform: 'douyin',
      schema: 'douyin.quote.v1',
      fallbackText: '[引用] 原文',
      data: { text: '原文' },
    },
  ];
  const hub = createEventHub({
    store,
    log: silentLog,
    allbot: stubAllBot({
      inbox: async () => ({ ok: true, conversations: [summaryFixture({ id: CONV_B })] }),
      conversation: async () => {
        conversationCalls += 1;
        throw new Error('本用例不需要回读');
      },
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      direction: 'outbound',
      senderId: 'self',
      senderName: '本地管理员',
      text: '引用回复正文',
      segments: quoteSegments,
      delivery: { status: 'submitted', error: null, note: 'rpa_native_quote' },
      replyTo: { messageId: 'quoted-target', nativeMessageId: 'quoted-native' },
    }));
    const created = await readHubEvents(hub, 0);
    const createdEvent = created.json.events.find((item) => item.type === 'message.created');
    assert.ok(createdEvent);
    assert.equal(
      createdEvent.data.message.content_attributes.console_delivery_note,
      'rpa_native_quote',
      'message.created 的源头 delivery.note 必须先经 map 进入事件缓存',
    );
    // 引用消息的 message.created 会为 replyTo 回读一次 quoted 预览；
    // 后续 command.status submitted 复用缓存，不应额外回读。
    const callsAfterCreate = conversationCalls;

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      status: 'submitted',
    }));
    const updated = await readHubEvents(hub, 1);
    const event = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'submitted');
    assert.equal(
      event.data.message.content_attributes.console_delivery_note,
      'rpa_native_quote',
      'submitted 重算不得把源头备注删除或改成 accepted_unconfirmed',
    );
    assert.notEqual(
      event.data.message.content_attributes.console_delivery_note,
      'accepted_unconfirmed',
    );
    assert.equal(event.data.message.content_attributes.console_delivery_error, undefined);
    assert.equal(conversationCalls, callsAfterCreate, 'command.status submitted 不应再回读会话');

    await hub.inject(commandStatusEnvelope({
      eventId: 3,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      status: 'failed',
      error: 'RPA_QUOTE_FAILED',
    }));
    const failed = await readHubEvents(hub, 2);
    const failedEvent = failed.json.events.find((item) => item.type === 'message.updated');
    assert.ok(failedEvent);
    assert.equal(failedEvent.data.message.status, 'failed');
    assert.equal(failedEvent.data.message.content_attributes.console_delivery, 'failed');
    assert.equal(
      failedEvent.data.message.content_attributes.console_delivery_error,
      'RPA_QUOTE_FAILED',
    );
    assert.equal(
      failedEvent.data.message.content_attributes.console_delivery_note,
      undefined,
      '失败时必须清掉成功备注',
    );
  } finally {
    hub.stop();
  }
});

test('command.status unknown+OUTCOME_UNKNOWN 不把源头 rpa_native_quote 覆盖成 accepted_unconfirmed', async () => {
  const quoteSegments = [
    { type: 'text', text: '引用回复正文' },
    {
      type: 'custom',
      platform: 'douyin',
      schema: 'douyin.quote.v1',
      fallbackText: '[引用] 原文',
      data: { text: '原文' },
    },
  ];
  const hub = createEventHub({
    store,
    log: silentLog,
    allbot: stubAllBot({
      inbox: async () => ({ ok: true, conversations: [summaryFixture({ id: CONV_B })] }),
      conversation: async () => ({
        ok: true,
        conversation: {
          id: CONV_B,
          connectionId: 'conn-1',
          kind: 'dm',
          nativeId: 'peer-a',
        },
        connection: { providerId: 'douyin', accountId: 'local', connectionId: 'conn-1' },
        messages: [{
          messageId: MSG_B,
          direction: 'outbound',
          senderId: 'self',
          senderName: '本地管理员',
          text: '引用回复正文',
          segments: quoteSegments,
          replyTo: { messageId: 'quoted-target', nativeMessageId: 'quoted-native' },
          delivery: { status: 'unknown', error: null },
          occurredAt: NOW_ISO,
          receivedAt: NOW_ISO,
        }],
      }),
    }),
  });
  try {
    await hub.inject(messageCreatedEnvelope({
      eventId: 1,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      direction: 'outbound',
      senderId: 'self',
      senderName: '本地管理员',
      text: '引用回复正文',
      segments: quoteSegments,
      delivery: { status: 'sending', error: null, note: 'rpa_native_quote' },
      replyTo: { messageId: 'quoted-target', nativeMessageId: 'quoted-native' },
    }));
    const created = await readHubEvents(hub, 0);
    const createdEvent = created.json.events.find((item) => item.type === 'message.created');
    assert.ok(createdEvent);
    assert.equal(
      createdEvent.data.message.content_attributes.console_delivery_note,
      'rpa_native_quote',
      'queued/sending 的 message.created 也应保留源头备注',
    );

    await hub.inject(commandStatusEnvelope({
      eventId: 2,
      conversationUuid: CONV_B,
      messageUuid: MSG_B,
      status: 'unknown',
      error: 'OUTCOME_UNKNOWN',
    }));
    const updated = await readHubEvents(hub, 1);
    const event = updated.json.events.find((item) => item.type === 'message.updated');
    assert.ok(event);
    assert.equal(event.data.message.status, 'sent');
    assert.equal(event.data.message.content_attributes.console_delivery, 'submitted');
    assert.equal(
      event.data.message.content_attributes.console_delivery_note,
      'rpa_native_quote',
      'unknown+OUTCOME_UNKNOWN 归一成 submitted 时必须保留源头备注',
    );
    assert.notEqual(
      event.data.message.content_attributes.console_delivery_note,
      'accepted_unconfirmed',
    );
  } finally {
    hub.stop();
  }
});
