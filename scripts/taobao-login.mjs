#!/usr/bin/env node
// 打开 Chrome/Edge 登录 taobao.com，自动抓取 Cookie 并调用 catbus 保存淘宝登录态。
// 只用 Node 自带 WebSocket/fetch；不引入第三方依赖，也不打印 Cookie 内容。
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveWindowsCommand } from '../packages/provider-catbus/src/client.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TEMP_DIR = join(ROOT, 'temp');
const DEFAULT_TIMEOUT_SECONDS = 600;
const LOGIN_URL = 'https://www.taobao.com/';

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function parseArgs(argv) {
  const options = {
    account: 'rpa',
    binPath: 'catbus',
    browser: null,
    profile: null,
    timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000,
    keepOpen: false,
    keepProfile: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--account':
        options.account = value();
        break;
      case '--binPath':
        options.binPath = value();
        break;
      case '--browser':
        options.browser = value();
        break;
      case '--profile':
        options.profile = value();
        break;
      case '--timeout': {
        const seconds = Number(value());
        if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('--timeout 必须是正数秒');
        options.timeoutMs = seconds * 1000;
        break;
      }
      case '--keep-open':
        options.keepOpen = true;
        break;
      case '--keep-profile':
        options.keepProfile = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function printHelp() {
  process.stdout.write([
    '用法：node scripts/taobao-login.mjs [选项]',
    '',
    '打开 Chrome/Edge 登录 taobao.com，自动抓取 Cookie 并调用 catbus 保存登录态。',
    '脚本不会打印 Cookie；退出码 0 表示 catbus 登录成功。',
    '',
    '选项：',
    '  --account <name>   catbus 淘宝账号名，默认 rpa',
    '  --binPath <path>   catbus 可执行文件，默认 catbus',
    '  --browser <path>   指定 Chrome/Edge 可执行文件',
    '  --profile <dir>    临时浏览器 profile 目录',
    '  --timeout <秒>     等待登录时间，默认 600',
    '  --keep-open        成功后保持浏览器打开',
    '  --keep-profile     保留临时浏览器 profile（含 Cookie，默认清理）',
    '  --help             显示本帮助',
    '',
  ].join('\n'));
}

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

function findBrowser(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`找不到浏览器：${explicit}`);
    return explicit;
  }
  for (const candidate of browserCandidates()) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 Chrome/Edge；请用 --browser <路径> 指定可执行文件');
}

class CdpConnection {
  constructor(url) {
    this.nextId = 1;
    this.pending = new Map();
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolveOpen, rejectOpen) => {
      this.ws.addEventListener('open', () => resolveOpen(), { once: true });
      this.ws.addEventListener('error', () => rejectOpen(new Error('无法连接浏览器调试端口')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!message?.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message ?? 'CDP 调用失败'));
      else pending.resolve(message.result ?? {});
    });
    this.ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('浏览器调试连接已关闭'));
      this.pending.clear();
    });
  }

  async send(method, params = {}, timeoutMs = 15000) {
    await this.opened;
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectSend(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveSend(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectSend(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* 已关闭 */ }
  }
}

async function waitForDevTools(profileDir, child, timeoutMs = 20000) {
  const file = join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`浏览器启动失败（退出码 ${child.exitCode}）`);
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
      if (port && path) return { port: Number(port), wsUrl: `ws://127.0.0.1:${port}${path}` };
    }
    await sleep(200);
  }
  throw new Error('等待浏览器调试端口超时');
}

function cookieHeader(cookies) {
  return cookies
    .filter((cookie) => cookie?.name)
    .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
    .join('; ');
}

function cookieNames(header) {
  return header.split(';').map((part) => part.trim().split('=')[0]).filter(Boolean);
}

async function getCookies(browserCdp, port, state) {
  try {
    const result = await browserCdp.send('Storage.getCookies', {});
    if (Array.isArray(result.cookies)) return result.cookies;
  } catch {
    // 某些版本不支持浏览器级 Storage.getCookies，退回页面 target。
  }
  if (!state.pageCdp) {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
    const page = targets.find((target) => target.type === 'page');
    if (!page?.webSocketDebuggerUrl) throw new Error('找不到浏览器页面调试 target');
    state.pageCdp = new CdpConnection(page.webSocketDebuggerUrl);
    await state.pageCdp.send('Network.enable');
  }
  const result = await state.pageCdp.send('Network.getAllCookies');
  return Array.isArray(result.cookies) ? result.cookies : [];
}

