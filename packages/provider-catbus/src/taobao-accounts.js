// 淘宝千牛账号接入：在线状态、可展示描述、重新登录/绑定与解绑清理。
// 只做 catbus 命令与流程状态；写配置、热加载、脱敏由 packages/server/src/accounts.js 负责。
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveWindowsCommand } from './client.js';

const LOGIN_SCRIPT = fileURLToPath(new URL('../../../scripts/taobao-login.mjs', import.meta.url));

const PLATFORM = 'taobao';
const DEFAULT_PROBE_TIMEOUT_MS = 5500;
const SESSION_EXPIRED = /FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED|AUTH_EXPIRED|AUTH_REQUIRED|账号.*不存在/i;

function sanitize(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function parseEnvelope(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // 继续找上一行
    }
  }
  return null;
}

export function createTaobaoAccounts({
  accounts = [],
  binPath = 'catbus',
  spawnImpl = spawn,
  loginSpawnImpl = spawn,
  wakeState = () => ({ connected: false, registered: false }),
  stopWake = () => {},
  now = Date.now,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  loginTimeoutMs = 10 * 60 * 1000,
} = {}) {
  const flows = new Map();

  function findAccount(accountId) {
    return accounts.find((account) => account.id === accountId) ?? null;
  }

  function runCatbus(accountName, args, { account = null } = {}) {
    return new Promise((resolve) => {
      const command = account?.binPath ?? binPath;
      const prefix = account?.script ? [account.script, PLATFORM] : [PLATFORM];
      // Windows 上 catbus 通常是 .cmd shim，直接 spawn 会 ENOENT/EINVAL。
      const resolved = account?.script ? null : resolveWindowsCommand(command);
      const spawnCommand = resolved?.command ?? command;
      const spawnPrefix = resolved ? [...resolved.prefix, ...prefix] : prefix;
      let child;
      try {
        child = spawnImpl(spawnCommand, [...spawnPrefix, ...args, '-o', 'json', '-a', accountName], {
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
      } catch (error) {
        resolve({ ok: false, code: 'SPAWN', error: error.message });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      timer = setTimeout(() => {
        try { child.kill(); } catch { /* 已退出 */ }
        finish({ ok: false, code: 'TIMEOUT', error: '检测超时' });
      }, probeTimeoutMs);

      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
      child.once('error', (error) => finish({ ok: false, code: 'ERROR', error: error.message }));
      child.once('close', (code) => {
        const envelope = parseEnvelope(stdout);
        if (envelope?.ok === true) {
          finish({ ok: true, data: envelope.data ?? null });
          return;
        }
        const error = envelope?.error;
        finish({
          ok: false,
          code: error?.code ?? `EXIT_${code}`,
          error: error?.message ?? (stderr.trim() || `catbus 退出码 ${code}`),
        });
      });
    });
  }

  function authStatus(accountName, account = null) {
    return runCatbus(accountName, ['auth', 'status'], { account });
  }

  function describe(accountId) {
    const account = findAccount(accountId);
    if (!account) return { id: accountId, label: accountId, detail: '账号不存在' };
    return {
      id: account.id,
      label: account.label ?? account.account ?? account.id,
      detail: '淘宝千牛 · Cookie 登录',
    };
  }

  async function status(accountId) {
    const account = findAccount(accountId);
    if (!account) return { state: 'unknown', detail: '账号不存在' };

    const result = await authStatus(account.account ?? account.id, account);
    if (result.code === 'TIMEOUT') return { state: 'unknown', detail: '检测超时' };
    if (!result.ok) {
      if (SESSION_EXPIRED.test(`${result.code} ${result.error}`)) {
        return { state: 'expired', detail: `登录态失效：${result.code}` };
      }
      return { state: 'unknown', detail: String(result.error ?? '检测失败').slice(0, 200) };
    }
    if (result.data?.logged_in !== true) {
      return { state: 'expired', detail: 'catbus 登录态无效，请重新登录' };
    }

    const wake = wakeState(account.account ?? account.id);
    if (wake.connected) return { state: 'online', detail: 'IMPaaS 唤醒已连接' };
    if (wake.registered) return { state: 'offline', detail: '登录态有效，IMPaaS 未连接' };
    return { state: 'online', detail: 'Cookie 登录态有效（IMPaaS 未启动）' };
  }

  function configPath() {
    return ['catbus', 'accounts'];
  }

  async function logout(accountId) {
    const account = findAccount(accountId);
    const accountName = account?.account ?? accountId;
    stopWake(accountName);
    // 平台侧注销尽力而为；失败不影响框架删除配置条目。
    await runCatbus(accountName, ['auth', 'logout'], { account }).catch(() => {});
  }

  function uniqueCatbusName() {
    const used = new Set(accounts.map((account) => account.account ?? account.id));
    if (!used.has('default')) return 'default';
    let name = '';
    do {
      name = `taobao-${randomUUID().slice(0, 6)}`;
    } while (used.has(name));
    return name;
  }

  function uniqueAccountId(label) {
    if (!accounts.some((account) => account.id === 'taobao-main')) return 'taobao-main';
    const suffix = sanitize(label).slice(-8) || randomUUID().slice(0, 4);
    let candidate = `taobao-${suffix}`;
    let index = 2;
    while (accounts.some((account) => account.id === candidate)) {
      candidate = `taobao-${suffix}-${index}`;
      index += 1;
    }
    return candidate;
  }

  function flowResponse(flow) {
    return {
      flowId: flow.flowId,
      kind: flow.kind ?? 'browser',
      state: flow.state,
      ...(flow.message ? { message: flow.message } : {}),
      ...(flow.result ? { result: flow.result } : {}),
    };
  }

  function parseEnvelope(text) {
    const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(lines[index]);
      } catch {
        // 继续找上一行
      }
    }
    return null;
  }

  function loginStart({ accountId = null } = {}) {
    const existing = accountId
      ? findAccount(accountId)
      : (accounts.length === 1 ? accounts[0] : null);
    if (!existing && accounts.length > 1) {
      throw new Error('淘宝只支持一个登录态，无法确定要重新登录的账号');
    }
    const catbusName = existing?.account ?? uniqueCatbusName();
    const flow = {
      flowId: `taobao-${randomUUID()}`,
      kind: 'browser',
      accountId,
      catbusName,
      existing,
      state: 'pending',
      createdAt: now(),
      child: null,
      stdout: '',
      stderr: '',
      done: false,
      envelope: null,
      error: null,
    };
    flows.set(flow.flowId, flow);

    try {
      const child = loginSpawnImpl(process.execPath, [
        LOGIN_SCRIPT,
        '--account', catbusName,
        '--binPath', existing?.binPath ?? binPath,
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      flow.child = child;
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { flow.stdout += chunk; });
      child.stderr?.on('data', (chunk) => { flow.stderr += chunk; });
      child.once('error', (error) => {
        flow.done = true;
        flow.error = error.message;
      });
      child.once('close', (code) => {
        flow.done = true;
        flow.exitCode = code;
        flow.envelope = parseEnvelope(flow.stdout);
      });
      const timer = setTimeout(() => {
        if (!flow.done) {
          flow.timedOut = true;
          try { child.kill(); } catch { /* 已退出 */ }
        }
      }, loginTimeoutMs);
      timer.unref?.();
    } catch (error) {
      flows.delete(flow.flowId);
      throw error;
    }

    return {
      flowId: flow.flowId,
      kind: 'browser',
      state: 'pending',
      title: existing ? `重新登录 ${existing.id}` : '绑定淘宝账号',
      instructions: '已打开浏览器，请在页面里登录淘宝。登录成功后会自动抓取 Cookie、写入 catbus 并完成绑定，无需手动复制。',
      url: 'https://www.taobao.com/',
      pollMs: 2000,
    };
  }

  async function loginPoll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'browser', state: 'expired', message: '登录流程不存在或已过期' };
    }

    if (!flow.done) {
      flow.state = 'pending';
      flow.message = '浏览器登录中，登录完成后会自动绑定…';
      return flowResponse(flow);
    }

    if (flow.timedOut) {
      flow.state = 'expired';
      flow.message = '等待浏览器登录超时，请重新发起';
      flows.delete(flowId);
      return flowResponse(flow);
    }

    if (flow.envelope?.ok !== true) {
      flow.state = 'failed';
      flow.message = flow.envelope?.error
        ?? flow.error
        ?? (flow.stderr.trim().split(/\r?\n/).at(-1) || `淘宝登录脚本退出码 ${flow.exitCode}`);
      flows.delete(flowId);
      return flowResponse(flow);
    }

    const result = await authStatus(flow.catbusName, flow.existing);
    if (!result.ok || result.data?.logged_in !== true) {
      // 浏览器脚本已退出成功，catbus 登录态可能还没写完；保持 pending，别误判失败。
      flow.state = 'pending';
      flow.message = '浏览器登录完成，正在确认 catbus 登录态…';
      return flowResponse(flow);
    }

    const user = result.data.user ?? null;
    const account = {
      ...(flow.existing ?? {}),
      id: flow.existing?.id ?? uniqueAccountId(user?.name ?? flow.catbusName),
      platform: PLATFORM,
      account: flow.catbusName,
      ...(user?.name ? { label: String(user.name) } : {}),
    };
    flow.state = 'success';
    flow.message = undefined;
    flow.result = { config: { path: configPath(), account } };
    flows.delete(flowId);
    return flowResponse(flow);
  }

  function loginCancel(flowId) {
    const flow = flows.get(flowId);
    if (flow?.child && !flow.done) {
      try { flow.child.kill(); } catch { /* 已退出 */ }
    }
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
      cancel: loginCancel,
    },
  };
}
