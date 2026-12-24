// 点击未读会话后未读标识应及时消失：
//   - 前端 markMessagesRead 去掉 4 秒延迟，立即提交 unread_count=0 并刷新侧栏角标；
//   - MessagesView 在会话打开（currentChat.id 变化/首次挂载）以及未读数变化时主动标记已读；
//   - 页面在后台时不误标已读，切回可见时补一次标记。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const READ_ACTIONS = readFileSync(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/store/modules/conversations/actions/messageReadActions.js',
  ),
  'utf8',
);
const MESSAGES_VIEW = readFileSync(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/components/widgets/conversation/MessagesView.vue',
  ),
  'utf8',
);

test('标记已读不再延迟 4 秒，成功后立即清除未读并刷新侧边栏计数', () => {
  assert.doesNotMatch(READ_ACTIONS, /setTimeout\s*\(/);
  assert.doesNotMatch(READ_ACTIONS, /4000/);
  // 点击时先乐观清除未读并本地减计数，不等 markMessageRead 往返。
  assert.match(
    READ_ACTIONS,
    /commit\(mutationTypes\.UPDATE_MESSAGE_UNREAD_COUNT,\s*\{\s*id,\s*lastSeen: previousLastSeen,\s*unreadCount: 0,\s*\}\)/,
  );
  assert.match(
    READ_ACTIONS,
    /dispatch\(\s*'conversationUnreadCounts\/decrementForConversation',\s*\{\s*inboxId: chat\.inbox_id\s*\},\s*\{\s*root: true\s*\}\s*\)/,
  );
  // 服务端成功后以返回的 lastSeen 落库，并刷新侧栏真实计数。
  assert.match(
    READ_ACTIONS,
    /commit\(mutationTypes\.UPDATE_MESSAGE_UNREAD_COUNT,\s*\{\s*id: conversationId \?\? id,\s*lastSeen,?\s*\}\)/,
  );
  assert.match(
    READ_ACTIONS,
    /dispatch\('conversationUnreadCounts\/get',\s*\{\},\s*\{\s*root:\s*true\s*\}\)/,
  );
  // 成功/失败回滚/标记未读都要刷新侧栏计数。
  const refreshes = READ_ACTIONS.match(
    /dispatch\('conversationUnreadCounts\/get',\s*\{\},\s*\{\s*root:\s*true\s*\}\)/g,
  );
  assert.equal(refreshes?.length, 3);
});

test('MessagesView 在会话打开或未读数变化时主动标记已读', () => {
  assert.match(
    MESSAGES_VIEW,
    /'currentChat\.id':\s*\{\s*handler\(id\)\s*\{\s*if \(id\) this\.makeMessagesRead\(\);\s*\},\s*immediate:\s*true,\s*\}/,
  );
  assert.match(
    MESSAGES_VIEW,
    /'currentChat\.unread_count'\(unreadCount\)\s*\{\s*if \(Number\(unreadCount\) > 0\) this\.makeMessagesRead\(\);\s*\}/,
  );
  assert.match(MESSAGES_VIEW, /markMessagesRead/);
  // 后台标签页不自动标已读；切回可见时补标。
  assert.match(MESSAGES_VIEW, /document\.visibilityState === 'hidden'/);
  assert.match(MESSAGES_VIEW, /addEventListener\('visibilitychange'/);
  assert.match(MESSAGES_VIEW, /removeEventListener\([\s\S]*visibilitychange/);
});
