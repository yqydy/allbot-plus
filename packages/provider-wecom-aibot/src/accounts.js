// 智能机器人账号接入：表单登录、状态检测与配置路径。
// 写配置、热加载、脱敏由 server 的账号框架负责；这里只做平台侧探测与结果生成。
import { randomUUID } from 'node:crypto';

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
const DEFAULT_PROBE_TIMEOUT_MS = 6000;
const LOGIN_HELP_URL = 'https://open.work.weixin.qq.com/help2/pc/21677';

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

function maskBotId(botId) {
  const value = String(botId ?? '');
  if (value.length <= 8) return '••••••';
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function sanitizeId(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function createWecomAibotAccounts({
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

  function uniqueAccountId(botId, existingId = null) {
    if (existingId) return existingId;
    const suffix = sanitizeId(botId).slice(-8) || 'main';
    const base = `wecom-aibot-${suffix}`;
    let candidate = base;
    let index = 2;
    while (accounts.some((account) => account.id === candidate && account.botId !== botId)) {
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
      label: account.label ?? '企业微信智能机器人',
      detail: `Bot ID: ${maskBotId(account.botId)} · ${account.wsUrl || DEFAULT_WS_URL}`,
    };
  }

  async function status(accountId) {
    const account = findAccount(accountId);
    if (!account) return { state: 'unknown', detail: '账号不存在' };
    if (typeof account.botId !== 'string' || account.botId === ''
      || typeof account.secret !== 'string' || account.secret === '') {
      return { state: 'expired', detail: '配置缺少 Bot ID / Secret' };
    }

    try {
      if (clientFor(accountId)?.isAuthenticated?.()) {
        return { state: 'online', detail: 'WebSocket 长连接已鉴权' };
      }
    } catch {
      // 客户端尚未创建时按未知处理
    }
    return { state: 'unknown', detail: '长连接尚未建立（serve 启动后会自动连接）' };
  }

  function configPath() {
    return ['wecomAibot', 'accounts'];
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
        name: 'botId',
        label: 'Bot ID',
        type: 'text',
        required: !existing,
        ...(existing ? { placeholder: maskBotId(existing.botId) } : {}),
        help: '创建时使用方式选「多人使用」并设置可使用成员；Bot ID 在配置完成后自动生成。',
      },
      {
        name: 'secret',
        label: 'Secret',
        type: 'password',
        required: !existing,
        ...(existing ? { placeholder: '已保存，留空沿用' } : {}),
        help: '只展示一次；丢失后在机器人配置页重新生成，旧值会立即失效。',
      },
      {
        name: 'wsUrl',
        label: '长连接地址（可选）',
        type: 'text',
        required: false,
        placeholder: existing?.wsUrl || DEFAULT_WS_URL,
        help: '默认即可；只有私有化部署才需要改。',
      },
    ];
  }

  function loginStart({ accountId = null } = {}) {
    const existing = accountId ? findAccount(accountId) : null;
    const flowId = `wecom-aibot-${randomUUID()}`;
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
      title: existing ? `重新登录 ${existing.id}` : '绑定企业微信智能机器人',
      instructions: '企业微信客户端 → 工作台 → 智能机器人 → 创建机器人 → 手动创建 → API 模式创建；使用方式选「多人使用」并设置可使用成员范围（默认共享创建者权限，请谨慎选择成员）；连接方式必须选「使用长连接」；不要开启个人授权（尤其「消息」授权），否则只有创建者能发消息。',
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
    const settled = new Promise((resolve) => {
      client.connect({
        onAuthenticated: () => resolve({ ok: true }),
      }).then((outcome) => resolve({ ok: false, outcome }));
    });
    try {
      return await withTimeout(settled, probeTimeoutMs);
    } finally {
      try {
        client.close();
      } catch {
        // 连接可能已经关闭
      }
    }
  }

  async function loginSubmit(flowId, values = {}) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期' };
    }

    const providedBotId = typeof values.botId === 'string' ? values.botId.trim() : '';
    const providedSecret = typeof values.secret === 'string' ? values.secret.trim() : '';
    const botId = providedBotId || (flow.existing?.botId ?? '');
    const secret = providedSecret || (flow.existing?.secret ?? '');
    if (botId === '' || secret === '') {
      flow.state = 'failed';
      flow.message = '缺少 Bot ID 或 Secret；首次绑定必须填写';
      return flowResponse(flow);
    }

    const providedWsUrl = typeof values.wsUrl === 'string' ? values.wsUrl.trim() : '';
    const wsUrl = providedWsUrl || (flow.existing?.wsUrl ?? '');
    const probeAccount = {
      ...(flow.existing ?? {}),
      id: flow.existing?.id ?? 'probe',
      botId,
      secret,
      wsUrl,
    };

    let probed;
    try {
      probed = await probe(probeAccount);
    } catch (error) {
      flow.state = 'failed';
      flow.message = error?.code === 'TIMEOUT'
        ? '连接企业微信超时，请稍后重试'
        : `连接企业微信失败：${String(error?.message ?? '未知错误').slice(0, 160)}`;
      return flowResponse(flow);
    }

    if (!probed.ok) {
      const detail = String(probed.outcome?.error?.message ?? '');
      flow.state = 'failed';
      flow.message = probed.outcome?.authFailed || /853000|invalid bot_id|invalid.*secret/i.test(detail)
        ? 'Bot ID 或 Secret 无效'
        : `连接企业微信失败：${detail.slice(0, 160) || '鉴权未通过'}`;
      return flowResponse(flow);
    }

    const account = {
      ...(flow.existing ?? {}),
      id: uniqueAccountId(botId, flow.existing?.id ?? null),
      botId,
      secret,
      wsUrl,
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
