// 会话列表的过滤与排序。
//
// 原本这段逻辑内联在 `createChatwootLayer` 的闭包里，没法单独测试；抽出来后
// 路由只负责取数、校验和输出，过滤规则都在这里，配 `tests/conversation-query.test.mjs`。
//
// 支持的 query 字段（与 Chatwoot 前端传参一致）：
//   status          open | resolved | pending | snoozed | all | ''（不过滤）
//   inbox_id        非负整数，其余值忽略
//   assignee_type   me | unassigned | assigned | all（缺省与非法值都按 all）
//   sort_by         created_at | priority | 其余按 last_activity_at
//   sort_type       asc / desc（缺省 desc）

const PRIORITY_WEIGHT = { urgent: 3, high: 2, medium: 1, low: 0 };

function assigneeIdOf(item) {
  const assignee = item?.meta?.assignee;
  return assignee && Number.isInteger(assignee.id) ? assignee.id : null;
}

function matchesAssignee(item, assigneeType, localUserId) {
  const type = String(assigneeType ?? '').trim();
  if (type === '' || type === 'all') return true;
  const assigneeId = assigneeIdOf(item);
  if (type === 'me') return assigneeId === localUserId;
  if (type === 'unassigned') return assigneeId === null;
  if (type === 'assigned') return assigneeId !== null;
  // 未知取值不隐藏数据：宁可多显示，也不要让会话凭空消失。
  return true;
}

function parseInboxId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function sortValueOf(item, sortBy) {
  if (sortBy === 'created_at') return item.created_at;
  if (sortBy === 'priority') return PRIORITY_WEIGHT[item.priority] ?? -1;
  return item.last_activity_at;
}

export function applyConversationQuery(items, query = {}, { localUserId = 1 } = {}) {
  const status = String(query?.status ?? '').trim();
  const inboxId = parseInboxId(query?.inbox_id);
  const sortBy = String(query?.sort_by ?? 'last_activity_at').trim();
  const sortType = String(query?.sort_type ?? 'desc').trim();

  let list = Array.isArray(items) ? items : [];
  if (status !== '' && status !== 'all') {
    list = list.filter((item) => item.status === status);
  }
  if (inboxId !== null) {
    list = list.filter((item) => item.inbox_id === inboxId);
  }
  list = list.filter((item) => matchesAssignee(item, query?.assignee_type, localUserId));

  const direction = sortType === 'asc' ? 1 : -1;
  return [...list].sort(
    (left, right) => (sortValueOf(left, sortBy) - sortValueOf(right, sortBy)) * direction,
  );
}
