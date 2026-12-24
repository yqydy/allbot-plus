// wechat-selkies 只读导出 API 客户端：容器内导出服务（默认 3003）暴露的本地 HTTP 接口。
// 接口来自 docs/plans/2026-12-10-wechat-selkies-channel.md §6：
//   GET /api/export/status
//   GET /api/export/chats
//   GET /api/export/messages?chat=<chat_id>&limit=<n>&before=<timestamp>
// 认证为 HTTP Basic（CUSTOM_USER / PASSWORD）或 WECHAT_EXPORT_TOKEN Bearer。
//
// 大整数：导出消息的 server_id / local_id 是可能 19 位的 64 位整数，直接 JSON.parse 会丢精度
// （1740000000000000001 变成 1740000000000000000），导致去重键错位、消息 ID 变形。
// 因此先把响应文本逐字符扫描，尊重字符串与转义，把「字符串之外」的数字字面量包成字符串，
// 再交给 JSON.parse；正文里出现的 "server_id": 123 之类文本不会被误改。

const STATUS_CODES = new Map([
  [401, 'AUTH_FAILED'],
  [403, 'FORBIDDEN'],
  [409, 'CONFLICT'],
  [503, 'SERVICE_UNAVAILABLE'],
]);

export class ExportClientError extends Error {
  constructor(message, { code = 'EXPORT_ERROR', status = null, body = null } = {}) {
    super(message);
    this.name = 'ExportClientError';
    this.code = code;
    this.status = status;
    if (body !== null) this.body = body;
  }
}

// 逐字符扫描 JSON 文本：字符串内部原样保留（含转义），字符串外部把数字字面量加引号。
// 不依赖全局正则，避免误伤正文里的数字或 "server_id" 文本。
function quoteJsonNumbers(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let index = 0;

  while (index < text.length) {
    const ch = text[index];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      index += 1;
      continue;
    }

    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let end = index;
      if (text[end] === '-') end += 1;
      while (end < text.length && text[end] >= '0' && text[end] <= '9') end += 1;
      if (text[end] === '.') {
        end += 1;
        while (end < text.length && text[end] >= '0' && text[end] <= '9') end += 1;
      }
      if (text[end] === 'e' || text[end] === 'E') {
        end += 1;
        if (text[end] === '+' || text[end] === '-') end += 1;
        while (end < text.length && text[end] >= '0' && text[end] <= '9') end += 1;
      }
      out += `"${text.slice(index, end)}"`;
      index = end;
      continue;
    }

    out += ch;
    index += 1;
  }

  return out;
}

// 返回解析后的值；所有数字字面量以字符串保留，需要数值的字段由调用方显式 Number()。
export function parseExportJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  return JSON.parse(quoteJsonNumbers(text));
}

function authHeaderOf({ username, password, token }) {
  const bearer = typeof token === 'string' ? token.trim() : '';
  if (bearer !== '') return `Bearer ${bearer}`;
  return `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`, 'utf8').toString('base64')}`;
}

function isAbortError(error) {
  return error?.name === 'AbortError' || error?.cause?.name === 'AbortError';
}

export function createExportClient({
  baseUrl,
  username,
  password,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = 10000,
} = {}) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  const authorization = authHeaderOf({ username, password, token });

  async function request(path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();

    let response;
    let text;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        headers: { authorization },
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (isAbortError(error)) {
        throw new ExportClientError(`导出 API 请求超时（${timeoutMs}ms）`, { code: 'TIMEOUT' });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const code = STATUS_CODES.get(response.status) ?? 'HTTP_ERROR';
      throw new ExportClientError(`导出 API 请求失败：HTTP ${response.status}`, {
        code,
        status: response.status,
        body: text,
      });
    }

    try {
      return parseExportJson(text);
    } catch {
      throw new ExportClientError('导出 API 返回了非 JSON 响应', {
        code: 'INVALID_RESPONSE',
        status: response.status,
        body: text,
      });
    }
  }

  return {
    status() {
      return request('/api/export/status');
    },
    chats() {
      return request('/api/export/chats');
    },
    messages(chatId, { limit = 100, before } = {}) {
      const query = [
        `chat=${encodeURIComponent(String(chatId))}`,
        `limit=${encodeURIComponent(String(limit))}`,
      ];
      if (before !== undefined && before !== null && String(before) !== '') {
        query.push(`before=${encodeURIComponent(String(before))}`);
      }
      return request(`/api/export/messages?${query.join('&')}`);
    },
  };
}
