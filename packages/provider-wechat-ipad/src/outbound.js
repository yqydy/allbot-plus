// AMS 出站 → iPad 网关发送。
// 网关只接受文本（SendTextMessage）与图片 base64（SendImageMessage），一次 MsgItem 一条。
import { mediaBytes } from '../../shared/outbound-media.js';
import { isQuoteSchema, quoteBlockText } from '../../shared/quote.js';

export function planOutbound(outgoing) {
  const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
  if (segments.length === 0) {
    const text = typeof outgoing?.text === 'string' ? outgoing.text : '';
    if (text === '') {
      return { error: { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' } };
    }
    return { text, images: [] };
  }

  let text = '';
  const images = [];
  const mentions = [];
  for (const segment of segments) {
    switch (segment?.type) {
      case 'text':
        text += segment.text ?? '';
        break;
      case 'mention': {
        const name = String(segment.name ?? segment.nativeId ?? '');
        if (name !== '') text += `@${name} `;
        if (segment.nativeId !== undefined && segment.nativeId !== null) {
          mentions.push(String(segment.nativeId));
        }
        break;
      }
      case 'mention_all':
        text += '@所有人 ';
        break;
      case 'image':
        images.push({ media: segment.media });
        break;
      case 'custom':
        if (!isQuoteSchema(segment.schema)) {
          return {
            error: {
              ok: false,
              error: `iPad 网关不支持发送 ${segment?.schema ?? '自定义'} 段`,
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
            error: `iPad 网关只支持发送文字和图片，不支持 ${segment?.type ?? '未知'} 段`,
            retryable: false,
            code: 'UNSUPPORTED_SEGMENT',
          },
        };
    }
  }

  if (text === '' && images.length === 0) {
    return { error: { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' } };
  }
  return { text, images, mentions };
}

function targetOf(peer) {
  const id = typeof peer === 'string' ? peer : peer?.id;
  if (typeof id !== 'string' || id.trim() === '') {
    return { error: { ok: false, error: 'iPad 网关需要会话 ID 作为发送目标', retryable: false, code: 'INVALID_TARGET' } };
  }
  if (peer && typeof peer === 'object' && peer.messageType && !['dm', 'group'].includes(peer.messageType)) {
    return { error: { ok: false, error: 'iPad 网关只支持单聊/群聊会话', retryable: false, code: 'UNSUPPORTED_CHAT_TYPE' } };
  }
  return { id: id.trim() };
}

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// replyTo.fallbackText 由服务端按渠道生成：标准模式是 "> 昵称: 原文"，
// 旧版自定义段是 "「引用 昵称」原文"。两种都抽出昵称与原文。
function quotePartsOf(replyTo) {
  const fallback = String(replyTo?.fallbackText ?? '').trim();
  const standard = /^>\s*([^:：\n]{1,80})[:：]\s*([\s\S]*)$/.exec(fallback);
  if (standard) return { name: standard[1].trim(), text: standard[2].trim() };
  const legacy = /^[「\[]引用\s*([^」\]]*)[」\]]\s*([\s\S]*)$/.exec(fallback);
  if (legacy) return { name: legacy[1].trim(), text: legacy[2].trim() };
  return { name: '', text: fallback };
}

// 入站 nativeId 是 "msg_id:new_msg_id" 复合键；refermsg.svrid 只认数字，
// 优先取 new_msg_id（19 位），旧数据没有冒号时取整个数字串。
function svridOf(replyTo) {
  const raw = String(replyTo?.nativeMessageId ?? '');
  const parts = raw.split(':').filter((part) => part !== '');
  const candidate = parts.length > 1 ? parts[parts.length - 1] : raw;
  return candidate.replace(/\D/g, '') || '0';
}

function quotedSenderOf(replyTo, peer, selfWxid) {
  if (replyTo?.senderIsSelf === true) return String(selfWxid ?? '');
  const sender = String(replyTo?.senderId ?? '');
  if (sender !== '') return sender;
  return peer?.messageType === 'group' ? '' : String(peer?.id ?? '');
}

function buildQuoteXml({ peer, selfWxid, text, replyTo, nowMs }) {
  const isGroup = peer?.messageType === 'group';
  const quote = quotePartsOf(replyTo);
  const svrid = svridOf(replyTo);
  const quotedSender = quotedSenderOf(replyTo, peer, selfWxid);
  // 群聊：fromusr 是群 ID；单聊：fromusr 是被引用消息的发送者。chatusr 始终是被引用者。
  const fromUser = isGroup ? String(peer?.id ?? '') : quotedSender;
  const chatUser = quotedSender;
  const displayName = replyTo?.senderName || quote.name || (isGroup ? '' : '对方');
  const quotedText = String(replyTo?.quotedText ?? quote.text ?? '');
  const quotedAt = Date.parse(String(replyTo?.quotedAt ?? ''));
  const createTime = Math.floor((Number.isFinite(quotedAt) ? quotedAt : (Number(nowMs) || Date.now())) / 1000);
  // SendAppMessage 的 ContentXML 只接受内层 <appmsg>；网关会自己包 <msg>。
  return '<appmsg appid="" sdkver="0"><title>' + escapeXml(text) + '</title><action>view</action><type>57</type>'
    + '<refermsg><type>1</type><svrid>' + escapeXml(svrid) + '</svrid>'
    + '<fromusr>' + escapeXml(fromUser) + '</fromusr>'
    + '<chatusr>' + escapeXml(chatUser) + '</chatusr>'
    + '<displayname>' + escapeXml(displayName) + '</displayname>'
    + '<content>' + escapeXml(quotedText) + '</content>'
    + '<createtime>' + createTime + '</createtime></refermsg>'
    + '<appattach /></appmsg>';
}

export async function sendOutgoing({
  client,
  peer,
  outgoing,
  selfWxid = '',
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const target = targetOf(peer);
  if (target.error) return target.error;

  const plan = planOutbound(outgoing);
  if (plan.error) return plan.error;

  // 原生引用走 appmsg（type 57 + refermsg）；没有正文时无从构造引用气泡，明确拒绝。
  const quote = outgoing?.replyTo ?? null;
  if (quote && plan.text === '') {
    return {
      ok: false,
      error: 'iPad 原生引用需要同时发送文本内容',
      retryable: false,
      code: 'UNSUPPORTED_REPLY',
    };
  }

  let platformMessageId;
  let confirmed;
  let sentAny = false;
  // 部分发送失败：已经有一条发出去了，整单结果未知，不能自动重试。
  const partial = (result) => (sentAny
    ? { ...result, retryable: false, outcomeKnown: false }
    : result);

  if (plan.text !== '') {
    const result = quote
      ? await client.sendAppMessage({
        to: target.id,
        xml: buildQuoteXml({ peer, selfWxid, text: plan.text, replyTo: quote }),
        contentType: 57,
        signal,
      })
      : await client.sendText({
        to: target.id,
        text: plan.text,
        atUserList: plan.mentions ?? [],
        signal,
      });
    if (!result.ok) return partial(result);
    sentAny = true;
    if (result.platformMessageId !== undefined) platformMessageId = result.platformMessageId;
    if (result.confirmed !== undefined) confirmed = result.confirmed;
  }

  for (const image of plan.images) {
    const bytes = await mediaBytes(image.media, { fetchImpl, signal });
    if (!bytes.ok) return partial(bytes);
    const base64 = bytes.bytes.toString('base64');
    const result = await client.sendImage({ to: target.id, base64, signal });
    if (!result.ok) return partial(result);
    sentAny = true;
    if (result.platformMessageId !== undefined) platformMessageId = result.platformMessageId;
    if (result.confirmed !== undefined) confirmed = result.confirmed;
  }

  return {
    ok: true,
    ...(platformMessageId !== undefined ? { platformMessageId } : {}),
    ...(confirmed !== undefined ? { confirmed } : {}),
  };
}
