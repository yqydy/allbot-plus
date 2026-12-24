// 钉钉账号接入：状态检测、可展示描述、表单登录与解绑清理。
// 只做平台侧探测与结果生成；写配置、热加载、脱敏由 server 的账号框架负责。
import { randomUUID } from 'node:crypto';
import { createDingtalkClient } from './client.js';

const AUTH_ERROR_PATTERN = /invalidClientIdOrSecret|invalid\.client|unauthorized\.client|authFailed/i;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;

const LOGIN_FIELDS = Object.freeze([
  {
    name: 'clientId',
    label: 'Client ID',
    type: 'text',
    required: true,
    help: '钉钉开放平台 → 应用开发 → 企业内部应用 → 凭证与基础信息。',
  },
  {
    name: 'clientSecret',
    label: 'Client Secret',
    type: 'password',
    required: true,
    help: '钉钉开放平台 → 应用开发 → 企业内部应用 → 凭证与基础信息。',
  },
  {
    name: 'robotCode',
    label: 'RobotCode（可选）',
    type: 'text',
    required: false,
    help: '可留空；收到消息后会自动记住。填了之后重启也能主动发群消息。',
  },
]);

function timeoutError() {
  const error = new Error('检测超时');
  error.code = 'TIMEOUT';
  return error;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    // 不能 unref：账号检测在测试/短生命周期进程里没有其他句柄，unref 会让超时永远不触发。
    timer = setTimeout(() => reject(timeoutError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function probeSignal(ms) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

function isAuthError(error) {
  return AUTH_ERROR_PATTERN.test(`${error?.code ?? ''} ${error?.message ?? ''}`);
}

function sanitizeId(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function createDingtalkAccounts({
  accounts,
  clientFor,
  createClient,
  forgetClient,
  conversations,
  getStreamState = null,
  now = Date.now,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const flows = new Map();
  // 应用没有 open_app_api_base / chat 授权时，后续会话不再重复请求群名接口。
  const groupTitleBlocked = new Set();

  function findAccount(accountId) {
    return accounts.find((account) => account.id === accountId) ?? null;
  }

  function uniqueAccountId(clientId, existingId = null) {
    if (existingId) return existingId;
    const suffix = sanitizeId(clientId).slice(-8) || 'main';
    const base = `dingtalk-${suffix}`;
    let candidate = base;
    let index = 2;
    while (accounts.some((account) => account.id === candidate && account.clientId !== clientId)) {
      candidate = `${base}-${index}`;
      index += 1;
    }
    return candidate;
  }

  function describe(accountId) {
    const account = findAccount(accountId);
    if (!account) return { id: accountId, label: accountId, detail: '账号不存在' };
    const detail = account.robotCode
      ? `RobotCode: ${account.robotCode}`
      : '钉钉 Stream（未填 robotCode）';
    return { id: account.id, label: account.label ?? account.id, detail };
  }

  async function status(accountId) {
    const account = findAccount(accountId);
    if (!account) return { state: 'unknown', detail: '账号不存在' };
    if (typeof account.clientId !== 'string' || account.clientId === ''
      || typeof account.clientSecret !== 'string' || account.clientSecret === '') {
      return { state: 'expired', detail: '配置文件缺少 Client ID / Client Secret' };
    }

    try {
      await withTimeout(
        clientFor(accountId).getAccessToken({ signal: probeSignal(probeTimeoutMs) }),
        probeTimeoutMs,
      );
      // access_token 只证明凭据有效；Stream 一旦有运行状态，就必须以它为准。
      if (typeof getStreamState === 'function') {
        const stream = getStreamState(accountId);
        if (stream && stream.state !== 'online') {
          return {
            state: 'unknown',
            detail: `access_token 有效；${stream.detail ?? 'Stream 未连接'}`,
          };
        }
      }
      return {
        state: 'online',
        detail: account.robotCode
          ? 'access_token 获取成功，Stream 已连接；群聊仅接收 @机器人 消息'
          : 'access_token 有效，Stream 已连接；缺少 robotCode，只能回复已收到的会话',
      };
    } catch (error) {
      // 按账号框架约定：6 秒内无法给出确定结论就返回 unknown，不猜测 offline。
      if (error?.code === 'TIMEOUT') return { state: 'unknown', detail: '检测超时' };
      if (isAuthError(error)) {
        return { state: 'expired', detail: `凭据失效：${error.code ?? 'authFailed'}` };
      }
      return { state: 'unknown', detail: String(error?.message ?? '检测失败').slice(0, 200) };
    }
  }

  // 历史会话补名：群聊可查官方 topapi；单聊没有按 conversationId 查昵称的官方接口。
  async function resolvePeerName(accountId, { kind, nativeId } = {}) {
    if (typeof nativeId !== 'string' || nativeId === '') return null;
    const key = `${accountId}|${nativeId}`;
    const state = conversations.get(key) ?? {};

    if (kind === 'group') {
      if (typeof state.title === 'string' && state.title.trim() !== '') return state.title;
      if (groupTitleBlocked.has(accountId)) return null;

      try {
        const founded = await withTimeout(
          clientFor(accountId).getGroupTitle({
            openConversationId: nativeId,
            signal: probeSignal(probeTimeoutMs),
          }),
          probeTimeoutMs,
        );
        if (founded?.ok && founded.title) {
          conversations.set(key, { ...state, title: founded.title });
          return founded.title;
        }
        if (/open_app_api_base|60011|errcode_88/i.test(`${founded?.code ?? ''} ${founded?.error ?? ''}`)) {
          groupTitleBlocked.add(accountId);
        }
      } catch {
        // 超时、网络失败、无 chat 授权都返回 null，不伪造名称。
      }
      return null;
    }

    if (kind === 'dm') {
      return typeof state.peerName === 'string' && state.peerName.trim() !== ''
        ? state.peerName
        : null;
    }

    return null;
  }

  function configPath() {
    return ['dingtalk', 'accounts'];
  }

  async function logout(accountId) {
    // Stream 没有平台侧登出接口；清理本地会话凭据与 token 缓存即可。
    for (const key of [...conversations.keys()]) {
      if (key.startsWith(`${accountId}|`)) conversations.delete(key);
    }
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

  function loginStart({ accountId = null } = {}) {
    const existing = accountId ? findAccount(accountId) : null;
    const flowId = `dingtalk-${randomUUID()}`;
    const flow = {
      flowId,
      accountId,
      state: 'pending',
      createdAt: now(),
      existing,
    };
    flows.set(flowId, flow);

    return {
      flowId,
      kind: 'form',
      state: 'pending',
      title: existing ? `重新登录 ${existing.id}` : '绑定钉钉账号',
      instructions: '打开钉钉开放平台 → 应用开发 → 企业内部应用 → 创建应用；在「凭证与基础信息」拿 Client ID / Client Secret，添加机器人能力、接收方式选 Stream，并发布上线。',
      helpUrl: 'https://open-dev.dingtalk.com/',
      fields: LOGIN_FIELDS.map((field) => {
        if (!existing) return field;
        if (field.name === 'clientId') {
          return {
            ...field,
            required: false,
            ...(existing.clientId ? { placeholder: existing.clientId } : {}),
            help: '留空沿用已保存的 Client ID；轮换时再填新值。',
          };
        }
        if (field.name === 'clientSecret') {
          return {
            ...field,
            required: false,
            placeholder: '已保存，留空沿用',
            help: '留空沿用已保存的 Client Secret；只有轮换密钥时才需要重新填写。',
          };
        }
        if (field.name === 'robotCode') {
          return {
            ...field,
            ...(existing.robotCode ? { placeholder: existing.robotCode } : {}),
            help: '留空沿用已保存值；收到消息后也会自动记住。',
          };
        }
        return field;
      }),
    };
  }

  function loginPoll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期' };
    }
    return flowResponse(flow);
  }

  function submittedFlow(flow) {
    // result 里的 clientSecret 只交给 server 写配置；server 不会把 result 返回页面。
    return flowResponse(flow);
  }

  async function loginSubmit(flowId, values = {}) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期' };
    }

    const providedId = typeof values.clientId === 'string' ? values.clientId.trim() : '';
    const providedSecret = typeof values.clientSecret === 'string' ? values.clientSecret.trim() : '';
    // 重新登录可留空：沿用配置里已保存的凭据；首次绑定仍必须填写。
    const clientId = providedId || (flow.existing?.clientId ?? '');
    const clientSecret = providedSecret || (flow.existing?.clientSecret ?? '');
    if (clientId === '' || clientSecret === '') {
      flow.state = 'failed';
      flow.message = '缺少 Client ID 或 Client Secret；首次绑定必须填写';
      return submittedFlow(flow);
    }

    const inputRobotCode = typeof values.robotCode === 'string' ? values.robotCode.trim() : '';
    // 留空也沿用已保存的 robotCode，避免一键重新登录把主动发送能力清掉。
    const robotCode = inputRobotCode !== '' ? inputRobotCode : (flow.existing?.robotCode ?? '');
    const probeAccount = {
      ...(flow.existing ?? {}),
      id: flow.existing?.id ?? 'probe',
      clientId,
      clientSecret,
      robotCode,
      apiBase: flow.existing?.apiBase ?? '',
    };

    try {
      const client = createClient
        ? createClient(probeAccount)
        : createDingtalkClient({ account: probeAccount });
      await withTimeout(
        client.getAccessToken({ signal: probeSignal(probeTimeoutMs) }),
        probeTimeoutMs,
      );
    } catch (error) {
      flow.state = 'failed';
      flow.message = error?.code === 'TIMEOUT'
        ? '连接钉钉超时，请稍后重试'
        : isAuthError(error)
          ? 'Client ID 或 Client Secret 无效'
          : `连接钉钉失败：${String(error?.message ?? '未知错误').slice(0, 160)}`;
      return submittedFlow(flow);
    }

    const account = {
      ...(flow.existing ?? {}),
      id: uniqueAccountId(clientId, flow.existing?.id ?? null),
      clientId,
      clientSecret,
      robotCode,
      apiBase: flow.existing?.apiBase ?? '',
    };

    flow.state = 'success';
    flow.message = undefined;
    flow.result = { config: { path: configPath(), account } };
    return submittedFlow(flow);
  }

  function loginCancel(flowId) {
    flows.delete(flowId);
  }

  return {
    describe,
    status,
    resolvePeerName,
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
