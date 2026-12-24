// 出站消息纯函数：去重定位、字段合并、重发载荷与失败原因。
// 不依赖 Vuex/DOM，便于在 node:test 中直接 import 做行为断言。
import {
  MESSAGE_STATUS,
  MESSAGE_TYPE,
} from '../../../../shared/constants/messages.js';

export const RETRY_ATTACHMENT_UNAVAILABLE_MESSAGE =
  '无法恢复附件，请重新上传';

const isPresent = value => value !== undefined && value !== null && value !== '';

const messageIdentities = message => {
  if (!message) return [];
  const echoId = message.echo_id ?? message.echoId;
  return [message.id, echoId].filter(isPresent).map(String);
};

// 仅按 id 与 echo_id 判断是否同一条消息：不再使用“同内容 + 时间窗口”兜底，
// 否则 30 秒内两条真实相同的发送（附件/引用不同也一样）会被误合并。
export const isSameMessageIdentity = (existing, incoming) => {
  const existingIds = messageIdentities(existing);
  const incomingIds = messageIdentities(incoming);
  if (!existingIds.length || !incomingIds.length) return false;
  return incomingIds.some(id => existingIds.includes(id));
};

export const findPendingMessageIndex = (chat, message) => {
  const messages = chat?.messages || [];
  return messages.findIndex(existing =>
    isSameMessageIdentity(existing, message)
  );
};

// 「空值」= null/undefined/''/[]/{}：会话列表与摘要的稀疏消息常带
// content_attributes:{}、attachments:[]，整条覆盖会把已加载的投递状态冲掉。
const isEmptyMergeValue = value => {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value === '';
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
};

const isPlainMergeObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// content_attributes 深合并：稀疏 {} 不清空已有投递状态，完整消息补齐缺省键。
// prefer='existing' 时已加载值优先（所选会话的本地实时状态比列表摘要新）。
const mergeContentAttributes = (existing, incoming, prefer) => {
  if (!isPlainMergeObject(incoming)) return incoming;
  const base = isPlainMergeObject(existing) ? existing : {};
  const merged = { ...base };
  Object.entries(incoming).forEach(([key, value]) => {
    if (value === undefined) return;
    const current = base[key];
    if (isPlainMergeObject(value) && isPlainMergeObject(current)) {
      merged[key] = mergeContentAttributes(current, value, prefer);
      return;
    }
    if (isEmptyMergeValue(value) && !isEmptyMergeValue(current)) return;
    if (prefer === 'existing' && !isEmptyMergeValue(current)) return;
    merged[key] = value;
  });
  return merged;
};

// 命中同 id / echo_id 时字段合并：incoming 的非空字段覆盖旧值，
// 稀疏更新（content_attributes:{}、attachments:[]）不会冲掉正文/附件/消息类型，
// 完整服务端消息则照常覆盖乐观气泡。prefer='existing' 用于所选会话的列表刷新：
// 已加载消息里的实时字段优先，incoming 只补空缺。
export const mergeMessage = (
  existing,
  incoming,
  { prefer = 'incoming' } = {}
) => {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const merged = { ...existing };
  Object.entries(incoming).forEach(([key, value]) => {
    if (value === undefined) return;
    const current = existing[key];
    if (key === 'content_attributes' || key === 'contentAttributes') {
      merged[key] = mergeContentAttributes(current, value, prefer);
      return;
    }
    // 稀疏/最小回执里的空数组、空对象、空串不覆盖已有的非空值。
    if (isEmptyMergeValue(value) && !isEmptyMergeValue(current)) return;
    // 所选会话以已加载消息为准，避免旧列表摘要回退实时状态。
    if (prefer === 'existing' && !isEmptyMergeValue(current)) return;
    merged[key] = value;
  });
  return merged;
};

