// iPad 网关 WS 帧 → AMS 草稿。
// 字段与判定口径逐条对齐官方客户端与用户自有实现（ipad-channel.cjs 的
// shouldAcceptRawMessage / splitGroupSender / parseAppmsgXml / normalizeIncoming）：
//   - 只接受 msg_type 1（文本）、3（图片）、49（appmsg/引用）；
//   - 49 型正文含 <type>6</type> 的是文件类，直接丢弃；
//   - 群聊正文格式 "发送者wxid:\n实际内容"，按第一个 ":\n" 拆分；
//   - create_time 是秒；msg_id + new_msg_id 一起作为去重键。
import { saveInboundImage } from './inbound-media.js';

export function str(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value.str !== undefined) {
    return String(value.str === null ? '' : value.str);
  }
  return String(value);
}

function stripCdata(value) {
  return String(value ?? '').replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
}

function stripCdataEscaped(value) {
  return String(value ?? '').replace(/^&lt;!\[CDATA\[([\s\S]*)\]\]&gt;$/, '$1');
}

function unescapeXml(value) {
  return String(value ?? '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

// 被引用内容可能是纯文本、CDATA、转义的 XML，或内嵌 <title>；统一抽出可展示文本。
function cleanQuoteText(value) {
  let text = unescapeXml(stripCdata(value));
  const title = text.match(/<title>([\s\S]*?)<\/title>/);
  if (title) text = title[1];
  else if (/<[^>]+>/.test(text)) text = text.replace(/<[^>]+>/g, '');
  return text.trim();
}

const ACCEPTED_MSG_TYPES = new Set([1, 3, 49]);

// 网关不同版本把图片 base64 放在 img_buf.buffer / imgBuf.buffer / 直接字符串里；
// 个别版本会把 Node Buffer 序列化成 {type:'Buffer',data:[...]} 或数组。
function base64Value(value) {
  if (typeof value === 'string') return value.trim() === '' ? '' : value;
  if (Array.isArray(value)) return value.length > 0 ? Buffer.from(value).toString('base64') : '';
  if (Buffer.isBuffer(value)) return value.length > 0 ? value.toString('base64') : '';
  if (value && typeof value === 'object') {
    if (value.type === 'Buffer' && Array.isArray(value.data)) {
      return value.data.length > 0 ? Buffer.from(value.data).toString('base64') : '';
    }
    if (typeof value.str === 'string' && value.str.trim() !== '') return value.str;
    if (typeof value.buffer === 'string' || Array.isArray(value.buffer) || Buffer.isBuffer(value.buffer)) {
      return base64Value(value.buffer);
    }
  }
  return '';
}

export function imageBase64Of(frame) {
  const candidates = [
    frame?.img_buf?.buffer,
    frame?.imgBuf?.buffer,
    frame?.img_buf,
    frame?.imgBuf,
  ];
  for (const value of candidates) {
    const text = base64Value(value);
    if (text !== '') return text;
  }
  return '';
}

// 图片 XML 里的 CDN 参数：优先原图 URL，其次缩略图；用于 SendCdnDownload 直接取图。
export function imageCdnOf(frame) {
  const content = str(frame?.content);
  const attrs = Object.fromEntries([...content.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const url = attrs.cdnbigimgurl || attrs.cdnmidimgurl || attrs.cdnthumburl || '';
  const aesKey = attrs.aeskey || '';
  return url && aesKey ? { aesKey, url } : null;
}

export function shouldAcceptFrame(frame) {
  const msgType = Number(frame?.msg_type);
  const content = str(frame?.content);
  if (msgType === 49 && content.includes('<type>6</type>')) return false;
  return ACCEPTED_MSG_TYPES.has(msgType);
}

export function frameKeyOf(frame) {
  const msgId = String(frame?.msg_id ?? '').trim();
  if (msgId === '') return null;
  const newMsgId = String(frame?.new_msg_id ?? '').trim();
  return newMsgId === '' ? msgId : `${msgId}:${newMsgId}`;
}

function splitGroupSender(text) {
  const raw = typeof text === 'string' ? text : str(text);
  const index = raw.indexOf(':\n');
  if (index < 0) return null;
  return {
    sender: raw.slice(0, index),
    content: raw.slice(index + 2),
  };
}

// 解析 49 型 <appmsg> XML：type 决定消息种类；title 是本次文本；
// refermsg 里的 displayname / title 是被引用者与原文（兼容转义形态）。
function parseAppmsgXml(xmlString) {
  const result = { type: null, text: '', quoteUser: '', quoteText: '' };
  if (typeof xmlString !== 'string' || !xmlString.includes('<appmsg')) return result;

  const typeMatch = xmlString.match(/<type>(\d+)<\/type>/);
  if (typeMatch) result.type = Number(typeMatch[1]);

  const titleMatch = xmlString.match(/<title>([\s\S]*?)<\/title>/);
  if (titleMatch && titleMatch[1]) result.text = stripCdata(titleMatch[1]);

  const referMatch = xmlString.match(/<refermsg>([\s\S]*?)<\/refermsg>/);
  if (referMatch) {
    const refer = referMatch[1];
    const nameMatch = refer.match(/<displayname>([\s\S]*?)<\/displayname>/);
    if (nameMatch && nameMatch[1]) result.quoteUser = stripCdata(nameMatch[1]);

    // 微信 refermsg 的被引用原文通常在 <content>；部分版本用 <title>。
    const contentEscaped = refer.match(/&lt;content&gt;([\s\S]*?)&lt;\/content&gt;/);
    const contentNormal = refer.match(/<content>([\s\S]*?)<\/content>/);
    const titleEscaped = refer.match(/&lt;title&gt;([\s\S]*?)&lt;\/title&gt;/);
    const titleNormal = refer.match(/<title>([\s\S]*?)<\/title>/);
    const rawQuote = contentEscaped?.[1] ?? contentNormal?.[1] ?? titleEscaped?.[1] ?? titleNormal?.[1];
    if (rawQuote !== undefined) {
      const decoded = contentEscaped ? stripCdataEscaped(rawQuote) : rawQuote;
      result.quoteText = cleanQuoteText(decoded);
    }
  }
  return result;
}

function appmsgSegments(content) {
  const parsed = parseAppmsgXml(content);
  const segments = [];

  if (parsed.type === 57) {
    segments.push({ type: 'text', text: parsed.text || '[引用消息]' });
    if (parsed.quoteUser !== '' || parsed.quoteText !== '') {
      segments.push({
        type: 'custom',
        platform: 'wechat-ipad',
        schema: 'wechat-ipad.quote.v1',
        description: '微信引用消息：被引用者与被引用原文',
        payload: { quoteUser: parsed.quoteUser, quoteText: parsed.quoteText },
        fallbackText: `[引用 ${parsed.quoteUser || '未知'}] ${parsed.quoteText || ''}`.trim(),
      });
    }
    return segments;
  }

  if (parsed.text !== '') {
    segments.push({ type: 'text', text: parsed.text });
    return segments;
  }

  segments.push({ type: 'unsupported', nativeType: 'appmsg', summary: '[卡片消息]' });
  return segments;
}

// 微信群文本里的 @ 是可见文本；没有原生 at-list 时按「@昵称 + 空白」解析为 mention 段。
// 只认行首或空白后的 @，避免把邮箱等普通文本误判为提及。
function groupTextSegments(text) {
  const value = String(text ?? '');
  if (value === '') return [{ type: 'text', text: '' }];
  const segments = [];
  let last = 0;
  const pattern = /@([^\s@ ]+)([\s ]?)/g;
  let match;
  while ((match = pattern.exec(value)) !== null) {
    const before = match.index === 0 ? '' : value[match.index - 1];
    if (before !== '' && !/[\s ]/.test(before)) continue;
    if (match.index > last) {
      segments.push({ type: 'text', text: value.slice(last, match.index) });
    }
    if (match[1] === '所有人') segments.push({ type: 'mention_all' });
    else segments.push({ type: 'mention', name: match[1] });
    // 分隔符留给下一段文本，避免拆成两个相邻 text 段。
    last = match.index + match[0].length - match[2].length;
  }
  if (last < value.length) segments.push({ type: 'text', text: value.slice(last) });
  return segments.length > 0 ? segments : [{ type: 'text', text: value }];
}

// frame → AMS 草稿；不可接受或缺少 messageId 时返回 null。
export function toDraft(frame, { selfWxid = '', includeSelf = false, mediaDir } = {}) {
  if (!frame || typeof frame !== 'object') return null;
  if (!shouldAcceptFrame(frame)) return null;

  const messageId = frameKeyOf(frame);
  if (messageId === null) return null;

  const msgType = Number(frame.msg_type);
  const from = str(frame.from_user_name);
  const to = str(frame.to_user_name);
  const isSelf = selfWxid !== '' && from === selfWxid;
  if (isSelf && !includeSelf) return null;

  const sessionId = isSelf ? to : from;
  if (sessionId === '') return null;

  const messageType = sessionId.includes('@chatroom') ? 'group' : 'dm';
  let textContent = str(frame.content);
  let senderId = from;

  if (messageType === 'group' && !isSelf) {
    const split = splitGroupSender(textContent);
    if (split) {
      senderId = split.sender;
      textContent = split.content;
    }
  }

  let segments;
  if (msgType === 3) {
    // 图片落盘为 uploadId，消息段只引用媒体；base64 不入库。没有 img_buf 时如实降级。
    const media = saveInboundImage({
      base64: imageBase64Of(frame),
      messageId,
      ...(mediaDir ? { mediaDir } : {}),
    });
    segments = media
      ? [{ type: 'image', media }]
      : [{ type: 'unsupported', nativeType: 'image', summary: '[图片]' }];
  } else if (msgType === 49) {
    segments = appmsgSegments(textContent);
  } else {
    segments = messageType === 'group'
      ? groupTextSegments(textContent)
      : [{ type: 'text', text: textContent }];
  }

  // 网关的单聊帧会带 push_content（如「昵称 : 正文」），用它补发送者显示名；
  // 群聊的 push_content 语义未核实，不拿来猜成员名。
  const pushContent = str(frame.push_content);
  let senderName = '';
  if (!isSelf && pushContent !== '') {
    // 单聊常见「昵称 : 正文」；群聊常见「昵称:\n正文」。只取像昵称的前缀，不把 wxid 当名字。
    const separators = messageType === 'dm' ? [' : '] : [':\n', ' : '];
    for (const separator of separators) {
      const index = pushContent.indexOf(separator);
      if (index <= 0) continue;
      const candidate = pushContent.slice(0, index).trim();
      if (candidate !== '' && candidate !== senderId && !candidate.startsWith('wxid_')) {
        senderName = candidate;
      }
      break;
    }
  }

  const createTime = Number(frame.create_time);
  const timestamp = Number.isFinite(createTime) && createTime > 0
    ? new Date(createTime * 1000).toISOString()
    : undefined;

  return {
    messageId,
    messageType,
    sessionId,
    sender: { id: senderId, ...(senderName !== '' ? { name: senderName } : {}) },
    segments,
    segmentsFormat: 'ams',
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    ...(timestamp ? { timestamp } : {}),
    raw: frame,
  };
}
