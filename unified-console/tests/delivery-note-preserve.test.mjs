// 投递备注保留单测（WP-ADAPTER-QUOTE，配合 WP-DOUYIN / WP-REALTIME / WP-DELIVERY-PERSIST）。
//
// 回归点：WP-DOUYIN 给抖音 RPA 原生引用写 console_delivery_note='rpa_native_quote'；
// map.mjs 重新映射 message.updated / 列表回读时，submitted 不能把该 note 清掉，
// 失败必须只保留 failed + console_delivery_error，不能误导成引用成功。
// map.mjs 只信任源头显式字段（delivery.note / delivery.nativeQuote 等），不按消息
// 结构推断，避免把历史字面文本引用误标成 RPA 原生引用。
// 纯函数测试：不访问网络、不启动 AllBot、不读写真实 runtime。

import assert from 'node:assert/strict';
import test from 'node:test';

import { messageToChatwoot } from '../adapter/src/chatwoot/map.mjs';

function outboundDouyinMessage(overrides = {}) {
  return {
    messageId: 'm-douyin-out-quote',
    direction: 'outbound',
    connectionId: 'tenant_example:user_example:douyin:acct_example',
    segments: [
      { type: 'text', text: '回复正文' },
      {
        type: 'custom',
        platform: 'douyin',
        schema: 'douyin.quote.v1',
        payload: { senderName: '示例用户', text: '示例引用原文' },
        fallbackText: '「引用 示例用户」示例引用原文',
      },
    ],
    replyTo: { messageId: 'm-target', mode: 'quote' },
    ...overrides,
  };
}

test('submitted + 源头 console_delivery_note：重算后仍保留 rpa_native_quote', () => {
  const sources = [
    { delivery: { status: 'submitted', note: 'rpa_native_quote' } },
    { delivery: { status: 'submitted', deliveryNote: 'rpa_native_quote' } },
    { delivery: { status: 'submitted', console_delivery_note: 'rpa_native_quote' } },
    { delivery: { status: 'submitted', nativeQuote: true } },
    { delivery: { status: 'submitted' }, console_delivery_note: 'rpa_native_quote' },
    { delivery: { status: 'submitted' }, deliveryNote: 'rpa_native_quote' },
    {
      delivery: { status: 'submitted' },
      content_attributes: { console_delivery_note: 'rpa_native_quote' },
    },
    {
      delivery: { status: 'submitted' },
      contentAttributes: { consoleDeliveryNote: 'rpa_native_quote' },
    },
  ];
  for (const source of sources) {
    const message = messageToChatwoot({
      messageId: 'm-note',
      direction: 'inbound',
      segments: [{ type: 'text', text: '收到' }],
      ...source,
    }, { conversationUuid: 'conv-note' });
    assert.equal(message.content_attributes.console_delivery, 'submitted');
    assert.equal(
      message.content_attributes.console_delivery_note,
      'rpa_native_quote',
      `源头 note 丢失：${JSON.stringify(source)}`,
    );
    assert.equal(message.content_attributes.console_delivery_error, undefined);
  }
});

test('accepted_unconfirmed 是计算值：delivery 已确认 submitted 时清除旧 note', () => {
  const message = messageToChatwoot({
    messageId: 'm-unconfirmed',
    direction: 'outbound',
    text: '补发',
    delivery: { status: 'submitted' },
    content_attributes: { console_delivery_note: 'accepted_unconfirmed' },
  }, { conversationUuid: 'conv-unconfirmed' });
  assert.equal(message.content_attributes.console_delivery, 'submitted');
  assert.equal(message.content_attributes.console_delivery_note, undefined);
});

test('unknown + 无 error：仍按统一规则产出 accepted_unconfirmed，不误报 rpa_native_quote', () => {
  const message = messageToChatwoot(outboundDouyinMessage({
    delivery: { status: 'unknown', error: null },
  }), { conversationUuid: 'conv-douyin-unknown' });
  assert.equal(message.status, 'sent');
  assert.equal(message.content_attributes.console_delivery, 'submitted');
  assert.equal(message.content_attributes.console_delivery_note, 'accepted_unconfirmed');
  assert.equal(message.content_attributes.console_delivery_error, undefined);
});

