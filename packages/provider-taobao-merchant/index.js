// 淘宝商家（官方开放平台）provider：店铺信息 + 已卖出订单增量轮询。
//
// 只使用淘宝开放平台官方 API（https://open.taobao.com/）：
// - taobao.shop.get：店铺信息与账号鉴权探测
// - taobao.trades.sold.increment.get：按修改时间增量拉取订单
//
// 官方明确不开放买家私信/客服消息收发接口（证据见
// docs/research/taobao-tmall-official-api.md）；需要买家私信请使用现有 taobao（catbus）。
// 因此本渠道只读：订单变化映射为 AMS card 系统消息，出站明确拒绝，不伪造聊天能力。
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { createTaobaoMerchantAccounts } from './src/accounts.js';
import {
  createTaobaoMerchantClient,
  DEFAULT_GATEWAY,
  parseTopTime,
} from './src/client.js';

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_LOOKBACK_MINUTES = 60;
const MAX_LOOKBACK_MINUTES = 24 * 60;
const DEFAULT_WINDOW_MINUTES = 30;
const DEFAULT_OVERLAP_SECONDS = 120;
const MAX_PAGES = 20;
const PAGE_SIZE = 50;

const STATUS_LABELS = Object.freeze({
  WAIT_BUYER_PAY: '等待买家付款',
  WAIT_SELLER_SEND_GOODS: '等待卖家发货',
  WAIT_BUYER_CONFIRM_GOODS: '等待买家确认收货',
  TRADE_BUYER_SIGNED: '买家已签收',
  TRADE_FINISHED: '交易成功',
  TRADE_CLOSED: '交易关闭',
  TRADE_CLOSED_BY_TAOBAO: '淘宝关闭交易',
  TRADE_NO_CREATE_PAY: '未创建付款',
  PAY_PENDING: '付款确认中',
  REFUND_SUCCESS: '退款成功',
});

const OUTBOUND_UNSUPPORTED = Object.freeze({
  ok: false,
  error: '淘宝官方开放平台未开放买家私信/客服消息收发接口；taobao_merchant 仅同步店铺订单事件，不能回复买家',
  retryable: false,
  code: 'UNSUPPORTED_CAPABILITY',
});

function cleanText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function firstString(...values) {
  for (const value of values) {
    const text = cleanText(value);
    if (text !== '') return text;
  }
  return '';
}

function statusLabel(status) {
  const value = cleanText(status);
  if (value === '') return '状态未知';
  return STATUS_LABELS[value] ?? value;
}

