// 微博 Open IM 报文 ↔ AMS：平台字段只在本文件出现。
import { saveInboundBase64 } from '../../shared/inbound-media.js';
import { isQuoteSchema, quoteBlockText } from '../../shared/quote.js';

export const MAX_TEXT_LENGTH = 2000;
// 与 core AMS MediaRef.data 的上限保持一致（约 256 KiB）。
const MAX_INLINE_BASE64_LENGTH = 349526;

function stringValue(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function positiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? number : null;
}

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function mediaFromSource(source, { kind, filename } = {}) {
  const label = kind === 'image' ? '图片' : '文件';
  const mime = stringValue(source?.media_type)
    ?? (kind === 'image' ? 'image/png' : 'application/octet-stream');
  const data = typeof source?.data === 'string' ? source.data.trim() : '';
  const name = stringValue(filename);
  const width = positiveInt(source?.width);
  const height = positiveInt(source?.height);
  const dimensions = {
    ...(width === null ? {} : { width }),
    ...(height === null ? {} : { height }),
  };

  if (source?.type === 'base64' && data !== '') {
    if (data.length > MAX_INLINE_BASE64_LENGTH) {
      // 超过 AMS 内联上限时落盘为 uploadId，页面仍可正常预览。
      const saved = saveInboundBase64({
        data,
        mime,
        filename: name,
        width,
        height,
      });
      if (saved) return { media: saved };
      return { error: `[${label}：base64 超过 AMS 256 KiB 内联上限，落盘失败]` };
    }
    return {
      media: {
        kind: 'data',
        data,
        mime,
        ...(name ? { filename: name } : {}),
        ...dimensions,
      },
    };
  }

  const url = stringValue(source?.url)
    ?? (data !== '' && /^https?:\/\//i.test(data) ? data : undefined);
  if (url && /^https?:\/\//i.test(url)) {
    return {
      media: {
        kind: 'url',
        url,
        mime,
        ...(name ? { filename: name } : {}),
        ...dimensions,
      },
    };
  }

  return { error: `[${label}：微博 Open IM 未提供可读取的媒体数据]` };
}

function senderFrom(payload) {
  const sender = objectValue(payload?.sender);
  const from = objectValue(payload?.from);
  const fromUser = objectValue(payload?.fromUser);
  const id = payload?.fromUserId
    ?? sender?.id ?? sender?.uid
    ?? from?.id ?? from?.uid
    ?? fromUser?.id ?? fromUser?.uid;
  const name = stringValue(sender?.name)
    ?? stringValue(sender?.nickname)
    ?? stringValue(sender?.nick)
    ?? stringValue(from?.name)
    ?? stringValue(from?.nickname)
    ?? stringValue(from?.nick)
    ?? stringValue(fromUser?.name)
    ?? stringValue(fromUser?.nickname)
    ?? stringValue(fromUser?.nick)
    ?? stringValue(payload?.nickname)
    ?? stringValue(payload?.nick)
    ?? stringValue(payload?.userName)
    ?? stringValue(payload?.user_name)
    ?? stringValue(payload?.name)
    ?? stringValue(payload?.screen_name);
  const normalizedId = id === undefined || id === null ? undefined : String(id);
  return { id: normalizedId, name: name ?? normalizedId };
}

function toTimestamp(value) {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'string' && Number.isNaN(Number(value))) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  }
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  return new Date(number > 1e12 ? number : number * 1000).toISOString();
}

function inputSegments(payload) {
  const segments = [];
  let textFound = false;

  for (const item of Array.isArray(payload?.input) ? payload.input : []) {
    if (item?.type !== 'message' || item?.role !== 'user' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === 'input_text') {
        if (typeof part.text !== 'string' || part.text === '') continue;
        // 多个 input_text 之间补换行，保持用户输入的分段。
        if (textFound) segments.push({ type: 'text', text: '\n' });
        segments.push({ type: 'text', text: part.text });
        textFound = true;
        continue;
      }
      if (part?.type === 'input_image') {
        const mapped = mediaFromSource(part.source, { kind: 'image', filename: part.filename });
        if (mapped.media) {
          const name = stringValue(part.filename);
          segments.push({
            type: 'image',
            media: mapped.media,
            ...(name ? { alt: name } : {}),
          });
        } else {
          segments.push({ type: 'unsupported', nativeType: 'image', summary: mapped.error });
        }
        continue;
      }
      if (part?.type === 'input_file') {
        const name = stringValue(part.filename);
        const mapped = mediaFromSource(part.source, { kind: 'file', filename: name });
        if (mapped.media) {
          segments.push({
            type: 'file',
            media: mapped.media,
            ...(name ? { filename: name } : {}),
          });
        } else {
          segments.push({ type: 'unsupported', nativeType: 'file', summary: mapped.error });
        }
        continue;
      }
      // 未识别的 input 段不能静默丢弃，按 AMS 明确降级为 unsupported。
      if (typeof part?.type === 'string' && part.type !== '') {
        segments.push({
          type: 'unsupported',
          nativeType: part.type,
          summary: `[暂不支持的微博输入段：${part.type}]`,
        });
      }
    }
  }

  if (!textFound && typeof payload?.text === 'string' && payload.text !== '') {
    segments.push({ type: 'text', text: payload.text });
  }
  return segments;
}

export function toDraft(frame) {
  const payload = frame?.payload ?? {};
  const sender = senderFrom(payload);
  const fromUserId = sender.id;
  const messageId = typeof payload.messageId === 'string' && payload.messageId.trim() !== ''
    ? payload.messageId
    : undefined;
  const segments = inputSegments(payload);
  const timestamp = toTimestamp(payload.timestamp);

  return {
    messageId,
    messageType: 'dm',
    sessionId: fromUserId,
    sender: { id: fromUserId ?? '', ...(sender.name ? { name: sender.name } : {}) },
    // 空消息也保留一个 text 段，交给 core 决定是否拒收。
    segments: segments.length > 0 ? segments : [{ type: 'text', text: '' }],
    segmentsFormat: 'ams',
    direction: 'inbound',
    isSelf: false,
    threadId: null,
    ...(timestamp ? { timestamp } : {}),
    raw: frame,
  };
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
    return { text, media: [] };
  }

  let text = '';
  const media = [];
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
        media.push({ kind: 'image', media: segment.media, filename: segment.filename });
        break;
      case 'file':
        media.push({ kind: 'file', media: segment.media, filename: segment.filename });
        break;
      case 'custom':
        if (!isQuoteSchema(segment.schema)) {
          return {
            error: {
              ok: false,
              error: `微博出站不支持 ${segment?.schema ?? '自定义'} 段`,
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
            error: `微博出站不支持 ${segment?.type ?? '未知'} 段`,
            retryable: false,
            code: 'UNSUPPORTED_SEGMENT',
          },
        };
    }
  }

  if (text === '' && media.length === 0) {
    return {
      error: { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' },
    };
  }
  return { text, media };
}
