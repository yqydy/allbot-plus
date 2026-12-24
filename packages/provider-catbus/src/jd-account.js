// 京东咚咚账号接入：只包装 catbus 的 auth login/status/logout。
// 配置写回、热加载、状态缓存都由 server 的 account manager 负责；这里不碰 allbot.config.json。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolveWindowsCommand } from './client.js';

const DEFAULT_STATUS_TIMEOUT_MS = 5000;
const DEFAULT_QR_WAIT_MS = 4000;
const DEFAULT_POLL_STATUS_TIMEOUT_MS = 2000;
const MAX_QR_BYTES = 512 * 1024;

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function stripAnsi(value) {
  return String(value ?? '').replace(/\x1b\[[0-9;]*m/g, '');
}

function invocation(binPath, account) {
  const command = account?.binPath ?? (account?.script ? process.execPath : binPath);
  const prefix = account?.script ? [account.script, 'jd'] : ['jd'];
  const resolved = account?.script ? null : resolveWindowsCommand(command);
  return {
    command: resolved?.command ?? command,
    prefix: resolved ? [...resolved.prefix, ...prefix] : prefix,
    accountArg: account?.account ?? account?.id ?? 'default',
  };
}

function lastJsonLine(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 继续找上一行
    }
  }
  return null;
}

function runJson({ binPath, account, args, timeoutMs, spawnImpl = spawn }) {
  return new Promise((resolve) => {
    const inv = invocation(binPath, account);
    let child;
    try {
      child = spawnImpl(inv.command, [...inv.prefix, ...args, '-a', inv.accountArg], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: error.message, error });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => finish({ code: null, stdout, stderr, error, timeout: timedOut }));
    child.once('close', (code) => finish({ code, stdout, stderr, timeout: timedOut }));
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* 已退出 */ }
      finish({ code: null, stdout, stderr, timeout: true });
    }, timeoutMs);
    timer.unref?.();
  });
}

