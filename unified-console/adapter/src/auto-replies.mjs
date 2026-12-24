// 关键词自动回复规则：校验、归一化与命中匹配。
//
// 一条规则 = 渠道（+ 可选账号）+ 匹配方式 + 触发词列表 + 固定回复内容。
// 同一渠道/账号可有多条规则；用户消息命中任意一个触发词即发送该规则回复。

export const AUTO_REPLY_MATCH_MODES = new Set(['contains', 'exact']);
export const AUTO_REPLY_MAX_KEYWORDS = 50;
export const AUTO_REPLY_MAX_KEYWORD_LENGTH = 200;
export const AUTO_REPLY_MAX_REPLY_LENGTH = 4000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 数组或换行/逗号分隔字符串 → 去空、去重（忽略大小写）后的触发词数组。 */
export function normalizeAutoReplyKeywords(value) {
  let items;
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\r\n,，、]+/);
  else if (value === null || value === undefined) items = [];
  else items = [value];

  const seen = new Set();
  const result = [];
  for (const item of items) {
    if (item === null || item === undefined) continue;
    const keyword = String(item).trim();
    if (!keyword) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(keyword);
  }
  return result;
}

function normalizeEnabled(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(lower)) return true;
    if (['false', '0', 'off', 'no', ''].includes(lower)) return false;
  }
  return Boolean(value);
}