// 把列表/摘要/历史页的稀疏消息按 id 或 echo_id 合并进已加载消息：
// 命中就字段合并（不整条替换/丢弃），未命中才追加；incoming 没带 message
// 数组时保留已加载消息（状态快照不应清空会话消息）。
export const mergeMessageList = (
  existingMessages,
  incomingMessages,
  options = {}
) => {
  const existing = Array.isArray(existingMessages) ? existingMessages : [];
  const incoming = Array.isArray(incomingMessages) ? incomingMessages : [];
  if (!incoming.length) return existing;
  const merged = [...existing];
  const appended = [];
  incoming.forEach(message => {
    if (!message) return;
    const index = merged.findIndex(item =>
      isSameMessageIdentity(item, message)
    );
    if (index !== -1) {
      merged[index] = mergeMessage(merged[index], message, options);
      return;
    }
    // 同一批 incoming 内部的重复（列表偶尔重复同一条预览）只保留一条，
    // 但仍要合并字段，不能让后一条的投递状态丢失。
    const appendedIndex = appended.findIndex(item =>
      isSameMessageIdentity(item, message)
    );
    if (appendedIndex !== -1) {
      appended[appendedIndex] = mergeMessage(
        appended[appendedIndex],
        message,
        options
      );
      return;
    }
    appended.push(message);
  });
  return merged.concat(appended);
};

// 会话级合并：incoming conversation 里的 messages 常是列表/摘要的稀疏预览，
// 按 id/echo_id 合并进已加载会话的 messages，不能整条替换或丢弃；incoming 没带
// messages（状态快照等）时保留原数组。prefer='existing' 用于所选会话：已加载的
// 实时消息字段优先，incoming 只补空缺（如 show 回读补齐 console_delivery）。
export const mergeConversationMessages = (
  conversation,
  existingConversation,
  { prefer = 'incoming' } = {}
) => {
  const existingMessages = existingConversation?.messages;
  const incomingMessages = conversation?.messages;
  if (!Array.isArray(existingMessages) && !Array.isArray(incomingMessages)) {
    return conversation;
  }
  return {
    ...conversation,
    messages: mergeMessageList(existingMessages, incomingMessages, { prefer }),
  };
};

// 会话列表的 messages 只有最后一条消息的稀疏预览（不含 delivery）。打开会话
// 时如果没有投递字段，需要回读一次会话 show（适配层会用 preview 覆盖为带
// console_delivery 的版本），再走 mergeConversationMessages 合并进 store；
// 否则刷新/重进会话后最后一条出站消息会一直停在 ✓。
// 只对 AllBot 渠道（additional_attributes 由适配层写入 providerId/accountId）
// 触发，私密备注与入站消息不需要投递 chip。
export const needsLastMessageDeliveryOf = conversation => {
  const conversationAttributes = conversation?.additional_attributes ?? {};
  if (!conversationAttributes.providerId && !conversationAttributes.accountId) {
    return false;
  }
  const messages = Array.isArray(conversation.messages)
    ? conversation.messages
    : [];
  const lastMessage = messages[messages.length - 1];
  if (!lastMessage || lastMessage.private === true) return false;
  if (lastMessage.message_type !== MESSAGE_TYPE.OUTGOING) return false;
  const attributes =
    lastMessage.content_attributes ?? lastMessage.contentAttributes ?? {};
  return !(attributes.console_delivery || attributes.consoleDelivery);
};

export const upsertMessage = (messages, message) => {
  const index = findPendingMessageIndex({ messages }, message);
  if (index === -1) {
    messages.push(message);
    return { index: messages.length - 1, message, appended: true };
  }
  const merged = mergeMessage(messages[index], message);
  messages[index] = merged;
  return { index, message: merged, appended: false };
};

export const removeMessageFromList = (messages, message) => {
  if (!Array.isArray(messages) || !message) return messages;
  if (!messageIdentities(message).length) return messages;
  return messages.filter(
    existing => !isSameMessageIdentity(existing, message)
  );
};

// 重发前用失败消息的身份在 store 里找回原消息：MessageList 深转 camelCase
// 时会把 File 对象变成空对象，原始附件字节只能从 store 里的待发消息取回。
export const resolveRetryMessage = (chat, message) => {
  if (!chat) return message;
  const index = findPendingMessageIndex(chat, message);
  return index === -1 ? message : chat.messages[index];
};

const nonEmptyReason = value =>
  typeof value === 'string' && value.trim() ? value.trim() : '';

// AllBot 投递状态标签（来源 app.js:1889-1900，逐字对齐）。
// unknown 是「结果未知」：既不能误报「发送失败」，也不能显示成成功。
export const DELIVERY_CHIP_LABELS = Object.freeze({
  queued: '待发送',
  sending: '发送中',
  submitted: '平台已接受',
  failed: '发送失败',
  unknown: '结果未知',
  retry_wait: '等待重试',
  expired: '已过期',
});

