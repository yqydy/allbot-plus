// 目录与 SSE 的纯状态逻辑：不依赖 DOM，便于 node:test 直接覆盖。
export function beginDirectoryRequest(state, conversationId) {
  state.directorySeq = (state.directorySeq ?? 0) + 1;
  state.directoryFor = conversationId;
  state.directory = null;
  return state.directorySeq;
}

export function applyDirectoryResult(state, seq, directory) {
  if (seq !== state.directorySeq) return false;
  state.directory = directory;
  return true;
}

const CONVERSATION_EVENTS = new Set([
  'message.created',
  'message.updated',
  'message.deleted',
  'message.read',
  'message.merged',
  'command.status',
]);

// 事件量增大后不能每个事件都整体刷新；只有消息/命令/连接状态需要拉页面。
export function eventRefreshTarget(eventType) {
  const type = String(eventType ?? '');
  if (CONVERSATION_EVENTS.has(type)) return 'conversation';
  if (type === 'connection.status') return 'accounts';
  return 'none';
}

// 提及令牌用零宽空格标记；编辑/粘贴后残留的标记不能进入正文。
export function stripMentionMarkers(text) {
  return String(text ?? '').replace(/​/g, '');
}

export function takeMentionItems(items, limit) {
  if (!Array.isArray(items) || limit <= 0) return [];
  return items.slice(0, limit);
}
