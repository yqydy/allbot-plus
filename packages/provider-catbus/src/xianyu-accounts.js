// 闲鱼账号接入：catbus 登录态 / 会话探测 / 扫码登录 / 解绑。
// 只读 status/describe；配置写回、热加载、密钥脱敏由 server/src/accounts.js 统一处理。
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const CONFIG_PATH = ['catbus', 'accounts'];
const AUTH_TIMEOUT_MS = 2500;
const LOGIN_TTL_MS = 120_000;
const QR_WAIT_MS = 5000;

function text(value, max = 200) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, max);
}

function accountArg(account) {
  return String(account?.account ?? 'default');
}

function failureText(result) {
  return [
    result?.errorCode,
    result?.envelope?.error?.code,
    result?.error,
    result?.stderr,
  ].filter(Boolean).join(' ');
}

function mapFailure(result, where) {
  const value = failureText(result);
  if (/AUTH|LOGIN|FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED|登录|未登录|TOKEN_EXOIRED|TOKEN_EXPIRED|令牌/i.test(value)) {
    return { state: 'expired', detail: `${where}失效，需要重新登录` };
  }
  if (/RISK_CONTROL|FAIL_SYS_USER_VALIDATE|RGV587|滑块|风控|captcha/i.test(value)) {
    return { state: 'expired', detail: `${where}触发风控，需要完成滑块验证后重新登录` };
  }
  if (/NETWORK|网络|连接|超时|ECONN|ENOTFOUND/i.test(value)) {
    return { state: 'offline', detail: `${where}网络不可用` };
  }
  return { state: 'offline', detail: `${where}失败：${text(result?.error ?? '未知错误', 120) ?? '未知错误'}` };
}

function buildAccount(existing, id, catbusAccount, nickname) {
  const base = existing && typeof existing === 'object' ? { ...existing } : {};
  return {
    ...base,
    id,
    platform: 'xianyu',
    account: catbusAccount,
    ...(nickname ? { label: nickname, nickname } : {}),
    watchConversations: Array.isArray(base.watchConversations) ? base.watchConversations : [],
    lookbackMs: Number.isFinite(Number(base.lookbackMs)) ? Number(base.lookbackMs) : 0,
  };
}

