// 假淘宝开放平台：校验 TOP 签名并返回店铺 / 订单响应；不碰网络与真实凭据。
import { createHash, createHmac } from 'node:crypto';

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function expectedSign(params, secret, method) {
  const base = Object.keys(params)
    .filter((key) => key !== 'sign' && params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map((key) => `${key}${params[key]}`)
    .join('');
  const normalized = String(method || 'md5').toLowerCase();
  if (normalized === 'md5') {
    return createHash('md5').update(`${secret}${base}${secret}`, 'utf8').digest('hex').toUpperCase();
  }
  if (normalized === 'hmac' || normalized === 'hmac-md5') {
    return createHmac('md5', secret).update(base, 'utf8').digest('hex').toUpperCase();
  }
  if (normalized === 'hmac-sha256') {
    return createHmac('sha256', secret).update(base, 'utf8').digest('hex').toUpperCase();
  }
  return '';
}

export function createFakeTaobaoMerchantFetch({
  appKey = 'app-key-1',
  appSecret = 'app-secret-1',
  sessionKey = 'session-key-1',
  shop = {
    sid: 123456,
    cid: 1001,
    nick: '测试店铺',
    title: '测试店铺',
    desc: '测试用淘宝店铺',
  },
  trades = [],
  incrementPages = null,
  soldPages = null,
} = {}) {
  const calls = [];
  const state = {
    appKey,
    appSecret,
    sessionKey,
    shop,
    trades,
    incrementPages,
    soldPages,
    shopError: null,
    incrementError: null,
    soldError: null,
  };

  function respondError(error) {
    return json({ error_response: error }, 200);
  }

  function tradesResponse(method, pages, pageNo) {
    const list = Array.isArray(pages)
      ? (pages[pageNo - 1] ?? [])
      : (typeof pages === 'function' ? pages(pageNo) : null);
    const resolved = list ?? state.trades;
    const hasNext = Array.isArray(pages) ? Boolean(pages[pageNo]) : false;
    return {
      trades: { trade: resolved },
      total_results: resolved.length,
      has_next: hasNext,
    };
  }

  async function fetchImpl(url, init = {}) {
    const params = Object.fromEntries(new URLSearchParams(String(init.body ?? '')).entries());
    calls.push({
      url: new URL(String(url)),
      headers: init.headers ?? {},
      params,
    });

    const expected = expectedSign(params, state.appSecret, params.sign_method);
    if (!params.sign || params.sign !== expected) {
      return respondError({ code: '40', msg: 'Invalid sign', sub_code: 'isv.invalid-signature' });
    }
    if (params.app_key !== state.appKey) {
      return respondError({ code: '29', msg: 'Invalid app key', sub_code: 'isv.invalid-app-key' });
    }
    if (params.session !== state.sessionKey) {
      return respondError({ code: '25', msg: 'Invalid session', sub_code: 'isv.invalid-session' });
    }

    switch (params.method) {
      case 'taobao.shop.get':
        if (state.shopError) return respondError(state.shopError);
        return json({ taobao_shop_get_response: { shop: state.shop } });
      case 'taobao.trades.sold.increment.get': {
        if (state.incrementError) return respondError(state.incrementError);
        const pageNo = Number(params.page_no ?? 1);
        return json({
          taobao_trades_sold_increment_get_response: tradesResponse(
            params.method, state.incrementPages, pageNo,
          ),
        });
      }
      case 'taobao.trades.sold.get': {
        if (state.soldError) return respondError(state.soldError);
        const pageNo = Number(params.page_no ?? 1);
        return json({
          taobao_trades_sold_get_response: tradesResponse(params.method, state.soldPages, pageNo),
        });
      }
      default:
        return respondError({ code: '41', msg: `Unknown method ${params.method}` });
    }
  }

  fetchImpl.calls = calls;
  fetchImpl.state = state;
  fetchImpl.callsTo = (method) => calls.filter((call) => call.params.method === method);
  return fetchImpl;
}

export function sampleTrade(overrides = {}) {
  return {
    tid: '1234567890',
    status: 'WAIT_SELLER_SEND_GOODS',
    created: '2026-12-16 09:50:00',
    modified: '2026-12-16 10:00:00',
    payment: '199.00',
    total_fee: '199.00',
    buyer_nick: '买家甲',
    buyer_open_uid: 'open-uid-9',
    orders: {
      order: [{
        title: '测试商品',
        num: 1,
        price: '199.00',
      }],
    },
    out_sid: 'SF123456',
    logistics_company: '顺丰速运',
    ...overrides,
  };
}
