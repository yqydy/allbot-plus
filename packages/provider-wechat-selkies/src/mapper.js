// wechat-selkies 导出消息 → AMS 草稿。
// 数据源是容器内只读导出 API 的 /api/export/messages：
//   id（导出 DB 的 local_id）、server_id、timestamp（Unix 秒）、type（text/image/...）、
//   sender/sender_id、is_self、text、meta。
// server_id / local_id 可能是 19 位整数，export-client 已按字符串保留；本文件不把它们转 Number。
// 规格：docs/plans/2026-12-10-wechat-selkies-channel.md §6.2–§6.4、docs/ams-v1-protocol.md。

// 非文本消息的摘要文案；导出 API 不给媒体字节，因此一律如实降级为 unsupported 段。
const UNSUPPORTED_SUMMARIES = Object.freeze({
  image: '[图片]',
  voice: '[语音]',
  video: '[视频]',
  file: '[文件]',
  link: '[链接]',
  card: '[卡片]',
});

// 导出 API 的 type 已是语义字符串；这里兼容数字 local_type 低 32 位的片段。
const NUMERIC_TYPES = Object.freeze({
  1: 'text',
  3: 'image',
  34: 'voice',
  42: 'card',
  43: 'video',
  47: 'sticker',
  48: 'location',
  49: 'app',
  10000: 'system',
  10002: 'system',
});

// app 消息按 sub_type 区分文件 / 链接，其余按卡片处理。
const APP_SUBTYPES = Object.freeze({
  5: 'link',
  6: 'file',
});

const UNKNOWN_SUMMARY = '[暂不支持的消息段]';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function textOf(value) {
  return value === undefined || value === null ? '' : String(value);
}

function truthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function reject(code, detail) {
  return { ok: false, code, detail };
}

// server_id 是平台消息 ID；缺失或为 0 时拒收，绝不用 local_id 或正文哈希冒充。
function serverIdOf(message) {
  const raw = message?.server_id;
  if (raw === undefined || raw === null) return '';
  return String(raw).trim();
}

// 导出 API 的消息时间是 Unix 秒；秒级大整数在 JSON 里可能被解析成字符串。
function toIsoTimestamp(message) {
  const seconds = Number(message?.timestamp);
  if (Number.isFinite(seconds) && seconds > 0) {
    return new Date(seconds * 1000).toISOString();
  }
  // 兼容导出 API 同时提供的 time（ISO 字符串）。
  if (typeof message?.time === 'string' && !Number.isNaN(Date.parse(message.time))) {
    return new Date(Date.parse(message.time)).toISOString();
  }
  return undefined;
}

function normalizeType(message) {
  const raw = message?.type;
  const text = textOf(raw).trim().toLowerCase();
  if (text === '') return 'other';
  if (/^\d+$/.test(text)) {
    const mapped = NUMERIC_TYPES[Number(text)];
    if (mapped) return mapped;
  }
  if (text === 'appmsg') return 'app';
  return text;
}

// 真实导出 API（wxexport/query.py）字段是 text；仓库内假服务用 content，两者都接受。
function bodyTextOf(message) {
  if (message?.text !== undefined && message?.text !== null) return textOf(message.text);
  return textOf(message?.content);
}

function segmentFor(type, message) {
  if (type === 'text') {
    return { type: 'text', text: bodyTextOf(message) };
  }
  if (type === 'system') {
    const text = bodyTextOf(message);
    return { type: 'text', text: text === '' ? '系统消息' : text };
  }
  if (type === 'app') {
    const kind = APP_SUBTYPES[Number(message?.sub_type)] ?? 'card';
    return { type: 'unsupported', nativeType: kind, summary: UNSUPPORTED_SUMMARIES[kind] };
  }
  const summary = UNSUPPORTED_SUMMARIES[type] ?? UNKNOWN_SUMMARY;
  return { type: 'unsupported', nativeType: type, summary };
}

/**
 * 把导出 API 的一条消息映射成 AMS 草稿。
 *
 * @param {{chat_id: string, name?: string, is_group?: boolean}} chat 会话对象
 * @param {object} message 导出消息（server_id / local_id 为字符串）
 * @param {{includeSelf?: boolean}} [options] includeSelf=false 时跳过自己发送的消息
 * @returns {{ok: true, draft: object} | {ok: false, code: string, detail: string}}
 */
export function mapExportMessage(chat, message, { includeSelf = false } = {}) {
  if (!chat || typeof chat !== 'object' || !isNonEmptyString(textOf(chat.chat_id))) {
    return reject('INVALID_CHAT', 'chat.chat_id 必填');
  }
  if (!message || typeof message !== 'object') {
    return reject('INVALID_MESSAGE', 'message 必须是对象');
  }

  const serverId = serverIdOf(message);
  if (serverId === '' || serverId === '0') {
    return reject('MISSING_MESSAGE_ID', '导出消息缺少非 0 的 server_id，按规则拒收');
  }

  const isSelf = truthy(message.is_self);
  if (isSelf && !includeSelf) {
    return reject('SELF_MESSAGE', '自己发送的消息默认不进入收件箱');
  }

  const chatId = textOf(chat.chat_id);
  const messageType = chatId.endsWith('@chatroom') ? 'group' : 'dm';
  const type = normalizeType(message);
  const timestamp = toIsoTimestamp(message);

  const draft = {
    messageId: serverId,
    nativeMessageId: serverId,
    messageType,
    sessionId: chatId,
    sender: {
      id: textOf(message.sender_id),
      name: textOf(message.sender),
    },
    segments: [segmentFor(type, message)],
    segmentsFormat: 'ams',
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    ...(timestamp === undefined ? {} : { timestamp }),
    raw: message,
  };

  return { ok: true, draft };
}