async function waitForCookies({ browserCdp, port, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const state = { pageCdp: null };
  let lastState = '';
  while (Date.now() < deadline) {
    let cookies = [];
    try {
      cookies = await getCookies(browserCdp, port, state);
    } catch {
      // 浏览器可能还在启动或页面尚未建立；继续等待。
    }
    const taobaoCookies = cookies.filter((cookie) => /(^|\.)taobao\.com$/i.test(String(cookie.domain ?? '')));
    const header = cookieHeader(taobaoCookies);
    const names = cookieNames(header);
    if (names.includes('unb') && names.includes('cookie2')) {
      return { header, names, pageCdp: state.pageCdp };
    }
    const current = names.includes('unb') ? '已检测到登录 Cookie，等待完整…' : '等待浏览器登录…';
    if (current !== lastState) {
      process.stderr.write(`${current}\n`);
      lastState = current;
    }
    await sleep(2000);
  }
  throw new Error('等待登录超时');
}

function runCatbus(options, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolveRun) => {
    const resolved = resolveWindowsCommand(options.binPath);
    const command = resolved?.command ?? options.binPath;
    const prefix = resolved ? resolved.prefix : [];
    const child = spawn(command, [...prefix, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      let envelope = null;
      for (const line of stdout.split(/\r?\n/).reverse()) {
        try {
          envelope = JSON.parse(line);
          break;
        } catch {
          // 继续找上一行
        }
      }
      resolveRun({ code, envelope, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolveRun({ code: -1, envelope: null, stdout, stderr: error.message });
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  const browser = findBrowser(options.browser);
  mkdirSync(TEMP_DIR, { recursive: true });
  const profileDir = resolve(options.profile ?? join(TEMP_DIR, `taobao-login-${Date.now()}`));
  mkdirSync(profileDir, { recursive: true });

  process.stderr.write(`浏览器：${browser}\n`);
  process.stderr.write('正在打开淘宝登录页…\n');

  const child = spawn(browser, [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-default-apps',
    LOGIN_URL,
  ], { stdio: 'ignore' });

  let browserCdp = null;
  let pageCdp = null;
  try {
    const { port, wsUrl } = await waitForDevTools(profileDir, child);
    browserCdp = new CdpConnection(wsUrl);
    await browserCdp.send('Browser.getVersion');

    process.stderr.write(`请在弹出的浏览器里登录 ${LOGIN_URL}。\n`);
    process.stderr.write(`等待登录 Cookie，最多 ${Math.round(options.timeoutMs / 1000)} 秒…\n`);

    const login = await waitForCookies({ browserCdp, port, timeoutMs: options.timeoutMs });
    pageCdp = login.pageCdp;

    process.stderr.write(`已抓到淘宝 Cookie（字段：${login.names.join(', ')}），正在写入 catbus…\n`);
    const result = await runCatbus(options, [
      'taobao', 'auth', 'login',
      '--cookie', login.header,
      '-a', options.account,
      '-o', 'json',
    ]);
    if (result.code !== 0 || result.envelope?.ok === false) {
      const message = result.envelope?.error?.message ?? result.stderr.trim() ?? `catbus 退出码 ${result.code}`;
      throw new Error(`catbus 登录失败：${message}`);
    }

    const status = await runCatbus(options, [
      'taobao', 'auth', 'status',
      '-a', options.account,
      '-o', 'json',
    ]);
    const data = status.envelope?.data ?? {};
    if (status.envelope?.ok !== true || data.logged_in !== true) {
      throw new Error('catbus 登录后状态校验失败');
    }
    process.stdout.write(`${JSON.stringify({
      ok: true,
      account: options.account,
      user: data.user ?? null,
    })}\n`);
    return 0;
  } finally {
    if (!options.keepOpen) {
      if (browserCdp) {
        try { await browserCdp.send('Browser.close', {}, 3000); } catch { /* 浏览器可能已关闭 */ }
      }
      await sleep(500);
      try { child.kill(); } catch { /* 已退出 */ }
      if (!browserCdp) {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }
      if (!options.keepProfile) {
        try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* 浏览器仍占用文件 */ }
      }
    } else {
      process.stderr.write(`浏览器保持打开；临时 profile：${profileDir}\n`);
    }
    browserCdp?.close();
    pageCdp?.close();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`登录失败：${error.message}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  });
