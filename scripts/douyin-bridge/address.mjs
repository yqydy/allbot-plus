// 选择发送地址：优先用刚拉到的会话线程（shortId/inboxType 最新），
// 线程缺失时回退好友列表。纯函数，便于离线测试。
export function chooseSendAddress({ conversationId, peerUid, thread, friend } = {}) {
  const matched = thread && (
    (conversationId && String(thread.threadId ?? '') === String(conversationId))
    || (peerUid && String(thread.peer?.id ?? '') === String(peerUid))
  )
    ? thread
    : null;

  const shortId = matched?.conversationShortId || friend?.conversationShortId || '';
  if (!shortId) return null;

  const type = Number(matched?.conversationType ?? friend?.conversationType ?? 1);
  const inboxType = Number.isInteger(matched?.inboxType)
    ? matched.inboxType
    : (Number.isInteger(friend?.inboxType) ? friend.inboxType : 0);

  return {
    conversationId: String(matched?.threadId ?? friend?.conversationId ?? conversationId ?? ''),
    conversationShortId: String(shortId),
    conversationType: type === 2 ? 2 : 1,
    inboxType,
  };
}
