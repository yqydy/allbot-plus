// 时间线与 SSE 共用公开消息投影，兼容旧渠道和历史事件。
import { AMS_VERSION, DIRECTIONS, deriveText, normalizeInboundSegments } from '../../core/index.js';

function iso(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const date = new Date(typeof value === 'number' ? value : String(value));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function normalizeWireSegments(segments, legacyText) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return legacyText
      ? [{ type: 'text', text: legacyText }]
      : [{ type: 'unsupported', nativeType: 'unknown', summary: '[暂不支持的消息]' }];
  }
  return segments.map((segment) => {
    try {
      const [normalized] = normalizeInboundSegments([segment]);
      return normalized;
    } catch {
      return {
        type: 'unsupported',
        nativeType: typeof segment?.type === 'string' && segment.type ? segment.type : 'unknown',
        summary: segments.length === 1 && legacyText ? legacyText : '[暂不支持的消息段]',
      };
    }
  });
}

export function projectAmsMessage(data) {
  const sender = data.sender ?? {};
  const knownSender = typeof sender.senderId === 'string' && sender.senderId.trim() !== '';
  const direction = DIRECTIONS.includes(data.direction) ? data.direction : 'unknown';
  const segments = normalizeWireSegments(data.segments, typeof data.text === 'string' ? data.text : '');
  const occurredAt = iso(data.occurredAt);
  const deletedAt = iso(data.deletedAt);
  return {
    protocolVersion: AMS_VERSION,
    messageId: data.messageId,
    nativeId: data.nativeId,
    ...(data.commandId ? { commandId: data.commandId } : {}),
    direction,
    connectionId: data.connectionId,
    conversation: { ...data.conversation, threadId: data.conversation?.threadId || null },
    sender: {
      senderId: knownSender ? sender.senderId : `anon:${data.messageId}`,
      ...(sender.nativeId ? { nativeId: sender.nativeId } : {}),
      ...(typeof sender.name === 'string' && sender.name ? { name: sender.name } : {}),
      isSelf: sender.isSelf === true || direction === 'outbound',
      type: direction === 'system' ? 'system' : (knownSender ? (sender.type ?? 'user') : 'unknown'),
    },
    segments,
    text: deriveText(segments),
    replyTo: data.replyTo ?? null,
    ...(occurredAt ? { occurredAt } : {}),
    ...(deletedAt ? { deletedAt } : {}),
    receivedAt: iso(data.receivedAt) ?? new Date(0).toISOString(),
    ...(data.delivery ? { delivery: data.delivery } : {}),
    extensions: data.extensions ?? {},
    rawRef: null,
  };
}
