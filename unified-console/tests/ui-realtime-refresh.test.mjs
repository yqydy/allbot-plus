// 控制台实时刷新（WP-REALTIME）：
// - message.created 首次出现的会话用 data.conversation upsert，再应用消息；
// - 新会话首条消息不重复建会话/消息，既有预览深合并保留 content_attributes；
// - 绑定/登录/解绑/启动/环境准备完成后刷新 Sidebar 的 inboxes，无需整页刷新。
//
// 纯函数（会话快照规范化、onMessageCreated、列表补拉节流）直接从 actionCable.js
// 源码取出后在本地执行，不依赖 Vue/Vuex/浏览器；其余为源码接线断言（与
// tests/ui-conversation-merge.test.mjs 风格一致）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  mergeConversationMessages,
  upsertMessage,
} from '../ui/app/javascript/dashboard/store/modules/conversations/messageHelpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) =>
  readFileSync(path.join(ROOT, relativePath), 'utf8').replace(/\r\n/g, '\n');

const CABLE = read('ui/app/javascript/dashboard/helper/actionCable.js');
const ACTIONS = read('ui/app/javascript/dashboard/store/modules/conversations/actions.js');
const INDEX = read('ui/app/javascript/dashboard/store/modules/conversations/index.js');
const SIDEBAR = read('ui/app/javascript/dashboard/components-next/sidebar/Sidebar.vue');
const CHANNELS_PAGE = read(
  'ui/app/javascript/dashboard/routes/console/pages/ChannelsPage.vue',
);
const BIND_DRAWER = read(
  'ui/app/javascript/dashboard/routes/console/components/channels/ChannelBindDrawer.vue',
);
const ACCOUNTS_CELL = read(
  'ui/app/javascript/dashboard/routes/console/components/channels/ChannelAccountsCell.vue',
);

// ---- 从源码取出纯函数 -----------------------------------------------------

function extractTopLevelConst(source, name) {
  const start = source.indexOf(`const ${name} =`);
  assert.notEqual(start, -1, `actionCable.js 缺少 ${name}`);
  const end = source.indexOf('\n};', start);
  assert.notEqual(end, -1, `${name} 未找到结束位置`);
  return source.slice(start, end + 3);
}