function tradeItems(trade) {
  const raw = trade?.orders?.order ?? trade?.orders ?? [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return [raw];
  return [];
}

function itemsSummary(trade) {
  const parts = [];
  for (const item of tradeItems(trade)) {
    if (!item || typeof item !== 'object') continue;
    const title = firstString(item.title, item.item_title, item.sku_title);
    const num = Number(item.num);
    const price = firstString(item.price, item.real_total_fee);
    if (title === '') continue;
    parts.push([
      title,
      Number.isFinite(num) && num > 0 ? `x${num}` : '',
      price ? `¥${price}` : '',
    ].filter(Boolean).join(' '));
  }
  return parts.join('；');
}

function buyerIdentity(trade) {
  const openUid = firstString(trade?.buyer_open_uid, trade?.buyerOpenUid);
  const nick = firstString(trade?.buyer_nick, trade?.buyerNick);
  const id = openUid || nick;
  return {
    id: id || null,
    name: nick || '淘宝买家',
  };
}

// 订单没有独立的平台消息 ID：用平台字段 tid + modified 作为持久化幂等键，
// 订单状态更新（modified 变化）会生成一条新的订单卡片，而不是覆盖旧消息。
// 两者都缺失/只有 tid 时退回 tid；没有 tid 的订单直接拒收，不发随机 ID。
export function orderToDraft(trade) {
  if (!trade || typeof trade !== 'object') return null;
  const tid = firstString(trade.tid, trade.tradeId);
  if (tid === '') return null;
  const modified = firstString(trade.modified);
  const messageId = modified ? `${tid}:${modified}` : tid;

  const status = cleanText(trade.status);
  const statusText = statusLabel(status);
  const amount = firstString(trade.payment, trade.total_fee, trade.totalFee);
  const buyer = buyerIdentity(trade);
  const items = itemsSummary(trade);
  const outSid = firstString(trade.out_sid, trade.outSid);
  const logisticsCompany = firstString(trade.logistics_company, trade.logisticsCompany);

  const fields = [{ label: '订单号', value: tid }];
  if (status !== '') fields.push({ label: '状态', value: statusText });
  if (amount !== '') fields.push({ label: '金额', value: `¥${amount}` });
  if (buyer.id) fields.push({ label: '买家', value: buyer.name });
  if (items !== '') fields.push({ label: '商品', value: items });
  if (outSid !== '') {
    fields.push({ label: '运单号', value: logisticsCompany ? `${logisticsCompany} ${outSid}` : outSid });
  }

  const summaryParts = [
    `淘宝订单 ${tid}`,
    statusText,
    amount !== '' ? `金额 ¥${amount}` : '',
    buyer.id ? `买家 ${buyer.name}` : '',
    outSid !== '' ? `运单 ${logisticsCompany ? `${logisticsCompany} ` : ''}${outSid}` : '',
  ].filter(Boolean);
  const fallbackText = summaryParts.join('，');

  const segments = [{
    type: 'card',
    title: '淘宝订单',
    subtitle: `订单 ${tid}`,
    theme: 'default',
    blocks: [
      { type: 'text', text: `订单状态：${statusText}`, format: 'plain' },
      { type: 'fields', fields },
    ],
    fallbackText,
  }];

  const timestamp = parseTopTime(modified) ?? parseTopTime(trade.created);
  const sessionId = buyer.id || `order:${tid}`;
  const sender = buyer.id
    ? { id: buyer.id, name: buyer.name }
    : { id: 'taobao-order', name: '淘宝订单通知' };

  return {
    messageId,
    messageType: 'dm',
    sessionId,
    sender,
    messageStr: fallbackText,
    segments,
    segmentsFormat: 'ams',
    direction: 'system',
    isSelf: false,
    threadId: null,
    ...(timestamp ? { timestamp } : {}),
    raw: trade,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function createTaobaoMerchantProviders({ accounts = [] } = {}, deps = {}) {
  const list = accounts.filter((account) => account && account.id && account.enabled !== false);
  const clients = new Map();
  const logger = deps.logger ?? { error() {}, warn() {}, info() {} };
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? Date.now;

  function resolveAccount(accountId) {
    const account = list.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function createClient(account) {
    return createTaobaoMerchantClient({
      account: {
        ...account,
        gateway: account.gateway || DEFAULT_GATEWAY,
      },
      fetchImpl,
      now,
    });
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) clients.set(accountId, createClient(resolveAccount(accountId)));
    return clients.get(accountId);
  }

  const accountApi = createTaobaoMerchantAccounts({
    accounts: list,
    createClient,
    now,
    probeTimeoutMs: deps.probeTimeoutMs,
  });

  async function pollWindow(accountId, emit, cursor, signal) {
    const account = resolveAccount(accountId);
    const client = clientFor(accountId);
    const endMs = now();
    const maxLookbackMs = MAX_LOOKBACK_MINUTES * 60_000;
    const earliest = endMs - maxLookbackMs;
    const overlapMs = deps.overlapMs ?? (
      Number(account.overlapSeconds) >= 0
        ? Number(account.overlapSeconds) * 1000
        : DEFAULT_OVERLAP_SECONDS * 1000
    );
    const windowMs = (deps.windowMinutes ?? positiveNumber(account.windowMinutes, DEFAULT_WINDOW_MINUTES)) * 60_000;
    const pageSize = deps.pageSize ?? positiveNumber(account.pageSize, PAGE_SIZE);
    const maxPages = deps.maxPages ?? MAX_PAGES;

    let windowStart = Math.max(cursor.ms - overlapMs, earliest);
    while (windowStart < endMs && !signal.aborted) {
      const windowEnd = Math.min(windowStart + windowMs, endMs);
      const trades = await client.listIncrementTrades({
        startMs: windowStart,
        endMs: windowEnd,
        pageSize,
        maxPages,
        signal,
      });
      for (const trade of trades) {
        const draft = orderToDraft(trade);
        if (draft) emit(draft);
      }
      windowStart = windowEnd;
    }
    cursor.ms = endMs;
  }

  return [defineProvider({
    id: 'taobao_merchant',
    label: '淘宝商家',
    platform: '淘宝',
    way: WAY.official,
    access: { type: 'http', capabilities: ['http'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '淘宝开放平台官方 API（open.taobao.com）：taobao.shop.get / taobao.trades.sold.increment.get；官方未开放买家私信',
    note: '官方开放平台仅支持店铺信息与订单等经营数据同步；不接收/发送买家私信，不能替代 catbus 千牛私信渠道',
    login: {
      kind: 'credentials',
      hint: '淘宝开放平台 → 应用管理 → AppKey / AppSecret；店铺授权后取得 SessionKey。官方开放平台不提供买家私信接口',
    },
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: [], outbound: [] },
      segments: {
        receive: ['card', 'unsupported'],
        send: [],
      },
      reply: { quote: false, thread: false, passive: false },
    },
    accounts: {
      listAccountIds: () => list.map((account) => account.id),
      resolveAccount,
      describe: accountApi.describe,
      status: accountApi.status,
      configPath: accountApi.configPath,
      logout: accountApi.logout,
      login: accountApi.login,
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        if (cleanText(account.appKey) === '' || cleanText(account.appSecret) === '' || cleanText(account.sessionKey) === '') {
          throw new Error('淘宝商家账号缺少 appKey / appSecret / sessionKey');
        }
        const pollIntervalMs = deps.pollIntervalMs ?? positiveNumber(account.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
        const lookbackMinutes = deps.lookbackMinutes
          ?? Math.min(Math.max(Number(account.lookbackMinutes ?? DEFAULT_LOOKBACK_MINUTES), 0), MAX_LOOKBACK_MINUTES);
        const cursor = { ms: now() - lookbackMinutes * 60_000 };
        let retryDelayMs = deps.retryDelayMs ?? Math.min(Math.max(pollIntervalMs * 2, 5000), 300_000);

        while (!signal.aborted) {
          try {
            await pollWindow(accountId, emit, cursor, signal);
            retryDelayMs = deps.retryDelayMs ?? Math.min(Math.max(pollIntervalMs * 2, 5000), 300_000);
          } catch (error) {
            if (signal.aborted) break;
            logger.warn?.(`[taobao_merchant] 订单轮询失败：${error?.message ?? error}`);
            await sleep(retryDelayMs, signal);
            retryDelayMs = Math.min(retryDelayMs * 2, 300_000);
            continue;
          }
          await sleep(pollIntervalMs, signal);
        }
      },
    },
    outbound: {
      async send(accountId) {
        resolveAccount(accountId);
        return { ...OUTBOUND_UNSUPPORTED };
      },
      async sendText(accountId) {
        resolveAccount(accountId);
        return { ...OUTBOUND_UNSUPPORTED };
      },
    },
  })];
}
