// 微博网页版私信报文 → AMS 草稿。
// 协议取证：docs/research/weibo-web-dm.md；平台字段只在本文件出现。
import { cacheInboundUrl } from '../../shared/inbound-media.js';
import { isQuoteSchema, quoteBlockText } from '../../shared/quote.js';

export const MAX_TEXT_LENGTH = 2000;
const CACHEABLE_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);

function httpUrl(value) {
  if (typeof value !== 'string' || value === '') return null;
  const text = value.replace(/^http:/, 'https:');
  return /^https?:\/\//i.test(text) ? text : null;
}

export function toTimestamp(value, now = Date.now) {
  if (value === null || value === undefined || value === '') return undefined;

  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return undefined;
    return new Date(number > 1e12 ? number : number * 1000).toISOString();
  }

  let text = String(value).trim();
  if (text === '') return undefined;

  const relative = /^(\d+)\s*(秒|分钟|小时|天)前$/.exec(text);
  if (relative) {
    const amount = Number(relative[1]);
    const unitMs = { 秒: 1000, 分钟: 60000, 小时: 3600000, 天: 86400000 }[relative[2]];
    return new Date(now() - amount * unitMs).toISOString();
  }
  if (text === '刚刚') return new Date(now()).toISOString();

  // 微博时间通常是北京时间；缺时区时显式补 +08:00，避免机器时区不同导致偏移。
  if (/^\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?$/.test(text)) {
    text = `${new Date(now()).getFullYear()}-${text}`;
  }
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?$/.test(text)) {
    text = `${text.replace(' ', 'T')}+08:00`;
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

function imageSegments(message, inlineMedia = null) {
  const segments = [];
  const seen = new Set();

  for (const pic of Array.isArray(message.pic_infos) ? message.pic_infos : []) {
    const url = httpUrl(pic?.original_pic ?? pic?.bmiddle_pic ?? pic?.thumbnail_pic);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    segments.push({ type: 'image', media: { kind: 'url', url } });
  }

  // 公开 pic_infos 优先；没有公开地址时，使用 client 用登录 Cookie 下载并落盘的附件。
  if (segments.length === 0 && Array.isArray(inlineMedia) && inlineMedia.length > 0) {
    for (const media of inlineMedia) {
      if (!media || typeof media !== 'object') continue;
      segments.push({ type: 'image', media });
    }
  }

  // 下载失败或没有可展示地址时明确降级，不伪造 URL。
  if (segments.length === 0 && Array.isArray(message.att_ids) && message.att_ids.length > 0) {
    segments.push({
      type: 'unsupported',
      nativeType: 'image',
      summary: '[图片：微博附件下载失败或不可用]',
      extensions: {
        'weibo-web.attachments': {
          description: '微博附件 fid 列表',
          value: { fids: message.att_ids.map(String) },
          visibility: 'private',
        },
      },
    });
  }
  return segments;
}

// contacts.json 的昵称优先级：备注 > 微博昵称 > name。
// 只返回真实昵称；没有昵称返回空串，调用方决定是否回退 uid。
export function peerNameOf(user) {
  for (const candidate of [user?.remark, user?.screen_name, user?.name]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return '';
}

export function contactNameOf(user, fallbackId = '') {
  return peerNameOf(user) || String(fallbackId ?? '');
}

function linkText(message) {
  for (const item of Array.isArray(message.url_objects) ? message.url_objects : []) {
    const info = item?.info ?? {};
    const url = httpUrl(info.url_long) ?? httpUrl(item?.url_ori);
    if (url) return url;
  }
  return '';
}

function extractSegments(message, { inlineMedia = null } = {}) {
  const text = typeof message?.text === 'string' ? message.text : '';
  const mediaType = Number(message?.media_type ?? 0);
  const segments = [];

  if (text !== '') segments.push({ type: 'text', text });

  if (mediaType === 1 || mediaType === 15) {
    segments.push(...imageSegments(message, inlineMedia));
    if (!segments.some((segment) => segment.type === 'image' || segment.nativeType === 'image')) {
      segments.push({ type: 'unsupported', nativeType: 'image', summary: '[图片]' });
    }
    return segments;
  }
  if (mediaType === 4) {
    segments.push({ type: 'unsupported', nativeType: 'voice', summary: '[语音]' });
    return segments;
  }
  if (mediaType === 9) {
    if (text === '') segments.push({ type: 'unsupported', nativeType: 'emoji', summary: '[表情]' });
    return segments;
  }
  if (mediaType === 10) {
    segments.push({ type: 'unsupported', nativeType: 'video', summary: '[视频]' });
    return segments;
  }
  if (mediaType === 11) {
    const url = linkText(message);
    if (url && !text.includes(url)) segments.push({ type: 'text', text: url });
    if (segments.length === 0) {
      segments.push({ type: 'unsupported', nativeType: 'link', summary: '[链接]' });
    }
    return segments;
  }
  if (mediaType === 13 || mediaType === 14) {
    if (segments.length === 0) {
      segments.push({ type: 'unsupported', nativeType: 'card', summary: '[卡片消息]' });
    }
    return segments;
  }
  if (mediaType !== 0 && segments.length === 0) {
    segments.push({
      type: 'unsupported',
      nativeType: `media_type:${mediaType}`,
      summary: '[暂不支持的消息类型]',
    });
  }
  return segments;
}

// 引用回复：平台在 source_msg 里给出被引用消息全文，source_msg_id 给出平台 ID。
function quotePreviewOf(source) {
  const text = typeof source?.text === 'string' ? source.text.trim() : '';
  if (text !== '') return text;
  const mediaType = Number(source?.media_type ?? 0);
  if (mediaType === 1 || mediaType === 15) return '[图片]';
  if (mediaType === 4) return '[语音]';
  if (mediaType === 9) return '[表情]';
  if (mediaType === 10) return '[视频]';
  if (mediaType === 11) return '[链接]';
  if (Array.isArray(source?.att_ids) && source.att_ids.length > 0) return '[图片]';
  return '';
}

function replyToOf(message) {
  const source = message?.source_msg && typeof message.source_msg === 'object' ? message.source_msg : null;
  const rawId = source ? (source.idstr ?? source.mid ?? source.id) : message?.source_msg_id;
  const id = rawId === undefined || rawId === null ? '' : String(rawId);
  if (id === '' || id === '0') return null;
  const name = typeof source?.sender_screen_name === 'string' ? source.sender_screen_name : '';
  const preview = quotePreviewOf(source);
  return {
    messageId: id,
    nativeMessageId: id,
    mode: 'quote',
    ...(preview ? { fallbackText: quoteBlockText({ payload: { senderName: name, text: preview } }) } : {}),
  };
}

export function messageIdOf(message) {
  const value = message?.idstr ?? message?.mid ?? message?.id ?? message?.message_id;
  return value === undefined || value === null || String(value).trim() === ''
    ? undefined
    : String(value);
}

// 平台在消息对象上标 recall_status=1；没有独立撤回通知，按轮询到的最早时刻记事件。
export function recallEventOf(message, { selfUid = '' } = {}) {
  if (Number(message?.recall_status) !== 1) return null;
  const messageId = messageIdOf(message);
  if (messageId === undefined) return null;
  const senderId = String(message?.sender_id ?? '');
  const isSelf = selfUid !== '' && senderId === String(selfUid);
  const peerId = isSelf ? String(message?.recipient_id ?? '') : senderId;
  if (peerId === '') return null;
  const timestamp = toTimestamp(message?.created_at ?? message?.time);
  return {
    eventId: `weibo_web_recall:${messageId}`,
    eventType: 'message.deleted',
    conversation: { kind: 'dm', nativeId: peerId, threadId: null },
    messageRef: { nativeId: messageId },
    ...(timestamp ? { occurredAt: timestamp } : {}),
    data: {},
  };
}

export function toDraft(message, {
  selfUid = '',
  includeSelf = false,
  now = Date.now,
  contactName = '',
  inlineMedia = null,
} = {}) {
  const messageId = messageIdOf(message);
  const senderId = String(message?.sender_id ?? '');
  const isSelf = selfUid !== '' && senderId === String(selfUid);
  if (isSelf && !includeSelf) return null;

  const recalled = Number(message?.recall_status) === 1;
  const segments = recalled
    ? [{ type: 'unsupported', nativeType: 'recalled', summary: '[消息已撤回]' }]
    : extractSegments(message, { inlineMedia });
  const timestamp = toTimestamp(message?.created_at ?? message?.time, now);
  const peerId = isSelf
    ? String(message?.recipient_id ?? '')
    : senderId;
  // 入站消息缺 sender_screen_name 时，用 contacts.json 的备注/昵称兜底；
  // 只有出站、从未有入站的会话没有可安全写入的入站草稿，页面会回退 nativeId。
  const senderName = typeof message?.sender_screen_name === 'string' && message.sender_screen_name !== ''
    ? message.sender_screen_name
    : (!isSelf && contactName ? contactName : '');
  const replyTo = replyToOf(message);

  return {
    messageId,
    messageType: 'dm',
    sessionId: peerId === '' ? undefined : peerId,
    sender: {
      id: senderId,
      ...(senderName !== '' ? { name: senderName } : {}),
    },
    segments: segments.length > 0 ? segments : [{ type: 'text', text: '' }],
    segmentsFormat: 'ams',
    direction: recalled ? 'system' : (isSelf ? 'outbound' : 'inbound'),
    isSelf: isSelf && !recalled,
    threadId: null,
    ...(replyTo ? { replyTo } : {}),
    ...(timestamp ? { timestamp } : {}),
    raw: message,
  };
}

// 公开 pic_infos URL 会过期；入站先下载落盘为 uploadId，失败保留原 URL。
// att_ids 已经由 client 用 Cookie 下载并落盘为 uploadId，这里不会重复处理。
export async function cacheInboundMedia(draft, { fetchImpl = globalThis.fetch, dir } = {}) {
  if (!draft || !Array.isArray(draft.segments)) return draft;
  for (const segment of draft.segments) {
    const media = segment?.media;
    if (!media || media.kind !== 'url' || typeof media.url !== 'string') continue;
    if (!CACHEABLE_MEDIA_TYPES.has(segment.type)) continue;
    const cached = await cacheInboundUrl({
      url: media.url,
      mime: media.mime,
      filename: media.filename,
      width: media.width,
      height: media.height,
      fetchImpl,
      ...(dir ? { dir } : {}),
    });
    if (cached) segment.media = cached;
  }
  return draft;
}

export function splitText(text, maxLength = MAX_TEXT_LENGTH) {
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : MAX_TEXT_LENGTH;
  const chars = Array.from(String(text ?? ''));
  const chunks = [];
  let offset = 0;

  while (offset < chars.length) {
    let end = Math.min(offset + limit, chars.length);
    if (end < chars.length) {
      const newline = chars.lastIndexOf('\n', end - 1);
      if (newline > offset) end = newline + 1;
    }
    chunks.push(chars.slice(offset, end).join(''));
    offset = end;
  }
  return chunks;
}

export function planOutbound(outgoing) {
  const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
  if (segments.length === 0) {
    const text = typeof outgoing?.text === 'string' ? outgoing.text : '';
    if (text === '') {
      return {
        error: { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' },
      };
    }
    return { text, images: [] };
  }

  let text = '';
  const images = [];
  for (const segment of segments) {
    switch (segment?.type) {
      case 'text':
        text += segment.text ?? '';
        break;
      case 'link':
        text += segment.title
          ? `${segment.title} ${segment.url ?? ''}`.trim()
          : String(segment.url ?? '');
        break;
      case 'mention':
        text += segment.nativeId ? `@${segment.name ?? segment.nativeId}` : `@${segment.name ?? ''}`;
        break;
      case 'image':
        images.push({ media: segment.media, filename: segment.filename });
        break;
      case 'custom':
        if (!isQuoteSchema(segment.schema)) {
          return {
            error: {
              ok: false,
              error: `微博网页私信不支持发送 ${segment?.schema ?? '自定义'} 段`,
              retryable: false,
              code: 'UNSUPPORTED_SEGMENT',
            },
          };
        }
        text += quoteBlockText(segment);
        break;
      default:
        return {
          error: {
            ok: false,
            error: `微博网页私信不支持发送 ${segment?.type ?? '未知'} 段`,
            retryable: false,
            code: 'UNSUPPORTED_SEGMENT',
          },
        };
    }
  }

  if (text === '' && images.length === 0) {
    return {
      error: { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' },
    };
  }
  return { text, images };
}
