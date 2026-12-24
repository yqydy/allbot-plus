// 渠道页展示辅助：分组 Tab、状态映射、风险文案与错误格式化。
//
// 这里只产出语义值（状态名、文案、布尔），Tailwind 类名一律留在 .vue 模板里，
// 因为 tailwind.config.js 的 content 只覆盖 dashboard 下的 *.vue，放在这个
// .js 里的类名不会被扫到，会静默失效。
//
// 渠道清单、字段、步骤全部来自 API（/api/console/channels 聚合 AllBot 目录），
// 前端不硬编码任何渠道 id；只有「分组 → Tab」这张展示映射是页面自己的。

export const GROUP_TABS = [
  { key: 'all', label: '全部' },
  { key: 'official', label: '官方' },
  { key: 'protocol', label: '协议' },
  { key: 'automation', label: '自动化' },
  { key: 'tools', label: '工具' },
];

// AllBot 目录的 group：official | protocol | catbus | cli | automation | generic。
// 页面只有 5 个入口：catbus / cli 是协议级客户端，归入「协议」；
// generic（http / openim）归入「工具」。未知分组兜底到「工具」，但「全部」始终可见。
const GROUP_TO_TAB = {
  official: 'official',
  protocol: 'protocol',
  catbus: 'protocol',
  cli: 'protocol',
  automation: 'automation',
  generic: 'tools',
};

export function tabKeyOfGroup(group) {
  return GROUP_TO_TAB[String(group || '').toLowerCase()] || 'tools';
}

export const LOGIN_KIND_LABELS = {
  form: '表单',
  qr: '二维码',
  browser: '浏览器',
  external: '外部',
};

export const LOGIN_KIND_HINTS = {
  form: '填写平台凭据，提交后由 AllBot 写入配置并热加载',
  qr: '运行环境就绪后用对应 App 扫码，页面每 2 秒轮询一次登录状态',
  browser: '运行环境就绪后在浏览器完成平台登录，然后回到本页点「我已登录，检测」',
  external: '渠道自身已登录，本页只做检测与状态查看',
};

const RISK_LABELS = {
  high: '高',
  medium: '中',
  low: '低',
  none: '无',
};

const RISK_NOTES = {
  high: '账号控制类渠道，存在封号风险；建议小号并遵守平台协议',
  medium: '非官方接口，Cookie/登录态会过期，高频操作触发风控',
  low: '需要自建服务或内网可达，接口变更会影响可用性',
  none: '官方接口，按平台配额与回调要求使用',
};

export function riskLevelOf(channel) {
  const risk = String(channel?.risk || 'none').toLowerCase();
  if (risk === 'mid' || risk === 'medium') return 'medium';
  if (risk === 'high' || risk === 'low' || risk === 'none') return risk;
  return 'none';
}

export function riskLabelOf(channel) {
  return RISK_LABELS[riskLevelOf(channel)];
}

// 风险提示优先用目录里的 warning（短句），其次 notes（长排查说明）。
export function riskNoteOf(channel) {
  return (
    channel?.warning ||
    channel?.notes ||
    RISK_NOTES[riskLevelOf(channel)] ||
    ''
  );
}

// 四态来自 AllBot ACCOUNT_STATES（app.js:287-292），标签逐字对齐：
// online 在线 / offline 离线 / expired 登录失效 / unknown 未检测。
// error / unbound 是旧适配层的历史值，保留文案只为了不把老数据渲染成空白，
// 新代码不再产出它们。
export const ACCOUNT_STATE_TEXT = {
  online: '在线',
  offline: '离线',
  expired: '登录失效',
  unknown: '未检测',
  error: '异常',
  unbound: '未绑定',
};

// 语义色：绿 / 灰 / 红 / 琥珀。这里只给色调名，Tailwind 类名留在 .vue 模板里
// （tailwind.config.js 的 content 不扫 .js，写在会被静默丢掉）。
export const ACCOUNT_STATE_TONE = {
  online: 'green',
  offline: 'gray',
  expired: 'red',
  unknown: 'amber',
  error: 'red',
  unbound: 'gray',
};

