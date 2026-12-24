// 渠道目录聚合与 AllBot 登录流代理。
//
// 设计要点：
// - 目录（20 条、顺序、字段文案）来自 catalog.mjs；
// - 实现状态、登录能力、账号状态一律来自 AllBot 运行时接口；
// - 登录流 start/poll/submit/cancel 原样透传，只把 AllBot 的 flow 形状归一成
//   控制台契约（flowId/channelId/kind/status/qr/fields/account），并把
//   上游 HTTP 状态映射成 401/404/422/503 或 400/502。
// - 不依赖 npm 包，只依赖 foundation 的 http.mjs（HttpError）。

import { HttpError } from '../http.mjs';
import { inboxUuid, resolveId } from '../chatwoot/map.mjs';
import {
  CHANNEL_CATALOG,
  CHANNEL_LINKS,
  TESTED_CHANNEL_IDS,
  catalogById,
} from './catalog.mjs';
import {
  accountStatusOf,
  createAccountStatusService,
  latestCheckedAt,
} from './status.mjs';

const FLOW_KINDS = new Set(['form', 'qr', 'browser', 'external']);
const FLOW_STATES = new Set(['pending', 'scanned', 'success', 'failed', 'expired', 'cancelled']);
const CHANNEL_STATUSES = new Set(['implemented', 'planned']);

const UNREACHABLE_CODES = new Set([
  'UPSTREAM_UNREACHABLE',
  'ALLBOT_UNREACHABLE',
  'ALLBOT_CLIENT_TODO',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowIso() {
  return new Date().toISOString();
}

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * 本地测试通道（AllBot 要求 id 以 `x-` 开头）不在 Web 渠道目录展示：
 * 与 `http`/`openim` 的「仅 API」隐藏口径一致。会话/收件箱/发送仍照常映射
 * （Chatwoot 兼容层直接读 AllBot `/api/accounts`，不经过这里）。
 */
function isLocalTestChannel(channel) {
  return String(channel?.id ?? '').startsWith('x-');
}

// http / openim 仅用于 API/联调，不是用户绑定的渠道账号：
// 它们 webVisible=false，渠道账号页（/api/console/channels）不展示。
const WEB_CHANNEL_CATALOG = CHANNEL_CATALOG.filter((channel) => channel.webVisible !== false);

function text(value, max = 800) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, max);
}

function mapFlowState(state) {
  if (state === 'authorized') return 'scanned';
  if (state === 'canceled') return 'cancelled';
  if (FLOW_STATES.has(state)) return state;
  return 'pending';
}

function mapUpstreamStatus(status) {
  if (status === 401 || status === 404 || status === 422 || status === 503) return status;
  if (Number.isInteger(status) && status >= 500) return 502;
  return 400;
}

function unwrapResponse(result) {
  if (!isPlainObject(result)) return result;
  // proxyJson 形状：{status, ok, headers, json, text, ...}
  if (Object.hasOwn(result, 'json') && Object.hasOwn(result, 'status')) {
    return result.json ?? result.text ?? null;
  }
  // 某些客户端返回 {status, body}
  if (Object.hasOwn(result, 'body') && Object.hasOwn(result, 'status')) {
    return result.body;
  }
  return result;
}

function hintFor(channelId, code) {
  const catalog = catalogById[channelId];
  if (!catalog) return undefined;
  if (typeof code !== 'string') return undefined;
  if (code.startsWith('LOGIN_') || code.endsWith('_UNSUPPORTED') || code === 'PROVIDER_NOT_FOUND') {
    return catalog.notes;
  }
  return undefined;
}

/** 服务层错误：带 HTTP 状态、上游 code 与可读 hint。 */
export class ChannelServiceError extends HttpError {
  constructor(status, code, message, extra = {}) {
    super(status, code, message, extra);
    this.name = 'ChannelServiceError';
    if (extra.hint !== undefined) this.hint = extra.hint;
    if (extra.details !== undefined) this.details = extra.details;
    if (extra.loginKind !== undefined) this.loginKind = extra.loginKind;
    if (extra.steps !== undefined) this.steps = extra.steps;
    if (extra.missing !== undefined) this.missing = extra.missing;
    if (extra.channelLabel !== undefined) this.channelLabel = extra.channelLabel;
  }
}

