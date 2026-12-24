// 引用兜底单测（WP-ADAPTER-QUOTE）。
//
// 回归点：AllBot 的 replyTo.messageId 在入站阶段可能只是平台消息 ID（如飞书
// parent_id），当 quoted 未能从本地库解析出来时，不能再把它映射成 Chatwoot
// in_reply_to（会指向不存在的消息，控制台引用块空白）。
// 纯函数测试：不访问网络、不启动 AllBot、不读写真实 runtime。

import assert from 'node:assert/strict';
import test from 'node:test';

import { messageToChatwoot } from '../adapter/src/chatwoot/map.mjs';

function makeStore() {
  const calls = [];
  return {
    calls,
    idMap(kind, uuid) {
      calls.push([kind, uuid]);
      return kind === 'message' ? 987654 : 1;
    },
  };
}

test('飞书 replyTo 无法解析 quoted：不写悬空 in_reply_to，正文/@/富段保留', () => {
  const store = makeStore();
  const message = messageToChatwoot({
    messageId: 'm-feishu-unresolved',
    direction: 'inbound',
    segments: [
      { type: 'text', text: '请看 ' },
      { type: 'mention', name: '示例机器人', userId: 'user_example_bot' },
      { type: 'text', text: ' 这条' },
      { type: 'link', url: 'https://example.com/doc', title: '示例链接' },
    ],
    // 飞书入站：messageId/nativeMessageId 都是平台 parent_id，不是 AllBot 内部消息 ID。
    replyTo: {
      messageId: 'om_example_parent',
      nativeMessageId: 'om_example_parent',
      mode: 'quote',
    },
  }, {
    conversationUuid: 'conv-feishu',
    store,
    peerId: 'user_a',
    peerName: '示例用户',
  });

  assert.equal(
    message.content_attributes.in_reply_to,
    undefined,
    'quoted 未解析时不能把平台消息 ID 映射成 in_reply_to',
  );
  assert.equal(
    store.calls.some(([kind, uuid]) => kind === 'message' && uuid === 'om_example_parent'),
    false,
    '平台消息 ID 不能被 store.idMap 登记成 Chatwoot 消息 ID',
  );
  assert.equal(message.content, '请看 @示例机器人 这条', '正文与 mention 文本必须保留');
  assert.equal(message.content_attributes.console_quote, undefined, '没有引用原文时不写 console_quote');
  assert.deepEqual(
    message.content_attributes.console_segments.map((segment) => segment.type),
    ['link'],
    '富段不能被引用修复影响',
  );
});

test('replyTo + quoted 已解析：只用 quoted 内部 messageId，console_quote 带发送者/原文', () => {
  const store = makeStore();
  const message = messageToChatwoot({
    messageId: 'm-onebot-reply',
    direction: 'inbound',
    segments: [{ type: 'text', text: '回复正文' }],
    replyTo: {
      messageId: '455520127',
      nativeMessageId: '455520127',
      mode: 'quote',
    },
    quoted: {
      messageId: 'cbb04be3-0b9f-4a8a-8725-28ac8a97e296',
      nativeId: '455520127',
      direction: 'inbound',
      senderName: '示例用户',
      text: '示例引用原文',
      segments: [{ type: 'text', text: '示例引用原文' }],
    },
  }, { conversationUuid: 'conv-onebot', store });

  assert.equal(message.content_attributes.in_reply_to, 987654);
  assert.ok(
    store.calls.some(([kind, uuid]) =>
      kind === 'message' && uuid === 'cbb04be3-0b9f-4a8a-8725-28ac8a97e296'),
    'in_reply_to 必须来自 quoted 内部 messageId',
  );
  assert.equal(
    store.calls.some(([kind, uuid]) => kind === 'message' && uuid === '455520127'),
    false,
    '不能把平台消息 ID 当内部 messageId 映射',
  );
  assert.deepEqual(message.content_attributes.console_quote, {
    user: '示例用户',
    text: '示例引用原文',
    fallback: '示例引用原文',
  });
  assert.equal(message.content, '回复正文');
});

