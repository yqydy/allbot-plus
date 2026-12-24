// buildMessageLogEntry 测试：字段安全提取、草稿只读、不写 raw/headers、时间与元数据规则。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildMessageLogEntry, sanitizeLogEntry } from '../index.js';

const NOW = Date.UTC(2026, 11, 16, 8, 0, 0);

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('buildMessageLogEntry 从 provider/草稿/extra 安全提取全部 canonical 字段', () => {
  const draft = deepFreeze({
    messageId: 'msg_example_01',
    conversationId: 'session_example_01',
    messageType: 'dm',
    sender: { id: 'user_a', name: 'user_a' },
    segments: [{ type: 'text' }, { type: 'image' }, { type: 'text' }, { noType: true }, 'text'],
    messageStr: 'hello world',
    timestamp: '2026-12-16T07:59:00.000Z',
    raw: { body: 'draft-raw-should-not-copy' },
    headers: { authorization: 'Bearer draft-header-example' },
    senderId: 'ignored_because_sender_id_exists',
  });
  const entry = buildMessageLogEntry({
    provider: { id: 'http' },
    accountId: 'account_a',
    accessType: 'webhook',
    viaAdapter: true,
    adapterType: 'webhook',
    draft,
    now: NOW,
    extra: { adapterNote: 'webhook-check', errorCode: 'E_EXAMPLE' },
  });
  assert.equal(typeof entry.id, 'string');
  assert.ok(entry.id.length > 0);
  assert.equal(entry.apiVersion, '1.0');
  assert.equal(entry.occurredAt, '2026-12-16T07:59:00.000Z');
  assert.equal(entry.createdAt, new Date(NOW).toISOString());
  assert.equal(entry.direction, 'inbound');
  assert.equal(entry.stage, 'ingress');
  assert.equal(entry.status, 'received');
  assert.equal(entry.channelId, 'http');
  assert.equal(entry.accountId, 'account_a');
  assert.equal(entry.accessType, 'webhook');
  assert.equal(entry.viaAdapter, true);
  assert.equal(entry.adapterType, 'webhook');
  assert.equal(entry.messageId, 'msg_example_01');
  assert.equal(entry.sessionId, 'session_example_01');
  assert.equal(entry.messageType, 'dm');
  assert.equal(entry.senderId, 'user_a');
  assert.equal(entry.senderName, 'user_a');
  assert.deepEqual(entry.segmentTypes, ['text', 'image']);
  assert.equal(entry.content, 'hello world');
  assert.equal(entry.contentLength, 11);
  assert.equal(entry.contentHash, sha256('hello world'));
  assert.deepEqual(entry.metadata, { adapterNote: 'webhook-check' });
  assert.equal(entry.errorCode, 'E_EXAMPLE');
  assert.equal(entry.raw, undefined);
  assert.equal(entry.headers, undefined);
  const serialized = JSON.stringify(entry);
  assert.ok(!serialized.includes('draft-raw-should-not-copy'));
  assert.ok(!serialized.includes('draft-header-example'));
  assert.equal(draft.messageStr, 'hello world');
});

test('buildMessageLogEntry：provider.id 缺失回退 channelId，缺省为空字符串', () => {
  assert.equal(buildMessageLogEntry({ provider: { id: 'http' }, now: NOW }).channelId, 'http');
  assert.equal(buildMessageLogEntry({ provider: {}, channelId: 'fallback_channel', now: NOW }).channelId, 'fallback_channel');
  assert.equal(buildMessageLogEntry({ channelId: 'only_channel', now: NOW }).channelId, 'only_channel');
  assert.equal(buildMessageLogEntry({ now: NOW }).channelId, '');
  assert.equal(buildMessageLogEntry({ provider: 'string_channel', now: NOW }).channelId, 'string_channel');
});

