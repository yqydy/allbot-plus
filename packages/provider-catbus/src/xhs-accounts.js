// 小红书账号接入：在线状态、可展示描述、解绑清理与扫码登录。
// 只做平台侧探测和登录流程；写 allbot.config.json、热加载与脱敏由 server 的账号框架负责。
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const PLATFORM = 'xhs';
const CONFIG_PATH = ['catbus', 'accounts'];
const DEFAULT_STATUS_TIMEOUT_MS = 5500;
const DEFAULT_QR_WAIT_MS = 8000;
const DEFAULT_LOGIN_TIMEOUT_MS = 180_000;
const MAX_QR_BYTES = 512 * 1024;
const QR_LINE = /二维码图片[：:]\s*(.+?\.png)\s*$/i;
const AUTH_ERROR = /AUTH_REQUIRED|AUTH_EXPIRED|FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED|未登录|登录态|已过期/i;

function sleep(ms) {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}

function accountNameOf(account) {
  return account?.account ?? account?.id ?? 'default';
}

function catbusHome(env) {
  return env?.CATBUS_HOME ? resolve(env.CATBUS_HOME) : join(homedir(), '.catbus');
}

function errorText(result) {
  return [
    result?.errorCode,
    result?.envelope?.error?.code,
    result?.error,
    result?.stderr,
  ].filter(Boolean).join(' ');
}

function mapProbeFailure(result) {
  const text = errorText(result);
  if (AUTH_ERROR.test(text)) {
    return { state: 'expired', detail: result?.envelope?.error?.message ?? '登录态失效，需要重新登录' };
  }
  if (/NETWORK|网络|连接|超时|ECONN|ENOTFOUND/i.test(text)) {
    return { state: 'offline', detail: result?.error ?? '网络不可用' };
  }
  return { state: 'unknown', detail: result?.error ?? '状态检测失败' };
}