test('失败/过期：保留 failed + 详细错误，并清除引用成功 note', () => {
  for (const status of ['failed', 'expired']) {
    const delivery = {
      status,
      error: status === 'failed' ? 'RPA_QUOTE_FAILED: 引用目标校验失败' : 'LEASE_EXPIRED',
    };
    const message = messageToChatwoot(outboundDouyinMessage({
      delivery,
      content_attributes: { console_delivery_note: 'rpa_native_quote' },
      deliveryNote: 'rpa_native_quote',
    }), { conversationUuid: 'conv-douyin-fail' });
    assert.equal(message.status, 'failed');
    assert.equal(message.content_attributes.console_delivery, status);
    assert.equal(message.content_attributes.console_delivery_note, undefined, '失败不得带成功 note');
    assert.equal(message.content_attributes.console_delivery_error, delivery.error);
  }

  // 带 error 的 unknown 仍是 unknown（不是 failed），同样不带成功 note。
  const unknown = messageToChatwoot(outboundDouyinMessage({
    delivery: { status: 'unknown', error: 'fetch failed' },
    content_attributes: { console_delivery_note: 'rpa_native_quote' },
  }), { conversationUuid: 'conv-douyin-unknown-error' });
  assert.equal(unknown.status, 'sent');
  assert.equal(unknown.content_attributes.console_delivery, 'unknown');
  assert.equal(unknown.content_attributes.console_delivery_note, undefined);
  assert.equal(unknown.content_attributes.console_delivery_error, 'fetch failed');
});

test('回归：旧抖音出站引用 submitted 且无源头 note，不得出现 rpa_native_quote', () => {
  const message = messageToChatwoot(outboundDouyinMessage({
    delivery: { status: 'submitted', error: null },
  }), { conversationUuid: 'conv-douyin-submitted' });
  assert.equal(message.content_attributes.console_delivery, 'submitted');
  assert.equal(
    message.content_attributes.console_delivery_note,
    undefined,
    '历史字面文本引用没有源头 note 时不能按结构误标成 RPA 原生引用',
  );
  assert.equal(message.content_attributes.console_delivery_error, undefined);
  // 引用渲染本身不受影响：custom 引用段仍映射为 console_quote。
  assert.equal(message.content_attributes.console_quote.text, '示例引用原文');
  assert.equal(message.content_attributes.in_reply_to, undefined, 'replyTo 是内部目标也不能乱写 in_reply_to');
});

test('无源头 note 的抖音出站引用在 queued/sending/retry_wait 也不得派生 note', () => {
  for (const status of ['queued', 'sending', 'retry_wait']) {
    const message = messageToChatwoot(outboundDouyinMessage({
      delivery: { status, error: null },
    }), { conversationUuid: 'conv-douyin-inflight' });
    assert.equal(message.content_attributes.console_delivery, status);
    assert.equal(
      message.content_attributes.console_delivery_note,
      undefined,
      `${status} 无源头字段时不得派生 rpa_native_quote`,
    );
  }
});