// 颜色语义：submitted 绿、queued/sending 中性、retry_wait/unknown 琥珀
// （unknown 绝不能是红色，否则等于误报失败）、failed/expired 红。
const DELIVERY_CHIP_TONES = Object.freeze({
  queued: 'neutral',
  sending: 'neutral',
  submitted: 'green',
  failed: 'red',
  unknown: 'amber',
  retry_wait: 'amber',
  expired: 'red',
});

// Message.vue 通过 provide 把投递 chip 交给子树里的 MessageStatus.vue
// （Chatwoot 的 ✓/✓✓/progress 图标由 MessageMeta 里的 MessageStatus 渲染），
// 命中时用 chip 替换状态图标。
export const CONSOLE_DELIVERY_CHIP_KEY = Symbol('consoleDeliveryChip');

// deliveryChipOf(contentAttributes) → { key, label, tone, title } | null
// 权威来源是适配层透传的 content_attributes.console_delivery；兼容 snake_case
// 与 MessageList 深转后的 camelCase。未知值返回 null（保持旧消息原样）。
export const deliveryChipOf = contentAttributes => {
  const attributes = contentAttributes || {};
  const rawStatus =
    attributes.console_delivery ?? attributes.consoleDelivery ?? '';
  if (typeof rawStatus !== 'string') return null;
  const normalized = rawStatus.trim().toLowerCase();
  const key = normalized === 'accepted' ? 'submitted' : normalized;
  if (!Object.prototype.hasOwnProperty.call(DELIVERY_CHIP_LABELS, key)) {
    return null;
  }
  const label = DELIVERY_CHIP_LABELS[key];
  const title =
    nonEmptyReason(attributes.console_delivery_error) ||
    nonEmptyReason(attributes.consoleDeliveryError) ||
    label;
  return { key, label, tone: DELIVERY_CHIP_TONES[key], title };
};

// console_delivery_note 只作投递 chip 的补充说明，不改变七态 chip 本身。
// accepted_unconfirmed：AllBot 已接收但无逐条回执（既有约定）。
// RPA 原生引用后台发送：WP-DOUYIN 回写；异步发送不等于平台已确认送达。
// 未知 note 一律忽略（返回 null），避免把未约定的值误报成某种发送结果。
const ACCEPTED_UNCONFIRMED_HINT = Object.freeze({
  label: '未确认送达',
  title: '平台已接受，但尚无逐条送达回执；异步发送不等于平台已确认送达。',
});

const RPA_QUOTE_HINT = Object.freeze({
  label: '引用后台发送',
  title:
    '引用由后台 RPA 异步发送；平台已接受不等于平台已确认或对方已收到。',
});

// 兼容 WP-DOUYIN 可能写入的引用后台发送 note 别名；规范值见报告约定。
const DELIVERY_NOTE_HINTS = Object.freeze({
  accepted_unconfirmed: ACCEPTED_UNCONFIRMED_HINT,
  rpa_native_quote: RPA_QUOTE_HINT,
  native_quote: RPA_QUOTE_HINT,
  douyin_native_quote: RPA_QUOTE_HINT,
  douyin_rpa_quote: RPA_QUOTE_HINT,
  rpa_quote: RPA_QUOTE_HINT,
  quote_rpa: RPA_QUOTE_HINT,
});

// deliveryNoteOf(contentAttributes) → { key, label, title } | null
// 兼容 snake_case 与 MessageList 深转后的 camelCase；只返回已知 note。
export const deliveryNoteOf = contentAttributes => {
  const attributes = contentAttributes || {};
  const rawNote =
    attributes.console_delivery_note ?? attributes.consoleDeliveryNote ?? '';
  if (typeof rawNote !== 'string') return null;
  const key = rawNote.trim().toLowerCase();
  if (!key) return null;
  const hint = DELIVERY_NOTE_HINTS[key];
  if (!hint) return null;
  return { key, label: hint.label, title: hint.title };
};

// 失败原因优先读 content_attributes.console_delivery_error（兼容 camelCase），
// meta.error 作为本地发送失败时的兜底。
export const resolveDeliveryFailureReason = (contentAttributes, meta) => {
  const attributes = contentAttributes || {};
  const metadata = meta || {};
  return (
    nonEmptyReason(attributes.console_delivery_error) ||
    nonEmptyReason(attributes.consoleDeliveryError) ||
    nonEmptyReason(metadata.error) ||
    '未知原因'
  );
};

