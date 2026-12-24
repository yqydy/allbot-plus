#!/usr/bin/env node
// 抖音网页版发送常驻服务：只启动一次 Chrome，后续发送走本地 HTTP，避免每次重启浏览器。
// 仅监听 127.0.0.1；写 state 文件（端口 + 随机 token），provider 读取后调用。
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const PROFILE = process.env.DOUYIN_BROWSER_PROFILE
  ?? resolve(homedir(), '.allbot', 'douyin', 'browser-profile');
const PORT = Number(process.env.DOUYIN_RPA_PORT ?? 8796);
const STATE = process.env.DOUYIN_RPA_STATE
  ?? resolve(homedir(), '.allbot', 'douyin', 'rpa-daemon.json');
const LOG = process.env.DOUYIN_RPA_LOG
  ?? resolve(homedir(), '.allbot', 'douyin', 'rpa-daemon.log');
const TOKEN = randomBytes(24).toString('hex');
// 发送兜底浏览器默认沿用可见窗口（便于排查/首次登录）；设 DOUYIN_RPA_HEADLESS=1 后后台运行。
const HEADLESS = process.env.DOUYIN_RPA_HEADLESS === '1';

function log(message) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
  } catch {
    // 日志失败不影响发送
  }
}

const context = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chrome',
  headless: HEADLESS,
  viewport: { width: 1400, height: 950 },
});
const page = context.pages()[0] ?? await context.newPage();
page.setDefaultTimeout(8000);
let loggedIn = false;

async function ensurePage() {
  if (page.isClosed()) throw new Error('浏览器页面已关闭');
  if (!page.url().includes('douyin.com')) {
    await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
  }
  const modal = await page.locator('text=登录后免费畅享高清视频').count().catch(() => 0);
  loggedIn = modal === 0;
  return loggedIn;
}

// 顶部“下载客户端”横幅会拦截会话列表点击；点开消息面板后临时把 header 设为 pointer-events:none。
async function setHeaderInteractive(interactive) {
  await page.evaluate((enable) => {
    const id = 'allbot-rpa-header-pointer';
    const existing = document.getElementById(id);
    if (enable) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const style = document.createElement('style');
    style.id = id;
    style.textContent = '#douyin-header{pointer-events:none !important}';
    document.head.append(style);
  }, interactive).catch(() => {});
}

async function openMessages() {
  const search = page.locator('input[placeholder="搜索"]').last();
  // 搜索框即使面板关闭也可能在 DOM 里，必须看可见性，不能只看 count。
  if (await search.isVisible().catch(() => false)) {
    await setHeaderInteractive(false);
    return;
  }
  await setHeaderInteractive(true);
  await page.getByText('消息', { exact: true }).first().click({ timeout: 10000 });
  await page.waitForTimeout(1800);
  await search.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  await setHeaderInteractive(false);
}

async function clickVisibleByName(name) {
  const stripped = name.replace(/\*+$/, '');
  // 聊天层已经打开且目标就是当前会话时，跳过列表点击；否则聊天层会拦截列表点击。
  const chatLayer = page.locator('[data-stack-layer="chat"]').first();
  if (await chatLayer.count() && await chatLayer.isVisible().catch(() => false)) {
    const chatText = await chatLayer.innerText().catch(() => '');
    if (chatText.includes(name) || (stripped !== name && chatText.includes(stripped))) {
      return true;
    }
  }
  const candidates = page.locator('.conversationConversationItemtitle');
  for (const value of [name, stripped]) {
    if (!value) continue;
    const locator = candidates.filter({ hasText: value });
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 10000 });
        return true;
      }
    }
  }
  return false;
}

