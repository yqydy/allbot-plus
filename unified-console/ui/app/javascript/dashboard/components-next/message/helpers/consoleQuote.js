// 统一控制台引用消息（content_attributes.console_quote）的纯函数归一化。
// 供消息气泡渲染引用块与 node:test 行为断言共用，不依赖 Vue/DOM。

export const CONSOLE_QUOTE_USER_MAX_LENGTH = 80;
export const CONSOLE_QUOTE_TEXT_MAX_LENGTH = 600;

const isPlainObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const truncate = (value, maxLength) =>
  value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;

const toLabel = (value, maxLength) => {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return truncate(String(value), maxLength);
  }
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed ? truncate(trimmed, maxLength) : '';
};

const pickLabel = (sources, keys, maxLength) => {
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const key of keys) {
      const label = toLabel(source[key], maxLength);
      if (label) return label;
    }
  }
  return '';
};

// `console_quote` 是 `{ user, text, fallback }`；兼容旧 custom quote 段的
// `payload.quoteUser/quoteText`，以及缺失对象/空白值（返回 null，不渲染空块）。
export const normalizeConsoleQuote = quote => {
  if (!isPlainObject(quote)) return null;
  const payload = isPlainObject(quote.payload) ? quote.payload : {};
  const sources = [quote, payload];
  const user = pickLabel(sources, ['user', 'quoteUser', 'senderName'], CONSOLE_QUOTE_USER_MAX_LENGTH);
  const text = pickLabel(sources, ['text', 'quoteText', 'content'], CONSOLE_QUOTE_TEXT_MAX_LENGTH);
  const fallback = pickLabel(
    sources,
    ['fallback', 'fallbackText'],
    CONSOLE_QUOTE_TEXT_MAX_LENGTH
  );
  const resolvedText = text || fallback;
  if (!resolvedText && !user) return null;
  return {
    user: user || '引用消息',
    text: resolvedText,
    isFallback: !text && Boolean(fallback),
  };
};

// contentAttributes 在 MessageList 深转后是 camelCase，直接读 store 时可能是
// snake_case；两种写法都接受，优先 camelCase。
export const consoleQuoteOf = contentAttributes =>
  normalizeConsoleQuote(
    contentAttributes?.consoleQuote ?? contentAttributes?.console_quote
  );
