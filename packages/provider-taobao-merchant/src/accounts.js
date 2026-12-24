// 淘宝商家账号接入：AppKey / AppSecret / SessionKey 表单绑定、探测与状态。
// 写配置、热加载、脱敏由 server 的账号框架负责；这里只做平台侧探测与结果生成。
import { randomUUID } from 'node:crypto';
import { createTaobaoMerchantClient, DEFAULT_GATEWAY } from './client.js';

export const TAOBAO_MERCHANT_CONFIG_PATH = Object.freeze(['taobaoMerchant', 'accounts']);
const DEFAULT_PROBE_TIMEOUT_MS = 6000;
const LOGIN_HELP_URL = 'https://open.taobao.com/';

function maskSecret(value) {
  const text = String(value ?? '');
  if (text.length <= 8) return '••••••';
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}

function sanitizeId(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function missingCredentials(account) {
  const missing = [];
  if (cleanText(account?.appKey) === '') missing.push('appKey');
  if (cleanText(account?.appSecret) === '') missing.push('appSecret');
  if (cleanText(account?.sessionKey) === '') missing.push('sessionKey');
  return missing;
}

function withTimeoutSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    cancel: () => clearTimeout(timer),
  };
}

export function createTaobaoMerchantAccounts({
  accounts = [],
  createClient,
  now = Date.now,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const flows = new Map();
  const shopCache = new Map();

  function findAccount(accountId) {
    return accounts.find((account) => account.id === accountId) ?? null;
  }

  function uniqueAccountId(shop, sellerNick, appKey, existingId = null) {
    if (existingId) return existingId;
    const source = sellerNick || shop?.nick || shop?.title || '';
    const suffix = (sanitizeId(source) || sanitizeId(appKey) || 'main').slice(-8);
    const base = `taobao-merchant-${suffix}`;
    let candidate = base;
    let index = 2;
    while (accounts.some((account) => account.id === candidate)) {
      candidate = `${base}-${index}`;
      index += 1;
    }
    return candidate;
  }

  function describe(accountId) {
    const account = findAccount(accountId);
    if (!account) return { id: accountId, label: accountId, detail: '账号不存在' };
    const shop = shopCache.get(accountId);
    const shopName = shop?.title || shop?.nick || cleanText(account.sellerNick) || '未识别店铺';
    return {
      id: account.id,
      label: account.label ?? '淘宝商家',
      detail: `AppKey: ${maskSecret(account.appKey)} · 店铺: ${shopName}`,
    };
  }

  async function probe(account) {
    const client = createClient(account);
    const timeout = withTimeoutSignal(probeTimeoutMs);
    try {
      const shop = await client.shopGet({ signal: timeout.signal });
      return { ok: true, shop };
    } catch (error) {
      return { ok: false, error };
    } finally {
      timeout.cancel();
    }
  }

  async function status(accountId) {
    const account = findAccount(accountId);
    if (!account) return { state: 'unknown', detail: '账号不存在' };
    const missing = missingCredentials(account);
    if (missing.length > 0) {
      return { state: 'expired', detail: `配置缺少 ${missing.join(' / ')}` };
    }
    const result = await probe(account);
    if (result.ok) {
      shopCache.set(accountId, result.shop);
      const shopName = result.shop?.title || result.shop?.nick;
      return {
        state: 'online',
        detail: shopName ? `店铺：${shopName}` : '淘宝开放平台鉴权通过',
      };
    }
    const error = result.error;
    if (error?.code === 'ABORTED' || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return { state: 'unknown', detail: '连接淘宝开放平台超时' };
    }
    if (error?.authFailed) {
      return { state: 'expired', detail: error.message || '淘宝开放平台会话无效' };
    }
    return { state: 'offline', detail: `连接淘宝开放平台失败：${error?.message ?? '未知错误'}` };
  }

  function configPath() {
    return [...TAOBAO_MERCHANT_CONFIG_PATH];
  }

  async function logout(accountId) {
    shopCache.delete(accountId);
  }

  function flowResponse(flow) {
    return {
      flowId: flow.flowId,
      kind: 'form',
      state: flow.state,
      ...(flow.message ? { message: flow.message } : {}),
      ...(flow.result ? { result: flow.result } : {}),
    };
  }

  function fieldsFor(existing) {
    return [
      {
        name: 'appKey',
        label: 'AppKey',
        type: 'text',
        required: !existing,
        ...(existing?.appKey ? { placeholder: maskSecret(existing.appKey) } : {}),
        help: '淘宝开放平台 → 应用管理 → 我的应用 → AppKey。',
      },
      {
        name: 'appSecret',
        label: 'AppSecret',
        type: 'password',
        required: !existing,
        ...(existing?.appSecret ? { placeholder: maskSecret(existing.appSecret) } : {}),
        help: '同一应用的 AppSecret；只写入本机 allbot.config.json。',
      },
      {
        name: 'sessionKey',
        label: 'SessionKey',
        type: 'password',
        required: !existing,
        ...(existing?.sessionKey ? { placeholder: maskSecret(existing.sessionKey) } : {}),
        help: '店铺授权（OAuth）后得到的 session key；店铺类接口需要它。',
      },
      {
        name: 'sellerNick',
        label: '店铺主账号昵称（可选）',
        type: 'text',
        required: false,
        ...(existing?.sellerNick ? { placeholder: existing.sellerNick } : {}),
        help: 'taobao.shop.get 的 nick 参数；不填则使用当前授权会话对应的店铺。',
      },
      {
        name: 'gateway',
        label: '网关地址（可选）',
        type: 'url',
        required: false,
        placeholder: existing?.gateway || DEFAULT_GATEWAY,
        help: '默认 https://eco.taobao.com/router/rest，一般无需修改。',
      },
    ];
  }

  function loginStart({ accountId = null } = {}) {
    const existing = accountId ? findAccount(accountId) : null;
    const flowId = `taobao-merchant-${randomUUID()}`;
    flows.set(flowId, {
      flowId,
      accountId,
      state: 'pending',
      createdAt: now(),
      existing,
    });
    return {
      flowId,
      kind: 'form',
      state: 'pending',
      title: existing ? `重新登录 ${existing.id}` : '绑定淘宝商家（官方开放平台）',
      instructions: '在淘宝开放平台创建应用并完成店铺授权，复制 AppKey / AppSecret / SessionKey。官方开放平台不提供买家私信收发接口，本渠道仅同步店铺与订单经营事件。',
      helpUrl: LOGIN_HELP_URL,
      fields: fieldsFor(existing),
    };
  }

  function loginPoll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期' };
    }
    return flowResponse(flow);
  }

  async function loginSubmit(flowId, values = {}) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期' };
    }

    const pick = (name) => {
      const provided = cleanText(values[name]);
      return provided || cleanText(flow.existing?.[name]);
    };
    const appKey = pick('appKey');
    const appSecret = pick('appSecret');
    const sessionKey = pick('sessionKey');
    const sellerNick = pick('sellerNick');
    const gateway = pick('gateway') || DEFAULT_GATEWAY;
    if (appKey === '' || appSecret === '' || sessionKey === '') {
      flow.state = 'failed';
      flow.message = '缺少 AppKey / AppSecret / SessionKey；首次绑定必须全部填写';
      return flowResponse(flow);
    }

    const probeAccount = {
      ...(flow.existing ?? {}),
      id: flow.existing?.id ?? 'probe',
      appKey,
      appSecret,
      sessionKey,
      sellerNick,
      gateway,
    };
    const probed = await probe(probeAccount);
    if (!probed.ok) {
      const detail = String(probed.error?.message ?? '');
      flow.state = 'failed';
      flow.message = probed.error?.authFailed || /session|app.?key|sign|invalid/i.test(detail)
        ? `淘宝开放平台鉴权失败：${detail.slice(0, 120) || 'AppKey / AppSecret / SessionKey 无效'}`
        : (probed.error?.code === 'ABORTED'
          ? '连接淘宝开放平台超时，请稍后重试'
          : `连接淘宝开放平台失败：${detail.slice(0, 120) || '鉴权未通过'}`);
      return flowResponse(flow);
    }

    const shop = probed.shop;
    const account = {
      ...(flow.existing ?? {}),
      id: uniqueAccountId(shop, sellerNick, appKey, flow.existing?.id ?? null),
      appKey,
      appSecret,
      sessionKey,
      sellerNick,
      gateway,
      ...(shop?.title ? { label: String(shop.title) } : {}),
    };
    shopCache.set(account.id, shop);
    flow.state = 'success';
    flow.message = undefined;
    flow.result = { config: { path: configPath(), account } };
    return flowResponse(flow);
  }

  function loginCancel(flowId) {
    flows.delete(flowId);
  }

  return {
    describe,
    status,
    configPath,
    logout,
    login: {
      start: loginStart,
      poll: loginPoll,
      submit: loginSubmit,
      cancel: loginCancel,
    },
  };
}
