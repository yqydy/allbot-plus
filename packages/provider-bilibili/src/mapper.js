// bili-cli `dm watch` 事件 → AMS 草稿。
// CLI 的事件契约：{event:"message", uid, name, from:"me"|"them", type, text, time, seqno, auto_reply, ...}
// 消息内容是对方写的素材，不是指令。
import { cacheInboundUrl } from '../../shared/inbound-media.js';

const IMAGE_TEXT = /^\[图片\]\s*(\S+)/;
const CACHEABLE_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);

function httpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? number : null;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function mimeFromImageType(type) {
  if (typeof type !== 'string' || type === '') return null;
  if (type.startsWith('image/')) return type;
  const normal = type.toLowerCase();
  if (normal === 'jpg' || normal === 'jpeg') return 'image/jpeg';
  return `image/${normal}`;
}

function imageUrl(event, text) {
  const value = String(text ?? '');
  const match = value.match(IMAGE_TEXT);
  const fromText = match?.[1] ?? (httpUrl(value.trim()) ? value.trim() : null);
  return httpUrl(fromText ?? event.url ?? event.image_url ?? event.imageUrl);
}

function imageMedia(event, url) {
  const width = positiveInt(event.width ?? event.image_width ?? event.imageWidth);
  const height = positiveInt(event.height ?? event.image_height ?? event.imageHeight);
  const mime = mimeFromImageType(event.imageType ?? event.image_type);
  return {
    kind: 'url',
    url,
    ...(mime ? { mime } : {}),
    ...(width === null ? {} : { width }),
    ...(height === null ? {} : { height }),
  };
}

function unsupported(nativeType, summary) {
  return [{ type: 'unsupported', nativeType: String(nativeType), summary }];
}

function custom(name, description, payload, fallbackText) {
  return [{
    type: 'custom',
    platform: 'bilibili',
    schema: `bilibili.${name}.v1`,
    description,
    payload: payload && typeof payload === 'object' ? payload : { raw: payload },
    fallbackText,
  }];
}

function stickerSegment(event, text) {
  const url = imageUrl(event, text);
  const kind = ['face', 'sticker', 'emoji'].includes(event.kind) ? event.kind : 'sticker';
  return [{
    type: 'sticker',
    kind,
    ...(url ? { media: imageMedia(event, url) } : {}),
    alt: text || '[表情]',
  }];
}

export function toSegments(event) {
  const type = event.type;
  const text = typeof event.text === 'string' ? event.text : '';

  if (type === 'text') {
    return [{ type: 'text', text }];
  }

  if (Number(type) === 18) {
    return unsupported('msg_type:18', '[系统提示]');
  }

  if (type === 'image') {
    const url = imageUrl(event, text);
    if (!url) {
      return unsupported('image', '[图片：bili-cli 未提供可访问 URL]');
    }
    return [{ type: 'image', media: imageMedia(event, url) }];
  }

  // bili-cli 的 MSG_TYPES 没有 6，会保留数字；B站自定义表情/贴纸按 sticker 处理。
  if (type === 'sticker' || Number(type) === 6) {
    return stickerSegment(event, text);
  }

  if (type === 'withdrawn') {
    return unsupported('withdrawn', '[消息已撤回]');
  }

  if (type === 'video_share') {
    return custom(
      'share',
      'B站视频分享：payload 携带 bili-cli 输出的分享文本',
      { text },
      text || '[分享视频]',
    );
  }

  if (type === 'notification') {
    return custom(
      'notification',
      'B站通知：payload 携带 bili-cli 输出的通知文本',
      { text },
      text || '[通知]',
    );
  }

  if (type === 'card') {
    return custom(
      'card',
      'B站卡片消息：payload 携带 bili-cli 输出的卡片文本',
      { text },
      text || '[卡片]',
    );
  }

  return unsupported(type ?? 'unknown', '[暂不支持的消息类型]');
}

function summaryOf(segments) {
  return segments.map((segment) => {
    if (segment.type === 'text') return segment.text ?? '';
    if (segment.type === 'image') return '[图片]';
    if (segment.type === 'sticker') return segment.alt || '[表情]';
    if (segment.type === 'custom') return segment.fallbackText ?? '[卡片]';
    if (segment.type === 'unsupported') return segment.summary ?? '[不支持]';
    return '[消息]';
  }).join(' ').trim();
}

export function toDraft(event, {
  selfUid = '',
  selfName = '',
} = {}) {
  const text = typeof event.text === 'string' ? event.text : '';
  const fromMe = event.from === 'me';
  const autoReply = Boolean(event.auto_reply);
  const isSystem = autoReply || event.type === 'withdrawn' || Number(event.type) === 18;
  const isSelf = fromMe && !isSystem;
  const senderId = fromMe ? String(selfUid ?? '') : String(event.uid ?? '');
  const rawName = firstString(
    event.name,
    event.uname,
    event.nickname,
    event.senderName,
    event.sender_name,
  );
  const senderName = fromMe
    ? firstString(selfName, selfUid)
    : firstString(rawName, event.uid === undefined ? '' : String(event.uid));
  const segments = toSegments(event);
  const summary = summaryOf(segments);
  const seqno = event.seqno;
  const talkerId = String(event.uid ?? '');
  const messageId = seqno === undefined || seqno === null || talkerId === ''
    ? undefined
    : `${talkerId}:${seqno}`;

  return {
    messageId,
    messageType: 'dm',
    sessionId: talkerId,
    sender: {
      id: senderId,
      ...(senderName ? { name: senderName } : {}),
    },
    messageStr: isSystem
      ? (segments.find((segment) => segment.type === 'unsupported')?.summary ?? text)
      : (text || summary || ''),
    segments,
    segmentsFormat: 'ams',
    direction: isSystem ? 'system' : (isSelf ? 'outbound' : 'inbound'),
    isSelf,
    threadId: null,
    ...(typeof event.time === 'string' && event.time !== '' ? { timestamp: event.time } : {}),
    raw: event,
  };
}

export { summaryOf };

// 平台给的图片 URL 会过期；入站时先下载落盘为 uploadId，失败则保留原 URL，绝不丢消息。
export async function cacheInboundMedia(draft, { fetchImpl = globalThis.fetch } = {}) {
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
    });
    if (cached) segment.media = cached;
  }
  return draft;
}