function extractMethodBody(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `actionCable.js 缺少 ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `actionCable.js 缺少 ${endMarker}`);
  const block = source.slice(start, end);
  return block.slice(block.indexOf('{') + 1, block.lastIndexOf('}'));
}

const { finiteNumberOrNull, normalizeRealtimeConversation } = new Function(
  `${extractTopLevelConst(CABLE, 'finiteNumberOrNull')}
${extractTopLevelConst(CABLE, 'normalizeRealtimeConversation')}
return { finiteNumberOrNull, normalizeRealtimeConversation };`,
)();

const onMessageCreatedBody = extractMethodBody(
  CABLE,
  'onMessageCreated = data => {',
  '  // eslint-disable-next-line class-methods-use-this\n  onReload = () => window.location.reload();',
);
const isConversationInStoreBody = extractMethodBody(
  CABLE,
  'isConversationInStore = conversationId => {',
  '  // 轻量补拉一次会话列表',
);
const refreshListBody = extractMethodBody(
  CABLE,
  'refreshConversationListAfterMessage = () => {',
  '  onMessageCreated = data => {',
);

const createIsConversationInStore = new Function(
  `return function isConversationInStore(conversationId) {${isConversationInStoreBody}};`,
)();

const createOnMessageCreated = (audioHelper) => new Function(
  'normalizeRealtimeConversation',
  'finiteNumberOrNull',
  'DashboardAudioNotificationHelper',
  `return function onMessageCreated(data) {${onMessageCreatedBody}};`,
)(normalizeRealtimeConversation, finiteNumberOrNull, audioHelper);

const createRefreshConversationList = new Function(
  'REALTIME_CONVERSATION_LIST_REFRESH_MS',
  `return function refreshConversationListAfterMessage() {${refreshListBody}};`,
)(5000);

// ---- 会话快照规范化 --------------------------------------------------------

const fullConversation = () => ({
  id: 101,
  account_id: 1,
  inbox_id: 7,
  uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  status: 'open',
  unread_count: 2,
  labels: ['vip'],
  priority: null,
  muted: false,
  can_reply: true,
  created_at: 1797321500,
  updated_at: 1797321600,
  timestamp: 1797321600,
  last_activity_at: 1797321600,
  last_message_at: 1797321600,
  additional_attributes: { providerId: 'x-test', accountId: 'local' },
  custom_attributes: {},
  meta: {
    sender: { id: 55, name: '示例用户', identifier: 'peer-example' },
    channel: 'Channel::Api',
    assignee: { id: 1, name: '本地管理员' },
    assignee_type: 'User',
  },
  messages: [
    {
      id: 9001,
      conversation_id: 101,
      content: '首条消息',
      message_type: 0,
      content_attributes: {},
    },
  ],
});

test('正常 conversation 快照规范化后保留列表接口所需字段', () => {
  const conversation = fullConversation();
  const normalized = normalizeRealtimeConversation(conversation, {
    created_at: 1797321600,
  });
  assert.ok(normalized);
  assert.equal(normalized.id, 101);
  assert.equal(normalized.inbox_id, 7);
  assert.equal(normalized.status, 'open');
  assert.equal(normalized.unread_count, 2);
  assert.deepEqual(normalized.meta, conversation.meta);
  assert.equal(normalized.last_activity_at, 1797321600);
  assert.equal(normalized.timestamp, 1797321600);
  assert.equal(normalized.last_message_at, 1797321600);
  assert.equal(normalized.created_at, 1797321500);
  assert.deepEqual(normalized.messages, conversation.messages);
  assert.deepEqual(normalized.labels, ['vip']);
  // 返回副本，不修改事件载荷；meta 也是副本，避免 store 与事件对象共享引用。
  assert.notEqual(normalized, conversation);
  assert.notEqual(normalized.meta, conversation.meta);
});

test('缺 inbox_id / sender / id 的退化快照一律拒绝，不写进 allConversations', () => {
  const base = fullConversation();
  assert.equal(normalizeRealtimeConversation({ ...base, inbox_id: 0 }, {}), null);
  assert.equal(normalizeRealtimeConversation({ ...base, inbox_id: undefined }, {}), null);
  assert.equal(normalizeRealtimeConversation({ ...base, inbox_id: '7' }, {}), null);
  assert.equal(normalizeRealtimeConversation({ ...base, meta: {} }, {}), null);
  assert.equal(
    normalizeRealtimeConversation({ ...base, meta: { sender: { name: '无 id' } } }, {}),
    null,
  );
  assert.equal(normalizeRealtimeConversation({ ...base, id: null }, {}), null);
  assert.equal(normalizeRealtimeConversation(null, {}), null);
  assert.equal(normalizeRealtimeConversation(undefined, {}), null);
});

test('快照缺省字段补齐：状态/数组/未读/时间戳回退到消息 created_at', () => {
  const normalized = normalizeRealtimeConversation(
    {
      id: 1,
      inbox_id: 2,
      meta: { sender: { id: 3 } },
    },
    { created_at: 1700000000 },
  );
  assert.ok(normalized);
  assert.equal(normalized.status, 'open');
  assert.equal(normalized.unread_count, 0);
  assert.deepEqual(normalized.labels, []);
  assert.deepEqual(normalized.messages, []);
  assert.deepEqual(normalized.additional_attributes, {});
  assert.deepEqual(normalized.custom_attributes, {});
  assert.equal(normalized.created_at, 1700000000);
  assert.equal(normalized.last_activity_at, 1700000000);
  assert.equal(normalized.timestamp, 1700000000);
  assert.equal(normalized.last_message_at, 1700000000);
  assert.equal(normalized.updated_at, 1700000000);
});

// ---- onMessageCreated 行为 -------------------------------------------------

function makeHarness({ conversations = [] } = {}) {
  const dispatches = [];
  const audioCalls = [];
  const spies = { unreadRefresh: 0, listRefresh: 0 };
  const store = {
    state: { conversations: { allConversations: conversations } },
    dispatch(type, payload) {
      dispatches.push([type, payload]);
      return Promise.resolve();
    },
  };
  const connector = {
    app: { $store: store },
    refreshConversationUnreadCountsWithFilteredRetry() {
      spies.unreadRefresh += 1;
    },
    refreshConversationListAfterMessage() {
      spies.listRefresh += 1;
    },
  };
  connector.isConversationInStore = createIsConversationInStore;
  const onMessageCreated = createOnMessageCreated({
    onNewMessage: (message) => audioCalls.push(message),
  });
  return { connector, dispatches, spies, audioCalls, onMessageCreated };
}

const messageCreatedPayload = (conversation) => ({
  id: conversation.messages?.[0]?.id ?? 9001,
  conversation_id: conversation.id,
  content: '首条消息',
  message_type: 0,
  message_type_label: 'incoming',
  created_at: conversation.last_activity_at ?? 1797321600,
  conversation,
});

test('新会话首条消息：先 upsert 会话，再 addMessage 与更新活跃时间，刷新未读聚合', () => {
  const { connector, dispatches, spies, audioCalls, onMessageCreated } = makeHarness();
  const conversation = fullConversation();
  const data = messageCreatedPayload(conversation);
  onMessageCreated.call(connector, data);

  assert.deepEqual(
    dispatches.map(([type]) => type),
    ['addConversation', 'addMessage', 'updateConversationLastActivity'],
    '必须先创建会话，ADD_MESSAGE 才能命中',
  );
  const added = dispatches[0][1];
  assert.equal(added.id, 101);
  assert.equal(added.inbox_id, 7);
  assert.equal(added.meta.sender.id, 55);
  assert.equal(added.messages.length, 1);
  assert.equal(dispatches[1][1], data, 'addMessage 仍使用原始事件载荷');
  assert.deepEqual(dispatches[2][1], {
    lastActivityAt: 1797321600,
    conversationId: 101,
  });
  assert.equal(spies.unreadRefresh, 1, '事件带 unread_count 时刷新 conversationUnreadCounts');
  assert.equal(spies.listRefresh, 0, '快照完整且带未读数时不需要额外列表刷新');
  assert.equal(audioCalls.length, 1, '音频提醒逻辑保持');
});

test('已存在会话：不重复 addConversation，不重复建消息（去重交给 store）', () => {
  const conversation = fullConversation();
  const { connector, dispatches, spies, onMessageCreated } = makeHarness({
    conversations: [conversation],
  });
  onMessageCreated.call(connector, messageCreatedPayload(conversation));
  assert.deepEqual(
    dispatches.map(([type]) => type),
    ['addMessage', 'updateConversationLastActivity'],
    '已有会话不应再次 upsert',
  );
  assert.equal(spies.unreadRefresh, 1);
  assert.equal(spies.listRefresh, 0);
});

test('新会话没有 unread_count：仍 upsert，但补一次轻量列表刷新', () => {
  const conversation = fullConversation();
  delete conversation.unread_count;
  const { connector, dispatches, spies, onMessageCreated } = makeHarness();
  onMessageCreated.call(connector, messageCreatedPayload(conversation));
  assert.deepEqual(
    dispatches.map(([type]) => type),
    ['addConversation', 'addMessage', 'updateConversationLastActivity'],
  );
  assert.equal(dispatches[0][1].unread_count, 0);
  assert.equal(spies.unreadRefresh, 0);
  assert.equal(spies.listRefresh, 1, '无法判定未读的新会话必须触发一次列表刷新');
});

test('退化快照（inbox_id=0）：不 upsert 会话，消息仍交给 addMessage，并回退列表刷新', () => {
  const conversation = fullConversation();
  conversation.inbox_id = 0;
  const { connector, dispatches, spies, onMessageCreated } = makeHarness();
  onMessageCreated.call(connector, messageCreatedPayload(conversation));
  assert.deepEqual(
    dispatches.map(([type]) => type),
    ['addMessage', 'updateConversationLastActivity'],
    '缺少 inbox_id 的会话不能写进 allConversations',
  );
  assert.equal(spies.unreadRefresh, 1, '事件仍带未读数时照常刷新聚合');
  assert.equal(spies.listRefresh, 1, '快照不可用且会话不在列表时必须回退刷新');
});

test('事件缺少 conversation 或缺字段时不抛错，addMessage 后触发列表刷新', () => {
  const { connector, dispatches, spies, onMessageCreated } = makeHarness();
  assert.doesNotThrow(() => onMessageCreated.call(connector, undefined));
  assert.deepEqual(dispatches, []);
  assert.equal(spies.unreadRefresh, 0);
  assert.equal(spies.listRefresh, 1);

  const second = makeHarness();
  assert.doesNotThrow(() =>
    second.onMessageCreated.call(second.connector, {
      id: 42,
      conversation_id: 101,
      content: '没有 conversation 的事件',
    }),
  );
  assert.deepEqual(
    second.dispatches.map(([type]) => type),
    ['addMessage'],
    '没有会话快照时仍把消息交给 store（已有会话可用）',
  );
  assert.equal(second.spies.listRefresh, 1);
  assert.equal(second.spies.unreadRefresh, 0);
});

test('缺 last_activity_at 的已有会话不会被写成 undefined', () => {
  const conversation = fullConversation();
  delete conversation.last_activity_at;
  delete conversation.last_message_at;
  delete conversation.timestamp;
  const { connector, dispatches, onMessageCreated } = makeHarness({
    conversations: [conversation],
  });
  onMessageCreated.call(connector, {
    conversation_id: 101,
    content: '事件没有 conversation',
  });
  assert.deepEqual(
    dispatches.map(([type]) => type),
    ['addMessage'],
    '活跃时间未知时不提交会用 undefined 覆盖旧值的 mutation',
  );
});

test('列表补拉：in-flight 合并 + 5 秒节流，避免事件风暴重复请求', async () => {
  const calls = [];
  let resolveFirst;
  const connector = {
    lastConversationListRefreshAt: null,
    conversationListRefreshInFlight: false,
    app: {
      $store: {
        dispatch(type) {
          calls.push(type);
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        },
      },
    },
  };
  createRefreshConversationList.call(connector);
  assert.deepEqual(calls, ['fetchAllConversations']);
  assert.equal(connector.conversationListRefreshInFlight, true);
  createRefreshConversationList.call(connector);
  assert.equal(calls.length, 1, '在途时重复调用不新增请求');
  resolveFirst();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connector.conversationListRefreshInFlight, false);
  createRefreshConversationList.call(connector);
  assert.equal(calls.length, 1, '5 秒节流窗口内不重复请求');
  connector.lastConversationListRefreshAt = Date.now() - 6000;
  createRefreshConversationList.call(connector);
  assert.equal(calls.length, 2, '超过节流窗口后可再次刷新');
  resolveFirst();
  await new Promise((resolve) => setImmediate(resolve));
});

// ---- 会话/消息合并回归 ------------------------------------------------------

test('新会话快照预览 + 实时消息：按 id 去重并保留 content_attributes', () => {
  const preview = {
    id: 9001,
    conversation_id: 101,
    content: '首条消息',
    message_type: 0,
    content_attributes: { console_delivery: 'sending' },
    attachments: [],
  };
  const realtime = {
    id: 9001,
    conversation_id: 101,
    content: '首条消息',
    message_type: 0,
    content_attributes: {},
    attachments: [],
    conversation: fullConversation(),
  };
  const messages = [preview];
  const first = upsertMessage(messages, realtime);
  assert.equal(first.appended, false);
  assert.equal(messages.length, 1, '同 id 的消息不能重复入 store');
  assert.equal(
    messages[0].content_attributes.console_delivery,
    'sending',
    '空 content_attributes 不能冲掉已有投递状态',
  );
  // 同一事件重放仍只有一条。
  upsertMessage(messages, realtime);
  assert.equal(messages.length, 1);
  // 新消息按 id 追加。
  const appended = upsertMessage(messages, {
    id: 9002,
    conversation_id: 101,
    content: '第二条',
    content_attributes: {},
  });
  assert.equal(appended.appended, true);
  assert.equal(messages.length, 2);
});

test('会话快照合并保留已加载消息与投递字段', () => {
  const existingConversation = {
    id: 101,
    messages: [
      {
        id: 9001,
        content: '首条消息',
        content_attributes: { console_delivery: 'submitted' },
      },
    ],
  };
  const snapshot = fullConversation();
  snapshot.messages[0].content_attributes = {};
  const merged = mergeConversationMessages(snapshot, existingConversation, {
    prefer: 'incoming',
  });
  assert.equal(merged.messages.length, 1);
  assert.equal(merged.messages[0].content_attributes.console_delivery, 'submitted');
  assert.equal(merged.inbox_id, 7);
});

// ---- store 接线 -------------------------------------------------------------

test('ADD_MESSAGE 对未命中的实时消息不重复入队，并采纳会话快照里的未读数', () => {
  assert.match(INDEX, /upsertMessage\(chat\.messages, message\)/);
  const block = INDEX.slice(
    INDEX.indexOf('[types.ADD_MESSAGE]'),
    INDEX.indexOf('// 重发失败消息时移除旧 failed 气泡'),
  );
  assert.match(block, /message\?\.conversation\?\.unread_count/);
  assert.match(block, /Number\.isFinite\(unreadCount\)/);
  assert.match(block, /chat\.unread_count = Math\.max\(0, Math\.trunc\(unreadCount\)\)/);
  assert.match(block, /upsertMessage/);
  // 既有深合并入口保持不动。
  assert.match(INDEX, /mergeConversationMessages\(/);
});

test('addConversation 对缺 meta/缺 id 的事件快照安全，不 dispatch null 联系人', () => {
  const block = ACTIONS.slice(
    ACTIONS.indexOf('addConversation({ commit'),
    ACTIONS.indexOf('addMentions('),
  );
  assert.match(block, /conversation\.id === undefined/);
  assert.match(block, /const \{ inbox_id: inboxId, meta \} = conversation;/);
  assert.match(block, /const sender = meta\?\.sender;/);
  assert.match(block, /if \(sender\) dispatch\('contacts\/setContact', sender\)/);
  assert.match(block, /commit\(types\.ADD_CONVERSATION, conversation\)/);
});

test('actionCable onMessageCreated 的调用顺序与防重入接线', () => {
  const block = CABLE.slice(
    CABLE.indexOf('onMessageCreated = data => {'),
    CABLE.indexOf('onReload = () => window.location.reload()'),
  );
  const addConversationAt = block.indexOf("dispatch('addConversation'");
  const addMessageAt = block.indexOf("dispatch('addMessage'");
  const updateAt = block.indexOf("dispatch('updateConversationLastActivity'");
  assert.ok(addConversationAt >= 0, '必须 dispatch addConversation');
  assert.ok(addMessageAt > addConversationAt, 'addConversation 必须在 addMessage 之前');
  assert.ok(updateAt > addMessageAt, 'addMessage 之后更新会话最后活跃时间');
  assert.doesNotMatch(
    block,
    /conversation: \{ last_activity_at: lastActivityAt \}/,
    '旧实现会在缺 conversation 时直接解构抛 TypeError',
  );
  assert.match(block, /normalizeRealtimeConversation\(/);
  assert.match(block, /isConversationInStore\(/);
  assert.match(block, /refreshConversationUnreadCountsWithFilteredRetry\(\)/);
  assert.match(block, /refreshConversationListAfterMessage\(\)/);
  assert.match(CABLE, /state\?\.conversations\?\.allConversations/);
});

test('actionCable 的轻量列表补拉使用 fetchAllConversations、in-flight 与节流', () => {
  assert.match(CABLE, /REALTIME_CONVERSATION_LIST_REFRESH_MS = 5000/);
  assert.match(CABLE, /this\.lastConversationListRefreshAt = null/);
  assert.match(CABLE, /this\.conversationListRefreshInFlight = false/);
  const block = CABLE.slice(
    CABLE.indexOf('refreshConversationListAfterMessage = () => {'),
    CABLE.indexOf('onMessageCreated = data => {'),
  );
  assert.match(block, /this\.conversationListRefreshInFlight/);
  assert.match(block, /REALTIME_CONVERSATION_LIST_REFRESH_MS/);
  assert.match(block, /dispatch\('fetchAllConversations'\)/);
  assert.match(block, /\.finally\(\(\) => \{[\s\S]{0,120}conversationListRefreshInFlight = false/);
});

// ---- 绑定/登录/解绑后刷新 Sidebar inboxes ----------------------------------

test('ChannelsPage 统一刷新入口：操作成功后同时刷新 inboxes 与渠道/账号状态', () => {
  assert.match(CHANNELS_PAGE, /import \{ useStore \} from 'vuex';/);
  assert.match(CHANNELS_PAGE, /const store = useStore\(\);/);
  assert.match(
    CHANNELS_PAGE,
    /const refreshSidebarInboxes = \(\) => store\.dispatch\('inboxes\/get'\);/,
  );
  assert.match(
    CHANNELS_PAGE,
    /const refreshAfterChannelChange = \(\) => \{[\s\S]{0,160}refreshSidebarInboxes\(\);[\s\S]{0,80}listRefresh\(\);/,
  );
  const refreshBindings = CHANNELS_PAGE.match(/@refresh="refreshAfterChannelChange"/g) || [];
  assert.ok(refreshBindings.length >= 3, '抽屉/卡片/表格的 refresh 事件都应走统一入口');
  const drawerBinding = CHANNELS_PAGE.slice(CHANNELS_PAGE.indexOf('<ChannelBindDrawer'));
  assert.match(
    drawerBinding,
    /@refresh="refreshAfterChannelChange"/,
    '绑定抽屉 refresh 必须刷新侧栏',
  );
  assert.match(CHANNELS_PAGE, /@click="refreshAfterChannelChange"/);
});

test('绑定/登录/环境准备完成回调都 emit refresh；解绑/启动沿用 refresh 回调', () => {
  // 登录成功（complete）与轮询成功路径。
  assert.match(
    BIND_DRAWER,
    /function complete\(\) \{[\s\S]{0,700}emit\('refresh'\);[\s\S]{0,80}emit\('close'\);/,
  );
  // 环境准备完成后同样刷新。
  assert.match(
    BIND_DRAWER,
    /const next = await loadEnvironment\(\);\s*\/\/[^\n]*\n\s*if \(next\?\.ok\) emit\('refresh'\);/,
  );
  // 账号单元格：检测/启动/解绑成功都 emit refresh（父级走统一入口）。
  const runBlock = ACCOUNTS_CELL.slice(
    ACCOUNTS_CELL.indexOf('async function run('),
    ACCOUNTS_CELL.indexOf('</script>'),
  );
  assert.match(runBlock, /if \(action === 'logout'\)/);
  assert.match(runBlock, /emit\('refresh'\);/);
  assert.match(ACCOUNTS_CELL, /run\(channel, account, 'launch'\)/);
  assert.match(ACCOUNTS_CELL, /run\(channel, account, 'logout'\)/);
});

test('Sidebar 只在挂载时拉 inbox + 可见性/聚焦兜底（10 秒节流、无高频轮询）', () => {
  assert.match(
    SIDEBAR,
    /onMounted\(\(\) => \{[\s\S]{0,500}store\.dispatch\('inboxes\/get'\)/,
  );
  assert.match(SIDEBAR, /INBOX_REVALIDATE_INTERVAL_MS = 10000/);
  assert.match(SIDEBAR, /useEventListener\(document, 'visibilitychange', revalidateInboxes\)/);
  assert.match(SIDEBAR, /useEventListener\(window, 'focus', revalidateInboxes\)/);
  assert.match(SIDEBAR, /store\.dispatch\('inboxes\/get'\);[\s\S]{0,80}lastInboxRevalidateAt = Date\.now\(\)/);
  assert.match(
    SIDEBAR,
    /now - lastInboxRevalidateAt < INBOX_REVALIDATE_INTERVAL_MS/,
    '兜底刷新必须节流',
  );
  assert.doesNotMatch(SIDEBAR, /setInterval\([\s\S]{0,80}inboxes\/get/);
});

test('actionCable 规范化函数本身不依赖 Vue/浏览器（可被 node:test 直接执行）', () => {
  assert.equal(typeof normalizeRealtimeConversation, 'function');
  assert.equal(typeof finiteNumberOrNull, 'function');
  assert.equal(finiteNumberOrNull(''), null);
  assert.equal(finiteNumberOrNull('12'), 12);
  assert.equal(finiteNumberOrNull('bad'), null);
});