export const ACCOUNT_STATE_PILL = {
  online: 'online',
  offline: 'offline',
  expired: 'error',
  error: 'error',
  unbound: 'unbound',
  unknown: 'pending',
};

// 未知/缺失状态一律归到 unknown，避免 UI 出现空文案。
export function accountStateOf(account) {
  const state = String(account?.state || '').toLowerCase();
  return ACCOUNT_STATE_TEXT[state] ? state : 'unknown';
}

export function accountStateTextOf(account) {
  return ACCOUNT_STATE_TEXT[accountStateOf(account)];
}

export function accountStateToneOf(account) {
  return ACCOUNT_STATE_TONE[accountStateOf(account)];
}

// 行内提示逐字对齐 AllBot 状态语义（不再自造「无法发送 / 状态未知」）：
//   expired（含旧接口 error）→ 红「登录失效，请重新登录」
//   offline                 → 灰「离线」
//   unknown（网关不可达等）  → 琥珀「未检测（detail）」/「未检测」
//   statusSupported=false（sendable===null）→ 灰「该渠道不支持状态检测」
//   online                  → 不提示
export function accountStatusNoticeOf(account) {
  const state = accountStateOf(account);
  const unsupported =
    account?.sendable === null || account?.statusSupported === false;
  if (unsupported) {
    return { tone: 'neutral', text: '该渠道不支持状态检测' };
  }
  if (state === 'expired' || state === 'error') {
    return { tone: 'red', text: '登录失效，请重新登录' };
  }
  if (state === 'offline') return { tone: 'gray', text: '离线' };
  if (state === 'online') return { tone: 'none', text: '' };
  // unknown（以及旧接口遗留的 unbound）：detail 有值才拼进「未检测（…）」。
  const detail = typeof account?.detail === 'string' ? account.detail.trim() : '';
  return { tone: 'amber', text: detail ? `未检测（${detail}）` : '未检测' };
}

// 只要文案的调用方（页面/测试）用这个；颜色用 accountStatusNoticeOf().tone。
export function accountStatusHintOf(account) {
  return accountStatusNoticeOf(account).text;
}

// 会话头部的可见提示：直接复用渠道页行内提示，避免两处文案分叉。
//   expired/error → 「登录失效，请重新登录」；offline → 「离线」；
//   unknown → 「未检测（detail）」（detail 为空时「未检测」）；
//   online → ''（会话头回退显示四态标签「在线」）。
export function accountHeaderAlertOf(account) {
  return accountStatusHintOf(account);
}

// 会话头按 inbox.additional_attributes.channelId / accountId 从
// GET /api/console/channels/accounts/status 的响应里找当前账号。
export function findAccountStatus(payload, channelId, accountId) {
  if (channelId === undefined || channelId === null || channelId === '') {
    return null;
  }
  if (accountId === undefined || accountId === null || accountId === '') {
    return null;
  }
  const channels = Array.isArray(payload?.channels) ? payload.channels : [];
  const channel = channels.find(item => String(item?.id) === String(channelId));
  const accounts = Array.isArray(channel?.accounts) ? channel.accounts : [];
  return accounts.find(item => String(item?.id) === String(accountId)) || null;
}

/**
 * 用轻量状态快照覆盖主渠道列表里的账号状态。
 *
 * 只更新主列表已有的账号：解绑后的旧账号若还残留在上一轮状态快照中，
 * 绝不能重新补回列表（否则会显示「已接入」且再次点击解绑报账号不存在）。
 * 快照里多出来的渠道/账号也不新增，主列表（/api/console/channels）是账号集合的事实源。
 */