function normalizeAccountId(value) {
  if (value === undefined || value === null || value === '') return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function validateKeywords(value) {
  if (value === undefined) return { missing: true };
  const keywords = normalizeAutoReplyKeywords(value);
  if (!keywords.length) return { error: '请至少填写一个触发词' };
  if (keywords.length > AUTO_REPLY_MAX_KEYWORDS) {
    return { error: `触发词最多 ${AUTO_REPLY_MAX_KEYWORDS} 个` };
  }
  const tooLong = keywords.find(item => item.length > AUTO_REPLY_MAX_KEYWORD_LENGTH);
  if (tooLong) {
    return { error: `单个触发词不能超过 ${AUTO_REPLY_MAX_KEYWORD_LENGTH} 个字符` };
  }
  return { keywords };
}

/** 新建规则请求体 → store 可写入的完整值。 */
export function normalizeAutoReplyCreate(body) {
  if (!isPlainObject(body)) return { error: '请求体必须是 JSON 对象' };
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
  if (!channelId) return { error: '请选择渠道' };

  let matchMode = 'contains';
  if (body.matchMode !== undefined) {
    const raw = String(body.matchMode).trim();
    if (!AUTO_REPLY_MATCH_MODES.has(raw)) {
      return { error: '匹配方式只支持 contains（包含）或 exact（完全一致）' };
    }
    matchMode = raw;
  }

  const keywordsResult = validateKeywords(body.keywords);
  if (keywordsResult.missing) return { error: '请填写触发词' };
  if (keywordsResult.error) return { error: keywordsResult.error };

  const replyText = typeof body.replyText === 'string' ? body.replyText.trim() : '';
  if (!replyText) return { error: '请填写回复内容' };
  if (replyText.length > AUTO_REPLY_MAX_REPLY_LENGTH) {
    return { error: `回复内容不能超过 ${AUTO_REPLY_MAX_REPLY_LENGTH} 个字符` };
  }

  return {
    value: {
      channelId,
      accountId: normalizeAccountId(body.accountId),
      matchMode,
      keywords: keywordsResult.keywords,
      replyText,
      enabled: normalizeEnabled(body.enabled, true),
    },
  };
}

/** 更新规则请求体 → 部分 patch；未提供的字段保持不变。 */
export function normalizeAutoReplyPatch(body) {
  if (!isPlainObject(body)) return { error: '请求体必须是 JSON 对象' };
  const patch = {};

  if (body.channelId !== undefined) {
    const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
    if (!channelId) return { error: '请选择渠道' };
    patch.channelId = channelId;
  }
  if (body.accountId !== undefined) {
    patch.accountId = normalizeAccountId(body.accountId);
  }
  if (body.matchMode !== undefined) {
    const raw = String(body.matchMode).trim();
    if (!AUTO_REPLY_MATCH_MODES.has(raw)) {
      return { error: '匹配方式只支持 contains（包含）或 exact（完全一致）' };
    }
    patch.matchMode = raw;
  }
  if (body.keywords !== undefined) {
    const keywordsResult = validateKeywords(body.keywords);
    if (keywordsResult.missing) return { error: '请填写触发词' };
    if (keywordsResult.error) return { error: keywordsResult.error };
    patch.keywords = keywordsResult.keywords;
  }
  if (body.replyText !== undefined) {
    const replyText = typeof body.replyText === 'string' ? body.replyText.trim() : '';
    if (!replyText) return { error: '请填写回复内容' };
    if (replyText.length > AUTO_REPLY_MAX_REPLY_LENGTH) {
      return { error: `回复内容不能超过 ${AUTO_REPLY_MAX_REPLY_LENGTH} 个字符` };
    }
    patch.replyText = replyText;
  }
  if (body.enabled !== undefined) {
    patch.enabled = normalizeEnabled(body.enabled, true);
  }
  if (!Object.keys(patch).length) return { error: '没有可更新的字段' };
  return { patch };
}

function normalizeForMatch(value) {
  return String(value ?? '').trim().toLowerCase();
}

function isBetterMatch(candidate, current) {
  if (!current) return true;
  if (candidate.exact !== current.exact) return candidate.exact;
  if (candidate.accountSpecific !== current.accountSpecific) {
    return candidate.accountSpecific;
  }
  if (candidate.keywordLength !== current.keywordLength) {
    return candidate.keywordLength > current.keywordLength;
  }
  return candidate.updatedAt > current.updatedAt;
}

/**
 * 按渠道/账号 + 消息文本匹配一条关键词自动回复规则。
 * 返回 { rule, keyword, matchMode } 或 null。
 *
 * 多规则同时命中时的优先级：完全一致 > 包含；账号专属 > 全账号；
 * 触发词更长者优先；仍相同取最近更新。
 */
export function matchAutoReplyRule(rules, { text, channelId, accountId } = {}) {
  const message = normalizeForMatch(text);
  if (!message || !channelId) return null;
  const scopeAccount = accountId === undefined || accountId === null || accountId === ''
    ? null
    : String(accountId);

  let best = null;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || rule.enabled === false) continue;
    if (String(rule.channelId ?? '') !== String(channelId)) continue;
    const ruleAccount = rule.accountId === undefined || rule.accountId === null || rule.accountId === ''
      ? null
      : String(rule.accountId);
    if (ruleAccount !== null && scopeAccount !== null && ruleAccount !== scopeAccount) continue;
    if (ruleAccount !== null && scopeAccount === null) continue;

    const matchMode = rule.matchMode === 'exact' ? 'exact' : 'contains';
    for (const rawKeyword of Array.isArray(rule.keywords) ? rule.keywords : []) {
      const keyword = normalizeForMatch(rawKeyword);
      if (!keyword) continue;
      const matched = matchMode === 'exact'
        ? message === keyword
        : message.includes(keyword);
      if (!matched) continue;
      const updatedAt = Date.parse(rule.updatedAt ?? '');
      const candidate = {
        rule,
        keyword: String(rawKeyword).trim(),
        matchMode,
        exact: matchMode === 'exact' ? 1 : 0,
        accountSpecific: ruleAccount !== null ? 1 : 0,
        keywordLength: keyword.length,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
      };
      if (isBetterMatch(candidate, best)) best = candidate;
    }
  }
  return best
    ? { rule: best.rule, keyword: best.keyword, matchMode: best.matchMode }
    : null;
}
