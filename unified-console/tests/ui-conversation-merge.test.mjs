// 会话列表轮询/刷新与消息水合：稀疏消息按 id/echo_id 与已加载消息合并，
// 不能把已加载的投递状态（console_delivery / console_delivery_error）冲掉。
//
// 这里直接对 store 使用的纯函数做行为断言；index.js 的 mutation 通过静态接线
// 断言确认确实走这些纯函数（node 无法直接 import 带 Vuex/axios 依赖的 index.js）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  mergeConversationMessages,
  mergeMessage,
  mergeMessageList,
  needsLastMessageDeliveryOf,
  upsertMessage,
} from '../ui/app/javascript/dashboard/store/modules/conversations/messageHelpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = readFileSync(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/store/modules/conversations/index.js'
  ),
  'utf8'
);
const ACTIONS = readFileSync(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/store/modules/conversations/actions.js'
  ),
  'utf8'
);

const MESSAGE_ID = 334245451379668;

// 会话 show/历史页：带投递字段的完整消息。
const fullMessage = () => ({
  id: MESSAGE_ID,
  content: '测试',
  message_type: 1,
  created_at: 100,
  attachments: [{ id: 9 }],
  content_attributes: { console_delivery: 'submitted' },
});

// 会话列表/摘要：只有 id/正文，content_attributes 为空对象。
const sparseMessage = () => ({
  id: MESSAGE_ID,
  content: '测试',
  message_type: 1,
  content_attributes: {},
});

test('a) 已有完整消息 + 列表稀疏预览 → 保留投递状态、正文与附件', () => {
  const merged = mergeMessage(fullMessage(), sparseMessage());
  assert.equal(merged.content_attributes.console_delivery, 'submitted');
  assert.equal(merged.content, '测试');
  assert.equal(merged.message_type, 1);
  assert.deepEqual(merged.attachments, [{ id: 9 }]);
});

test('b) 已有稀疏预览 + incoming 完整消息 → 采用完整消息的投递状态', () => {
  const merged = mergeMessage(sparseMessage(), fullMessage());
  assert.equal(merged.content_attributes.console_delivery, 'submitted');
  assert.equal(merged.content, '测试');
  assert.deepEqual(merged.attachments, [{ id: 9 }]);

  // 列表合并同样按 id 命中后采用完整值，而不是追加成两条。
  const mergedList = mergeMessageList([sparseMessage()], [fullMessage()]);
  assert.equal(mergedList.length, 1);
  assert.equal(mergedList[0].content_attributes.console_delivery, 'submitted');
});

test('c) 不同 id 不互相覆盖，按 id 追加', () => {
  const other = {
    id: 42,
    content: '另一条',
    content_attributes: { console_delivery: 'unknown' },
  };
  const mergedList = mergeMessageList([fullMessage()], [other]);
  assert.equal(mergedList.length, 2);
  assert.equal(mergedList[0].id, MESSAGE_ID);
  assert.equal(
    mergedList[0].content_attributes.console_delivery,
    'submitted'
  );
  assert.equal(mergedList[1].id, 42);
  assert.equal(mergedList[1].content_attributes.console_delivery, 'unknown');

  // upsertMessage 同样不把不同 id 的消息互相覆盖。
  const messages = [fullMessage()];
  upsertMessage(messages, other);
  assert.equal(messages.length, 2);
});

test('同一批 incoming 内的重复 id 只保留一条，echo_id 命中也能合并', () => {
  const merged = mergeMessageList(
    [],
    [
      { id: 7, content: '第一条', content_attributes: {} },
      { id: 7, content: '第一条', content_attributes: { console_delivery: 'submitted' } },
    ]
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].content_attributes.console_delivery, 'submitted');

  // 已有乐观气泡 id=tmp-1，列表预览带 echo_id=tmp-1、服务端 id=501。
  const byEcho = mergeMessageList(
    [{ id: 'tmp-1', echo_id: 'tmp-1', content: 'hi', content_attributes: {} }],
    [{ id: 501, echo_id: 'tmp-1', content: 'hi', content_attributes: { console_delivery: 'submitted' } }]
  );
  assert.equal(byEcho.length, 1);
  assert.equal(byEcho[0].content_attributes.console_delivery, 'submitted');
});