export const getDeliveryErrorMessage = error => {
  const data = error?.response?.data;
  const backendReason =
    typeof data === 'string' ? data : data?.error ?? data?.message;
  return (
    nonEmptyReason(backendReason) ||
    nonEmptyReason(error?.message) ||
    '发送失败'
  );
};

export const buildFailedMessage = (pendingMessage, error) => {
  const errorMessage = getDeliveryErrorMessage(error);
  const contentAttributes =
    pendingMessage.content_attributes ??
    pendingMessage.contentAttributes ??
    {};
  return {
    ...pendingMessage,
    meta: { ...(pendingMessage.meta || {}), error: errorMessage },
    content_attributes: {
      ...contentAttributes,
      console_delivery_error: errorMessage,
    },
    status: MESSAGE_STATUS.FAILED,
  };
};

// 重发一定用新的 echo_id：适配层幂等键是 echo_id，复用旧失败消息的 id
// 会命中旧的 failed replay。
export const createRetryEchoId = () => {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `retry-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

const RETRY_DROP_CONTENT_ATTRIBUTE_KEYS = new Set([
  'console_delivery_error',
  'consoleDeliveryError',
  'console_delivery',
  'consoleDelivery',
  'console_delivery_note',
  'consoleDeliveryNote',
  'external_error',
  'externalError',
]);

const sanitizeRetryContentAttributes = contentAttributes => {
  if (!contentAttributes || typeof contentAttributes !== 'object') return {};
  return Object.fromEntries(
    Object.entries(contentAttributes).filter(
      ([key]) => !RETRY_DROP_CONTENT_ATTRIBUTE_KEYS.has(key)
    )
  );
};

const isNonEmptyArray = value => Array.isArray(value) && value.length > 0;

// File/Blob（非直传）或 blob signed id（直传）才算可恢复素材；MessageList
// 深转 camelCase 后 File 会退化成空对象，不能被当成可发送文件。
const isRecoverableFile = value => {
  if (typeof value === 'string') return value.trim() !== '';
  if (!value || typeof value !== 'object') return false;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
  return (
    typeof value.arrayBuffer === 'function' &&
    typeof value.size === 'number'
  );
};

export const buildRetrySendPayload = (
  message,
  { echoId = createRetryEchoId(), files } = {}
) => {
  if (!message) {
    throw new Error('无法重发：消息不存在');
  }
  const conversationId = message.conversationId ?? message.conversation_id;
  if (!conversationId) {
    throw new Error('无法重发：缺少会话信息');
  }
  const content = message.content ?? message.message ?? '';
  const contentAttributes =
    message.contentAttributes ?? message.content_attributes ?? {};
  const attachments = message.attachments ?? [];
  const recoverableFiles = files ?? message.files;
  const usableFiles = isNonEmptyArray(recoverableFiles)
    ? recoverableFiles.filter(isRecoverableFile)
    : [];
  const hasFiles = usableFiles.length > 0;
  if (isNonEmptyArray(attachments) && !hasFiles) {
    const error = new Error(RETRY_ATTACHMENT_UNAVAILABLE_MESSAGE);
    error.code = 'RETRY_ATTACHMENT_UNAVAILABLE';
    throw error;
  }
  if (!String(content).trim() && !hasFiles) {
    const error = new Error('无法重发：消息内容为空');
    error.code = 'RETRY_EMPTY_MESSAGE';
    throw error;
  }
  const payload = {
    conversationId,
    message: content,
    private: Boolean(message.private),
    contentAttributes: sanitizeRetryContentAttributes(contentAttributes),
    echo_id: echoId,
  };
  if (hasFiles) {
    payload.files = usableFiles;
  }
  return payload;
};

export const buildRetryPendingMessage = (
  message,
  { echoId = createRetryEchoId(), now = Math.floor(Date.now() / 1000) } = {}
) => {
  const payload = buildRetrySendPayload(message, { echoId });
  const retryMessage = {
    ...payload,
    id: echoId,
    conversation_id: payload.conversationId,
    content: payload.message,
    echo_id: echoId,
    status: MESSAGE_STATUS.PROGRESS,
    created_at: now,
    message_type: MESSAGE_TYPE.OUTGOING,
    attachments: isNonEmptyArray(payload.files)
      ? [{ id: echoId }]
      : null,
  };
  if (message.sender !== undefined) {
    retryMessage.sender = message.sender;
  }
  return retryMessage;
};
