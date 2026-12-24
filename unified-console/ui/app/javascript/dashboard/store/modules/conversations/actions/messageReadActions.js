import { throwErrorMessage } from 'dashboard/store/utils/api';
import ConversationApi from '../../../../api/inbox/conversation';
import mutationTypes from '../../../mutation-types';

export default {
  markMessagesRead: async ({ commit, dispatch, state }, data) => {
    const id = data?.id;
    const chat = id
      ? (state?.allConversations || []).find(
          item => String(item.id) === String(id)
        )
      : null;
    const previousUnread = chat ? Number(chat.unread_count) || 0 : 0;
    const previousLastSeen = chat?.agent_last_seen_at;
    // 先本地清除未读：点击瞬间角标就消失，不等待 markMessageRead 请求往返。
    if (previousUnread > 0) {
      commit(mutationTypes.UPDATE_MESSAGE_UNREAD_COUNT, {
        id,
        lastSeen: previousLastSeen,
        unreadCount: 0,
      });
      dispatch(
        'conversationUnreadCounts/decrementForConversation',
        { inboxId: chat.inbox_id },
        { root: true }
      );
    }
    try {
      const {
        data: { id: conversationId, agent_last_seen_at: lastSeen },
      } = await ConversationApi.markMessageRead(data);
      // 点击/打开会话后未读标识要立刻消失，不再延迟 4 秒提交。
      commit(mutationTypes.UPDATE_MESSAGE_UNREAD_COUNT, {
        id: conversationId ?? id,
        lastSeen,
      });
      // 同步刷新侧边栏「所有会话 / 未处理 / 频道」未读角标。
      dispatch('conversationUnreadCounts/get', {}, { root: true });
    } catch (error) {
      // 失败时恢复未读，避免“看起来已读但服务端没记录”。
      if (previousUnread > 0 && chat) {
        commit(mutationTypes.UPDATE_MESSAGE_UNREAD_COUNT, {
          id,
          lastSeen: previousLastSeen,
          unreadCount: previousUnread,
        });
        dispatch('conversationUnreadCounts/get', {}, { root: true });
      }
    }
  },

  markMessagesUnread: async ({ commit, dispatch }, { id }) => {
    try {
      const {
        data: { agent_last_seen_at: lastSeen, unread_count: unreadCount },
      } = await ConversationApi.markMessagesUnread({ id });
      commit(mutationTypes.UPDATE_MESSAGE_UNREAD_COUNT, {
        id,
        lastSeen,
        unreadCount,
      });
      dispatch('conversationUnreadCounts/get', {}, { root: true });
    } catch (error) {
      throwErrorMessage(error);
    }
  },
};
