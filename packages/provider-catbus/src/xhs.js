// 小红书（xhs）在 catbus 上的差异适配。
//
// 上游（开源，MIT）：https://github.com/cv-cat/catbus
// 只作为外部可执行文件调用，不复制上游代码。升级 catbus 后先复核：
// - 输出契约：https://github.com/cv-cat/catbus/blob/master/AGENTS.md
// - 平台说明：https://github.com/cv-cat/catbus/blob/master/docs/platforms/xhs.md
// - 消息命令：https://github.com/cv-cat/catbus/blob/master/src/platforms/xhs/web/commands.ts
//
// 契约要点（catbus Message）：
//   { id, conversation_id, from: UserRef, type, text, media: Media[], created_at }
// - 单聊 conversation_id 是对方用户 id；自己发出的消息 conversation_id 是接收方，from.id 是自己。
// - 群聊 conversation_id 是 `group:<群 id>`，只能读，不能发送。
// - `msg send` 只支持文本；图片/视频入站没有 media URL，降级为 unsupported 段。
export const XHS_SOURCE = 'catbus / MIT · https://github.com/cv-cat/catbus';
const XHS_GROUP_PREFIX = 'group:';

export const xhsPlatformMeta = {
  label: '小红书',
  chatTypes: ['dm', 'group'],
  media: { inbound: ['image', 'video'], outbound: [] },
  segments: { receive: ['text', 'image', 'video', 'custom', 'unsupported'], send: ['text'] },
  readOnlyGroups: true,
};

function isXhsGroupConversation(conversationId) {
  return typeof conversationId === 'string' && conversationId.startsWith(XHS_GROUP_PREFIX);
}

// catbus 的 Message 没有 is_self 字段，xhs 单聊靠会话 id 与发送者 id 的对称性识别自发消息；
// 群聊没有这个对称性，只认配置里的 selfId，避免把群友消息误判成自己。
export function isXhsSelfMessage(item, { messageType, sessionId, senderId, account } = {}) {
  if (item?.is_self === true || item?.isSelf === true) return true;
  const selfId = account?.selfId;
  if (selfId && senderId && String(selfId) === String(senderId)) return true;
  if (messageType === 'dm' && senderId && sessionId) {
    return String(senderId) !== String(sessionId);
  }
  return false;
}

export function xhsSendTargetError(conversationId, messageType) {
  if (messageType !== 'group' && !isXhsGroupConversation(conversationId)) return null;
  return {
    ok: false,
    error: '小红书群聊会话只读，不支持发送（catbus 只支持单聊私信）',
    retryable: false,
    code: 'UNSUPPORTED_CAPABILITY',
  };
}