export function createXianyuAccounts({
  list = [],
  resolveAccount,
  clientFor,
  runtimes = new Map(),
  logger = console,
} = {}) {
  const displayNames = new Map();
  const flows = new Map();

  function describe(accountId) {
    const account = resolveAccount(accountId);
    const label = displayNames.get(accountId)
      ?? account.label
      ?? account.nickname
      ?? account.name
      ?? account.account
      ?? account.id;
    return {
      id: account.id,
      label: text(label, 120) ?? account.id,
      detail: text(`catbus 账号 ${accountArg(account)}`, 200),
    };
  }

  async function status(accountId) {
    const account = resolveAccount(accountId);
    const client = clientFor(account);
    const arg = accountArg(account);

    const auth = await client.exec(['auth', 'status', '-a', arg, '-o', 'json'], { timeoutMs: AUTH_TIMEOUT_MS });
    if (auth?.timeout) return { state: 'unknown', detail: '登录态检测超时' };
    if (!auth?.ok) return mapFailure(auth, '登录态');
    const data = auth.envelope?.data ?? {};
    if (data.logged_in !== true) return { state: 'expired', detail: 'catbus 未登录或登录态失效' };

    const nickname = text(data.user?.name, 120);
    if (nickname) displayNames.set(accountId, nickname);

    // 优先用固定会话拉一条历史做真实探测；没有固定会话时退回 user get me。
    const conversationId = Array.isArray(account.watchConversations)
      ? account.watchConversations.find((id) => id !== null && id !== undefined && id !== '')
      : null;
    if (conversationId !== null && conversationId !== undefined) {
      const history = await client.history(String(conversationId), { limit: 1, timeoutMs: AUTH_TIMEOUT_MS });
      if (history?.timeout || history?.code === 'TIMEOUT') {
        return { state: 'unknown', detail: '会话探测超时' };
      }
      if (!history?.ok) return mapFailure(history, '会话探测');
      return {
        state: 'online',
        ...(nickname ? { detail: `已登录：${nickname}` } : { detail: 'catbus 登录态有效' }),
      };
    }

    const probe = await client.exec(['user', 'get', 'me', '-a', arg, '-o', 'json'], { timeoutMs: AUTH_TIMEOUT_MS });
    if (probe?.timeout) return { state: 'unknown', detail: '会话探测超时' };
    if (!probe?.ok) {
      if (probe?.errorCode === 'NOT_IMPLEMENTED') {
        return { state: 'online', detail: 'catbus 登录态有效' };
      }
      return mapFailure(probe, '会话探测');
    }
    const probedName = text(probe.envelope?.data?.name ?? probe.envelope?.data?.nick ?? nickname, 120);
    if (probedName) displayNames.set(accountId, probedName);
    return {
      state: 'online',
      ...(probedName ? { detail: `已登录：${probedName}` } : { detail: 'catbus 登录态有效' }),
    };
  }

  async function startLogin({ accountId = null } = {}) {
    const targetId = String(accountId ?? list[0]?.id ?? 'xianyu-main');
    const existing = list.find((item) => item.id === targetId) ?? null;
    const catbusAccount = accountArg(existing ?? {});
    const client = clientFor(existing ?? { id: targetId, platform: 'xianyu', account: catbusAccount });

    // 同一账号只保留一个登录子进程。
    for (const [id, flow] of flows) {
      if (flow.accountId === targetId) {
        flow.handle?.stop?.();
        flows.delete(id);
      }
    }

    const flowId = randomUUID();
    let qrImage = null;
    let qrPath = null;
    let resolveQr;
    const qrReady = new Promise((resolve) => {
      resolveQr = resolve;
    });

    const handle = client.startLogin({
      onLine: (line) => {
        if (qrPath || !line) return;
        const match = /二维码图片[：:]\s*(.+?\.png)\s*$/i.exec(line.trim());
        if (!match) return;
        qrPath = match[1].trim().replace(/^["']|["']$/g, '');
        try {
          qrImage = `data:image/png;base64,${readFileSync(qrPath).toString('base64')}`;
        } catch {
          qrImage = null;
        }
        resolveQr?.(qrImage);
      },
    });

    if (!handle?.child) {
      return {
        flowId,
        kind: 'external',
        state: 'failed',
        title: '闲鱼扫码登录',
        message: '无法启动 catbus 登录',
        instructions: `请在本机运行 catbus xianyu auth login -a ${catbusAccount}，完成后点“检测”`,
        pollMs: 2000,
      };
    }

    handle.child.once('close', () => resolveQr?.(qrImage));
    const deadline = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), QR_WAIT_MS);
      timer.unref?.();
    });
    await Promise.race([qrReady, deadline]);

    if (!qrImage) {
      handle.stop?.();
      return {
        flowId,
        kind: 'external',
        state: 'pending',
        title: '闲鱼扫码登录',
        instructions: `请在终端运行 catbus xianyu auth login -a ${catbusAccount}，完成后点“检测”`,
        pollMs: 2000,
      };
    }

    flows.set(flowId, {
      flowId,
      accountId: targetId,
      existing,
      catbusAccount,
      client,
      handle,
      startedAt: Date.now(),
      kind: 'qr',
    });

    return {
      flowId,
      kind: 'qr',
      state: 'pending',
      title: '闲鱼扫码登录',
      instructions: '用闲鱼 App 扫码并确认',
      qr: {
        image: qrImage,
        expiresAt: new Date(Date.now() + LOGIN_TTL_MS).toISOString(),
      },
      pollMs: 2000,
    };
  }

  async function poll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) return { flowId, kind: 'external', state: 'failed', message: '登录流程不存在' };

    if (Date.now() - flow.startedAt > LOGIN_TTL_MS) {
      flow.handle?.stop?.();
      flows.delete(flowId);
      return { flowId, kind: flow.kind, state: 'expired', message: '二维码已过期，请重新登录' };
    }

    const auth = await flow.client.exec(['auth', 'status', '-a', flow.catbusAccount, '-o', 'json'], {
      timeoutMs: AUTH_TIMEOUT_MS,
    });

    if (auth?.ok && auth.envelope?.data?.logged_in === true) {
      const nickname = text(auth.envelope.data.user?.name, 120);
      if (nickname) displayNames.set(flow.accountId, nickname);
      const account = buildAccount(flow.existing, flow.accountId, flow.catbusAccount, nickname);
      flow.handle?.stop?.();
      flows.delete(flowId);
      return {
        flowId,
        kind: flow.kind,
        state: 'success',
        result: { config: { path: [...CONFIG_PATH], account } },
      };
    }

    const failure = auth?.ok ? null : mapFailure(auth, '登录态');
    if (failure && /风控|滑块/.test(failure.detail)) {
      flow.handle?.stop?.();
      flows.delete(flowId);
      return { flowId, kind: flow.kind, state: 'failed', message: failure.detail };
    }
    if (auth?.timeout) {
      return { flowId, kind: flow.kind, state: 'pending', message: '正在检测登录状态', pollMs: 2000 };
    }
    if (flow.handle?.child && flow.handle.child.exitCode !== null) {
      if (flow.handle.child.exitCode !== 0) {
        flows.delete(flowId);
        return { flowId, kind: flow.kind, state: 'failed', message: '登录未完成，请重新扫码' };
      }
      // 退出 0 后状态可能稍晚写入；继续保持 pending，由框架 TTL 兜底。
      return {
        flowId,
        kind: flow.kind,
        state: 'pending',
        message: '登录进程已结束，正在确认登录态…',
        pollMs: 2000,
      };
    }
    return {
      flowId,
      kind: flow.kind,
      state: 'pending',
      ...(failure ? { message: failure.detail } : { message: '等待扫码确认' }),
      pollMs: 2000,
    };
  }

  function cancel(flowId) {
    const flow = flows.get(flowId);
    flow?.handle?.stop?.();
    flows.delete(flowId);
  }

  async function logout(accountId) {
    const runtime = runtimes.get(accountId);
    try { runtime?.stop?.(); } catch (error) { logger.error?.('停止闲鱼唤醒监听失败', error); }
    runtimes.delete(accountId);

    const account = resolveAccount(accountId);
    const client = clientFor(account);
    try {
      await client.exec(['auth', 'logout', '-a', accountArg(account), '-o', 'json'], { timeoutMs: 5000 });
    } catch (error) {
      logger.error?.('catbus 注销失败', error);
    }
  }

  return {
    status,
    describe,
    configPath: () => [...CONFIG_PATH],
    logout,
    login: { start: startLogin, poll, cancel },
  };
}
