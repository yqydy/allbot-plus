// 结构化引用的共享契约：AMS custom 引用段的形状与平台文本化。
// 引用在 AMS / API / 页面里始终是结构化段；平台只接受文本时再由 provider 转成引用块。

export const QUOTE_SCHEMA_SUFFIX = '.quote.v1';

const QUOTE_SCHEMA = /\.quote\.v\d+$/;
const QUOTE_TEXT_LIMIT = 500;
const QUOTE_BLOCK_LIMIT = 120;
const QUOTE_DESCRIPTION = '引用消息：被引用消息的发送者与原文，用于在目标平台生成引用块';

export function quoteSchemaFor(providerId) {
  return `${String(providerId).replaceAll('_', '-')}${QUOTE_SCHEMA_SUFFIX}`;
}

export function isQuoteSchema(schema) {
  return typeof schema === 'string' && QUOTE_SCHEMA.test(schema);
}

function truncate(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

export function quoteBlockText(segment, { max = QUOTE_BLOCK_LIMIT } = {}) {
  const payload = segment?.payload ?? {};
  // 兼容两种已存在的引用段：共享契约 senderName/text，微信 iPad 的 quoteUser/quoteText。
  const rawName = payload.senderName ?? payload.quoteUser;
  const rawText = payload.text ?? payload.quoteText ?? segment?.fallbackText;
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  const text = typeof rawText === 'string' ? rawText : '';
  return `${name ? `「引用 ${name}」` : '「引用」'}${truncate(text, max)}`;
}

export function createQuoteSegment({ providerId, senderName = '', text = '' } = {}) {
  const id = String(providerId);
  const payload = {
    senderName: String(senderName ?? ''),
    text: truncate(text, QUOTE_TEXT_LIMIT),
  };
  return {
    type: 'custom',
    platform: id,
    schema: quoteSchemaFor(id),
    description: QUOTE_DESCRIPTION,
    payload,
    fallbackText: quoteBlockText({ payload }),
  };
}

export function quoteSegmentsText(segments) {
  if (!Array.isArray(segments)) return '';
  return segments
    .filter((segment) => segment?.type === 'custom' && isQuoteSchema(segment.schema))
    .map((segment) => quoteBlockText(segment))
    .join('');
}