// 从 catbus 登录输出里找二维码 PNG 路径：`[catbus] 二维码图片：C:\...\qrcode.png`
function qrPathFromOutput(output) {
  const match = /二维码图片[：:]\s*(.+?)\s*$/m.exec(stripAnsi(output));
  if (!match) return null;
  return match[1].replace(/^["']|["']$/g, '').trim();
}

function readQrImage(path) {
  if (!path || !existsSync(path)) return null;
  try {
    const buffer = readFileSync(path);
    if (buffer.length === 0 || buffer.length > MAX_QR_BYTES) return null;
    return `data:image/png;base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

export function createJdAccountAdapter({
  binPath = 'catbus',
  accounts = [],
  resolveAccount,
  spawnImpl = spawn,
  statusTimeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
  qrWaitMs = DEFAULT_QR_WAIT_MS,
  pollStatusTimeoutMs = DEFAULT_POLL_STATUS_TIMEOUT_MS,
} = {}) {
  if (typeof resolveAccount !== 'function') throw new Error('JD 账号适配器需要 resolveAccount');
  const describeCache = new Map();
  const flows = new Map();

  function withAccount(accountId, fn) {
    let account;
    try {
      account = resolveAccount(accountId);
    } catch {
      return null;
    }
    return fn(account);
  }

  async function probe(accountId) {
    const account = withAccount(accountId, (value) => value);
    if (!account) return { state: 'unknown', detail: '账号不存在' };
    const result = await runJson({
      binPath,
      account,
      args: ['auth', 'status', '-o', 'json'],
      timeoutMs: statusTimeoutMs,
      spawnImpl,
    });
    const envelope = lastJsonLine(result.stdout);
    const user = envelope?.data?.user;
    if (result.timeout) return { state: 'unknown', detail: '登录态检测超时' };
    if (envelope?.ok === true && envelope.data?.logged_in === true) {
      const label = user?.name || user?.id || accountId;
      describeCache.set(accountId, { label, detail: '京东咚咚 · 买家侧' });
      return {
        state: 'online',
        detail: user?.name ? `已登录：${user.name}` : '已登录',
        user: user ? { id: user.id ?? undefined, name: user.name ?? undefined } : undefined,
      };
    }
    if (envelope?.ok === true && envelope.data?.logged_in === false) {
      describeCache.set(accountId, { label: account.label ?? accountId, detail: '京东登录已失效' });
      return { state: 'expired', detail: '登录态已失效，请重新扫码' };
    }
    const code = envelope?.error?.code;
    const errorText = `${code ?? ''} ${envelope?.error?.message ?? ''}`;
    if (code === 'AUTH_REQUIRED' || code === 'AUTH_EXPIRED' || /FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED/i.test(errorText)) {
      describeCache.set(accountId, { label: account.label ?? accountId, detail: '京东登录已失效' });
      return { state: 'expired', detail: envelope?.error?.message ?? '登录态已失效' };
    }
    if (code === 'NETWORK') {
      return { state: 'offline', detail: envelope.error.message ?? '无法连接京东' };
    }
    if (result.error) return { state: 'offline', detail: result.error.message };
    return {
      state: 'unknown',
      detail: envelope?.error?.message ?? (result.stderr.trim() || '无法判断登录态'),
    };
  }

  async function status(accountId) {
    const result = await probe(accountId);
    const { user, ...publicResult } = result;
    return publicResult;
  }

  function describe(accountId) {
    const account = withAccount(accountId, (value) => value);
    const cached = describeCache.get(accountId);
    return {
      id: accountId,
      label: cached?.label ?? account?.label ?? account?.id ?? accountId,
      detail: cached?.detail ?? '京东咚咚 · 买家侧',
    };
  }

  function configPath() {
    return ['catbus', 'accounts'];
  }

  async function logout(accountId) {
    const account = withAccount(accountId, (value) => value);
    if (account) {
      await runJson({
        binPath,
        account,
        args: ['auth', 'logout'],
        timeoutMs: statusTimeoutMs,
        spawnImpl,
      });
    }
    describeCache.delete(accountId);
  }

  function chooseAccount(accountId) {
    if (accountId) {
      const account = resolveAccount(accountId);
      return { ...account };
    }
    const existing = accounts.find((item) => item?.platform === 'jd' || item?.id === 'jd-main');
    return existing
      ? { ...existing }
      : { id: 'jd-main', platform: 'jd', account: 'default' };
  }

  function publicFlow(flow) {
    return {
      flowId: flow.id,
      kind: flow.kind,
      state: flow.state,
      title: '京东咚咚登录',
      ...(flow.kind === 'qr'
        ? { instructions: '用京东 App 扫描二维码并确认登录', qr: flow.qr, pollMs: 1500 }
        : {
          instructions: `在终端运行 catbus jd auth login -a ${flow.account.account ?? 'default'} 完成扫码，然后点击「检测」`,
          pollMs: 2000,
        }),
    };
  }

  function cleanup(flow) {
    if (!flow) return;
    flows.delete(flow.id);
    try { flow.child?.kill(); } catch { /* 已退出 */ }
    flow.child = null;
  }

  function configAccount(flow, user) {
    const account = {
      ...flow.account,
      id: flow.account.id ?? 'jd-main',
      platform: 'jd',
      account: flow.account.account ?? 'default',
    };
    if (user?.id) account.selfId = user.id;
    return account;
  }

  function success(flow, probeResult) {
    const account = configAccount(flow, probeResult.user);
    describeCache.set(account.id, {
      label: probeResult.user?.name || probeResult.user?.id || account.id,
      detail: '京东咚咚 · 买家侧',
    });
    cleanup(flow);
    return {
      flowId: flow.id,
      kind: flow.kind,
      state: 'success',
      result: {
        config: {
          path: ['catbus', 'accounts'],
          account,
        },
      },
    };
  }

  function failure(flow, message) {
    cleanup(flow);
    return {
      flowId: flow.id,
      kind: flow.kind,
      state: 'failed',
      message: message || '京东登录失败',
    };
  }

  async function waitForQr(flow) {
    const deadline = Date.now() + qrWaitMs;
    while (Date.now() < deadline) {
      const path = qrPathFromOutput(flow.output());
      if (path) {
        const image = readQrImage(path);
        if (image) return { image };
      }
      if (flow.closed) return null;
      await delay(80);
    }
    return null;
  }

  async function waitForOnline(flow, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await probe(flow.account.id);
      if (result.state === 'online') return result;
      await delay(150);
    }
    return null;
  }

  async function start({ accountId = null } = {}) {
    const account = chooseAccount(accountId);
    const flowId = randomUUID();
    const inv = invocation(binPath, account);
    let child = null;
    let outputText = '';
    const flow = {
      id: flowId,
      account,
      child: null,
      kind: 'external',
      state: 'pending',
      qr: null,
      closed: false,
      exitCode: null,
      output: () => outputText,
    };
    flows.set(flowId, flow);

    try {
      child = spawnImpl(inv.command, [...inv.prefix, 'auth', 'login', '-a', inv.accountArg], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch {
      flow.kind = 'external';
      return publicFlow(flow);
    }

    flow.child = child;
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => { outputText += chunk; });
    child.stderr?.on('data', (chunk) => { outputText += chunk; });
    child.once('error', () => {
      flow.closed = true;
      flow.exitCode = null;
    });
    child.once('close', (code) => {
      flow.closed = true;
      flow.exitCode = code;
    });

    const qr = await waitForQr(flow);
    if (qr) {
      flow.kind = 'qr';
      flow.qr = qr;
      return publicFlow(flow);
    }

    // 登录进程在出二维码前就失败：直接返回 failed，不要伪装成 external 一直 pending。
    if (flow.closed && flow.exitCode !== 0) {
      const envelope = lastJsonLine(outputText);
      const message = envelope?.error?.message ?? '京东登录失败';
      cleanup(flow);
      return { flowId, kind: 'external', state: 'failed', message };
    }

    // 拿不到二维码图片时退回 external：保留流程让用户在本机登录，轮询 status 检测。
    flow.kind = 'external';
    try { child.kill(); } catch { /* 已退出 */ }
    flow.child = null;
    return publicFlow(flow);
  }

  async function poll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'external', state: 'failed', message: '登录流程已结束' };
    }

    if (!flow.closed) {
      const qr = qrPathFromOutput(flow.output());
      if (qr && !flow.qr) {
        const image = readQrImage(qr);
        if (image) {
          flow.kind = 'qr';
          flow.qr = { image };
        }
      }
      if (/已扫码/.test(stripAnsi(flow.output()))) flow.state = 'scanned';
    }

    const probeResult = await probe(flow.account.id);
    if (probeResult.state === 'online') return success(flow, probeResult);

    // external 流程没有子进程，靠轮询 auth status 判断；不能把“没有 child”当成失败。
    if (!flow.child) return publicFlow(flow);
    if (!flow.closed) return publicFlow(flow);

    if (flow.exitCode === 0) {
      // catbus 退出 0 后写登录态可能滞后，继续轮询到框架 TTL；只有明确失败才结束流程。
      if (/过期|expired/i.test(stripAnsi(flow.output()))) {
        return failure(flow, '二维码已过期，请重新登录');
      }
      flow.state = 'pending';
      return {
        flowId,
        kind: flow.kind,
        state: 'pending',
        message: '登录进程已结束，正在确认登录态…',
        pollMs: 1500,
      };
    }

    const envelope = lastJsonLine(flow.output());
    const message = envelope?.error?.message
      ?? (stripAnsi(flow.output()).trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '京东登录失败');
    return failure(flow, message);
  }

  async function cancel(flowId) {
    const flow = flows.get(flowId);
    if (!flow) return;
    cleanup(flow);
  }

  return {
    status,
    describe,
    configPath,
    logout,
    login: { start, poll, cancel },
  };
}