function catalogExtra(channelId) {
  const catalog = catalogById[channelId];
  if (!catalog) return {};
  return {
    loginKind: catalog.loginKind,
    ...(catalog.steps?.length ? { steps: catalog.steps } : {}),
    channelLabel: catalog.label,
  };
}

function upstreamError(status, code, message, { channelId, details } = {}) {
  const statusCode = Number.isInteger(status) && status > 0 ? status : 502;
  const mappedStatus = statusCode === 502 || statusCode === 504
    ? statusCode
    : mapUpstreamStatus(statusCode);
  const effectiveCode = typeof code === 'string' && code ? code : 'ALLBOT_UPSTREAM_ERROR';
  const effectiveMessage = text(message)
    ?? (mappedStatus === 504 ? 'AllBot 请求超时' : 'AllBot 请求失败');
  return new ChannelServiceError(mappedStatus, effectiveCode, effectiveMessage, {
    hint: hintFor(channelId, effectiveCode),
    details,
    ...catalogExtra(channelId),
  });
}

/** 把上游各种错误形状归一成 ChannelServiceError（status.mjs 也复用它）。 */
export function normalizeError(error, context = {}) {
  if (error instanceof ChannelServiceError) return error;

  const cause = error?.cause;
  const body = error?.body ?? error?.json ?? cause?.body ?? null;
  const rawStatus = error?.status
    ?? error?.statusCode
    ?? error?.response?.status
    ?? body?.status
    ?? (typeof error?.upstreamStatus === 'number' ? error.upstreamStatus : undefined);
  const rawCode = error?.code ?? body?.code ?? error?.response?.body?.code;
  const rawMessage = error?.message ?? body?.message ?? error?.response?.statusText;
  const name = error?.name ?? '';
  const messageText = String(rawMessage ?? '');

  if (UNREACHABLE_CODES.has(rawCode)
    || /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|上游不可达/i.test(messageText)) {
    return new ChannelServiceError(
      503,
      'ALLBOT_UNREACHABLE',
      'AllBot 未启动或不可达，请先启动 AllBot（8788）后重试',
      {
        hint: '先启动 AllBot：node packages/cli/index.js serve --config runtime/allbot.config.json --port 8788',
        details: { upstreamStatus: rawStatus ?? null },
        ...catalogExtra(context.channelId),
      },
    );
  }

  if (rawCode === 'UPSTREAM_TIMEOUT' || name === 'TimeoutError' || name === 'AbortError') {
    return new ChannelServiceError(504, 'UPSTREAM_TIMEOUT', 'AllBot 请求超时，请稍后重试', {
      details: { upstreamStatus: rawStatus ?? null },
      ...catalogExtra(context.channelId),
    });
  }

  if (rawCode === 'ALLBOT_AUTH_FAILED' || rawStatus === 401) {
    return new ChannelServiceError(401, rawCode ?? 'ALLBOT_AUTH_FAILED', rawMessage ?? 'AllBot 登录失效', {
      details: { upstreamStatus: rawStatus ?? null },
      ...catalogExtra(context.channelId),
    });
  }

  return upstreamError(rawStatus, rawCode, rawMessage, context);
}

/** 解包响应并拒绝 `{ok:false}`（status.mjs 也复用它）。 */
export function unwrapAndAssert(result, context = {}) {
  const body = unwrapResponse(result);
  if (isPlainObject(body) && body.ok === false) {
    throw upstreamError(body.status ?? 400, body.code, body.message, context);
  }
  return body;
}

function normalizeQr(raw) {
  if (!isPlainObject(raw)) return undefined;
  const image = text(raw.image, 700_000);
  if (!image) return undefined;
  const expiresAt = raw.expiresAt ?? raw.expires_at;
  return {
    image,
    ...(expiresAt !== undefined && expiresAt !== null ? { expiresAt } : {}),
  };
}

function normalizeFlowField(field) {
  if (!isPlainObject(field)) return null;
  const key = text(field.key, 80) ?? text(field.name, 80);
  if (!key) return null;
  const type = ['text', 'password', 'url', 'tel'].includes(field.type) ? field.type : 'text';
  return {
    key,
    name: text(field.name, 80) ?? key,
    label: text(field.label, 120) ?? key,
    type,
    required: field.required !== false,
    ...(text(field.placeholder, 200) ? { placeholder: text(field.placeholder, 200) } : {}),
    ...(text(field.help, 300) ? { help: text(field.help, 300) } : {}),
  };
}

