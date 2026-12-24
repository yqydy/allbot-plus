// 抖音引用发送的任务登记：只对「抖音 + 纯文本 + 能定位被引用消息」的发送写任务。
// 真正的原生引用由 scripts/douyin-edge-rpa.mjs 在网页版里点击「回复」完成；
// 其它情况返回 null：仍交给 AllBot 发送；provider-douyin 对引用请求强制走 RPA 原生引用，
// RPA 不可用/匹配失败时明确失败，不再静默发送字面模板文本。

import { messageUuidForCid, peerNameOf, scalarText } from './map.mjs';
import { findDouyinQuoteJobByEcho, writeDouyinQuoteJob } from './douyin-quote-jobs.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function attrValue(body) {
  const attrs = body?.content_attributes ?? body?.contentAttributes;
  if (isPlainObject(attrs)) return attrs;
  if (typeof attrs === 'string' && attrs.trim() !== '') {
    try {
      const parsed = JSON.parse(attrs);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function targetTextOf(message) {
  const direct = scalarText(message?.text, { max: 2000 });
  if (direct) return direct;
  const segments = Array.isArray(message?.segments) ? message.segments : [];
  const pieces = [];
  for (const segment of segments) {
    if (typeof segment?.text === 'string' && segment.text.trim() !== '') {
      pieces.push(segment.text);
    } else if (typeof segment?.fallbackText === 'string' && segment.fallbackText.trim() !== '') {
      pieces.push(segment.fallbackText);
    }
  }
  const text = pieces.join('').trim();
  return text === '' ? null : text;
}

function douyinChannelOf(summary) {
  return scalarText(summary?.providerId, { max: 80 })
    ?? scalarText(summary?.channelId, { max: 80 })
    ?? scalarText(summary?.channel, { max: 80 });
}

/**
 * @param {{allbot: object, uuid: string, summary: object, store: object, body: object, log?: object}} params
 * @returns {Promise<object|null>} 写入的引用任务；不适用时返回 null
 */
export async function prepareDouyinQuoteJob({ allbot, uuid, summary, store, body, log } = {}) {
  if (douyinChannelOf(summary) !== 'douyin') return null;
  const attrs = attrValue(body);
  const inReplyTo = Number(attrs.in_reply_to ?? body?.in_reply_to);
  if (!Number.isInteger(inReplyTo) || inReplyTo <= 0) return null;
  const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
  if (attachments.length > 0) return null; // 带附件的引用先沿用原逻辑
  const text = typeof body?.content === 'string' ? body.content.trim() : '';
  if (text === '') return null;
  // 同一 echo_id 的网络重试复用已有任务，避免重复登记/重复触发 RPA。
  const echoId = scalarText(body?.echo_id ?? body?.echoId, { max: 200 });
  if (echoId) {
    const existing = findDouyinQuoteJobByEcho({
      echoId,
      conversationUuid: String(uuid),
      bodyText: text,
    });
    if (existing) {
      log?.info?.(`chatwoot: 复用抖音原生引用任务（echo_id 重试，id=${existing.id}）`);
      return existing;
    }
  }
  const targetUuid = messageUuidForCid(store, inReplyTo);
  if (!targetUuid) return null;
  const peerName = peerNameOf(summary);
  if (!peerName || /^(unknown|未知)$/i.test(peerName)) return null;
  if (typeof allbot?.conversation !== 'function') return null;

  let detail;
  try {
    detail = await allbot.conversation(uuid, { limit: 200 });
  } catch (error) {
    log?.warn?.(`chatwoot: 读取引用目标失败（${uuid}）：${error?.code ?? error?.message}`);
    return null;
  }
  const messages = Array.isArray(detail?.messages) ? detail.messages : [];
  const target = messages.find(item =>
    item && (item.messageId === targetUuid || item.id === targetUuid));
  if (!target) return null;
  const targetText = targetTextOf(target);
  if (!targetText) return null;

  const job = writeDouyinQuoteJob({
    channel: 'douyin',
    conversationUuid: String(uuid),
    peerName,
    bodyText: text,
    ...(echoId ? { echoId } : {}),
    target: {
      messageId: target.messageId ?? target.id ?? targetUuid,
      nativeId: target.nativeId ?? null,
      text: targetText,
      isSelf: target.direction === 'outbound' ? true : target.direction === 'inbound' ? false : null,
      senderName: target.senderName ?? null,
    },
  });
  log?.info?.(`chatwoot: 已登记抖音原生引用任务（目标长度=${targetText.length}，正文长度=${text.length}）`);
  return job;
}
