// KOOK 账号接入：Bot Token 表单绑定、探测与状态。
// 写配置、热加载、脱敏由 server 的账号框架负责；这里只做平台侧探测与结果生成。
import { randomUUID } from 'node:crypto';

const DEFAULT_BASE_URL = 'https://www.kookapp.cn';
const DEFAULT_PROBE_TIMEOUT_MS = 6000;
const LOGIN_HELP_URL = 'https://developer.kookapp.cn/';

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('检测超时');
      error.code = 'TIMEOUT';
      reject(error);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function maskToken(token) {
  const value = String(token ?? '');
  if (value.length <= 8) return '••••••';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function sanitizeId(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function createKookAccounts({
  accounts = [],
  clientFor,
  createClient,
  forgetClient,
  now = Date.now,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const flows = new Map();

  function findAccount(accountId) {
    return accounts.find((account) => account.id === accountId) ?? null;
  }

  function uniqueAccountId(user, token, existingId = null) {
    if (existingId) return existingId;
    const suffix = sanitizeId(user?.username || user?.id).slice(-8) || 'main';
    const base = `kook-${suffix}`;
    let candidate = base;
    let index = 2;
    while (accounts.some((account) => account.id === candidate && account.token !== token)) {
      candidate = `${base}-${index}`;
      index += 1;
    }
    return candidate;
  }

  function describe(accountId) {
    const account = findAccount(accountId);
    if (!account) return { id: accountId, label: accountId, detail: '账号不存在' };
    return {
      id: account.id,
      label: account.label ?? 'KOOK',
      detail: `Bot Token: ${maskToken(account.token)} · ${account.baseUrl || DEFAULT_BASE_URL}`,
    };
  }

  async function status(accountId) {
    const account = findAccount(accountId);
    if (!account) return { state: 'unknown', detail: '账号不存在' };
    if (typeof account.token !== 'string' || account.token.trim() === '') {
      return { state: 'expired', detail: '配置缺少 Bot Token' };
    }
    try {
      if (clientFor(accountId)?.isAuthenticated?.()) {
        return { state: 'online', detail: 'KOOK 网关已连接' };
      }
    } catch {
      // 客户端尚未创建时按未知处理
    }
    return { state: 'unknown', detail: '网关尚未连接（serve 启动后会自动连接）' };
  }

  function configPath() {
    return ['kook', 'accounts'];
  }

  async function logout(accountId) {
    forgetClient?.(accountId);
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
        name: 'token',
        label: 'Bot Token',
        type: 'password',
        required: !existing,
        ...(existing ? { placeholder: maskToken(existing.token) } : {}),
        help: 'KOOK 开发者中心 → 应用 → 机器人 → Bot Token。',
      },
      {
        name: 'baseUrl',
        label: 'API 地址（可选）',
        type: 'text',
        required: false,
        placeholder: existing?.baseUrl || DEFAULT_BASE_URL,
        help: '默认即可；只有私有化部署才需要改。',
      },
    ];
  }

  function loginStart({ accountId = null } = {}) {
    const existing = accountId ? findAccount(accountId) : null;
    const flowId = `kook-${randomUUID()}`;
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
      title: existing ? `重新登录 ${existing.id}` : '绑定 KOOK 机器人',
      instructions: 'KOOK 开发者中心 → 新建应用 → 机器人 → 复制 Bot Token；在「消息过滤」中开启频道与私聊消息事件，并生成邀请链接把机器人加入服务器。',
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

  async function probe(account) {
    const client = createClient(account);
    try {
      const user = await withTimeout(client.loadMe(), probeTimeoutMs);
      return { ok: true, user };
    } catch (error) {
      return { ok: false, error };
    } finally {
      try {
        client.close();
      } catch {
        // 探测客户端还没有连接
      }
    }
  }

  async function loginSubmit(flowId, values = {}) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期' };
    }

    const providedToken = typeof values.token === 'string' ? values.token.trim() : '';
    const token = providedToken || (flow.existing?.token ?? '');
    if (token === '') {
      flow.state = 'failed';
      flow.message = '缺少 Bot Token；首次绑定必须填写';
      return flowResponse(flow);
    }

    const providedBaseUrl = typeof values.baseUrl === 'string' ? values.baseUrl.trim() : '';
    const baseUrl = providedBaseUrl || (flow.existing?.baseUrl ?? DEFAULT_BASE_URL);
    const probeAccount = {
      ...(flow.existing ?? {}),
      id: flow.existing?.id ?? 'probe',
      token,
      baseUrl,
    };

    const probed = await probe(probeAccount);
    if (!probed.ok) {
      const detail = String(probed.error?.message ?? '');
      flow.state = 'failed';
      flow.message = probed.error?.authFailed || /4010[0-3]|token|鉴权/i.test(detail)
        ? 'Bot Token 无效或已过期'
        : (probed.error?.code === 'TIMEOUT'
          ? '连接 KOOK 超时，请稍后重试'
          : `连接 KOOK 失败：${detail.slice(0, 160) || '鉴权未通过'}`);
      return flowResponse(flow);
    }

    const account = {
      ...(flow.existing ?? {}),
      id: uniqueAccountId(probed.user, token, flow.existing?.id ?? null),
      token,
      baseUrl,
    };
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