/**
 * 账号归一：状态语义统一在 status.mjs#accountStatusOf（expired 不再折成 error，
 * authorized→online，其余→unknown + rawState），这里只补列表页要用的 lastError。
 *
 * lastError 按设计 §4.1：仅 offline/expired 且有 detail 时给出，便于渠道列表直显。
 */
function normalizeAccount(raw, fallbackId, { statusSupported = false } = {}) {
  const account = accountStatusOf(raw, { statusSupported, fallbackId });
  const lastError = (account.state === 'offline' || account.state === 'expired')
    ? account.detail
    : null;
  return { ...account, lastError };
}

/**
 * 渠道账号 → Chatwoot inbox 数字 id。
 *
 * 规则必须与 `/api/v1/accounts/1/inboxes`（chatwoot/routes.mjs 的 listInboxes →
 * map.mjs 的 inboxFromChannelAccount）完全一致，否则渠道页的「查看会话」会跳到
 * 一个不存在的收件箱。这里直接复用 map.mjs 的 uuid 规则与 id 解析：
 * `inboxUuid(channelId, accountId)` + `resolveId('inbox', uuid, store)`。
 */
function accountInboxId(channelId, accountId, store = null) {
  if (accountId === undefined || accountId === null || accountId === '') return null;
  return resolveId('inbox', inboxUuid(channelId, accountId), store);
}

function normalizeFlow(raw, { channelId, catalog, extra = {}, kindHint = null } = {}) {
  const flow = isPlainObject(raw) ? raw : {};
  const flowId = text(flow.flowId, 200) ?? text(flow.id, 200) ?? null;
  const state = flow.state ?? flow.status;
  const status = mapFlowState(state);
  const qr = normalizeQr(flow.qr);
  const rawKind = FLOW_KINDS.has(flow.kind) ? flow.kind : null;
  // AllBot 的 poll 响应经常不带 kind，服务端 normalizeFlow 会把它默认成 external。
  // 只要响应带二维码就按 qr 渲染；否则优先信任 start 阶段记住的 kind，再看其余字段。
  const kind = qr
    ? 'qr'
    : rawKind && rawKind !== 'external'
      ? rawKind
      : kindHint ?? rawKind ?? catalog?.loginKind ?? 'external';
  const accountId = text(flow.accountId, 200);
  const accountLabel = text(flow.accountLabel, 200);
  const fields = toArray(flow.fields).map(normalizeFlowField).filter(Boolean);
  const instructions = text(flow.instructions, 1200)
    ?? (catalog?.steps?.length ? catalog.steps.join('；') : undefined);

  return {
    ok: true,
    ...(flowId ? { flowId } : {}),
    channelId: text(flow.channel, 80) ?? text(flow.channelId, 80) ?? channelId,
    ...(accountId ? { accountId } : {}),
    kind,
    ...(catalog?.loginKind ? { loginKind: catalog.loginKind } : {}),
    status,
    ...(status !== state && state ? { rawStatus: state } : {}),
    ...(qr ? { qr } : {}),
    ...(text(flow.title, 200) ? { title: text(flow.title, 200) } : {}),
    ...(instructions ? { instructions } : {}),
    ...(catalog?.steps?.length ? { steps: catalog.steps } : {}),
    ...(text(flow.message, 300) ? { message: text(flow.message, 300) } : {}),
    ...(text(flow.url, 2000) ? { url: text(flow.url, 2000) } : {}),
    ...(text(flow.helpUrl, 500) ? { helpUrl: text(flow.helpUrl, 500) } : {}),
    ...(fields.length ? { fields } : {}),
    ...(Number.isFinite(flow.pollMs) ? { pollMs: flow.pollMs } : {}),
    ...(text(flow.createdAt, 80) ? { createdAt: text(flow.createdAt, 80) } : {}),
    ...(text(flow.expiresAt, 80) ? { expiresAt: text(flow.expiresAt, 80) } : {}),
    ...(accountId ? { account: { id: accountId, ...(accountLabel ? { label: accountLabel } : {}) } } : {}),
    ...(isPlainObject(flow.result) ? { result: flow.result } : {}),
    ...extra,
  };
}