test('稀疏更新不冲掉 console_delivery_error，完整更新只补齐缺省键', () => {
  const existing = {
    id: 9,
    content: 'hi',
    content_attributes: {
      console_delivery: 'unknown',
      console_delivery_error: 'fetch failed',
    },
  };
  const merged = mergeMessage(existing, {
    id: 9,
    content_attributes: {},
  });
  assert.equal(merged.content_attributes.console_delivery, 'unknown');
  assert.equal(merged.content_attributes.console_delivery_error, 'fetch failed');

  const enriched = mergeMessage(
    { id: 9, content_attributes: { console_delivery: 'unknown' } },
    {
      id: 9,
      content_attributes: {
        console_delivery: 'unknown',
        console_delivery_error: 'fetch failed',
        in_reply_to: 5,
      },
    }
  );
  assert.equal(enriched.content_attributes.console_delivery_error, 'fetch failed');
  assert.equal(enriched.content_attributes.in_reply_to, 5);
});

test('空 attachments 不覆盖已有附件，空 incoming 不冲掉消息数组', () => {
  const existing = {
    id: 1,
    content: 'hi',
    attachments: [{ id: 3 }],
    content_attributes: { console_delivery: 'submitted' },
  };
  const merged = mergeMessage(existing, { id: 1, attachments: [] });
  assert.deepEqual(merged.attachments, [{ id: 3 }]);

  const filled = mergeMessage(
    { id: 1, content: 'hi', attachments: [] },
    { id: 1, attachments: [{ id: 4 }] }
  );
  assert.deepEqual(filled.attachments, [{ id: 4 }]);

  // incoming 没带 messages（如状态快照）时保留已加载消息。
  assert.deepEqual(mergeMessageList([existing], undefined), [existing]);
});

test('selected 会话的刷新以已加载消息为准，不被列表旧预览覆盖', () => {
  const merged = mergeMessage(fullMessage(), {
    ...sparseMessage(),
    content: '列表旧预览',
  }, { prefer: 'existing' });
  assert.equal(merged.content, '测试');
  assert.equal(merged.content_attributes.console_delivery, 'submitted');
});

test('会话列表刷新：所选会话的稀疏预览不冲掉已加载投递状态，元数据仍更新', () => {
  const existingConversation = {
    id: 1817718670024008,
    status: 'open',
    dataFetched: true,
    allMessagesLoaded: true,
    messages: [fullMessage()],
  };
  // GET /conversations 列表项：会话元数据是最新的，messages[0] 是稀疏预览。
  const listConversation = {
    id: 1817718670024008,
    status: 'resolved',
    unread_count: 2,
    messages: [sparseMessage()],
  };
  const mergedConversation = mergeConversationMessages(
    listConversation,
    existingConversation,
    { prefer: 'existing' }
  );
  assert.equal(mergedConversation.status, 'resolved');
  assert.equal(mergedConversation.unread_count, 2);
  assert.equal(mergedConversation.messages.length, 1);
  assert.equal(
    mergedConversation.messages[0].content_attributes.console_delivery,
    'submitted'
  );
});

test('会话 show 回读：完整最后一条消息把 console_delivery 补进稀疏预览', () => {
  const existingConversation = {
    id: 1817718670024008,
    messages: [
      { id: 1, content: '更早的消息', content_attributes: {} },
      sparseMessage(),
    ],
  };
  // GET /conversations/:id：只回最后一条消息，但已补齐 delivery。
  const showConversation = {
    id: 1817718670024008,
    messages: [fullMessage()],
  };
  const mergedConversation = mergeConversationMessages(
    showConversation,
    existingConversation,
    { prefer: 'existing' }
  );
  assert.equal(mergedConversation.messages.length, 2);
  assert.equal(mergedConversation.messages[0].id, 1);
  assert.equal(
    mergedConversation.messages[1].content_attributes.console_delivery,
    'submitted'
  );
});

