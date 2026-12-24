// Helpers that turn channel-binding rules into displayable target labels.
//
// A rule is keyed by (channelId, accountId) and may reference one pipelineId
// (robot) and several knowledge base ids. Neither a robot nor a knowledge base
// is limited to one rule, so these helpers return every matching binding with
// the human-readable channel + account labels.

export const ALL_ACCOUNTS_LABEL = '全部账号';

export function buildChannelIndex(channels) {
  const map = new Map();
  (Array.isArray(channels) ? channels : []).forEach(channel => {
    if (channel?.id !== undefined && channel?.id !== null && channel.id !== '') {
      map.set(String(channel.id), channel);
    }
  });
  return map;
}

function channelLookup(channelsOrIndex) {
  if (channelsOrIndex instanceof Map) return channelsOrIndex;
  return buildChannelIndex(channelsOrIndex);
}

function normalizedId(value) {
  if (value === null || value === undefined) return '';
  return String(value);
}

/**
 * @param {{channelId?: string, accountId?: string|null, mode?: string}} rule
 * @param {Array|Map} channelsOrIndex channel catalogue or a prebuilt index
 */
export function describeBinding(rule, channelsOrIndex) {
  const channelId = normalizedId(rule?.channelId);
  const accountId = normalizedId(rule?.accountId);
  const channel = channelLookup(channelsOrIndex).get(channelId);
  const accounts = Array.isArray(channel?.accounts) ? channel.accounts : [];
  const account = accountId
    ? accounts.find(item => normalizedId(item?.id) === accountId) || null
    : null;
  const channelLabel = channel?.label || channelId || '未知渠道';
  const accountLabel = accountId
    ? (account?.label || accountId)
    : ALL_ACCOUNTS_LABEL;
  return {
    key: `${channelId}::${accountId}`,
    channelId,
    channelLabel,
    accountId,
    accountLabel,
    text: `${channelLabel} · ${accountLabel}`,
    mode: typeof rule?.mode === 'string' ? rule.mode : '',
  };
}

export function pipelineBindingsFor(rules, pipelineId, channels = []) {
  const target = normalizedId(pipelineId);
  if (!target) return [];
  const index = buildChannelIndex(channels);
  return (Array.isArray(rules) ? rules : [])
    .filter(rule => normalizedId(rule?.pipelineId) === target)
    .map(rule => describeBinding(rule, index));
}

export function knowledgeBaseBindingsFor(rules, kbId, channels = []) {
  const target = normalizedId(kbId);
  if (!target) return [];
  const index = buildChannelIndex(channels);
  return (Array.isArray(rules) ? rules : [])
    .filter(
      rule =>
        Array.isArray(rule?.kbIds)
        && rule.kbIds.some(id => normalizedId(id) === target),
    )
    .map(rule => describeBinding(rule, index));
}

/** Knowledge-base ids configured on one robot's LocalAgent runner. */
export function pipelineKnowledgeBaseIds(pipeline) {
  const ai = pipeline?.config?.ai;
  const runnerId = normalizedId(ai?.runner?.id);
  if (!runnerId) return [];
  const entry = ai?.runner_config?.[runnerId];
  const ids = entry && typeof entry === 'object' ? entry['knowledge-bases'] : null;
  if (!Array.isArray(ids)) return [];
  return ids.map(normalizedId).filter(Boolean);
}

/** Robots (pipelines) that have this knowledge base in their runner config. */
export function knowledgeBaseAgentBindingsFor(pipelines, kbId) {
  const target = normalizedId(kbId);
  if (!target) return [];
  return (Array.isArray(pipelines) ? pipelines : [])
    .filter(pipeline => pipelineKnowledgeBaseIds(pipeline).includes(target))
    .map(pipeline => {
      const uuid = normalizedId(pipeline?.uuid ?? pipeline?.id);
      return { uuid, name: pipeline?.name || uuid || '未命名机器人' };
    });
}