test('buildMessageLogEntry：messageId/sessionId/sender 回退规则，不编造', () => {
  const fromId = buildMessageLogEntry({ draft: { id: 'draft_id_01', conversationId: 'conv_01' }, now: NOW });
  assert.equal(fromId.messageId, 'draft_id_01');
  assert.equal(fromId.sessionId, 'conv_01');

  const empty = buildMessageLogEntry({ draft: {}, now: NOW });
  assert.equal(empty.messageId, null);
  assert.equal(empty.sessionId, null);
  assert.equal(empty.messageType, null);
  assert.equal(empty.senderId, null);
  assert.equal(empty.senderName, null);
  assert.deepEqual(empty.segmentTypes, []);
  assert.equal(empty.content, '');
  assert.equal(empty.contentLength, 0);
  assert.equal(empty.contentHash, sha256(''));

  const senderFallback = buildMessageLogEntry({
    draft: { senderId: 'user_b', senderName: 'user_b', messageId: 'msg_01' },
    now: NOW,
  });
  assert.equal(senderFallback.senderId, 'user_b');
  assert.equal(senderFallback.senderName, 'user_b');
  assert.equal(senderFallback.messageType, null);

  const legacy = buildMessageLogEntry({
    draft: { messageId: 'msg_02', messageType: 'group', sender: { id: 'user_c', name: 'user_c' } },
    now: NOW,
  });
  assert.equal(legacy.messageType, 'group');
});

test('buildMessageLogEntry：文本来源优先级、非字符串转换、对象/数组跳过', () => {
  const textOf = (draft) => buildMessageLogEntry({ draft, now: NOW }).content;
  assert.equal(textOf({ messageStr: 'm', text: 't', content: 'c' }), 'm');
  assert.equal(textOf({ text: 't', content: 'c' }), 't');
  assert.equal(textOf({ content: 'c' }), 'c');
  assert.equal(textOf({ messageStr: 123 }), '123');
  assert.equal(textOf({ messageStr: 0 }), '0');
  assert.equal(textOf({ messageStr: false }), 'false');
  assert.equal(textOf({ messageStr: { a: 1 }, text: 'fallback' }), 'fallback');
  assert.equal(textOf({ messageStr: ['a'], text: 'fallback' }), 'fallback');
  assert.equal(textOf({ messageStr: { a: 1 }, text: ['b'] }), '');
  assert.equal(textOf({}), '');
});

test('buildMessageLogEntry：occurredAt 使用合法 draft.timestamp，否则 now', () => {
  const iso = buildMessageLogEntry({
    draft: { timestamp: '2026-12-15T12:34:56.000Z' }, now: NOW,
  });
  assert.equal(iso.occurredAt, '2026-12-15T12:34:56.000Z');

  const ms = buildMessageLogEntry({
    draft: { timestamp: NOW - 1000 }, now: NOW,
  });
  assert.equal(ms.occurredAt, new Date(NOW - 1000).toISOString());

  const seconds = buildMessageLogEntry({
    draft: { timestamp: Math.floor(NOW / 1000) }, now: NOW,
  });
  assert.equal(seconds.occurredAt, new Date(NOW).toISOString());

  const invalid = buildMessageLogEntry({
    draft: { timestamp: 'not-a-date' }, now: NOW,
  });
  assert.equal(invalid.occurredAt, new Date(NOW).toISOString());
  assert.equal(invalid.createdAt, new Date(NOW).toISOString());

  const missing = buildMessageLogEntry({ draft: {}, now: NOW });
  assert.equal(missing.occurredAt, new Date(NOW).toISOString());
});

test('buildMessageLogEntry：viaAdapter/adapterType 默认规则与 RPA 语义', () => {
  const webhook = buildMessageLogEntry({ accessType: 'webhook', now: NOW });
  assert.equal(webhook.viaAdapter, true);
  assert.equal(webhook.adapterType, 'webhook');

  const rpa = buildMessageLogEntry({ accessType: 'rpa', now: NOW });
  assert.equal(rpa.viaAdapter, false);
  assert.equal(rpa.adapterType, null);

  const rpaExplicit = buildMessageLogEntry({
    accessType: 'rpa', viaAdapter: true, adapterType: 'webhook', now: NOW,
  });
  assert.equal(rpaExplicit.viaAdapter, false);
  assert.equal(rpaExplicit.adapterType, null);

  const noAdapter = buildMessageLogEntry({
    accessType: 'webhook', viaAdapter: false, adapterType: 'webhook', now: NOW,
  });
  assert.equal(noAdapter.viaAdapter, false);
  assert.equal(noAdapter.adapterType, null);

  const customDefault = buildMessageLogEntry({ now: NOW });
  assert.equal(customDefault.accessType, 'custom');
  assert.equal(customDefault.viaAdapter, true);
  assert.equal(customDefault.adapterType, 'custom');
});

