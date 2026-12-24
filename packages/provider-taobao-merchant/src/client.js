// 淘宝开放平台（TOP）客户端：MD5 / HMAC 签名、店铺信息与已卖出订单查询。
// 官方入口：https://open.taobao.com/ ；网关 https://eco.taobao.com/router/rest
// 仅实现经营数据 API；官方未开放买家私信/客服消息收发接口（见 docs/research/taobao-tmall-official-api.md）。
import { createHash, createHmac } from 'node:crypto';

export const DEFAULT_GATEWAY = 'https://eco.taobao.com/router/rest';
export const DEFAULT_SHOP_FIELDS = 'sid,cid,nick,title,desc,bulletin,pic_path,created,modified,shop_score';
export const DEFAULT_TRADE_FIELDS = 'tid,status,created,modified,payment,total_fee,buyer_nick,buyer_open_uid,orders,out_sid,logistics_company';
const AUTH_ERROR_CODES = new Set(['7', '11', '15', '19', '25', '26', '27', '29']);
const AUTH_SUB_CODE = /session|app.?key|invalid.?sign|signature/i;

export class TaobaoApiError extends Error {
  constructor(message, {
    code,
    subCode,
    subMsg,
    status,
    retryable = false,
    authFailed = false,
  } = {}) {
    super(message);
    this.name = 'TaobaoApiError';
    this.code = code ?? status ?? 'TAOBAO_API_ERROR';
    this.status = status;
    this.subCode = subCode;
    this.subMsg = subMsg;
    this.retryable = retryable;
    this.authFailed = authFailed;
  }
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// TOP 接口的 timestamp / start_modified 等时间参数固定使用 GMT+8 的
// "yyyy-MM-dd HH:mm:ss"，不能直接用本机时区格式化。
export function formatTopTime(value = Date.now()) {
  const numeric = typeof value === 'number' ? value : Date.parse(String(value));
  const date = new Date(Number.isFinite(numeric) ? numeric : Date.now());
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())} `
    + `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}:${pad2(shifted.getUTCSeconds())}`;
}

// 平台返回的 created / modified 也是 GMT+8 字符串；解析成 UTC ISO，失败返回 undefined。
export function parseTopTime(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    return parseTopTime(numeric > 1e12 ? numeric : numeric * 1000);
  }
  const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(trimmed);
  const date = new Date(local ? `${local[1]}T${local[2]}+08:00` : trimmed);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function normalizedValue(value) {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text === '' ? null : text;
}

// TOP 签名：参数名 ASCII 升序，拼接 key+value。
// md5: 前后各拼一次 appSecret 后 MD5；hmac / hmac-md5: HMAC-MD5；hmac-sha256: HMAC-SHA256。
// 结果统一大写十六进制。
export function signTopParams(params, secret, signMethod = 'md5') {
  const base = Object.keys(params)
    .filter((key) => normalizedValue(params[key]) !== null)
    .sort()
    .map((key) => `${key}${normalizedValue(params[key])}`)
    .join('');
  const method = String(signMethod || 'md5').toLowerCase();
  if (method === 'md5') {
    return createHash('md5').update(`${secret}${base}${secret}`, 'utf8').digest('hex').toUpperCase();
  }
  if (method === 'hmac' || method === 'hmac-md5') {
    return createHmac('md5', String(secret)).update(base, 'utf8').digest('hex').toUpperCase();
  }
  if (method === 'hmac-sha256') {
    return createHmac('sha256', String(secret)).update(base, 'utf8').digest('hex').toUpperCase();
  }
  throw new Error(`不支持的签名方式：${signMethod}`);
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return [value];
  return [];
}

function tradesFromBody(body) {
  return toArray(body?.trades?.trade ?? body?.trades ?? []);
}

function isTruthy(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function authFailure(errorResponse) {
  const code = String(errorResponse?.code ?? '').trim();
  const subCode = String(errorResponse?.sub_code ?? errorResponse?.subCode ?? '').trim();
  return AUTH_ERROR_CODES.has(code) || AUTH_SUB_CODE.test(subCode);
}

export function createTaobaoMerchantClient({
  account,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  function requireCredentials() {
    const appKey = String(account?.appKey ?? '').trim();
    const appSecret = String(account?.appSecret ?? '').trim();
    const sessionKey = String(account?.sessionKey ?? '').trim();
    if (appKey === '' || appSecret === '' || sessionKey === '') {
      throw new TaobaoApiError('淘宝商家账号缺少 appKey / appSecret / sessionKey', {
        code: 'MISSING_CREDENTIALS',
        authFailed: true,
      });
    }
    return { appKey, appSecret, sessionKey };
  }

  function gateway() {
    return String(account?.gateway || DEFAULT_GATEWAY).trim();
  }

  async function request(method, params = {}, { signal } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new TaobaoApiError('当前运行时没有 fetch 实现', { retryable: false });
    }
    const { appKey, appSecret, sessionKey } = requireCredentials();
    const signMethod = String(account?.signMethod || 'md5').trim().toLowerCase();
    const payload = {
      method,
      app_key: appKey,
      session: sessionKey,
      timestamp: formatTopTime(now()),
      format: 'json',
      v: '2.0',
      sign_method: signMethod === 'hmac' ? 'hmac' : signMethod,
      ...params,
    };
    for (const key of Object.keys(payload)) {
      if (normalizedValue(payload[key]) === null) delete payload[key];
    }
    payload.sign = signTopParams(payload, appSecret, signMethod);

    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(payload)) body.set(key, String(value));

    let response;
    try {
      response = await fetchImpl(gateway(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body.toString(),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        const aborted = new TaobaoApiError('请求已取消或超时', { code: 'ABORTED', retryable: false });
        aborted.outcomeKnown = false;
        throw aborted;
      }
      const network = new TaobaoApiError(error?.message ?? '网络请求失败', { retryable: true });
      network.outcomeKnown = false;
      throw network;
    }

    let json;
    try {
      json = await response.json();
    } catch {
      throw new TaobaoApiError(`淘宝开放平台返回非 JSON（HTTP ${response.status}）`, {
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }

    const errorResponse = json?.error_response ?? json?.errorResponse;
    if (errorResponse) {
      const code = errorResponse.code;
      const subCode = errorResponse.sub_code ?? errorResponse.subCode;
      const subMsg = errorResponse.sub_msg ?? errorResponse.subMsg;
      const message = subMsg || errorResponse.msg || `淘宝开放平台错误（${code ?? 'unknown'}）`;
      throw new TaobaoApiError(message, {
        code: code ?? response.status,
        subCode,
        subMsg,
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
        authFailed: authFailure(errorResponse),
      });
    }
    if (!response.ok) {
      throw new TaobaoApiError(`淘宝开放平台 HTTP ${response.status}`, {
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }
    const responseKey = `${String(method).replace(/\./g, '_')}_response`;
    return json?.[responseKey] ?? json;
  }

  async function shopGet({ signal } = {}) {
    const fields = String(account?.shopFields || DEFAULT_SHOP_FIELDS);
    const sellerNick = String(account?.sellerNick ?? '').trim();
    const body = await request('taobao.shop.get', {
      fields,
      ...(sellerNick ? { nick: sellerNick } : {}),
    }, { signal });
    return body?.shop ?? body;
  }

  async function listTradesByMethod(method, timeParams, {
    pageSize = 50,
    maxPages = 20,
    signal,
  } = {}) {
    const fields = String(account?.tradeFields || DEFAULT_TRADE_FIELDS);
    const trades = [];
    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      const body = await request(method, {
        fields,
        ...timeParams,
        page_no: pageNo,
        page_size: pageSize,
      }, { signal });
      const pageItems = tradesFromBody(body);
      trades.push(...pageItems);
      const total = Number(body?.total_results ?? body?.totalResults);
      const hasNext = body?.has_next !== undefined || body?.hasNext !== undefined
        ? isTruthy(body?.has_next ?? body?.hasNext)
        : (Number.isFinite(total) && trades.length < total);
      if (!hasNext || pageItems.length === 0) break;
    }
    return trades;
  }

  async function listIncrementTrades({
    startMs,
    endMs,
    pageSize = 50,
    maxPages = 20,
    signal,
  } = {}) {
    return listTradesByMethod('taobao.trades.sold.increment.get', {
      start_modified: formatTopTime(startMs),
      end_modified: formatTopTime(endMs),
    }, { pageSize, maxPages, signal });
  }

  async function listSoldTrades({
    startMs,
    endMs,
    pageSize = 50,
    maxPages = 20,
    signal,
  } = {}) {
    return listTradesByMethod('taobao.trades.sold.get', {
      start_created: formatTopTime(startMs),
      end_created: formatTopTime(endMs),
    }, { pageSize, maxPages, signal });
  }

  return {
    request,
    shopGet,
    listIncrementTrades,
    listSoldTrades,
  };
}