test('incoming 会话不带 messages（状态快照）时保留已加载消息', () => {
  const existingConversation = { id: 1, messages: [fullMessage()] };
  const mergedConversation = mergeConversationMessages(
    { id: 1, status: 'open' },
    existingConversation
  );
  assert.equal(mergedConversation.messages.length, 1);
  assert.equal(
    mergedConversation.messages[0].content_attributes.console_delivery,
    'submitted'
  );
});

test('列表最后一条是出站且无投递字段时，才回读会话 show 补齐', () => {
  const allbotConversation = {
    additional_attributes: {
      providerId: 'wechat_ipad',
      accountId: 'wechat-ipad-main',
    },
  };
  assert.equal(
    needsLastMessageDeliveryOf({
      ...allbotConversation,
      messages: [sparseMessage()],
    }),
    true
  );
  assert.equal(
    needsLastMessageDeliveryOf({
      ...allbotConversation,
      messages: [fullMessage()],
    }),
    false
  );
  // 入站消息不需要投递 chip。
  assert.equal(
    needsLastMessageDeliveryOf({
      ...allbotConversation,
      messages: [
        { id: 1, message_type: 0, content_attributes: {} },
      ],
    }),
    false
  );
  // 私密备注不发渠道，不需要回读。
  assert.equal(
    needsLastMessageDeliveryOf({
      ...allbotConversation,
      messages: [
        {
          id: 1,
          message_type: 1,
          private: true,
          content_attributes: {},
        },
      ],
    }),
    false
  );
  // 非 AllBot 渠道不触发额外 show 请求。
  assert.equal(
    needsLastMessageDeliveryOf({ messages: [sparseMessage()] }),
    false
  );
  // 适配层只写 accountId（无 providerId）时同样属于 AllBot 渠道。
  assert.equal(
    needsLastMessageDeliveryOf({
      additional_attributes: { accountId: 'wechat-ipad-main' },
      messages: [sparseMessage()],
    }),
    true
  );
  // setActiveChat 必须接入该回读。
  assert.match(ACTIONS, /needsLastMessageDeliveryOf\(data\)/);
  assert.match(ACTIONS, /dispatch\('getConversation', data\.id\)/);
});

test('store 合并点接入 mergeMessageList / mergeMessage', () => {
  assert.match(INDEX, /mergeMessage/);
  assert.match(INDEX, /mergeConversationMessages/);
  // 会话级合并 helper 来自 messageHelpers，内部走 mergeMessageList。
  assert.match(
    readFileSync(
      path.join(
        ROOT,
        'ui/app/javascript/dashboard/store/modules/conversations/messageHelpers.js'
      ),
      'utf8'
    ),
    /export const mergeConversationMessages = \([\s\S]*?mergeMessageList\(existingMessages, incomingMessages/
  );

  const setAllBody = INDEX.slice(
    INDEX.indexOf('SET_ALL_CONVERSATION'),
    INDEX.indexOf('REPLACE_CONVERSATION_LIST')
  );
  assert.match(setAllBody, /mergeConversationMessages\(/);
  // 所选会话以已加载消息为准，其他会话以列表响应为准。
  assert.match(
    setAllBody,
    /prefer: isSelected \? 'existing' : 'incoming'/
  );
  // 不能再整条丢弃 incoming 的 messages（旧实现直接 preserve 或 replace）。
  assert.doesNotMatch(
    setAllBody,
    /newAllConversations\[indexInCurrentList\] = conversation;/
  );

  const replaceBody = INDEX.slice(
    INDEX.indexOf('REPLACE_CONVERSATION_LIST'),
    INDEX.indexOf('EMPTY_ALL_CONVERSATION')
  );
  assert.match(replaceBody, /mergeConversationMessages\(/);
  assert.match(replaceBody, /prefer: 'existing'/);

  const previousBody = INDEX.slice(
    INDEX.indexOf('SET_PREVIOUS_CONVERSATIONS'),
    INDEX.indexOf('SET_ALL_ATTACHMENTS')
  );
  assert.match(previousBody, /mergeMessage\(/);
  assert.match(previousBody, /isSameMessageIdentity/);
});
