// 消息失败态、去重合并、重发与发送中禁用（T5/T8b）。
//
// 纯函数（去重定位、字段合并、重发载荷、失败原因）直接 import 做行为断言；
// 组件/store 的接线用最小源码断言锁定契约。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CONSOLE_DELIVERY_CHIP_KEY,
  RETRY_ATTACHMENT_UNAVAILABLE_MESSAGE,
  buildFailedMessage,
  buildRetryPendingMessage,
  buildRetrySendPayload,
  deliveryChipOf,
  findPendingMessageIndex,
  getDeliveryErrorMessage,
  mergeMessage,
  removeMessageFromList,
  resolveDeliveryFailureReason,
  resolveRetryMessage,
  upsertMessage,
} from '../ui/app/javascript/dashboard/store/modules/conversations/messageHelpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MESSAGE_DIR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/components-next/message'
);
const CONVERSATIONS_DIR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/store/modules/conversations'
);
const WIDGETS_DIR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/components/widgets/conversation'
);

const readSource = filePath => readFileSync(filePath, 'utf8');
const STATUS = readSource(path.join(MESSAGE_DIR, 'MessageStatus.vue'));
const MESSAGE = readSource(path.join(MESSAGE_DIR, 'Message.vue'));
const MESSAGE_LIST = readSource(path.join(MESSAGE_DIR, 'MessageList.vue'));
const INDEX = readSource(path.join(CONVERSATIONS_DIR, 'index.js'));
const HELPERS = readSource(path.join(CONVERSATIONS_DIR, 'helpers.js'));
const MESSAGE_HELPERS = readSource(
  path.join(CONVERSATIONS_DIR, 'messageHelpers.js')
);
const ACTIONS = readSource(path.join(CONVERSATIONS_DIR, 'actions.js'));
const MESSAGES_VIEW = readSource(
  path.join(WIDGETS_DIR, 'MessagesView.vue')
);
const REPLY_BOX = readSource(path.join(WIDGETS_DIR, 'ReplyBox.vue'));
const CHATLIST_ZH = readSource(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/i18n/locale/zh_CN/chatlist.json'
  )
);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sliceBetween = (source, startMarker, endMarker, label) => {
  const start = source.indexOf(startMarker);
  assert.ok(start > -1, `找不到起点（${label}）: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > -1, `找不到终点（${label}）: ${endMarker}`);
  return source.slice(start, end);
};

const ADD_MESSAGE_BODY = sliceBetween(
  INDEX,
  '[types.ADD_MESSAGE]',
  '[types.SET_AUTO_TRANSLATING]',
  'ADD_MESSAGE'
);
const CREATE_PENDING_BODY = sliceBetween(
  ACTIONS,
  'createPendingMessageAndSend:',
  'sendMessageWithData:',
  'createPendingMessageAndSend'
);
const SEND_MESSAGE_BODY = sliceBetween(
  ACTIONS,
  'sendMessageWithData:',
  'retryFailedMessage:',
  'sendMessageWithData'
);
const RETRY_MESSAGE_BODY = sliceBetween(
  ACTIONS,
  'retryFailedMessage:',
  'getContactInfoRequestAvailability:',
  'retryFailedMessage'
);

test('MessageStatus 为 failed 配置红色感叹号图标、颜色与「发送失败」文案', () => {
  const iconBlock = sliceBetween(
    STATUS,
    'const statusIcon = computed',
    'const statusColor = computed',
    '图标映射'
  );
  const colorBlock = sliceBetween(
    STATUS,
    'const statusColor = computed',
    'const tooltipText = computed',
    '颜色映射'
  );
  const textBlock = sliceBetween(
    STATUS,
    'const tooltipText = computed',
    '</script>',
    '文案映射'
  );

  assert.match(
    iconBlock,
    /\[MESSAGE_STATUS\.FAILED\]:\s*'i-lucide-circle-alert'/
  );
  assert.match(colorBlock, /\[MESSAGE_STATUS\.FAILED\]:\s*'text-n-ruby-11'/);
  assert.match(
    textBlock,
    /\[MESSAGE_STATUS\.FAILED\]:\s*t\('CHAT_LIST\.FAILED_TO_SEND'\)/
  );
  // 文案键必须在中文语言包里真的存在，tooltip 才是「发送失败」。
  assert.match(CHATLIST_ZH, /"FAILED_TO_SEND":\s*"发送失败"/);
});

test('Message.vue 失败原因优先 content_attributes.console_delivery_error，meta.error 兜底', () => {
  const reasonBlock = sliceBetween(
    MESSAGE,
    'const deliveryFailureReason = computed',
    'const isDeliveryFailed = computed',
    '失败原因计算'
  );
  assert.match(
    reasonBlock,
    /resolveDeliveryFailureReason\(props\.contentAttributes, props\.meta\)/
  );
  // MessageList 深转 camelCase 后，失败消息的 meta 仍要透传到 Message.vue。
  assert.match(MESSAGE, /meta: \{ type: Object, default: \(\) => \(\{\}\) \}/);

  assert.match(MESSAGE, /const isDeliveryFailed = computed/);
  assert.match(MESSAGE, /props\.status === MESSAGE_STATUS\.FAILED/);

  const failedBlock = sliceBetween(
    MESSAGE,
    'v-if="isDeliveryFailed',
    'v-if="shouldShowContextMenu"',
    '失败态模板块'
  );
  // 红色感叹号复用的就是 MessageStatus 的 failed 分支。
  assert.match(failedBlock, /MessageStatus/);
  assert.match(failedBlock, /deliveryFailureReason/);
  assert.match(failedBlock, /重发/);
  assert.match(failedBlock, /emit\('retry'\)/);
});

test('R5 失败原因解析：content_attributes 为主、meta.error 兜底、缺省未知原因', () => {
  assert.equal(
    resolveDeliveryFailureReason(
      { console_delivery_error: '账号已离线，请先重新登录' },
      { error: '别的错误' }
    ),
    '账号已离线，请先重新登录'
  );
  assert.equal(
    resolveDeliveryFailureReason(
      { consoleDeliveryError: '账号已过期' },
      { error: '别的错误' }
    ),
    '账号已过期'
  );
  assert.equal(
    resolveDeliveryFailureReason(
      {},
      { error: '账号已离线，请先重新登录' }
    ),
    '账号已离线，请先重新登录'
  );
  assert.equal(
    resolveDeliveryFailureReason(
      { console_delivery_error: '   ' },
      { error: '  ' }
    ),
    '未知原因'
  );
  assert.equal(resolveDeliveryFailureReason(undefined, undefined), '未知原因');
});

test('R5 catch 把后端原因同时写入 meta.error 与 content_attributes.console_delivery_error', () => {
  const catchBlock = sliceBetween(
    SEND_MESSAGE_BODY,
    '} catch (error) {',
    'throw error;',
    '发送失败 catch'
  );
  assert.match(catchBlock, /buildFailedMessage\(pendingMessage, error\)/);
  assert.match(MESSAGE_HELPERS, /console_delivery_error: errorMessage/);
  assert.match(
    MESSAGE_HELPERS,
    /meta: \{ \.\.\.\(pendingMessage\.meta \|\| \{\}\), error: errorMessage \}/
  );

  const failed = buildFailedMessage(
    {
      id: 'tmp-1',
      echo_id: 'tmp-1',
      conversation_id: 7,
      content: 'hello',
      content_attributes: { in_reply_to: 3 },
    },
    {
      response: {
        data: { error: '账号已离线，请先重新登录' },
      },
    }
  );
  assert.equal(failed.status, 'failed');
  assert.equal(failed.content, 'hello');
  assert.equal(failed.meta.error, '账号已离线，请先重新登录');
  assert.equal(
    failed.content_attributes.console_delivery_error,
    '账号已离线，请先重新登录'
  );
  // 既有 content_attributes 不能被覆盖掉。
  assert.equal(failed.content_attributes.in_reply_to, 3);
  // 没有后端 body 时也要给出可读原因，而不是 undefined。
  assert.equal(getDeliveryErrorMessage(new Error('Network Error')), 'Network Error');
  assert.equal(getDeliveryErrorMessage({}), '发送失败');
});

test('R1 去重只按同 id / echo_id，30 秒内同内容不再兜底合并', () => {
  const base = { message_type: 1, content: '好', created_at: 1000 };
  const chat = {
    messages: [{ ...base, id: 'tmp-a', echo_id: 'tmp-a', status: 'progress' }],
  };

  // 同内容、同方向、30 秒内、但 id/echo 不同 → 不是同一条。
  assert.equal(
    findPendingMessageIndex(chat, {
      ...base,
      id: 'tmp-b',
      echo_id: 'tmp-b',
      created_at: 1001,
    }),
    -1
  );
  // 同 id 命中。
  assert.equal(
    findPendingMessageIndex(chat, { ...base, id: 'tmp-a' }),
    0
  );
  // echo_id 命中（服务端 id 与 echo_id 同时到达）。
  assert.equal(
    findPendingMessageIndex(chat, {
      ...base,
      id: 9001,
      echo_id: 'tmp-a',
    }),
    0
  );
  // MessageList camelCase 后的 echoId 也能命中。
  assert.equal(
    findPendingMessageIndex(chat, { ...base, id: 9001, echoId: 'tmp-a' }),
    0
  );

  // 两条（乃至三条）真实同文发送各自保留气泡。
  const messages = [];
  const optimistic = id => ({
    id,
    echo_id: id,
    message_type: 1,
    content: '好',
    created_at: 2000,
    status: 'progress',
  });
  upsertMessage(messages, optimistic('tmp-1'));
  upsertMessage(messages, optimistic('tmp-2'));
  upsertMessage(messages, {
    ...optimistic('tmp-3'),
    created_at: 2001,
    attachments: [{ id: 'attachment-1' }],
  });
  assert.equal(messages.length, 3);
  assert.deepEqual(
    messages.map(message => message.id),
    ['tmp-1', 'tmp-2', 'tmp-3']
  );

  // echo_id 命中时替换/合并乐观气泡，不新增气泡。
  upsertMessage(messages, {
    id: 501,
    echo_id: 'tmp-1',
    message_type: 1,
    content: '好',
    status: 'sent',
    attachments: [{ id: 1 }],
  });
  assert.equal(messages.length, 3);
  const replaced = messages.find(message => message.id === 501);
  assert.ok(replaced, '服务端消息应替换 echo_id 命中的乐观气泡');
  assert.equal(replaced.status, 'sent');
  assert.equal(replaced.echo_id, 'tmp-1');
  assert.equal(messages[1].id, 'tmp-2');

  // 源码不再保留内容+时间窗口兜底。
  assert.doesNotMatch(HELPERS, /MESSAGE_MERGE_WINDOW_SECONDS/);
  assert.doesNotMatch(HELPERS, /isSameOutgoingMessage/);
  assert.doesNotMatch(INDEX, /MESSAGE_MERGE_WINDOW_SECONDS/);
  assert.doesNotMatch(MESSAGE_HELPERS, /isSameOutgoingMessage/);
});

test('R4 同 id / echo_id 更新按字段合并，最小回执不冲掉正文、附件与消息类型', () => {
  const existing = {
    id: 5,
    echo_id: 'echo-5',
    conversation_id: 1,
    content: '原始正文',
    message_type: 1,
    attachments: [{ id: 11, file_type: 'image' }],
    content_attributes: { in_reply_to: 9 },
    status: 'progress',
  };
  const minimalUpdate = {
    id: 5,
    conversation_id: 1,
    status: 'failed',
    content_attributes: { console_delivery_error: 'PROVIDER_SEND_FAILED' },
    content: undefined,
  };
  const merged = mergeMessage(existing, minimalUpdate);
  assert.equal(merged.content, '原始正文');
  assert.equal(merged.message_type, 1);
  assert.deepEqual(merged.attachments, existing.attachments);
  assert.equal(merged.status, 'failed');
  assert.equal(
    merged.content_attributes.console_delivery_error,
    'PROVIDER_SEND_FAILED'
  );
  assert.equal(merged.echo_id, 'echo-5');

  // incoming 里显式 undefined 的字段不能覆盖旧值。
  assert.equal(
    mergeMessage({ id: 1, content: 'keep' }, { id: 1, content: undefined })
      .content,
    'keep'
  );
  // incoming 有值的字段要覆盖旧值（完整服务端消息覆盖乐观气泡）。
  const optimistic = {
    id: 'tmp-1',
    echo_id: 'tmp-1',
    content: 'hi',
    status: 'progress',
    message_type: 1,
    created_at: 100,
  };
  const full = {
    id: 777,
    echo_id: 'tmp-1',
    content: 'hi',
    status: 'sent',
    message_type: 1,
    attachments: [{ id: 1 }],
    sender: { id: 2 },
    content_attributes: { in_reply_to: 4 },
  };
  const replaced = mergeMessage(optimistic, full);
  assert.equal(replaced.id, 777);
  assert.equal(replaced.status, 'sent');
  assert.deepEqual(replaced.attachments, [{ id: 1 }]);
  assert.deepEqual(replaced.sender, { id: 2 });
  assert.deepEqual(replaced.content_attributes, { in_reply_to: 4 });

  // upsert 命中后走合并，不整条替换。
  const messages = [{ ...existing }];
  const result = upsertMessage(messages, minimalUpdate);
  assert.equal(result.appended, false);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, '原始正文');
  assert.equal(messages[0].message_type, 1);
  assert.deepEqual(messages[0].attachments, existing.attachments);

  // ADD_MESSAGE 必须调用字段合并的 upsertMessage，而不是整条赋值。
  assert.match(ADD_MESSAGE_BODY, /upsertMessage\(chat\.messages, message\)/);
  assert.doesNotMatch(
    ADD_MESSAGE_BODY,
    /chat\.messages\[pendingMessageIndex\] = message/
  );
});

test('R2/R3 重发使用新 echo_id 构造 create DTO，并移除旧失败气泡只留一条', () => {
  const failed = {
    id: 42,
    echo_id: 'failed-echo-42',
    conversation_id: 7,
    content: '你好',
    content_attributes: {
      in_reply_to: 9,
      console_delivery_error: '账号已离线',
      console_delivery: 'failed',
      external_error: 'x',
    },
    attachments: [],
    private: false,
    files: [new Blob(['a'])],
    status: 'failed',
    message_type: 1,
    sender: { name: 'agent' },
  };

  const payload = buildRetrySendPayload(failed, { echoId: 'new-echo-id' });
  assert.equal(payload.conversationId, 7);
  assert.equal(payload.message, '你好');
  // 只保留业务属性（引用等），旧的失败标记不随重发带回去。
  assert.deepEqual(payload.contentAttributes, { in_reply_to: 9 });
  assert.equal(payload.echo_id, 'new-echo-id');
  assert.notEqual(payload.echo_id, failed.id);
  assert.notEqual(payload.echo_id, failed.echo_id);
  assert.equal(payload.files.length, 1);
  assert.equal(payload.private, false);

  // MessageList 透传的是 camelCase 消息，同样能构造正确 DTO。
  const camelPayload = buildRetrySendPayload(
    {
      id: 42,
      echoId: 'failed-echo-42',
      conversationId: 7,
      content: '你好',
      contentAttributes: { in_reply_to: 9 },
      attachments: [],
    },
    { echoId: 'other-new-id' }
  );
  assert.equal(camelPayload.conversationId, 7);
  assert.equal(camelPayload.message, '你好');
  assert.equal(camelPayload.contentAttributes.in_reply_to, 9);
  assert.equal(camelPayload.echo_id, 'other-new-id');

  // 未注入时默认生成全新 UUID，不复用旧失败消息的 id / echo_id。
  const generated = buildRetrySendPayload(failed);
  assert.match(generated.echo_id, UUID_RE);
  assert.notEqual(generated.echo_id, String(failed.id));
  assert.notEqual(generated.echo_id, failed.echo_id);

  // 重发新建 pending 气泡：新 echo_id 同时作为临时 id，新气泡出现、旧气泡移除。
  const chat = { messages: [failed] };
  const pending = buildRetryPendingMessage(failed);
  assert.match(pending.echo_id, UUID_RE);
  assert.equal(pending.id, pending.echo_id);
  assert.equal(pending.conversation_id, 7);
  assert.equal(pending.content, '你好');
  assert.equal(pending.status, 'progress');
  assert.equal(pending.message_type, 1);
  assert.equal(pending.files.length, 1);
  assert.deepEqual(pending.sender, { name: 'agent' });
  chat.messages = removeMessageFromList(chat.messages, {
    conversationId: 7,
    id: 42,
    echoId: 'failed-echo-42',
  });
  assert.equal(chat.messages.length, 0);
  upsertMessage(chat.messages, pending);
  // 适配层回显新 echo_id → 替换 pending，最终只有一条。
  upsertMessage(chat.messages, {
    id: 99,
    echo_id: pending.echo_id,
    conversation_id: 7,
    content: '你好',
    status: 'sent',
    message_type: 1,
  });
  assert.equal(chat.messages.length, 1);
  assert.equal(chat.messages[0].id, 99);
  assert.equal(chat.messages[0].status, 'sent');
});

test('R2 纯附件且前端已无原始文件字节时明确报错，不静默发空消息', () => {
  const attachmentOnly = {
    conversationId: 1,
    id: 'tmp-attachment',
    content: '',
    attachments: [{ id: 'tmp-attachment' }],
  };
  assert.throws(
    () => buildRetrySendPayload(attachmentOnly),
    error =>
      error.message === RETRY_ATTACHMENT_UNAVAILABLE_MESSAGE &&
      error.code === 'RETRY_ATTACHMENT_UNAVAILABLE'
  );
  assert.equal(
    RETRY_ATTACHMENT_UNAVAILABLE_MESSAGE,
    '无法恢复附件，请重新上传'
  );
  // MessageList 深转 camelCase 后的空对象不是可上传文件，同样不能静默发送。
  assert.throws(
    () => buildRetrySendPayload({ ...attachmentOnly, files: [{}] }),
    error => error.code === 'RETRY_ATTACHMENT_UNAVAILABLE'
  );

  // 仍能恢复原始文件字节时正常携带 files。
  const blob = new Blob(['hello']);
  const payload = buildRetrySendPayload(
    {
      conversationId: 1,
      content: '',
      attachments: [{ id: 'tmp-attachment' }],
      files: [blob],
    },
    { echoId: 'echo-with-files' }
  );
  assert.deepEqual(payload.files, [blob]);
  assert.equal(payload.message, '');

  // 失败气泡经过 MessageList 深转后 files 可能已被改写；重发 action 必须
  // 回到 store 里的原消息取回原始文件素材。
  const stored = {
    id: 'tmp-attachment',
    echo_id: 'tmp-attachment',
    conversation_id: 1,
    content: '',
    attachments: [{ id: 'tmp-attachment' }],
    files: [blob],
    status: 'failed',
  };
  const fromList = {
    id: 'tmp-attachment',
    echoId: 'tmp-attachment',
    conversationId: 1,
    content: '',
    attachments: [{ id: 'tmp-attachment' }],
    files: [{}],
    status: 'failed',
  };
  const storeChat = { messages: [stored] };
  const resolved = resolveRetryMessage(storeChat, fromList);
  assert.equal(resolved, stored);
  const retryPayload = buildRetrySendPayload(resolved);
  assert.deepEqual(retryPayload.files, [blob]);
});

test('重发走专用 action：正确映射 DTO、删旧气泡、不新增后端接口', () => {
  assert.match(MESSAGE_LIST, /@retry="emit\('retry', entry\.message\)"/);
  assert.match(MESSAGES_VIEW, /@retry="handleMessageRetry"/);
  assert.match(MESSAGES_VIEW, /handleMessageRetry\(message\)/);
  // 不再把 camelCase 消息 useSnakeCase 后直接交给 MessageApi.create。
  assert.doesNotMatch(MESSAGES_VIEW, /useSnakeCase\(message\)/);
  assert.doesNotMatch(MESSAGES_VIEW, /useSnakeCase/);
  assert.match(MESSAGES_VIEW, /retryFailedMessage/);
  assert.match(MESSAGES_VIEW, /useAlert/);
  // MessagesView 只 dispatch 专用 action，由 action 组装 create DTO。
  const retryViewBlock = sliceBetween(
    MESSAGES_VIEW,
    'async handleMessageRetry(message)',
    'toggleReplyEditorSize()',
    'handleMessageRetry'
  );
  assert.doesNotMatch(retryViewBlock, /sendMessageWithData/);
  assert.match(retryViewBlock, /dispatch\('retryFailedMessage', message\)/);

  // action 先从 store 找回失败原文（含原始文件），再删旧气泡并重发。
  assert.match(RETRY_MESSAGE_BODY, /resolveRetryMessage\(/);
  assert.match(RETRY_MESSAGE_BODY, /buildRetryPendingMessage\(/);
  assert.match(RETRY_MESSAGE_BODY, /commit\(types\.DELETE_MESSAGE, message\)/);
  assert.match(
    RETRY_MESSAGE_BODY,
    /return dispatch\('sendMessageWithData', pendingMessage\)/
  );
  // 只走既有 MessageApi.create，不引入新接口；旧 id 不再被当作 echo_id 复用。
  assert.match(SEND_MESSAGE_BODY, /MessageApi\.create\(pendingMessage\)/);
  assert.doesNotMatch(SEND_MESSAGE_BODY, /retryEchoId/);
  assert.doesNotMatch(SEND_MESSAGE_BODY, /MessageApi\.retry/);
  assert.doesNotMatch(MESSAGE, /fetch\(|axios|MessageApi\./);
});

test('发送中防双击：同一 echo_id 进行中不重复 dispatch，pending 期间禁用发送', () => {
  assert.match(ACTIONS, /const inFlightSendsByEchoId = new Map\(\);/);
  assert.match(SEND_MESSAGE_BODY, /const echoKey = echoId \|\| id;/);
  assert.match(SEND_MESSAGE_BODY, /inFlightSendsByEchoId\.has\(echoKey\)/);
  assert.match(
    SEND_MESSAGE_BODY,
    /return inFlightSendsByEchoId\.get\(echoKey\)/
  );
  assert.match(SEND_MESSAGE_BODY, /inFlightSendsByEchoId\.set\(echoKey, request\)/);
  assert.match(SEND_MESSAGE_BODY, /finally \{/);
  assert.match(SEND_MESSAGE_BODY, /inFlightSendsByEchoId\.delete\(echoKey\)/);
  // 守卫必须先于真正发请求，否则防不住第二条 POST。
  assert.ok(
    SEND_MESSAGE_BODY.indexOf('inFlightSendsByEchoId.has(echoKey)') <
      SEND_MESSAGE_BODY.indexOf('MessageApi.create(pendingMessage)'),
    '防重复发送守卫必须位于 MessageApi.create 之前'
  );

  // 发送按钮在 pending 期间禁用（ReplyBox 通过 pendingSendCount 计数处理多消息连发）。
  assert.match(REPLY_BOX, /pendingSendCount/);
  assert.match(REPLY_BOX, /if \(this\.isSendingMessage\) return true;/);
  assert.match(REPLY_BOX, /this\.pendingSendCount \+= 1;/);
  assert.match(REPLY_BOX, /this\.pendingSendCount -= 1;/);
});

test('R9 createPendingMessageAndSend 返回 dispatch Promise，等待整个请求周期', () => {
  assert.match(
    CREATE_PENDING_BODY,
    /return dispatch\('sendMessageWithData', pendingMessage\)/
  );
  // ReplyBox await 这个 action，pendingSendCount 才能覆盖 HTTP 请求全过程。
  assert.match(
    REPLY_BOX,
    /await this\.\$store\.dispatch\(\s*'createPendingMessageAndSend'/
  );
});

test('事件流解包：message.created / updated / deleted 都取 data.message 并回退 data', () => {
  const POLL = readSource(path.join(ROOT, 'ui/standalone/actioncable-poll.js'));
  const normalizeBlock = sliceBetween(
    POLL,
    'function normalizeEvent(',
    'function parseSseFrame(',
    'normalizeEvent'
  );
  // message.* 分支（位于 conversation.updated 分支之前）必须覆盖三种事件，
  // 且解包失败时回退原始 data，onMessageUpdated 才不会拿到缺 id 的外层对象。
  const messageBranch = normalizeBlock.slice(
    0,
    normalizeBlock.indexOf("if (eventName === 'conversation.updated')")
  );
  assert.match(messageBranch, /eventName === 'message\.created'/);
  assert.match(messageBranch, /eventName === 'message\.updated'/);
  assert.match(messageBranch, /eventName === 'message\.deleted'/);
  assert.match(messageBranch, /return data\.message \|\| data;/);
  // 不带 message 字段的平铺消息对象保持原样返回。
  assert.match(normalizeBlock, /const data = payload \|\| \{\};/);
  assert.match(
    normalizeBlock,
    /if \(eventName === 'conversation\.updated'\) \{\s*return data\.conversation \|\| data;/
  );
});

test('deliveryChipOf 七种 AllBot 投递状态逐字映射 label 与 tone', () => {
  const expected = {
    queued: { label: '待发送', tone: 'neutral' },
    sending: { label: '发送中', tone: 'neutral' },
    submitted: { label: '平台已接受', tone: 'green' },
    failed: { label: '发送失败', tone: 'red' },
    unknown: { label: '结果未知', tone: 'amber' },
    retry_wait: { label: '等待重试', tone: 'amber' },
    expired: { label: '已过期', tone: 'red' },
  };
  for (const [status, { label, tone }] of Object.entries(expected)) {
    const chip = deliveryChipOf({ console_delivery: status });
    assert.deepEqual(chip, { key: status, label, tone, title: label });
  }
  assert.equal(Object.keys(expected).length, 7);
});

test('deliveryChipOf：unknown 是「结果未知」琥珀色，不是失败也不是成功；error 进 title', () => {
  const chip = deliveryChipOf({
    console_delivery: 'unknown',
    console_delivery_error: 'fetch failed',
  });
  assert.equal(chip.key, 'unknown');
  assert.equal(chip.label, '结果未知');
  assert.equal(chip.tone, 'amber');
  assert.notEqual(chip.tone, 'red');
  assert.notEqual(chip.key, 'failed');
  assert.equal(chip.title, 'fetch failed');
  assert.notEqual(chip.label, '发送失败');

  // 无 error 时 title 回退标签；空白 error 不算。
  assert.equal(deliveryChipOf({ console_delivery: 'unknown' }).title, '结果未知');
  assert.equal(
    deliveryChipOf({
      console_delivery: 'unknown',
      console_delivery_error: '   ',
    }).title,
    '结果未知'
  );

  // 失败/已过期带 error 同样进 title，标签仍逐字对齐。
  const failed = deliveryChipOf({
    console_delivery: 'failed',
    console_delivery_error: '账号已离线',
  });
  assert.equal(failed.label, '发送失败');
  assert.equal(failed.tone, 'red');
  assert.equal(failed.title, '账号已离线');
});

test('deliveryChipOf：兼容 snake/camel、accepted→submitted、空值/未知值→null', () => {
  const camel = deliveryChipOf({ consoleDelivery: 'submitted' });
  assert.equal(camel.key, 'submitted');
  assert.equal(camel.label, '平台已接受');
  assert.equal(camel.tone, 'green');

  const camelError = deliveryChipOf({
    consoleDelivery: 'retry_wait',
    consoleDeliveryError: 'timeout',
  });
  assert.equal(camelError.key, 'retry_wait');
  assert.equal(camelError.title, 'timeout');

  assert.deepEqual(deliveryChipOf({ console_delivery: 'accepted' }), {
    key: 'submitted',
    label: '平台已接受',
    tone: 'green',
    title: '平台已接受',
  });
  assert.equal(deliveryChipOf({ consoleDelivery: 'accepted' }).key, 'submitted');

  // snake 主键优先于 camel。
  const both = deliveryChipOf({
    console_delivery: 'queued',
    consoleDelivery: 'failed',
  });
  assert.equal(both.key, 'queued');

  assert.equal(deliveryChipOf(), null);
  assert.equal(deliveryChipOf(null), null);
  assert.equal(deliveryChipOf({}), null);
  assert.equal(deliveryChipOf({ console_delivery: '' }), null);
  assert.equal(deliveryChipOf({ console_delivery: 'not-a-status' }), null);
  assert.equal(deliveryChipOf({ consoleDelivery: '   ' }), null);
});

test('Message.vue 在有投递 chip 时改渲染 chip、不渲染 Chatwoot 的 ✓/✓✓/progress 图标', () => {
  assert.equal(typeof CONSOLE_DELIVERY_CHIP_KEY, 'symbol');

  // 出站且有 console_delivery 才计算 chip：入站/旧消息保持原样。
  const chipBlock = sliceBetween(
    MESSAGE,
    'const deliveryChip = computed',
    'const deliveryFailureReason = computed',
    '投递 chip 计算'
  );
  assert.match(chipBlock, /props\.messageType !== MESSAGE_TYPES\.OUTGOING/);
  assert.match(chipBlock, /deliveryChipOf\(props\.contentAttributes\)/);
  assert.match(chipBlock, /return null/);
  assert.match(MESSAGE, /provide\(CONSOLE_DELIVERY_CHIP_KEY,\s*deliveryChip\)/);
  assert.match(
    MESSAGE,
    /import \{[\s\S]*CONSOLE_DELIVERY_CHIP_KEY[\s\S]*\} from 'dashboard\/store\/modules\/conversations\/messageHelpers'/
  );

  // 失败/已过期：保留失败行（原因 + 重发），同时展示 chip。
  assert.match(MESSAGE, /isDeliveryFailed = computed/);
  const failedBlock = sliceBetween(
    MESSAGE,
    'v-if="isDeliveryFailed',
    'v-if="shouldShowContextMenu"',
    '失败态模板块'
  );
  assert.match(failedBlock, /MessageStatus/);
  assert.match(failedBlock, /v-if="deliveryChip"/);
  assert.match(failedBlock, /:title="deliveryChip\.title"/);
  assert.match(failedBlock, /deliveryFailureReason/);
  assert.match(failedBlock, /重发/);

  // 非失败态：Message.vue 在 meta 区渲染投递 chip（title = error || label，按 tone 上色）。
  const nonFailedChipRow = MESSAGE.match(
    /<div\s+v-if="\s*deliveryChip &&\s*!isDeliveryFailed &&[\s\S]*?<\/div>/
  );
  assert.ok(nonFailedChipRow, '找不到非失败态投递 chip 行');
  assert.match(nonFailedChipRow[0], /:title="deliveryChip\.title"/);
  assert.match(nonFailedChipRow[0], /\{\{ deliveryChip\.label \}\}/);
  assert.match(
    nonFailedChipRow[0],
    /console-delivery-chip--\$\{deliveryChip\.tone\}/
  );

  // MessageStatus.vue：有 chip 时不再渲染 ✓/✓✓/progress；失败行保留红色感叹号，
  // 无 chip 的旧消息/入站消息保持原样。
  assert.match(STATUS, /CONSOLE_DELIVERY_CHIP_KEY/);
  assert.match(STATUS, /inject\(CONSOLE_DELIVERY_CHIP_KEY, null\)/);
  assert.match(STATUS, /const showStatusIcon = computed/);
  assert.match(STATUS, /if \(!activeChip\.value\) return true;/);
  assert.match(STATUS, /return status === MESSAGE_STATUS\.FAILED;/);
  const statusTemplate = sliceBetween(
    STATUS,
    '<template>',
    '</template>',
    'MessageStatus 模板'
  );
  assert.equal((statusTemplate.match(/<Icon/g) || []).length, 2);
  assert.equal(
    (statusTemplate.match(/v-(?:else-)?if="showStatusIcon/g) || []).length,
    2,
    '两个状态图标都必须由 showStatusIcon 守卫'
  );
});

test('改动的 SFC 可被 @vue/compiler-sfc 编译（Message / MessageStatus）', () => {
  const require = createRequire(import.meta.url);
  const compiler = require(
    '../ui/node_modules/@vue/compiler-sfc/dist/compiler-sfc.cjs.js'
  );
  for (const name of ['Message.vue', 'MessageStatus.vue']) {
    const filename = path.join(MESSAGE_DIR, name);
    const source = readSource(filename);
    const { descriptor, errors } = compiler.parse(source, { filename });
    assert.equal(errors.length, 0, `${name} parse errors: ${errors.join(', ')}`);
    const script = compiler.compileScript(descriptor, {
      id: filename,
    });
    assert.ok(script.content.length > 0, `${name} compileScript 为空`);
    const template = compiler.compileTemplate({
      source: descriptor.template.content,
      filename,
      id: filename,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.equal(
      template.errors.length,
      0,
      `${name} template errors: ${template.errors.join(', ')}`
    );
  }
});