export function createXhsAccounts({
  accounts = [],
  clientFor,
  templateAccount = null,
  now = Date.now,
  env = process.env,
  logger = { warn() {} },
  statusTimeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
  qrWaitMs = DEFAULT_QR_WAIT_MS,
  loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
} = {}) {
  const flows = new Map();

  function findAccount(accountId) {
    return accounts.find((account) => account.id === accountId) ?? null;
  }

  function defaultTarget() {
    return accounts.find((account) => account.platform === PLATFORM)
      ?? templateAccount
      ?? { id: 'xhs-main', platform: PLATFORM, account: 'default' };
  }

  async function probe(target) {
    const client = clientFor(target);
    const result = await client.exec(
      ['auth', 'status', '-a', accountNameOf(target), '-o', 'json'],
      { timeoutMs: statusTimeoutMs },
    );
    if (result?.timeout) return { state: 'unknown', detail: '检测超时' };
    if (!result?.ok) return mapProbeFailure(result);

    const data = result.envelope?.data ?? {};
    if (data.logged_in !== true) return { state: 'offline', detail: '未登录' };
    const expires = data.expires_at ? Date.parse(data.expires_at) : null;
    if (Number.isFinite(expires) && expires <= now()) {
      return { state: 'expired', detail: '登录态已过期', user: data.user ?? null };
    }
    return {
      state: 'online',
      detail: data.user?.name ? `已登录：${data.user.name}` : '已登录',
      user: data.user ?? null,
      expiresAt: data.expires_at ?? null,
    };
  }

  async function status(accountId) {
    const target = findAccount(accountId);
    if (!target) return { state: 'unknown', detail: '账号不存在' };
    const result = await probe(target);
    return { state: result.state, ...(result.detail ? { detail: result.detail } : {}) };
  }

  function describe(accountId) {
    const target = findAccount(accountId);
    if (!target) return { id: accountId, label: accountId, detail: '账号不存在' };
    const name = accountNameOf(target);
    return {
      id: target.id,
      label: target.label ?? target.id,
      detail: `catbus 账号 ${name}${target.selfId ? ` · 用户 ${target.selfId}` : ''}`,
    };
  }

  function configPath() {
    return [...CONFIG_PATH];
  }

  async function logout(accountId) {
    const target = findAccount(accountId);
    if (!target) return;
    const client = clientFor(target);
    try {
      const result = await client.exec(
        ['auth', 'logout', '-a', accountNameOf(target), '-o', 'json'],
        { timeoutMs: 5000 },
      );
      if (!result?.ok) {
        // 平台侧没有凭证时 catbus 也会报错；框架仍会删除配置条目。
        logger.warn?.(`[xhs] catbus auth logout 未成功：${result?.error ?? '未知错误'}`);
      }
    } catch (error) {
      logger.warn?.(`[xhs] catbus auth logout 失败：${error?.message ?? error}`);
    }
  }

  async function readQrImage(path) {
    try {
      const buffer = await readFile(path);
      if (buffer.length === 0 || buffer.length > MAX_QR_BYTES) return null;
      return `data:image/png;base64,${buffer.toString('base64')}`;
    } catch {
      return null;
    }
  }

  function cleanupFlow(flow) {
    if (!flow) return;
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    try { flow.handle?.stop?.(); } catch { /* 已退出 */ }
    flow.handle = null;
    flows.delete(flow.flowId);
  }

  async function waitForQr(flow) {
    const deadline = now() + qrWaitMs;
    while (!flow.qrPath && !flow.exited && now() < deadline) {
      await sleep(80);
    }

    if (!flow.qrPath) {
      const fallback = join(catbusHome(env), 'cache', PLATFORM, 'qrcode.png');
      try {
        const info = await stat(fallback);
        // 只接受本次登录开始后写入的 PNG，避免拿到上一次登录留下的旧二维码。
        if (info.mtimeMs >= flow.startedAt - 1000) flow.qrPath = fallback;
      } catch {
        // 没有 PNG 就回退 external
      }
    }

    if (flow.qrPath) {
      const image = await readQrImage(flow.qrPath);
      if (image) {
        flow.kind = 'qr';
        return {
          flowId: flow.flowId,
          kind: 'qr',
          state: 'pending',
          title: flow.existing ? `重新登录 ${flow.existing.id}` : '绑定小红书账号',
          instructions: '用小红书 App 扫码并确认；二维码过期后重新发起登录。',
          qr: {
            image,
            expiresAt: new Date(now() + loginTimeoutMs).toISOString(),
          },
          pollMs: 1500,
        };
      }
    }

    // 没有可用二维码图：停掉后台登录进程，让用户在终端自己登录，再用「检测」轮询。
    try { flow.handle?.stop?.(); } catch { /* 已退出 */ }
    flow.handle = null;

    if (flow.exited && flow.exitCode !== 0) {
      const expired = /过期|expired/i.test(flow.errorText ?? '');
      const result = {
        flowId: flow.flowId,
        kind: 'external',
        state: expired ? 'expired' : 'failed',
        message: flow.errorText ?? '登录失败',
        pollMs: 2000,
      };
      cleanupFlow(flow);
      return result;
    }

    flow.kind = 'external';
    return {
      flowId: flow.flowId,
      kind: 'external',
      state: 'pending',
      title: flow.existing ? `重新登录 ${flow.existing.id}` : '绑定小红书账号',
      instructions: `catbus 未提供二维码图片。请在终端运行 catbus xhs auth login -a ${flow.accountName} 扫码，完成后点「检测」。`,
      pollMs: 2000,
    };
  }

  async function loginStart({ accountId = null } = {}) {
    const existing = accountId ? findAccount(accountId) : null;
    const target = existing ?? defaultTarget();
    const accountName = accountNameOf(target);
    const flowId = `xhs-${randomUUID()}`;

    // 同一账号只保留一个登录子进程；新账号流程不互相清理。
    for (const flow of [...flows.values()]) {
      if (flow.accountId === accountId) cleanupFlow(flow);
    }

    const client = clientFor(target);
    const flow = {
      flowId,
      accountId: accountId ?? null,
      existing,
      target,
      accountName,
      startedAt: now(),
      handle: null,
      qrPath: null,
      exited: false,
      exitCode: null,
      errorText: null,
      timedOut: false,
      timer: null,
      kind: 'qr',
      exitZeroPolls: 0,
      lastLines: [],
    };

    const handle = client.startLogin({
      onLine: (line) => {
        if (!line) return;
        flow.lastLines.push(line);
        if (flow.lastLines.length > 20) flow.lastLines.shift();
        if (flow.qrPath) return;
        const match = QR_LINE.exec(line.trim());
        if (match) flow.qrPath = resolve(match[1].trim().replace(/^["']|["']$/g, ''));
      },
    });
    if (!handle?.child) {
      return {
        flowId,
        kind: 'external',
        state: 'failed',
        title: '小红书扫码登录',
        message: '无法启动 catbus 登录',
        instructions: `请在本机运行 catbus xhs auth login -a ${accountName}，完成后点「检测」`,
        pollMs: 2000,
      };
    }

    flow.handle = handle;
    flows.set(flowId, flow);
    handle.child.once('close', (code) => {
      flow.exited = true;
      flow.exitCode = code;
      const useful = flow.lastLines.filter((line) => !/[▄█▀]/.test(line) && !QR_LINE.test(line));
      flow.errorText = useful[useful.length - 1] ?? `catbus 退出码 ${code}`;
      if (flow.timer) {
        clearTimeout(flow.timer);
        flow.timer = null;
      }
    });

    flow.timer = setTimeout(() => {
      flow.timedOut = true;
      try { handle.stop?.(); } catch { /* 已退出 */ }
    }, Math.max(1, loginTimeoutMs));
    flow.timer.unref?.();

    return waitForQr(flow);
  }

  function uniqueAccountId(user) {
    const suffix = String(user?.id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(-8);
    const base = suffix ? `xhs-${suffix}` : 'xhs-main';
    if (!accounts.some((account) => account.id === base)) return base;
    let index = 2;
    while (accounts.some((account) => account.id === `${base}-${index}`)) index += 1;
    return `${base}-${index}`;
  }

  function buildAccount(flow, user) {
    const sameUser = user?.id
      ? accounts.find((account) => account.platform === PLATFORM
        && account.selfId
        && String(account.selfId) === String(user.id))
      : null;
    const base = flow.existing ?? sameUser ?? {};
    const id = flow.existing?.id ?? sameUser?.id ?? uniqueAccountId(user);
    const account = {
      ...base,
      id,
      platform: PLATFORM,
      account: flow.accountName,
      ...(user?.id ? { selfId: String(user.id) } : {}),
      ...(!base.label && user?.name ? { label: String(user.name) } : {}),
    };
    // 新账号没有现成的 catbus 启动参数时，从当前 xhs 账号复制，保证热加载后能直接启动。
    if (!base.id) {
      const target = flow.target ?? {};
      if (target.binPath !== undefined) account.binPath = target.binPath;
      if (target.script !== undefined) account.script = target.script;
    }
    return account;
  }

  async function loginPoll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'external', state: 'expired', message: '登录流程不存在或已过期' };
    }

    const result = await probe(flow.target);
    if (result.state === 'online') {
      const account = buildAccount(flow, result.user);
      const kind = flow.kind;
      cleanupFlow(flow);
      return {
        flowId,
        kind,
        state: 'success',
        result: { config: { path: configPath(), account } },
      };
    }

    if (flow.timedOut) {
      const kind = flow.kind;
      cleanupFlow(flow);
      return { flowId, kind, state: 'expired', message: '登录超时，请重新发起登录' };
    }

    if (flow.exited) {
      if (flow.exitCode !== 0) {
        const kind = flow.kind;
        const expired = /过期|expired/i.test(flow.errorText ?? '');
        cleanupFlow(flow);
        return {
          flowId,
          kind,
          state: expired ? 'expired' : 'failed',
          message: flow.errorText ?? '登录失败',
        };
      }
      // 退出 0 只代表登录子进程结束，catbus 写登录态可能滞后；保持 pending 到 TTL。
      if (/过期|expired/i.test(flow.errorText ?? '')) {
        const kind = flow.kind;
        cleanupFlow(flow);
        return { flowId, kind, state: 'expired', message: flow.errorText ?? '二维码已过期' };
      }
      flow.exitZeroPolls += 1;
      return {
        flowId,
        kind: flow.kind,
        state: 'pending',
        message: '登录进程已结束，正在确认登录态…',
        pollMs: 2000,
      };
    }

    return { flowId, kind: flow.kind, state: 'pending', pollMs: 2000 };
  }

  function loginCancel(flowId) {
    cleanupFlow(flows.get(flowId));
  }

  return {
    describe,
    status,
    configPath,
    logout,
    login: {
      start: loginStart,
      poll: loginPoll,
      cancel: loginCancel,
    },
  };
}