function mergeChannel(catalog, upstreamChannel, accountsChannel, { store = null } = {}) {
  const upstream = isPlainObject(upstreamChannel) ? upstreamChannel : {};
  const accountsInfo = isPlainObject(accountsChannel) ? accountsChannel : {};
  const hasAccountsInfo = isPlainObject(accountsChannel);
  const upstreamStatus = CHANNEL_STATUSES.has(upstream.status) ? upstream.status : null;
  const status = upstreamStatus ?? (hasAccountsInfo ? 'implemented' : 'planned');
  // 账号状态检测能力是渠道级的（AllBot 按 provider 提供 accounts.status）；账号继承它，
  // sendable 也据此决定：false → null（无法判定），而不是误报「不可发送」。
  const statusSupported = Boolean(accountsInfo.statusSupported);
  const accounts = toArray(accountsInfo.accounts).map((account) => {
    const normalized = normalizeAccount(account, account?.id, { statusSupported });
    const inboxId = accountInboxId(catalog.id, normalized.id, store);
    return { ...normalized, ...(inboxId === null ? {} : { inboxId }) };
  });
  // 渠道级 inboxId：单账号渠道直接可用；多账号渠道取第一个账号，完整列表在
  // accounts[].inboxId 上，前端需要时自行展开。
  const inboxId = accounts.find((account) => Number.isInteger(account.inboxId))?.inboxId ?? null;
  const canLogin = Boolean(accountsInfo.canLogin);

  return {
    id: catalog.id,
    label: catalog.label,
    platform: catalog.platform,
    group: catalog.group,
    risk: catalog.risk,
    webVisible: catalog.webVisible,
    tested: catalog.tested === true || (catalog.tested === undefined && TESTED_CHANNEL_IDS.has(catalog.id)),
    status,
    loginKind: catalog.loginKind,
    loginSupported: canLogin,
    ...(text(upstream.login?.kind, 40) && upstream.login.kind !== catalog.loginKind
      ? { upstreamLoginKind: text(upstream.login.kind, 40) }
      : {}),
    ...(text(upstream.login?.hint, 300) ? { loginHint: text(upstream.login.hint, 300) } : {}),
    way: text(upstream.way, 40) ?? text(accountsInfo.way, 40) ?? null,
    callback: catalog.callback,
    fields: catalog.fields,
    steps: catalog.steps,
    ...(catalog.guide ? { guide: catalog.guide } : {}),
    docs: catalog.docs,
    notes: catalog.notes,
    links: Array.isArray(catalog.links) ? catalog.links : (CHANNEL_LINKS[catalog.id] ?? []),
    ...(catalog.warning ? { warning: catalog.warning } : {}),
    accounts,
    inboxId,
    canAdd: Boolean(accountsInfo.canAdd ?? canLogin),
    canLogin,
    canLogout: Boolean(accountsInfo.canLogout),
    canLaunch: Boolean(accountsInfo.canLaunch),
    statusSupported,
    statusCheckedAt: latestCheckedAt(accounts),
    outboundAvailable: Boolean(upstream.outboundAvailable),
    ...(toArray(upstream.capabilities).length ? { capabilities: upstream.capabilities } : {}),
    ...(isPlainObject(upstream.capabilities) ? { capabilities: upstream.capabilities } : {}),
    ...(text(upstream.note, 800) ?? text(accountsInfo.note, 800)
      ? { upstreamNote: text(upstream.note, 800) ?? text(accountsInfo.note, 800) }
      : {}),
  };
}

/**
 * @param {{allbot: {get: Function, post: Function, del?: Function}, skybot?: object,
 *   store?: object, log?: {info?: Function, warn?: Function, error?: Function}}} deps
 */
