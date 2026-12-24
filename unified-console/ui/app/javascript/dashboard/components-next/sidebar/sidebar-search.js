// 左上角内联搜索的结果整理：只负责分组、截断和跳转路径，不发起网络请求。
const GROUP_LIMITS = {
  conversations: 5,
  contacts: 3,
  messages: 4,
  menus: 5,
};

function limitedItems(items, limit) {
  return Array.isArray(items) ? items.slice(0, limit) : [];
}

/**
 * 把搜索结果整理成下拉面板可直接渲染的分组。
 * 空分组不返回；每个 row 带全局扁平索引，供键盘上下键选择使用。
 */
export function buildSearchSections({
  conversations = [],
  contacts = [],
  messages = [],
  menus = [],
} = {}) {
  const groups = [
    {
      key: 'conversations',
      title: '会话',
      type: 'conversation',
      items: limitedItems(conversations, GROUP_LIMITS.conversations),
    },
    {
      key: 'contacts',
      title: '联系人',
      type: 'contact',
      items: limitedItems(contacts, GROUP_LIMITS.contacts),
    },
    {
      key: 'messages',
      title: '消息',
      type: 'message',
      items: limitedItems(messages, GROUP_LIMITS.messages),
    },
    {
      key: 'menus',
      title: '菜单',
      type: 'menu',
      items: limitedItems(menus, GROUP_LIMITS.menus),
    },
  ];

  let flatIndex = 0;
  return groups
    .filter(group => group.items.length > 0)
    .map(group => ({
      key: group.key,
      title: group.title,
      rows: group.items.map(item => {
        const row = {
          key: `${group.type}-${item?.id ?? flatIndex}`,
          type: group.type,
          item,
          flatIndex,
        };
        flatIndex += 1;
        return row;
      }),
    }));
}

export function flattenSearchSections(sections = []) {
  return (Array.isArray(sections) ? sections : []).flatMap(section =>
    Array.isArray(section?.rows) ? section.rows : []
  );
}

/**
 * 把侧栏树状菜单拍平成可搜索的叶子项。
 * 只有带 to 的项可跳转；分组本身没有 to 时不作为结果返回，但它的名称会进入
 * pathLabel，让用户输入父级菜单名也能定位到其下菜单。
 */
export function flattenMenuItems(items = [], parents = [], results = []) {
  if (!Array.isArray(items)) return results;
  for (const item of items) {
    if (!item) continue;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const nextParents = label ? [...parents, label] : parents;
    if (item.to && label) {
      results.push({
        id: `${parents.join('/')}:${label}:${results.length}`,
        label,
        pathLabel: parents.join(' / '),
        to: item.to,
        icon: typeof item.icon === 'string' ? item.icon : null,
        keywords: typeof item.name === 'string' ? item.name : '',
      });
    }
    if (Array.isArray(item.children)) {
      flattenMenuItems(item.children, nextParents, results);
    }
  }
  return results;
}

/** 菜单搜索只匹配实际可跳转的菜单项，并按“菜单名称 + 父级路径 + 内部名”检索。 */
export function searchMenuItems(
  menuItems = [],
  query = '',
  limit = GROUP_LIMITS.menus
) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [];
  return flattenMenuItems(menuItems)
    .filter(item =>
      `${item.label}\n${item.pathLabel}\n${item.keywords}`
        .toLowerCase()
        .includes(needle)
    )
    .slice(0, limit);
}

/** 结果面板点击/回车后的路由目标。 */
export function searchResultPath(accountId, row = {}) {
  const id = row?.item?.id;
  if (row.type === 'menu') {
    return row.item?.to ?? { path: '/', query: {} };
  }
  if (row.type === 'contact') {
    return { path: `/app/accounts/${accountId}/contacts/${id}`, query: {} };
  }
  if (row.type === 'message') {
    return {
      path: `/app/accounts/${accountId}/conversations/${row.item?.conversation_id}`,
      query: id ? { messageId: id } : {},
    };
  }
  return { path: `/app/accounts/${accountId}/conversations/${id}`, query: {} };
}
