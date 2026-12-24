// 页面内登录流程：优先复用 scripts/weibo-web-login.mjs 的 CDP 浏览器登录，
// 无法拉起浏览器时退回 Cookie 表单。provider 只返回账号对象，真实配置由框架写回。
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  buildLoginAccount,
  chooseAccountId,
  cookieOf,
  DEFAULT_SOURCE,
  probeAccount,
  WEIBO_WEB_CONFIG_PATH,
} from './account.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_SCRIPT = join(ROOT, 'scripts', 'weibo-web-login.mjs');
const DEFAULT_TEMP = join(ROOT, 'temp');
const DEFAULT_LOG_DIR = join(ROOT, 'logs');
const FLOW_TTL_MS = 5 * 60 * 1000;
// 必须短于共享层 5 分钟的 flow TTL，给 poll/写配置留出时间，避免刚登录成功就被判超时。
const DEFAULT_BROWSER_TIMEOUT_SECONDS = 240;

function browserCandidates() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      candidates.push(join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    candidates.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    candidates.push('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
    candidates.push('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
    candidates.push('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push('/usr/bin/google-chrome');
    candidates.push('/usr/bin/chromium');
    candidates.push('/usr/bin/chromium-browser');
    candidates.push('/usr/bin/microsoft-edge');
  }
  return candidates;
}

function defaultHasBrowser() {
  return browserCandidates().some((candidate) => candidate && existsSync(candidate));
}

function readTempAccount(path) {
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    const accounts = config?.weibo?.web?.accounts;
    if (!Array.isArray(accounts)) return null;
    return accounts.find((account) => account && typeof account.cookie === 'string' && account.cookie !== '') ?? null;
  } catch {
    return null;
  }
}

function defaultKillChild(child, spawnImpl) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    try {
        spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      return;
    } catch {
      // 退回 child.kill
    }
  }
  try {
    child.kill?.('SIGTERM');
  } catch {
    // 已退出
  }
}

