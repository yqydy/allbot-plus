// 账号状态服务：语义与 AllBot 完全一致（STATUS_STATES、TTL 15s、checkedAt）。
//
// 事实源：AllBot packages/server/src/accounts.js
//   STATUS_STATES = online | offline | expired | unknown
//   statusOf() 的 TTL = 15s，单次探测上限 6s；
//   GET /api/accounts → { ok, channels: [{ id, label, statusSupported, accounts: [
//       { id, label, status: { state, detail?, checkedAt } } ] }] }。
//
// 设计要点：
// - 只读 /api/accounts，不读 /api/channels，也不直接探测 provider；
//   `?refresh=1` 只是透传给 AllBot，由它决定是否重新探测。
// - 15s TTL 缓存（与 AllBot STATUS_TTL_MS 对齐）+ 同键 in-flight 合并：
//   页面 20s 轮询、首屏加载、SSE 重连同时打过来时只会产生一次上游请求。
// - 上游错误统一走 service.mjs#normalizeError：不可达 → 503 ALLBOT_UNREACHABLE，
//   绝不回退成「在线」或任何伪造状态（设计 §8 红线 5）。
//
// 被 T3（渠道页轮询 /api/console/channels/accounts/status）与 T4（发送前门禁）
// 消费：
//   createAccountStatusService({ allbot, log, ttlMs }) → { get, getOne, invalidate }

import { catalogById } from './catalog.mjs';
import { ChannelServiceError, normalizeError, unwrapAndAssert } from './service.mjs';

/** 与 AllBot `STATUS_STATES` 一字不差：expired 是「凭据过期、需重新登录」，不是通用 error。 */
export const ACCOUNT_STATES = ['online', 'offline', 'expired', 'unknown'];

const ACCOUNT_STATE_SET = new Set(ACCOUNT_STATES);
const DEFAULT_TTL_MS = 15_000;
const ACCOUNTS_TIMEOUT_MS = 30_000;
const SNAPSHOT_INFLIGHT_KEY = '@channels';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max = 200) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, max);
}

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * AllBot `status.state` → 控制台 state。
 *
 * 原生四态（online/offline/expired/unknown）**原样保留**；`authorized` 是登录流
 * 词汇，账号侧等价于 online；其余（含历史值 `error`、`unbound`）一律 unknown，
 * 由调用方把原值放到 `rawState`。
 */
export function mapAccountState(state) {
  if (state === 'authorized') return 'online';
  if (ACCOUNT_STATE_SET.has(state)) return state;
  return 'unknown';
}

/**
 * 账号是否可发送：online → true；
 * 渠道不支持状态检测（`statusSupported === false`）→ null（无法判定，不代表不可发）；
 * 其余 → false。
 */
export function sendableForState(state, statusSupported) {
  if (state === 'online') return true;
  if (statusSupported === false) return null;
  return false;
}

/**
 * 归一一个 AllBot 账号（`/api/accounts` 的 `channels[].accounts[]`）。
 *
 * @param {object} rawAccount
 * @param {{statusSupported?: boolean, fallbackId?: string}} [options]
 * @returns {{id: string|null, label: string|null, state: string, detail: string|null,
 *   checkedAt: string|null, statusSupported: boolean, sendable: boolean|null, rawState?: string}}
 */
export function accountStatusOf(rawAccount, { statusSupported = false, fallbackId } = {}) {
  const raw = isPlainObject(rawAccount) ? rawAccount : {};
  const status = isPlainObject(raw.status) ? raw.status : {};
  const id = text(raw.id, 200) ?? text(fallbackId, 200) ?? null;
  const supported = statusSupported === true;
  const state = mapAccountState(status.state);
  const detail = text(status.detail, 300) ?? text(raw.detail, 300) ?? null;
  const checkedAt = text(status.checkedAt, 80) ?? null;

  return {
    id,
    label: text(raw.label, 200) ?? id,
    state,
    detail,
    checkedAt,
    statusSupported: supported,
    sendable: sendableForState(state, supported),
    ...(status.state && status.state !== state ? { rawState: status.state } : {}),
  };
}

/** 一组账号 checkedAt 的最大值（ISO 字符串）；没有可用时间时返回 null。 */
export function latestCheckedAt(accounts) {
  let latest = null;
  let latestAt = -Infinity;
  for (const account of toArray(accounts)) {
    const value = text(account?.checkedAt, 80);
    if (!value) continue;
    const at = Date.parse(value);
    if (!Number.isFinite(at) || at <= latestAt) continue;
    latestAt = at;
    latest = value;
  }
  return latest;
}

/**
 * 归一一个 AllBot 账号渠道（`/api/accounts` 的 `channels[]`）：
 * 账号状态继承渠道级 `statusSupported`，渠道级 `statusCheckedAt` 取各账号最大值。
 */