test('quoted 只有原文/只有 nativeId 时：console_quote 仍生成，不写 in_reply_to', () => {
  const store = makeStore();
  const withTextOnly = messageToChatwoot({
    messageId: 'm-quoted-text-only',
    direction: 'inbound',
    segments: [{ type: 'text', text: '收到' }],
    replyTo: { messageId: 'om_example_platform', nativeMessageId: 'om_example_platform', mode: 'quote' },
    quoted: { senderName: '示例用户', text: '被引用的旧消息' },
  }, { conversationUuid: 'conv-quoted-text', store });
  assert.equal(withTextOnly.content_attributes.in_reply_to, undefined);
  assert.equal(withTextOnly.content_attributes.console_quote.user, '示例用户');
  assert.equal(withTextOnly.content_attributes.console_quote.text, '被引用的旧消息');

  const withNativeIdOnly = messageToChatwoot({
    messageId: 'm-quoted-native-only',
    direction: 'inbound',
    segments: [{ type: 'text', text: '收到' }],
    replyTo: { messageId: 'om_example_platform', nativeMessageId: 'om_example_platform', mode: 'quote' },
    quoted: { nativeId: 'om_example_platform', senderName: '示例用户', text: '被引用的旧消息' },
  }, { conversationUuid: 'conv-quoted-native', store });
  assert.equal(
    withNativeIdOnly.content_attributes.in_reply_to,
    undefined,
    'nativeId 是平台 ID，不能作为 Chatwoot 引用目标',
  );
  assert.equal(withNativeIdOnly.content_attributes.console_quote.text, '被引用的旧消息');
});

test('custom quote 段（QQ/钉钉/iPad 等）渲染不回归，且不被 replyTo 兜底覆盖', () => {
  const cases = [
    { schema: 'qqbot.quote.v1', payload: { senderName: '', text: '示例引用原文' }, user: null },
    { schema: 'dingtalk.quote.v1', payload: { senderName: '示例用户', text: '示例引用原文' }, user: '示例用户' },
    { schema: 'wechat-ipad.quote.v1', payload: { quoteUser: '示例用户', quoteText: '示例引用原文' }, user: '示例用户' },
    { schema: 'wechat-selkies.quote.v1', payload: { quoteUser: '示例用户', quoteText: '示例引用原文' }, user: '示例用户' },
  ];
  for (const item of cases) {
    const store = makeStore();
    const message = messageToChatwoot({
      messageId: `m-custom-${item.schema}`,
      direction: 'inbound',
      segments: [
        { type: 'text', text: '示例正文' },
        {
          type: 'custom',
          platform: item.schema.split('.')[0],
          schema: item.schema,
          payload: item.payload,
          fallbackText: `[引用] ${item.payload.text ?? item.payload.quoteText ?? ''}`,
        },
      ],
      // 已有 custom 引用段时，replyTo 的平台 ID 也不能变成悬空引用。
      replyTo: { messageId: 'platform-quote-id', nativeMessageId: 'platform-quote-id', mode: 'quote', fallbackText: '不应覆盖 custom 引用' },
    }, { conversationUuid: 'conv-custom', store });

    assert.equal(message.content_attributes.in_reply_to, undefined, `${item.schema} 不应写 in_reply_to`);
    assert.equal(message.content_attributes.console_quote.text, '示例引用原文', `${item.schema} 引用原文`);
    assert.equal(message.content_attributes.console_quote.user, item.user, `${item.schema} 引用用户`);
    assert.equal(message.content, '示例正文');
    assert.equal(message.content_attributes.console_segments, undefined);
    assert.equal(
      store.calls.some(([kind, uuid]) => kind === 'message' && uuid === 'platform-quote-id'),
      false,
    );
  }
});

test('没有 replyTo/quoted：正文原样，不生成引用字段', () => {
  const message = messageToChatwoot({
    messageId: 'm-plain',
    direction: 'inbound',
    segments: [{ type: 'text', text: '普通消息' }],
  }, { conversationUuid: 'conv-plain' });
  assert.equal(message.content, '普通消息');
  assert.equal(message.content_attributes.in_reply_to, undefined);
  assert.equal(message.content_attributes.console_quote, undefined);
});