export function createAccountLogin({ accounts = [], deps = {} } = {}) {
  const flows = new Map();
  const spawnImpl = deps.spawnImpl ?? nodeSpawn;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const tempDir = deps.tempDir ?? DEFAULT_TEMP;
  const logDir = deps.logDir ?? DEFAULT_LOG_DIR;
  const scriptPath = deps.loginScriptPath ?? DEFAULT_SCRIPT;
  const loginMode = deps.loginMode ?? 'auto';
  const hasBrowser = deps.hasBrowser ?? defaultHasBrowser;
  const killChild = deps.killChild ?? ((child) => defaultKillChild(child, spawnImpl));
  const statusTimeoutMs = deps.statusTimeoutMs ?? 6000;
  const browserTimeoutSeconds = deps.browserTimeoutSeconds ?? DEFAULT_BROWSER_TIMEOUT_SECONDS;
  const apiOrigin = deps.apiOrigin;
  const source = deps.source ?? DEFAULT_SOURCE;

  function accountIds() {
    return accounts.map((account) => account.id);
  }

  function browserAvailable() {
    if (loginMode === 'form') return false;
    if (loginMode === 'browser') return true;
    return existsSync(scriptPath) && hasBrowser();
  }

  function cleanup(flow) {
    if (!flow) return;
    killChild(flow.child);
    if (flow.tempConfig) rmSync(flow.tempConfig, { force: true });
    if (flow.profileDir) rmSync(flow.profileDir, { recursive: true, force: true });
    flows.delete(flow.flowId);
  }

  function lastLogLine(text) {
    const lines = String(text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const last = lines[lines.length - 1] ?? '';
    return last.replace(/^登录失败[:：]\s*/, '').slice(0, 160);
  }

  function startForm({ accountId }) {
    const flowId = randomUUID();
    flows.set(flowId, {
      flowId,
      kind: 'form',
      accountId,
      startedAt: now(),
      state: 'pending',
    });
    return {
      flowId,
      kind: 'form',
      state: 'pending',
      title: '微博好友私信登录',
      instructions: '从已登录 weibo.com 的浏览器复制完整 Cookie（含 SUB / SUBP / SCF），粘贴到下方。',
      fields: [{
        name: 'cookie',
        label: '微博 Cookie',
        type: 'password',
        required: true,
        placeholder: 'SUB=...; SUBP=...; SCF=...',
        help: '只写入 allbot.config.json，不会在页面或接口中回显。',
      }],
    };
  }

  function startBrowser({ accountId }) {
    const flowId = randomUUID();
    mkdirSync(tempDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });
    const tempConfig = join(tempDir, `weibo-web-login-${flowId}.json`);
    const profileDir = join(tempDir, `weibo-web-login-profile-${flowId}`);
    const logPath = join(logDir, `weibo-web-login-${flowId}.log`);
    let child;
    try {
      child = spawnImpl(process.execPath, [
        scriptPath,
        '--config', tempConfig,
        '--profile', profileDir,
        '--timeout', String(browserTimeoutSeconds),
        ], {
          cwd: ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
    } catch {
      rmSync(logPath, { force: true });
      return startForm({ accountId });
    }

    const flow = {
      flowId,
      kind: 'browser',
      accountId,
      child,
      tempConfig,
      profileDir,
      logPath,
      stderr: '',
      startedAt: now(),
      state: 'pending',
      error: null,
    };

    const appendLog = (chunk, isError = false) => {
      const text = String(chunk ?? '');
      if (isError) flow.stderr = (flow.stderr + text).slice(-4000);
      try { appendFileSync(logPath, text, 'utf8'); } catch { /* 目录被清理时不阻塞登录 */ }
    };

    child?.stdout?.on?.('data', (chunk) => appendLog(chunk, false));
    child?.stderr?.on?.('data', (chunk) => appendLog(chunk, true));
    child?.once?.('error', (error) => {
      flow.error = error?.message ?? '浏览器登录进程启动失败';
      appendLog(`\n${flow.error}\n`, true);
    });
    flows.set(flowId, flow);

    const minutes = Math.max(1, Math.round(browserTimeoutSeconds / 60));
    return {
      flowId,
      kind: 'browser',
      state: 'pending',
      title: '微博好友私信登录',
      instructions: `已在服务端打开 Chrome（已尽量最大化）。请在新窗口完成微博登录，${minutes} 分钟内未完成会超时；失败详情见 ${logPath}。`,
      url: 'https://weibo.com',
      pollMs: 2000,
    };
  }

  async function start({ accountId = null } = {}) {
    return browserAvailable() ? startBrowser({ accountId }) : startForm({ accountId });
  }

  async function poll(flowId) {
    const flow = flows.get(flowId);
    if (!flow) {
      return { flowId, state: 'expired', message: '登录流程已结束，请重新开始' };
    }
    if (flow.kind === 'form') {
      return { flowId, kind: 'form', state: 'pending', message: '请填写 Cookie 后提交' };
    }
    if (flow.canceled) {
      cleanup(flow);
      return { flowId, kind: 'browser', state: 'failed', message: '登录已取消' };
    }
    if (now() - flow.startedAt > FLOW_TTL_MS) {
      cleanup(flow);
      return { flowId, kind: 'browser', state: 'expired', message: '登录超时，请重新开始' };
    }

    const tempAccount = readTempAccount(flow.tempConfig);
    if (tempAccount) {
      const probe = await probeAccount({
        ...tempAccount,
        apiOrigin: tempAccount.apiOrigin ?? apiOrigin,
        source: tempAccount.source ?? source,
      }, {
        fetchImpl,
        timeoutMs: statusTimeoutMs,
      });
      if (probe.state === 'online') {
        const id = chooseAccountId({
          requestedId: flow.accountId,
          existingIds: accountIds(),
          uid: probe.profile.id,
        });
        const account = buildLoginAccount({
          accountId: id,
          cookie: cookieOf(tempAccount),
          profile: probe.profile,
          source: tempAccount.source ?? source,
        });
        cleanup(flow);
        return {
          flowId,
          kind: 'browser',
          state: 'success',
          result: {
            config: {
              path: [...WEIBO_WEB_CONFIG_PATH],
              account,
            },
          },
        };
      }
      if (probe.state === 'expired' || probe.state === 'offline') {
        // 浏览器可能已经登录，但 Cookie/接口状态还没生效；保持 pending 到 TTL。
        return {
          flowId,
          kind: 'browser',
          state: 'pending',
          message: '浏览器登录完成，正在确认 Cookie…',
        };
      }
    }

    if (flow.child && flow.child.exitCode !== null) {
      if (flow.child.exitCode !== 0 || flow.error) {
        const detail = flow.error ?? lastLogLine(flow.stderr);
        const message = detail
          ? `浏览器登录失败：${detail}`
          : '浏览器登录流程已退出，请重新开始或改用 Cookie 表单';
        cleanup(flow);
        return { flowId, kind: 'browser', state: 'failed', message };
      }
      return {
        flowId,
        kind: 'browser',
        state: 'pending',
        message: '浏览器登录进程已结束，正在确认 Cookie…',
      };
    }

    return { flowId, kind: 'browser', state: 'pending', message: '等待浏览器登录…' };
  }

  async function submit(flowId, values = {}) {
    const flow = flows.get(flowId);
    if (!flow || flow.kind !== 'form') {
      return { flowId, state: 'failed', message: '登录流程已结束' };
    }
    const cookie = cookieOf({ cookie: values.cookie });
    if (cookie === '') {
      flows.delete(flowId);
      return { flowId, kind: 'form', state: 'failed', message: '请粘贴微博 Cookie' };
    }
    const probe = await probeAccount({ cookie, apiOrigin, source }, {
      fetchImpl,
      timeoutMs: statusTimeoutMs,
    });
    if (probe.state !== 'online') {
      flows.delete(flowId);
      return {
        flowId,
        kind: 'form',
        state: 'failed',
        message: probe.state === 'expired' ? 'Cookie 无效或已过期' : '登录态检测失败，请稍后重试',
      };
    }
    const id = chooseAccountId({
      requestedId: flow.accountId,
      existingIds: accountIds(),
      uid: probe.profile.id,
    });
    const account = buildLoginAccount({
      accountId: id,
      cookie,
      profile: probe.profile,
      source,
    });
    flows.delete(flowId);
    return {
      flowId,
      kind: 'form',
      state: 'success',
      result: {
        config: {
          path: [...WEIBO_WEB_CONFIG_PATH],
          account,
        },
      },
    };
  }

  async function cancel(flowId) {
    const flow = flows.get(flowId);
    if (!flow) return;
    flow.canceled = true;
    cleanup(flow);
  }

  return { start, poll, submit, cancel };
}
