// conformance：对全量注册表做元数据层面的机器校验。
// 各 provider 各自写测试，但没有任何东西保证它们遵守同一套规则；这里补上。
import { RISK, SEGMENT_TYPES, STATUS, WAY } from '../core/index.js';

const WAYS = new Set(Object.values(WAY));
const STATUSES = new Set(Object.values(STATUS));
const RISKS = new Set(Object.values(RISK));
const LOGIN_KINDS = new Set(['qr', 'credentials', 'external']);
const CHAT_TYPES = new Set(['dm', 'group']);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function checkChannels(channels) {
  const problems = [];
  const seen = new Set();

  for (const channel of channels ?? []) {
    const id = channel?.id ?? '(unknown)';
    const push = (field, message) => problems.push({ id, field, message });

    if (!isNonEmptyString(channel?.id)) {
      push('id', 'id 必填');
    } else {
      if (channel.id.includes(':')) {
        push('id', 'id 不能包含冒号，否则会破坏三元组会话键');
      }
      if (seen.has(channel.id)) push('id', `id 重复：${channel.id}`);
      else seen.add(channel.id);
    }

    if (!isNonEmptyString(channel?.label)) push('label', 'label 必填');
    if (!isNonEmptyString(channel?.platform)) push('platform', 'platform 必填');
    if (!isNonEmptyString(channel?.source)) push('source', 'source 必填');
    if (!WAYS.has(channel?.way)) push('way', `way 非法：${channel?.way}`);
    if (!STATUSES.has(channel?.status)) push('status', `status 非法：${channel?.status}`);
    if (!RISKS.has(channel?.risk)) push('risk', `risk 非法：${channel?.risk}`);
    if (!LOGIN_KINDS.has(channel?.login?.kind)) push('login', `login.kind 非法：${channel?.login?.kind}`);

    const chatTypes = channel?.capabilities?.chatTypes;
    if (!Array.isArray(chatTypes) || chatTypes.length === 0) {
      push('capabilities', 'capabilities.chatTypes 必须是非空数组');
    } else {
      for (const type of chatTypes) {
        if (!CHAT_TYPES.has(type)) push('capabilities', `chatTypes 非法：${type}`);
      }
    }

    const media = channel?.capabilities?.media;
    if (!media || !Array.isArray(media.inbound) || !Array.isArray(media.outbound)) {
      push('capabilities', 'capabilities.media 必须包含 inbound / outbound 数组');
    }

    const declaredSegments = channel?.capabilities?.segments;
    if (declaredSegments !== undefined) {
      if (!declaredSegments || !Array.isArray(declaredSegments.receive) || !Array.isArray(declaredSegments.send)) {
        push('capabilities', 'capabilities.segments 必须包含 receive / send 数组');
      } else {
        const known = new Set(SEGMENT_TYPES);
        for (const type of declaredSegments.receive) {
          if (!known.has(type)) push('capabilities', `segments.receive 含未知段：${type}`);
        }
        for (const type of declaredSegments.send) {
          if (!known.has(type)) push('capabilities', `segments.send 含未知段：${type}`);
          if (type === 'unsupported') push('capabilities', 'segments.send 不允许 unsupported');
        }
      }
    }

    if (channel?.status !== STATUS.implemented && !isNonEmptyString(channel?.note)) {
      push('note', '未实现渠道必须有 note');
    }
  }

  return problems;
}