test('buildMessageLogEntry：出站字段、已有 id、metadata 合并与敏感内容交由 sanitize', () => {
  const outbound = buildMessageLogEntry({
    id: 'log_outbound_01',
    provider: { id: 'wechat_selkies' },
    accountId: 'account_a',
    accessType: 'rpa',
    direction: 'outbound',
    status: 'sent',
    errorCode: 'E_SEND_FAILED',
    draft: { messageId: 'msg_out_01', messageStr: 'outbound text' },
    now: NOW,
  });
  assert.equal(outbound.id, 'log_outbound_01');
  assert.equal(outbound.direction, 'outbound');
  assert.equal(outbound.stage, 'outbound');
  assert.equal(outbound.status, 'sent');
  assert.equal(outbound.errorCode, 'E_SEND_FAILED');
  assert.equal(outbound.viaAdapter, false);
  assert.equal(outbound.adapterType, null);

  const merged = buildMessageLogEntry({
    provider: { id: 'http' },
    accountId: 'account_a',
    accessType: 'webhook',
    draft: { messageId: 'msg_meta_01', messageStr: 'meta', raw: { body: 'draft-raw' } },
    metadata: { fromInput: 'a' },
    extra: {
      fromExtra: 'b',
      metadata: { fromExtraMetadata: 'c' },
      errorCode: 'E_FROM_EXTRA',
      token: 'secret-token-example',
      raw: { body: 'extra-raw' },
      headers: { authorization: 'Bearer extra-header-example' },
    },
    now: NOW,
  });
  assert.deepEqual(merged.metadata, {
    fromInput: 'a',
    fromExtra: 'b',
    fromExtraMetadata: 'c',
    token: 'secret-token-example',
    raw: { body: 'extra-raw' },
    headers: { authorization: 'Bearer extra-header-example' },
  });
  assert.equal(merged.errorCode, 'E_FROM_EXTRA');

  const sanitized = sanitizeLogEntry(merged);
  assert.equal(sanitized.metadata.token, '[REDACTED]');
  assert.equal('raw' in sanitized.metadata, false);
  assert.equal('headers' in sanitized.metadata, false);
  assert.equal(sanitized.metadata.fromExtra, 'b');
  assert.equal(sanitized.metadata.fromExtraMetadata, 'c');
  assert.ok(!JSON.stringify(sanitized).includes('draft-raw'));
  assert.ok(!JSON.stringify(sanitized).includes('extra-raw'));
  assert.ok(!JSON.stringify(sanitized).includes('extra-header-example'));

  const first = buildMessageLogEntry({ now: NOW });
  const second = buildMessageLogEntry({ now: NOW });
  assert.notEqual(first.id, second.id);
});

test('buildMessageLogEntry 不修改 draft，且非法输入容错', () => {
  const draft = deepFreeze({
    messageId: 'msg_frozen_01',
    messageStr: 'frozen',
    sender: { id: 'user_a', name: 'user_a' },
    segments: [{ type: 'text' }],
    metadata: { nested: { value: 1 } },
    raw: { body: 'raw' },
  });
  const snapshot = JSON.stringify(draft);
  assert.doesNotThrow(() => buildMessageLogEntry({
    provider: { id: 'http' },
    accountId: 'account_a',
    accessType: 'webhook',
    draft,
    extra: { safe: 'x' },
    now: NOW,
  }));
  assert.equal(JSON.stringify(draft), snapshot);
  assert.doesNotThrow(() => buildMessageLogEntry());
  assert.doesNotThrow(() => buildMessageLogEntry({ draft: null, now: NOW }));
  assert.equal(buildMessageLogEntry({ draft: 'not-object', now: NOW }).messageId, null);
  assert.equal(buildMessageLogEntry({ draft: [], now: NOW }).messageId, null);
});

test('buildMessageLogEntry 透传记录级 contentMode 供 sanitize/record 使用', () => {
  const built = buildMessageLogEntry({
    provider: { id: 'http' },
    accountId: 'account_a',
    accessType: 'webhook',
    draft: { messageId: 'msg_mode_01', messageStr: 'record-level mode body' },
    contentMode: 'none',
    now: NOW,
  });
  assert.equal(built.contentMode, 'none');
  const sanitized = sanitizeLogEntry(built);
  assert.equal(sanitized.content, null);
  assert.equal(sanitized.contentLength, 'record-level mode body'.length);
  assert.equal(sanitized.contentMode, undefined);

  const invalid = buildMessageLogEntry({ draft: {}, contentMode: 'invalid-mode', now: NOW });
  assert.equal(invalid.contentMode, undefined);
});