export function mergeChannelsWithStatus(channels, statusChannels) {
  const list = Array.isArray(channels) ? channels : [];
  const statusById = new Map();
  (Array.isArray(statusChannels) ? statusChannels : []).forEach(channel => {
    if (channel?.id) statusById.set(String(channel.id), channel);
  });

  return list.map(channel => {
    const live = statusById.get(String(channel?.id));
    if (!live) return channel;

    const liveAccounts = new Map(
      (Array.isArray(live.accounts) ? live.accounts : [])
        .filter(account => account?.id)
        .map(account => [String(account.id), account])
    );

    const accounts = (Array.isArray(channel.accounts) ? channel.accounts : []).map(
      account => {
        const fresh = liveAccounts.get(String(account.id));
        if (!fresh) return account;
        return {
          ...account,
          state: fresh.state ?? account.state,
          detail: fresh.detail ?? account.detail,
          checkedAt: fresh.checkedAt ?? account.checkedAt,
          statusSupported: fresh.statusSupported ?? account.statusSupported,
          sendable: fresh.sendable === undefined ? account.sendable : fresh.sendable,
          label: account.label || fresh.label,
        };
      }
    );

    return {
      ...channel,
      accounts,
      statusSupported: live.statusSupported ?? channel.statusSupported,
    };
  });
}