export function createChannelService({
  allbot,
  skybot = null,
  store = null,
  log = console,
  environments = null,
  loginPreflight = null,
  pluginStore = null,
} = {}) {
  if (!allbot || typeof allbot.get !== 'function' || typeof allbot.post !== 'function') {
    throw new Error('createChannelService 需要 allbot 客户端（get/post）');
  }

  // 轻量状态轮询与 /api/console/channels 是两条读路径：前者走 TTL 缓存（页面 20s 轮询），
  // 后者仍是一次目录 + 账号聚合。两者共用 status.mjs 的归一规则，语义不会分叉。
  const statusService = createAccountStatusService({ allbot, log });
  const flowKindByKey = new Map();
  const flowKey = (channelId, flowId) => `${channelId}:${flowId}`;
  function rememberFlowKind(channelId, flowId, kind) {
    if (channelId && flowId && kind) flowKindByKey.set(flowKey(channelId, flowId), kind);
  }
  function forgetFlowKind(channelId, flowId) {
    if (channelId && flowId) flowKindByKey.delete(flowKey(channelId, flowId));
  }
  function rememberedFlowKind(channelId, flowId) {
    return channelId && flowId ? flowKindByKey.get(flowKey(channelId, flowId)) ?? null : null;
  }

  async function call(method, path, body, context = {}, timeoutMs = 15_000) {
    try {
      const result = method === 'del'
        ? await allbot.del(path, { timeoutMs })
        : method === 'post'
          ? await allbot.post(path, { body, timeoutMs })
          : await allbot.get(path, { timeoutMs });
      return unwrapAndAssert(result, context);
    } catch (error) {
      throw normalizeError(error, context);
    }
  }

  function channelOrThrow(channelId) {
    const catalog = catalogById[channelId];
    if (!catalog) {
      throw new ChannelServiceError(404, 'CHANNEL_NOT_FOUND', `未知渠道：${channelId}`);
    }
    return catalog;
  }

  /**
   * 账号操作（status/logout/launch）的渠道校验。
   *
   * 目录里的 20 条按 catalog 校验；本地测试通道 `x-*` 不在 Web 目录展示，但它
   * 是 AllBot 真实存在的渠道，账号仍可由 API 管理（e2e / 运维），因此放行。
   * 其它未知 id 仍 404，避免把任意路径透传给上游。
   */
  function channelForAccountAction(channelId) {
    const catalog = catalogById[channelId];
    if (catalog) return catalog;
    if (/^x-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(channelId ?? ''))) return null;
    throw new ChannelServiceError(404, 'CHANNEL_NOT_FOUND', `未知渠道：${channelId}`);
  }

  function loginPath(channelId, flowId) {
    return `/api/accounts/${encodeURIComponent(channelId)}/login/${encodeURIComponent(flowId)}`;
  }

  function accountPath(channelId, accountId, action) {
    return `/api/accounts/${encodeURIComponent(channelId)}/${encodeURIComponent(accountId)}/${action}`;
  }

  async function listChannels({ refresh = false } = {}) {
    const accountsPath = refresh ? '/api/accounts?refresh=1' : '/api/accounts';
    let channelsBody;
    let accountsBody;
    try {
      [channelsBody, accountsBody] = await Promise.all([
        call('get', '/api/channels', undefined, {}, 15_000),
        call('get', accountsPath, undefined, {}, 30_000),
      ]);
    } catch (error) {
      const normalized = normalizeError(error, {});
      log?.warn?.(`channels.listChannels: ${normalized.code}: ${normalized.message}`);
      throw normalized;
    }

    const upstreamChannels = toArray(channelsBody?.channels).filter((channel) => !isLocalTestChannel(channel));
    const accountChannels = toArray(accountsBody?.channels).filter((channel) => !isLocalTestChannel(channel));
    const upstreamById = new Map(upstreamChannels.map((channel) => [channel?.id, channel]));
    const accountsById = new Map(accountChannels.map((channel) => [channel?.id, channel]));

    // 渠道插件化：已初始化插件目录（runtime/channel-plugins 存在）时，渠道目录只取已安装插件自带的
    // catalog（卸载即消失）；未初始化的旧工作区/测试环境回退静态目录，保持兼容。
    const installedCatalog = pluginStore && typeof pluginStore.catalogEntries === 'function'
      ? pluginStore.catalogEntries()
      : null;
    const catalogList = Array.isArray(installedCatalog)
      ? installedCatalog.filter((channel) => channel?.webVisible !== false)
      : WEB_CHANNEL_CATALOG;
    const channels = catalogList.map((catalog) =>
      mergeChannel(catalog, upstreamById.get(catalog.id), accountsById.get(catalog.id), { store }));

    return {
      ok: true,
      channels,
      refreshedAt: nowIso(),
      upstream: {
        channels: upstreamChannels.length,
        accounts: accountChannels.length,
      },
    };
  }

  async function accounts({ refresh = false } = {}) {
    const accountsPath = refresh ? '/api/accounts?refresh=1' : '/api/accounts';
    const body = await call('get', accountsPath, undefined, {}, 30_000);
    return {
      ok: true,
      // 契约要求这个接口保持 AllBot 原始结构，登录流程页直接消费 upstream 字段。
      channels: toArray(body?.channels),
      refreshedAt: nowIso(),
    };
  }

  /** 轻量状态轮询（T3 渠道页每 20s 一次）：TTL 15s 缓存，refresh=true 才强制探测。 */
  async function listAccountStatuses({ refresh = false } = {}) {
    return statusService.get({ refresh });
  }

  /** 单账号状态（T4 发送前门禁）：优先命中状态快照，不额外打上游。 */
  async function getAccountStatus(channelId, accountId, { refresh = false } = {}) {
    return statusService.getOne(channelId, accountId, { refresh });
  }

  async function startLogin(channelId, { accountId = null } = {}) {
    const catalog = channelOrThrow(channelId);
    // 登录前先按 docs/channel-environments.md 准备运行环境：
    // - 可自动安装的依赖（NapCat / bili-cli / catbus / douyin bridge）自动补齐；
    // - 缺失人工依赖或安装失败时返回 409 CHANNEL_ENV_MISSING，不再把 AllBot 的手动
    //   fallback 表单当成登录流展示；
    // - 清单缺失或环境服务不可用时保持原来的直连行为，不阻塞登录。
    if (environments && typeof environments.ensure === 'function') {
      let envResult = null;
      try {
        envResult = await environments.ensure(channelId, {
          autoInstall: true,
          restartAfterChanges: true,
        });
      } catch (error) {
        log?.warn?.(`channels.startLogin: 环境准备失败，继续使用 AllBot 登录流：${error?.message ?? error}`);
      }
      if (envResult && envResult.ok === false) {
        const missing = Array.isArray(envResult.inspection?.missing)
          ? envResult.inspection.missing
          : [];
        const failedSteps = Array.isArray(envResult.steps)
          ? envResult.steps.filter(step => step && step.ok !== true)
          : [];
        const labels = missing.map(item => item.label || item.id).filter(Boolean);
        const message = `环境未就绪：${labels.length ? labels.join('、') : '缺少运行环境依赖'}`;
        const detailLines = [
          ...missing.map(item => `${item.label}：${item.reason}${item.url ? `（${item.url}）` : ''}`),
          ...failedSteps.map(step => `${step.label}：${step.message ?? '自动安装失败'}`),
        ];
        const hint = detailLines.join('；') || catalog.notes || '请按步骤准备运行环境后重试';
        throw new ChannelServiceError(409, 'CHANNEL_ENV_MISSING', message, {
          hint,
          steps: detailLines,
          missing,
          loginKind: catalog.loginKind,
          channelLabel: catalog.label,
        });
      }
    }
    // 登录前清理（如抖音上一轮残留的 qrcode.png）：必须在 AllBot 启动登录流之前执行，
    // 否则 provider 会立即把旧二维码当成新码返回。
    if (typeof loginPreflight === 'function') {
      try {
        await loginPreflight({ channelId, accountId: accountId ?? null });
      } catch (error) {
        log?.warn?.(`channels.startLogin: 登录前清理失败，继续发起登录：${error?.message ?? error}`);
      }
    }
    const body = await call(
      'post',
      `/api/accounts/${encodeURIComponent(channelId)}/login`,
      { accountId: typeof accountId === 'string' && accountId !== '' ? accountId : null },
      { channelId },
      30_000,
    );
    const flow = body?.flow ?? body;
    if (!isPlainObject(flow)) {
      throw new ChannelServiceError(502, 'LOGIN_START_FAILED', 'AllBot 未返回登录流程', {
        hint: catalog.notes,
        ...catalogExtra(channelId),
      });
    }
    const normalized = normalizeFlow(flow, { channelId, catalog });
    if (!normalized.flowId) {
      throw new ChannelServiceError(502, 'LOGIN_START_FAILED', 'AllBot 未返回 flowId', {
        hint: catalog.notes,
        ...catalogExtra(channelId),
      });
    }
    rememberFlowKind(channelId, normalized.flowId, normalized.kind);
    return normalized;
  }

  async function pollLogin(channelId, flowId) {
    const catalog = channelOrThrow(channelId);
    if (!flowId) throw new ChannelServiceError(400, 'INVALID_INPUT', '缺少 flowId');
    const kindHint = rememberedFlowKind(channelId, flowId);
    const body = await call('get', loginPath(channelId, flowId), undefined, { channelId }, 15_000);
    const normalized = normalizeFlow(body?.flow ?? body, { channelId, catalog, kindHint });
    const resolvedFlowId = normalized.flowId ?? flowId;
    rememberFlowKind(channelId, resolvedFlowId, normalized.kind);
    if (['success', 'failed', 'expired', 'cancelled'].includes(normalized.status)) {
      forgetFlowKind(channelId, resolvedFlowId);
    }
    return { ...normalized, flowId: resolvedFlowId };
  }

  async function submitLogin(channelId, flowId, values = {}) {
    const catalog = channelOrThrow(channelId);
    if (!flowId) throw new ChannelServiceError(400, 'INVALID_INPUT', '缺少 flowId');
    if (values !== undefined && !isPlainObject(values)) {
      throw new ChannelServiceError(400, 'INVALID_INPUT', 'values 必须是对象');
    }
    const kindHint = rememberedFlowKind(channelId, flowId);
    const body = await call(
      'post',
      `${loginPath(channelId, flowId)}/submit`,
      { values: values ?? {} },
      { channelId },
      30_000,
    );
    const normalized = normalizeFlow(body?.flow ?? body, { channelId, catalog, kindHint });
    const resolvedFlowId = normalized.flowId ?? flowId;
    rememberFlowKind(channelId, resolvedFlowId, normalized.kind);
    if (['success', 'failed', 'expired', 'cancelled'].includes(normalized.status)) {
      forgetFlowKind(channelId, resolvedFlowId);
    }
    return { ...normalized, flowId: resolvedFlowId };
  }

  async function cancelLogin(channelId, flowId) {
    channelOrThrow(channelId);
    if (!flowId) throw new ChannelServiceError(400, 'INVALID_INPUT', '缺少 flowId');
    await call('del', loginPath(channelId, flowId), undefined, { channelId }, 10_000);
    forgetFlowKind(channelId, flowId);
    return { ok: true, channelId, flowId, cancelled: true };
  }

  async function accountStatus(channelId, accountId) {
    channelForAccountAction(channelId);
    const body = await call(
      'post',
      accountPath(channelId, accountId, 'status'),
      undefined,
      { channelId },
      20_000,
    );
    const raw = isPlainObject(body?.status) ? body.status : null;
    // AllBot 已强制探测并写好它自己的 TTL 缓存：这里失效本地快照后立刻回读一次
    // （不带 refresh=1，命中 AllBot 刚更新的缓存），既写回 cache，也保证随后轮询
    // 立即看到新状态。回读失败不影响本次检测结果，退回用 POST 返回的 status 归一。
    statusService.invalidate(channelId, accountId);
    let account = null;
    try {
      account = await statusService.getOne(channelId, accountId);
    } catch (error) {
      log?.warn?.(`channels.accountStatus: 状态缓存回写失败：${error?.code ?? error?.message}`);
    }
    account ??= normalizeAccount({
      id: accountId,
      label: body?.account?.label,
      status: raw ?? { state: 'unknown' },
    }, accountId);
    return {
      ok: true,
      account,
      ...(raw ? { status: raw } : {}),
    };
  }

  async function accountLogout(channelId, accountId) {
    channelForAccountAction(channelId);
    const body = await call(
      'post',
      accountPath(channelId, accountId, 'logout'),
      undefined,
      { channelId },
      20_000,
    );
    // 账号已解绑：清掉轻量状态快照缓存，下一次轮询立刻回读，不再把旧状态带回页面。
    statusService.invalidate(channelId, accountId);
    return { ok: true, channelId, accountId, ...(isPlainObject(body) ? body : {}) };
  }

  async function accountLaunch(channelId, accountId) {
    channelForAccountAction(channelId);
    const body = await call(
      'post',
      accountPath(channelId, accountId, 'launch'),
      undefined,
      { channelId },
      30_000,
    );
    return {
      ok: true,
      channelId,
      accountId,
      ...(isPlainObject(body) ? body : {}),
    };
  }

  return {
    listChannels,
    accounts,
    listAccountStatuses,
    getAccountStatus,
    startLogin,
    pollLogin,
    submitLogin,
    cancelLogin,
    accountStatus,
    accountLogout,
    accountLaunch,
  };
}

export default createChannelService;