test('只信任源头字段：delivery.nativeQuote=true 产出 rpa_native_quote，失败仍清除', () => {
  const hinted = messageToChatwoot(outboundDouyinMessage({
    delivery: { status: 'submitted', nativeQuote: true },
  }), { conversationUuid: 'conv-native-quote' });
  assert.equal(hinted.content_attributes.console_delivery, 'submitted');
  assert.equal(hinted.content_attributes.console_delivery_note, 'rpa_native_quote');

  // 显式源头字段不依赖渠道/结构推断。
  const otherChannel = messageToChatwoot({
    messageId: 'm-native-quote-other',
    direction: 'outbound',
    connectionId: 'tenant_example:user_example:feishu:acct_example',
    segments: [{ type: 'text', text: '回复正文' }],
    delivery: { status: 'submitted', nativeQuote: true },
  }, { conversationUuid: 'conv-native-quote-other' });
  assert.equal(otherChannel.content_attributes.console_delivery_note, 'rpa_native_quote');

  const failed = messageToChatwoot(outboundDouyinMessage({
    delivery: { status: 'failed', error: 'RPA_QUOTE_FAILED', nativeQuote: true },
  }), { conversationUuid: 'conv-native-quote-fail' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.content_attributes.console_delivery_note, undefined);
  assert.equal(failed.content_attributes.console_delivery_error, 'RPA_QUOTE_FAILED');
});

test('源头 note 在 queued/sending/retry_wait 等非失败态也保留', () => {
  for (const status of ['queued', 'sending', 'retry_wait']) {
    const message = messageToChatwoot(outboundDouyinMessage({
      delivery: { status, note: 'rpa_native_quote' },
    }), { conversationUuid: 'conv-douyin-source-inflight' });
    assert.equal(message.content_attributes.console_delivery, status);
    assert.equal(message.content_attributes.console_delivery_note, 'rpa_native_quote');
  }
});

test('无任何源头字段：渠道/方向/引用结构缺一不产生 note', () => {
  const base = {
    messageId: 'm-not-douyin',
    direction: 'outbound',
    segments: [{ type: 'text', text: '回复正文' }, {
      type: 'custom',
      platform: 'feishu',
      schema: 'feishu.quote.v1',
      payload: { senderName: '示例用户', text: '示例引用原文' },
      fallbackText: '[引用] 示例引用原文',
    }],
    replyTo: { messageId: 'm-target', mode: 'quote' },
    delivery: { status: 'submitted' },
  };

  const feishuQuote = messageToChatwoot({
    ...base,
    connectionId: 'tenant_example:user_example:feishu:acct_example',
  }, { conversationUuid: 'conv-feishu-quote' });
  assert.equal(feishuQuote.content_attributes.console_delivery_note, undefined, '其它渠道无源头字段不产生 note');

  const douyinPlain = messageToChatwoot({
    messageId: 'm-douyin-plain',
    direction: 'outbound',
    connectionId: 'tenant_example:user_example:douyin:acct_example',
    segments: [{ type: 'text', text: '普通回复' }],
    delivery: { status: 'submitted' },
  }, { conversationUuid: 'conv-douyin-plain' });
  assert.equal(douyinPlain.content_attributes.console_delivery_note, undefined, '无引用不产生 note');

  const douyinInboundQuote = messageToChatwoot({
    ...outboundDouyinMessage({ direction: 'inbound' }),
    delivery: { status: 'submitted' },
  }, { conversationUuid: 'conv-douyin-inbound' });
  assert.equal(douyinInboundQuote.content_attributes.console_delivery_note, undefined, '入站无源头字段不产生 note');

  const douyinReplyToOnly = messageToChatwoot({
    messageId: 'm-douyin-replyto',
    direction: 'outbound',
    connectionId: 'tenant_example:user_example:douyin:acct_example',
    segments: [{ type: 'text', text: '引用回复' }],
    replyTo: { messageId: 'm-target', mode: 'quote' },
    delivery: { status: 'submitted' },
  }, { conversationUuid: 'conv-douyin-replyto' });
  assert.equal(
    douyinReplyToOnly.content_attributes.console_delivery_note,
    undefined,
    '仅凭 replyTo 引用结构不得产出 note',
  );
});

test('非抖音渠道带源头 note 仍保留（不依赖渠道）', () => {
  const message = messageToChatwoot({
    messageId: 'm-note-other',
    direction: 'outbound',
    connectionId: 'tenant_example:user_example:feishu:acct_example',
    segments: [{ type: 'text', text: '回复正文' }],
    delivery: { status: 'submitted' },
    content_attributes: { console_delivery_note: 'rpa_native_quote' },
  }, { conversationUuid: 'conv-note-other' });
  assert.equal(message.content_attributes.console_delivery_note, 'rpa_native_quote');
});