// 相对时间：账号行「12 秒前」。now 可注入，便于测试。
export function formatRelativeTime(input, now = Date.now()) {
  if (input === null || input === undefined || input === '') return '未检测';

  let timestamp;
  if (typeof input === 'number') {
    timestamp = input < 1e12 ? input * 1000 : input;
  } else {
    const parsed = Date.parse(input);
    if (Number.isNaN(parsed)) return '未知时间';
    timestamp = parsed;
  }

  const current = Number.isFinite(now) ? now : Date.now();
  const seconds = Math.max(0, Math.floor((current - timestamp) / 1000));
  if (seconds < 5) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

export const ACCOUNT_ACTION_TEXT = {
  status: '检测',
  launch: '启动',
  logout: '解绑',
};

export function accountsOf(channel) {
  return Array.isArray(channel?.accounts) ? channel.accounts : [];
}

export function accountCountOf(channel) {
  return accountsOf(channel).length;
}

export function onlineCountOf(channel) {
  return accountsOf(channel).filter(
    account => accountStateOf(account) === 'online'
  ).length;
}

// 渠道级「异常」只算会被发送门禁拦下的 offline / expired（与 T4 门禁口径一致）；
// unknown 单独计入 unknownCountOf，不算异常。历史 error 值不再计入。
export function abnormalCountOf(channel) {
  return accountsOf(channel).filter(account =>
    ['offline', 'expired'].includes(accountStateOf(account))
  ).length;
}

export function unknownCountOf(channel) {
  return accountsOf(channel).filter(
    account => accountStateOf(account) === 'unknown'
  ).length;
}

// 渠道汇总严格按 AllBot app.js:373-379：
//   expired>0 → `N 个需重新登录`；否则 online>0 → `N/M 在线`；否则 `未检测`。
// 没有账号时保留原有的「未绑定账号」占位（AllBot 对空账号走「未绑定，可添加」）。
export function accountSummaryOf(channel) {
  const accounts = accountsOf(channel);
  if (!accounts.length) return '未绑定账号';

  const expired = accounts.filter(
    account => accountStateOf(account) === 'expired'
  ).length;
  if (expired > 0) return `${expired} 个需重新登录`;

  const online = onlineCountOf(channel);
  if (online > 0) return `${online}/${accounts.length} 在线`;

  return '未检测';
}

export function isImplemented(channel) {
  return channel?.status === 'implemented';
}

export function isWebVisible(channel) {
  return channel?.webVisible !== false;
}

// 测试状态来自适配层按当前统一控制台运行数据核对后的 channel.tested：
// 只有真实登录并产生过收发记录的渠道才标记「已测试」。
export function testStatusOf(channel) {
  const tested = channel?.tested === true;
  return {
    tested,
    pill: tested ? 'online' : 'unbound',
    label: tested ? '已测试' : '未测试',
    hint: tested
      ? '当前统一控制台已有真实登录/收发测试记录'
      : '当前统一控制台尚未登录或没有真实收发记录',
  };
}

// 状态列按 AllBot 渠道健康度（app.js:943-952 + 状态文案 app.js:1137-1138）：
// 任一 offline/expired → 账号登录失效；全部 online → 已接入；
// 其余（含 unknown）→ 已接入 · 未检测；没有账号时按 AllBot 实现状态显示
// 「已实现 / 未实现 / 未知」。
export function channelStatusOf(channel) {
  const accounts = accountsOf(channel);
  const summary = accountSummaryOf(channel);

  if (accounts.length > 0) {
    const states = accounts.map(account => accountStateOf(account));
    if (
      states.some(state => ['offline', 'expired', 'error'].includes(state))
    ) {
      return {
        pill: 'error',
        label: '账号登录失效',
        hint: summary,
      };
    }
    if (states.every(state => state === 'online')) {
      return {
        pill: 'online',
        label: '已接入',
        hint: summary,
      };
    }
    return {
      pill: 'pending',
      label: '已接入 · 未检测',
      hint: summary,
    };
  }
  if (isImplemented(channel)) {
    return {
      pill: 'online',
      label: '已实现',
      hint: 'AllBot 已内置该提供方，尚未绑定账号',
    };
  }
  return {
    pill: 'pending',
    label: channel?.status === 'planned' ? '未实现' : '未知',
    hint: 'AllBot 未返回该渠道的实现状态',
  };
}

export function callbackOf(channel) {
  const callback = channel?.callback || {};
  const target = [
    Number.isFinite(callback.port) ? `:${callback.port}` : '',
    callback.path ? String(callback.path) : '',
  ]
    .filter(Boolean)
    .join(' ');

  return {
    required: Boolean(callback.publicRequired),
    label: callback.publicRequired ? '需公网 HTTPS' : '不需要',
    target,
    port: Number.isFinite(callback.port) ? callback.port : null,
    path: callback.path || '',
  };
}

// 字段来自 API：channel.fields（目录定义）或登录流返回的 fields。
// 流字段用 type=password 表达密钥，目录字段用 secret，两种都归一成 secret。
export function loginFieldsOf(channel, flow) {
  const flowFields = Array.isArray(flow?.fields) ? flow.fields : [];
  const raw = flowFields.length
    ? flowFields
    : Array.isArray(channel?.fields)
      ? channel.fields
      : [];

  return raw
    .filter(field => field && field.key)
    .map(field => ({
      key: field.key,
      label: field.label || field.name || field.key,
      required: Boolean(field.required),
      secret: Boolean(field.secret || field.type === 'password'),
      placeholder: field.placeholder || '',
      help: field.help || '',
      full: Boolean(field.full),
    }));
}

// ApiError → 页面统一错误结构：HTTP 状态 + code + message + hint（后端可能不给）。
export function formatError(error) {
  if (!error) return null;
  const payload =
    error.payload && typeof error.payload === 'object' ? error.payload : {};
  const status = Number.isFinite(error.status)
    ? error.status
    : Number.isFinite(payload.status)
      ? payload.status
      : 0;

  return {
    status,
    code: error.code || payload.code || '',
    message: error.message || payload.message || '请求失败',
    hint: typeof payload.hint === 'string' ? payload.hint : '',
    steps: Array.isArray(payload.steps) ? payload.steps : [],
  };
}

export function errorText(error) {
  const info = formatError(error);
  if (!info) return '';
  const prefix = info.status ? `HTTP ${info.status}` : '网络错误';
  return [prefix, info.code, info.message].filter(Boolean).join(' · ');
}

export function isAllbotUnreachable(error) {
  const info = formatError(error);
  if (!info) return false;
  if (info.code === 'ALLBOT_UNREACHABLE') return true;
  return info.status === 503;
}
