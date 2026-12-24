#!/usr/bin/env node
// 打开 Chrome/Edge 登录 weibo.com，登录成功后自动抓取 Cookie 并写入 allbot.config.json。
// 只用 Node 自带 WebSocket/fetch；不引入第三方依赖，也不打印 Cookie 内容。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cookieHeaderFromJar,
  cookieNames,
  mergeWeiboWebAccount,
} from '../packages/provider-weibo-web/src/login.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TEMP_DIR = join(ROOT, 'temp');
const DEFAULT_CONFIG = './allbot.config.json';
const DEFAULT_ACCOUNT = 'weibo-friends';
const DEFAULT_TIMEOUT_SECONDS = 600;
const QUERY_URL = 'https://api.weibo.com/webim/query_primary_info.json?source=209678993';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function parseArgs(argv) {
  const options = {
    config: DEFAULT_CONFIG,
    account: DEFAULT_ACCOUNT,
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
      case '--config':
        options.config = value();
        break;
      case '--account':
        options.account = value();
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
    '用法：node scripts/weibo-web-login.mjs [选项]',
    '',
    '打开 Chrome/Edge 登录 weibo.com，自动抓取 Cookie 并写入 allbot.config.json。',
    '脚本不会打印 Cookie；退出码 0 表示登录成功且 Cookie 已通过 WebIM 验证。',
    '',
    '选项：',
    '  --config <path>    配置文件，默认 ./allbot.config.json',
    '  --account <id>     AllBot 账号 id，默认 weibo-friends',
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
    if (child.exitCode !== null) {
      throw new Error(`浏览器启动失败（退出码 ${child.exitCode}）`);
    }
    if (existsSync(file)) {
      const [port, path] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
      if (port && path) {
        return { port: Number(port), wsUrl: `ws://127.0.0.1:${port}${path}` };
      }
    }
    await sleep(200);
  }
  throw new Error('等待浏览器调试端口超时');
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

async function validateCookie(header) {
  const response = await fetch(QUERY_URL, {
    headers: {
      Cookie: header,
      Referer: 'https://api.weibo.com/chat',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': USER_AGENT,
      Accept: 'application/json, text/plain, */*',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) return null;
  const data = await response.json();
  const profile = data?.profile ?? data?.data?.profile;
  if (!profile || profile.id === undefined || profile.id === null) return null;
  return {
    id: String(profile.id),
    name: String(profile.screen_name ?? ''),
  };
}

async function waitForLogin({ browserCdp, port, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const state = { pageCdp: null };
  let lastState = '';
  let lastValidationAt = 0;
  while (Date.now() < deadline) {
    let cookies = [];
    try {
      cookies = await getCookies(browserCdp, port, state);
    } catch {
      // 浏览器可能还在启动或页面尚未建立；继续等待。
    }
    const header = cookieHeaderFromJar(cookies);
    const names = cookieNames(header);
    // 游客态也可能带 SUB；每 5 秒才验证一次，避免反复打接口。
    if (names.includes('SUB') && Date.now() - lastValidationAt >= 5000) {
      lastValidationAt = Date.now();
      const profile = await validateCookie(header);
      if (profile) return { header, profile, pageCdp: state.pageCdp };
    }
    const current = names.includes('SUB') ? '已检测到 SUB，等待登录完成…' : '等待浏览器登录…';
    if (current !== lastState) {
      process.stdout.write(`${current}\n`);
      lastState = current;
    }
    await sleep(2000);
  }
  throw new Error('等待登录超时');
}

function readConfig(path) {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} 不是合法 JSON：${error.message}`);
  }
}

function writeConfig(path, config) {
  mkdirSync(TEMP_DIR, { recursive: true });
  const backup = join(TEMP_DIR, `allbot.config.weibo-login-backup-${Date.now()}.json`);
  writeFileSync(backup, `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return backup;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  const browser = findBrowser(options.browser);
  const configPath = resolve(options.config);
  mkdirSync(TEMP_DIR, { recursive: true });
  const profileDir = resolve(options.profile ?? join(TEMP_DIR, `weibo-login-${Date.now()}`));
  mkdirSync(profileDir, { recursive: true });

  process.stdout.write(`浏览器：${browser}\n`);
  process.stdout.write('正在打开微博登录页…\n');

  const child = spawn(browser, [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-default-apps',
    '--start-maximized',
    'https://weibo.com/',
  ], { stdio: 'ignore' });

  let browserCdp = null;
  let pageCdp = null;
  try {
    const { port, wsUrl } = await waitForDevTools(profileDir, child);
    browserCdp = new CdpConnection(wsUrl);
    await browserCdp.send('Browser.getVersion');

    process.stdout.write('请在弹出的浏览器里登录 https://weibo.com/（扫码或账号密码）。\n');
    process.stdout.write(`等待登录 Cookie，最多 ${Math.round(options.timeoutMs / 1000)} 秒…\n`);

    const login = await waitForLogin({
      browserCdp,
      port,
      timeoutMs: options.timeoutMs,
    });
    pageCdp = login.pageCdp;

    const config = readConfig(configPath);
    const next = mergeWeiboWebAccount(config, {
      id: options.account,
      cookie: login.header,
      uid: login.profile.id,
    });
    const backup = writeConfig(configPath, next);

    process.stdout.write(`登录成功：${login.profile.name || '(无昵称)'} (uid ${login.profile.id})\n`);
    process.stdout.write(`Cookie 已写入 ${configPath}\n`);
    process.stdout.write(`账号：${options.account}；长度 ${login.header.length}；字段 ${cookieNames(login.header).join(', ')}\n`);
    process.stdout.write(`旧配置备份：${backup}\n`);
    process.stdout.write('下一步：node packages/cli/index.js doctor --config ./allbot.config.json\n');
    return 0;
  } catch (error) {
    process.stderr.write(`登录失败：${error.message}\n`);
    process.stderr.write(options.keepProfile
      ? `临时浏览器 profile 保留在：${profileDir}\n`
      : '临时浏览器 profile 已清理（如需排查可加 --keep-profile）。\n');
    return 1;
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
      process.stdout.write(`浏览器保持打开；临时 profile：${profileDir}\n`);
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
    process.stderr.write(`${error.stack ?? error.message}\n`);
    process.exitCode = 1;
  });