function sniffImageMime(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (bytes.length < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 6) {
    const head = bytes.toString('ascii', 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

function imageExtension(mime) {
  return {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
  }[mime] ?? '.bin';
}

function safeFileName(value, fallback) {
  const name = String(value ?? '').replace(/[\\/]/g, '_').trim();
  if (!name || name === '.' || name === '..') return fallback;
  return name.slice(0, 120);
}

// 图片与文件分流：图片按字节嗅探真实格式并改写成合法扩展名的临时文件，
// 避免把 upl_*.bin 当文件卡发送；文件保持原路径与原始文件名。
async function prepareUploadFiles(items) {
  const tempDirs = [];
  const files = [];
  const cleanup = () => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  };
  try {
    for (const item of items) {
      if (!item || typeof item.path !== 'string' || item.path === '') {
        cleanup();
        return { ok: false, code: 'MEDIA_UNRESOLVED', error: '媒体路径为空', outcomeKnown: true };
      }
      let bytes = null;
      if (/^https?:\/\//i.test(item.path)) {
        const response = await fetch(item.path);
        if (!response.ok) {
          cleanup();
          return { ok: false, code: 'MEDIA_UNRESOLVED', error: `下载媒体失败：HTTP ${response.status}`, outcomeKnown: true };
        }
        bytes = Buffer.from(await response.arrayBuffer());
      }
      const declaredImage = item.type === 'image'
        || (typeof item.mime === 'string' && /^image\//i.test(item.mime));
      const originalName = safeFileName(item.filename, declaredImage ? 'image.bin' : 'file.bin');
      if (declaredImage) {
        if (!bytes) {
          try {
            bytes = readFileSync(item.path);
          } catch {
            cleanup();
            return { ok: false, code: 'MEDIA_UNRESOLVED', error: `本地图片文件不可读：${originalName}`, outcomeKnown: true };
          }
        }
        const mime = sniffImageMime(bytes);
        if (!mime) {
          cleanup();
          return { ok: false, code: 'MEDIA_UNRESOLVED', error: `图片内容不是可识别的图片格式：${originalName}`, outcomeKnown: true };
        }
        const base = originalName.replace(/\.[A-Za-z0-9]{2,5}$/, '') || 'image';
        const dir = mkdtempSync(resolve(tmpdir(), 'douyin-rpa-image-'));
        tempDirs.push(dir);
        const file = resolve(dir, `${base}${imageExtension(mime)}`);
        writeFileSync(file, bytes);
        files.push({ type: 'image', path: file, mime });
      } else if (/^https?:\/\//i.test(item.path)) {
        const dir = mkdtempSync(resolve(tmpdir(), 'douyin-rpa-media-'));
        tempDirs.push(dir);
        const file = resolve(dir, originalName);
        writeFileSync(file, bytes);
        files.push({ type: 'file', path: file, mime: item.mime || '' });
      } else {
        files.push({ type: 'file', path: item.path, mime: item.mime || '' });
      }
    }
    return { ok: true, files, tempDirs };
  } catch (error) {
    cleanup();
    return { ok: false, code: 'MEDIA_UNRESOLVED', error: String(error?.message ?? error), outcomeKnown: true };
  }
}

async function pickUploadInput(imageOnly) {
  if (imageOnly) {
    const inputs = page.locator('input[type="file"]');
    const count = await inputs.count().catch(() => 0);
    for (let index = 0; index < count; index += 1) {
      const candidate = inputs.nth(index);
      const accept = String(await candidate.getAttribute('accept').catch(() => '') ?? '');
      if (/image\//i.test(accept)) return candidate;
    }
  }
  const hidden = page.locator('input.semi-upload-hidden-input').first();
  if (await hidden.count().catch(() => 0)) return hidden;
  return page.locator('input[type="file"]').first();
}

function quoteFallbackInfo(text) {
  const match = /^「引用(?: ([^」]*))?」/u.exec(String(text ?? ''));
  if (!match) return null;
  return { senderName: match[1] ?? '', rest: String(text).slice(match[0].length) };
}

async function sendMessage(peerName, text, media = [], options = {}) {
  log(`send start peer=${peerName} textLen=${String(text ?? '').length} media=${Array.isArray(media) ? media.length : 0}`);
  const tempDirs = [];
  try {
    // 旧 daemon 没有原生引用实现：遇到引用请求明确失败，绝不发送字面「引用…」模板文本。
    if (options.quote === true || quoteFallbackInfo(text)) {
      return {
        ok: false,
        code: 'QUOTE_UNAVAILABLE',
        error: '旧版网页版 daemon 不支持原生引用，引用未发送（请使用统一控制台 Edge/Chrome RPA）',
        outcomeKnown: true,
      };
    }
    if (!(await ensurePage())) {
      log('send: not logged in');
      return { ok: false, code: 'AUTH_REQUIRED', error: '抖音网页版未登录，请在已打开的 Chrome 窗口扫码', outcomeKnown: true };
    }
    log(`send: loggedIn=${loggedIn} url=${page.url()}`);
    await openMessages();
    log('send: messages panel ready');
    let clicked = await clickVisibleByName(peerName);
    if (!clicked) {
      const search = page.locator('input[placeholder="搜索"]').last();
      if (await search.count()) {
        await search.fill(peerName);
        await search.press('Enter').catch(() => {});
        await page.waitForTimeout(1800);
      }
      clicked = await clickVisibleByName(peerName);
    }
    log(`send: conversation clicked=${clicked}`);
    if (!clicked) return { ok: false, code: 'PEER_NOT_FOUND', error: `网页版找不到会话：${peerName}`, outcomeKnown: true };
    await page.waitForTimeout(500);

    const editor = page.locator('.messageEditorinputArea[contenteditable="true"]').first();
    const editorCount = await editor.count();
    log(`send: editor count=${editorCount}`);
    if (!editorCount) return { ok: false, code: 'EDITOR_NOT_FOUND', error: '网页版聊天输入框未出现', outcomeKnown: true };

    if (typeof text === 'string' && text !== '') {
      await editor.click();
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(text);
      await page.waitForTimeout(200);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(1500);
      const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      const confirmed = body.includes(text);
      log(`send: text confirmed=${confirmed}`);
      if (!confirmed) return { ok: false, code: 'SEND_NOT_CONFIRMED', error: '发送后页面未出现该消息', outcomeKnown: false };
    }

    const items = Array.isArray(media) ? media : [];
    if (items.length > 0) {
      const prepared = await prepareUploadFiles(items);
      if (!prepared.ok) return prepared;
      tempDirs.push(...prepared.tempDirs);
      const paths = prepared.files.map((file) => file.path);
      const input = await pickUploadInput(prepared.files.every((file) => file.type === 'image'));
      if (!(await input.count())) return { ok: false, code: 'EDITOR_NOT_FOUND', error: '网页版上传入口未出现', outcomeKnown: true };
      await input.setInputFiles(paths);
      await page.waitForTimeout(1500);
      const sendButton = page.locator('button:has-text("发送"), [role="button"]:has-text("发送")').last();
      const sendCount = await sendButton.count();
      log(`send: media send button count=${sendCount}`);
      if (sendCount) await sendButton.click({ timeout: 8000 });
      else await page.keyboard.press('Enter').catch(() => {});
      await page.waitForTimeout(3000);
      const panelOpen = await page.getByText('发送给', { exact: false }).count();
      log(`send: media panelOpen=${panelOpen}`);
      if (panelOpen > 0) {
        await page.screenshot({ path: 'temp/douyin-rpa-media-fail.png' }).catch(() => {});
        const panelText = await page.getByText('发送给', { exact: false }).first()
          .locator('xpath=..').innerText().catch(() => '');
        log(`send: panel text=${String(panelText).replace(/\s+/g, ' ').slice(0, 200)}`);
        return { ok: false, code: 'SEND_NOT_CONFIRMED', error: '媒体发送面板未关闭', outcomeKnown: false };
      }
    }

    return { ok: true, method: 'rpa-web-daemon' };
  } catch (error) {
    log(`send error: ${String(error?.message ?? error)}`);
    throw error;
  } finally {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

let queue = Promise.resolve();
function enqueueSend(peerName, text, media, options) {
  const run = queue.then(() => sendMessage(peerName, text, media, options));
  queue = run.catch(() => {});
  return run;
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 65536) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, value) {
  const body = JSON.stringify(value);
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    // 用户可能在 daemon 窗口里刚扫码，健康检查时实时确认登录态。
    try {
      await ensurePage();
    } catch (error) {
      log(`health ensurePage failed: ${error.message}`);
    }
    sendJson(res, 200, { ok: true, loggedIn, pid: process.pid, port: PORT });
    return;
  }
  if (req.headers['x-rpa-token'] !== TOKEN) {
    sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'invalid token' });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/send') {
    try {
      const body = await readBody(req);
      const peerName = typeof body.peerName === 'string' ? body.peerName.trim() : '';
      const text = typeof body.text === 'string' ? body.text : '';
      const media = Array.isArray(body.media) ? body.media : [];
      const quote = body.quote === true;
      if (peerName === '' || (text === '' && media.length === 0)) {
        sendJson(res, 400, { ok: false, code: 'USAGE', error: '缺少 peerName 或 text/media', outcomeKnown: true });
        return;
      }
      const result = await enqueueSend(peerName, text, media, { quote });
      sendJson(res, result.ok ? 200 : 502, result);
    } catch (error) {
      sendJson(res, 502, { ok: false, code: 'UPSTREAM', error: String(error?.message ?? error), outcomeKnown: false });
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/debug/upload') {
    try {
      const body = await readBody(req);
      if (typeof body.path !== 'string' || body.path === '') {
        sendJson(res, 400, { ok: false, error: '缺少 path' });
        return;
      }
      const input = page.locator('input.semi-upload-hidden-input').first();
      if (!(await input.count())) {
        sendJson(res, 502, { ok: false, error: 'upload input not found' });
        return;
      }
      await input.setInputFiles(body.path);
      await page.waitForTimeout(3000);
      const editorText = await page.locator('.messageEditorinputArea').innerText().catch(() => '');
      const chatImages = await page.locator('[data-stack-layer="chat"] img').count().catch(() => 0);
      await page.screenshot({ path: 'temp/douyin-rpa-upload.png' });
      sendJson(res, 200, { ok: true, editorText, chatImages });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String(error?.message ?? error) });
    }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/debug/inputs') {
    try {
      const inputs = await page.locator('input[type="file"]').evaluateAll((nodes) => nodes.map((node) => ({
        accept: node.getAttribute('accept'),
        multiple: node.multiple,
        hidden: node.offsetParent === null,
        outer: node.outerHTML.slice(0, 240),
      })));
      const toolbar = await page.locator('.messageEditorinputArea').locator('xpath=..').locator('button, [role="button"], svg').evaluateAll((nodes) => nodes.map((node) => ({
        tag: node.tagName,
        aria: node.getAttribute('aria-label'),
        title: node.getAttribute('title'),
        outer: node.outerHTML.slice(0, 200),
      })).slice(0, 20));
      sendJson(res, 200, { ok: true, inputs, toolbar });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: error.message });
    }
    return;
  }
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    sendJson(res, 200, { ok: true });
    setTimeout(() => shutdown(), 50);
    return;
  }
  sendJson(res, 404, { ok: false, code: 'NOT_FOUND' });
});

async function shutdown() {
  try {
    unlinkSync(STATE);
  } catch {
    // 已删除
  }
  await context.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref?.();
}

server.on('error', async (error) => {
  if (error?.code === 'EADDRINUSE') {
    // 已有 daemon 在跑：直接退出，provider 会读现有 state。
    log(`port ${PORT} already in use; exiting`);
    process.exit(0);
  }
  log(`server error: ${error?.message ?? error}`);
  process.exit(1);
});

await ensurePage();
if (loggedIn) {
  // 启动时就把消息面板打开，第一条发送也能接近秒级。
  await openMessages().catch((error) => log(`preopen messages failed: ${error.message}`));
}
server.listen(PORT, '127.0.0.1', () => {
  writeFileSync(STATE, JSON.stringify({
    port: PORT,
    token: TOKEN,
    pid: process.pid,
    profile: PROFILE,
    startedAt: new Date().toISOString(),
  }, null, 2), { mode: 0o600 });
  log(`daemon listening on 127.0.0.1:${PORT}, loggedIn=${loggedIn}`);
});

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