export function channelStatusOf(rawChannel) {
  const raw = isPlainObject(rawChannel) ? rawChannel : {};
  const id = text(raw.id, 80);
  if (!id) return null;
  const statusSupported = raw.statusSupported === true;
  const accounts = toArray(raw.accounts)
    .map((entry) => accountStatusOf(entry, { statusSupported }))
    .filter((entry) => entry.id !== null);
  return {
    id,
    label: text(raw.label, 120) ?? catalogById[id]?.label ?? id,
    statusSupported,
    statusCheckedAt: latestCheckedAt(accounts),
    accounts,
  };
}

/**
 * @param {{allbot: {get: Function}, log?: object, ttlMs?: number}} deps
 */
export function createAccountStatusService({ allbot, log = console, ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!allbot || typeof allbot.get !== 'function') {
    throw new Error('createAccountStatusService 需要 allbot 客户端（get）');
  }
  const effectiveTtlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DEFAULT_TTL_MS;

  /** @type {{at: number, checkedAt: string, channels: object[]}|null} */
  let snapshot = null;
  // invalidate 后递增：早于失效发起、但晚于失效返回的 in-flight 结果不再写回缓存，
  // 避免「手动检测刚拿到新状态，却被更早发出的旧快照覆盖」。
  let generation = 0;
  /** @type {Map<string, Promise<{at:number, checkedAt:string, channels:object[]}>>} */
  const inflight = new Map();

  function cacheFresh() {
    return snapshot !== null && Date.now() - snapshot.at < effectiveTtlMs;
  }

  function materialize(source) {
    return {
      ok: true,
      checkedAt: source.checkedAt,
      stale: false,
      ttlMs: effectiveTtlMs,
      channels: source.channels.map((channel) => ({
        ...channel,
        accounts: channel.accounts.map((account) => ({ ...account })),
      })),
    };
  }

  function findAccount(source, channelId, accountId) {
    const channel = source?.channels.find((item) => item.id === channelId);
    return channel?.accounts.find((item) => item.id === accountId) ?? null;
  }

  function accountNotFound(channelId, accountId) {
    return new ChannelServiceError(
      404,
      'ACCOUNT_NOT_FOUND',
      `渠道 ${channelId} 下没有账号 ${accountId}`,
    );
  }

  async function fetchSnapshot({ refresh = false } = {}) {
    const key = `${SNAPSHOT_INFLIGHT_KEY}|${refresh ? 'refresh' : 'plain'}`;
    const pending = inflight.get(key);
    if (pending) return pending;

    const startedGeneration = generation;
    const task = (async () => {
      const path = refresh ? '/api/accounts?refresh=1' : '/api/accounts';
      let body;
      try {
        body = unwrapAndAssert(
          await allbot.get(path, { timeoutMs: ACCOUNTS_TIMEOUT_MS }),
          {},
        );
      } catch (error) {
        const normalized = normalizeError(error, {});
        log?.warn?.(`channels.status: ${normalized.code}: ${normalized.message}`);
        throw normalized;
      }
      const channels = toArray(body?.channels).map(channelStatusOf).filter(Boolean);
      const fresh = { at: Date.now(), checkedAt: nowIso(), channels };
      if (startedGeneration === generation) snapshot = fresh;
      return fresh;
    })();

    inflight.set(key, task);
    try {
      return await task;
    } finally {
      inflight.delete(key);
    }
  }

  /**
   * 状态快照（轻量轮询接口的唯一数据源）。
   * @param {{refresh?: boolean}} [options] refresh=true 才向上游透传 ?refresh=1
   */
  async function get({ refresh = false } = {}) {
    if (!refresh && cacheFresh()) return materialize(snapshot);
    const fresh = await fetchSnapshot({ refresh });
    return materialize(fresh);
  }

  /**
   * 单个账号状态（T4 发送前门禁用）。
   * 命中快照时不产生上游请求；`refresh=true` 强制重新读取。
   */
  async function getOne(channelId, accountId, { refresh = false } = {}) {
    const channel = text(channelId, 80);
    const account = text(accountId, 200);
    if (!channel || !account) {
      throw new ChannelServiceError(400, 'INVALID_INPUT', '缺少 channelId 或 accountId');
    }

    if (!refresh && cacheFresh()) {
      const found = findAccount(snapshot, channel, account);
      if (!found) throw accountNotFound(channel, account);
      return { channelId: channel, ...found };
    }

    const fresh = await fetchSnapshot({ refresh });
    const found = findAccount(fresh, channel, account);
    if (!found) throw accountNotFound(channel, account);
    return { channelId: channel, ...found };
  }

  /**
   * 缓存失效。上游 `GET /api/accounts` 一次就能拿到全部渠道（AllBot 内部按 15s TTL
   * 复用探测结果），因此这里整表失效，而不是逐账号打补丁——后者很容易和真实状态分叉。
   * 调用方按需再 `get()` / `getOne()` 回填（例如 POST 检测后 invalidate + 刷新）。
   */
  function invalidate(channelId, accountId) {
    void channelId;
    void accountId;
    generation += 1;
    snapshot = null;
  }

  return { get, getOne, invalidate };
}

export default createAccountStatusService;
