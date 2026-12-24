#!/usr/bin/env node
// 抖音网页版 RPA 常驻服务（无头 Edge 优先、Chrome 兜底）。
// 与 AllBot 自带 scripts/douyin-rpa/daemon.mjs 的状态文件协议兼容（~/.allbot/douyin/rpa-daemon.json），
// 额外支持：引用消息按适配层登记的「引用任务」在网页版右键 -> 回复 -> 输入正文 -> 发送，生成原生引用块。
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  findDouyinQuoteJob,
  pruneDouyinQuoteJobs,
  removeDouyinQuoteJob,
  resolveDouyinQuoteJobsDir,
} from '../adapter/src/chatwoot/douyin-quote-jobs.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NEWS_DIR = process.env.ALLBOT_NEWS_DIR || resolve(ROOT, '..');
const profileHome = resolve(homedir(), '.allbot', 'douyin');
const browserProfiles = {
  msedge: process.env.DOUYIN_EDGE_PROFILE || resolve(profileHome, 'edge-browser-profile'),
  chrome: process.env.DOUYIN_BROWSER_PROFILE || resolve(profileHome, 'browser-profile'),
};
const prefs = String(process.env.DOUYIN_RPA_BROWSER || 'auto').trim().toLowerCase();
const browserCandidates = prefs === 'chrome' ? ['chrome'] : prefs === 'msedge' || prefs === 'edge' ? ['msedge'] : ['msedge', 'chrome'];
const HEADLESS = process.env.DOUYIN_RPA_HEADLESS !== '0';
const PORT = Number(process.env.DOUYIN_RPA_PORT ?? 8797);
const STATE = process.env.DOUYIN_RPA_STATE || resolve(profileHome, 'rpa-daemon.json');
const LOG = process.env.DOUYIN_RPA_LOG || resolve(profileHome, 'rpa-daemon.log');
const TOKEN = randomBytes(24).toString('hex');

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  try {
    appendFileSync(LOG, `${line}\n`, { mode: 0o600 });
  } catch {
    // 日志失败不影响发送
  }
  try {
    console.log(line);
  } catch {
    // ignore
  }
}

function playwrightModulePath() {
  const candidates = [
    process.env.DOUYIN_PLAYWRIGHT_MODULE,
    resolve(NEWS_DIR, 'scripts', 'douyin-rpa', 'node_modules', 'playwright-core', 'index.mjs'),
    resolve(ROOT, 'node_modules', 'playwright-core', 'index.mjs'),
  ].filter(Boolean);
  return candidates.find(candidate => existsSync(candidate)) || null;
}

const pwPath = playwrightModulePath();
if (!pwPath) {
  log('找不到 playwright-core（可通过 DOUYIN_PLAYWRIGHT_MODULE 指定）');
  process.exit(1);
}
const { chromium } = await import(pathToFileURL(pwPath).href);

let context = null;
let page = null;
let loggedIn = false;
let browserName = '';
let activeProfile = '';

async function checkLoggedIn(targetPage) {
  const modal = await targetPage.getByText('登录后免费畅享高清视频').count().catch(() => 0);
  return modal === 0;
}

async function openBrowser(candidate) {
  const channel = candidate === 'msedge' ? 'msedge' : 'chrome';
  const profile = browserProfiles[candidate];
  let ctx = null;
  try {
    ctx = await chromium.launchPersistentContext(profile, {
      channel,
      headless: HEADLESS,
      viewport: { width: 1400, height: 950 },
    });
    const pg = ctx.pages()[0] ?? await ctx.newPage();
    pg.setDefaultTimeout(8000);
    await pg.goto('https://www.douyin.com/jingxuan', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await pg.waitForTimeout(2500);
    const logged = await checkLoggedIn(pg);
    return { ctx, pg, logged, profile };
  } catch (error) {
    await ctx?.close().catch(() => {});
    throw error;
  }
}

async function launchBrowser() {
  const failures = [];
  for (const candidate of browserCandidates) {
    try {
      const result = await openBrowser(candidate);
      if (result.logged) {
        context = result.ctx;
        page = result.pg;
        browserName = candidate;
        activeProfile = result.profile;
        loggedIn = true;
        log(`browser=${candidate} headless=${HEADLESS} loggedIn=true`);
        return;
      }
      failures.push(`${candidate}: 未登录`);
      await result.ctx.close().catch(() => {});
    } catch (error) {
      failures.push(`${candidate}: ${String(error?.message ?? error).slice(0, 160)}`);
    }
  }
  // 都没有登录态时保留首选浏览器页面，health 返回 loggedIn=false，send 时给出重登说明。
  const fallback = browserCandidates[0];
  const result = await openBrowser(fallback);
  context = result.ctx;
  page = result.pg;
  browserName = fallback;
  activeProfile = result.profile;
  loggedIn = false;
  log(`browser=${fallback} headless=${HEADLESS} loggedIn=false; ${failures.join('; ')}`);
}

async function ensurePage() {
  if (!page || page.isClosed()) throw new Error('浏览器页面已关闭');
  if (!page.url().includes('douyin.com')) {
    await page.goto('https://www.douyin.com/jingxuan', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);
  }
  loggedIn = await checkLoggedIn(page);
  return loggedIn;
}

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
  const stripped = name.replace(/\*+$/u, '');
  const chatLayer = page.locator('[data-stack-layer="chat"]').first();
  if (await chatLayer.count() && await chatLayer.isVisible().catch(() => false)) {
    const chatText = await chatLayer.innerText().catch(() => '');
    if (chatText.includes(name) || (stripped !== name && chatText.includes(stripped))) {
      return true;
    }
  }
  const candidatesLoc = page.locator('.conversationConversationItemtitle');
  for (const value of [name, stripped]) {
    if (!value) continue;
    const locator = candidatesLoc.filter({ hasText: value });
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 10000 });
        return true;
      }
    }
  }
  // 兜底：部分页面版本会话项类名变化，用可见文本查找。
  for (const value of [name, stripped]) {
    if (!value) continue;
    const locator = page.getByText(value, { exact: false });
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 10000 }).catch(() => {});
        return true;
      }
    }
  }
  return false;
}

async function ensureConversation(peerName) {
  await openMessages();
  let clicked = await clickVisibleByName(peerName);
  if (!clicked) {
    const stripped = peerName.replace(/\*+$/u, '');
    const search = page.locator('input[placeholder="搜索"]').last();
    if (await search.count()) {
      await search.fill(stripped || peerName);
      await search.press('Enter').catch(() => {});
      await page.waitForTimeout(1800);
    }
    clicked = await clickVisibleByName(peerName) || await clickVisibleByName(stripped);
  }
  log(`send: conversation clicked=${clicked}`);
  if (!clicked) return false;
  await page.waitForTimeout(500);
  return true;
}

function quoteFallbackInfo(text) {
  const match = /^「引用(?: ([^」]*))?」/u.exec(String(text ?? ''));
  if (!match) return null;
  return { senderName: match[1] ?? '', rest: String(text).slice(match[0].length) };
}

function normalizeText(value) {
  return String(value ?? '')
    .replace(/[\u200b-\u200d\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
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

// RPA 上传分流：type=image 按字节嗅探真实图片格式并生成合法扩展名的临时文件
// （避免 upl_*.bin 被网页当文件卡）；file 仍保留原路径/原文件名走文件输入。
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

async function findTargetRow(targetText, isSelf) {
  const rows = page.locator('[class*="messageMessageBox"][class*="contentBox"]');
  const count = await rows.count();
  const wanted = normalizeText(targetText);
  let matched = -1;
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    const cls = await row.getAttribute('class') ?? '';
    if (typeof isSelf === 'boolean' && /isFromMe/.test(cls) !== isSelf) continue;
    const texts = await row.locator('[class*="MessageItemTextbubbleTextContent"]').allInnerTexts().catch(() => []);
    const hit = texts.some((text) => {
      const normalized = normalizeText(text);
      return normalized === wanted
        || (wanted.length > 120 && normalized.startsWith(normalizeText(wanted.slice(0, 119))));
    });
    if (hit) matched = index;
  }
  return { rows, matched, count };
}

/** 没有任务时的兜底解析：从当前会话 DOM 里找「被引用原文是剩余文本前缀」的消息。 */
async function parseQuoteFromDom(quoteInfo) {
  const rest = quoteInfo.rest;
  const rows = await page.locator('[class*="messageMessageBox"][class*="contentBox"]').evaluateAll((nodes) =>
    nodes.map((node, index) => ({
      index,
      isSelf: /isFromMe/.test(node.className),
      texts: [...node.querySelectorAll('[class*="MessageItemTextbubbleTextContent"]')]
        .map(el => el.innerText || '').filter(text => text.trim() !== ''),
    })));
  let best = null;
  for (const row of rows) {
    for (const text of row.texts) {
      let prefixLength = 0;
      if (text && rest.startsWith(text)) prefixLength = text.length;
      else if (text.length > 120 && rest.startsWith(`${text.slice(0, 119)}…`)) prefixLength = 120;
      if (!prefixLength) continue;
      if (!best || prefixLength > best.prefixLength
        || (prefixLength === best.prefixLength && row.index > best.index)) {
        best = { targetText: text, prefixLength, isSelf: row.isSelf, index: row.index };
      }
    }
  }
  if (!best) return null;
  const bodyText = rest.slice(best.prefixLength).trim();
  if (bodyText === '') return null;
  return { targetText: best.targetText, targetIsSelf: best.isSelf, bodyText, jobId: null };
}

async function cleanupQuoteComposer() {
  try {
    await page.keyboard.press('Escape').catch(() => {});
    const close = page.locator('.MsgInputReferenceclose').first();
    if (await close.count().catch(() => 0) && await close.isVisible().catch(() => false)) {
      await close.click({ timeout: 3000 }).catch(() => {});
    }
    const editor = page.locator('.messageEditorinputArea[contenteditable="true"]').first();
    if (await editor.count().catch(() => 0)) {
      await editor.click({ timeout: 3000 }).catch(() => {});
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
    }
  } catch {
    // 清理失败不掩盖原始错误
  }
}

async function sendNativeQuote({ targetText, targetIsSelf, bodyText, dryRun = false }) {
  if (!bodyText || bodyText.trim() === '') {
    return { ok: false, code: 'USAGE', error: '引用正文为空', outcomeKnown: true };
  }
  const found = await findTargetRow(targetText, targetIsSelf);
  log(`quote: target rows=${found.count} matched=${found.matched} isSelf=${targetIsSelf}`);
  if (found.matched < 0) {
    return {
      ok: false,
      code: 'QUOTE_TARGET_NOT_FOUND',
      error: '网页版找不到被引用的消息（可能不在当前加载的历史中），引用未发送',
      outcomeKnown: true,
    };
  }
  const bubble = found.rows.nth(found.matched).locator('[class*="MessageItemTextbubbleContent"]').first();
  const box = await bubble.boundingBox();
  if (!box) {
    return { ok: false, code: 'QUOTE_TARGET_NOT_FOUND', error: '被引用消息不在可见区域', outcomeKnown: true };
  }
  let submitted = false;
  try {
    await page.keyboard.press('Escape').catch(() => {});
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
    await page.waitForTimeout(500);
    const replyItem = page.locator('.MessageOperatePopBodybuttonItem').filter({ hasText: /^回复$/u }).first();
    if (!(await replyItem.count())) {
      await cleanupQuoteComposer();
      return { ok: false, code: 'QUOTE_MENU_NOT_FOUND', error: '消息右键菜单中没有「回复」', outcomeKnown: true };
    }
    await replyItem.click({ timeout: 8000 });
    await page.waitForTimeout(300);
    const refBox = page.locator('.MsgInputReferenceref_box').first();
    if (!(await refBox.count()) || !(await refBox.isVisible().catch(() => false))) {
      await cleanupQuoteComposer();
      return { ok: false, code: 'QUOTE_REF_NOT_OPEN', error: '点击「回复」后没有出现引用条', outcomeKnown: true };
    }
    log(`quote: reply mode active (targetLen=${String(targetText).length}, bodyLen=${bodyText.length})`);

    const editor = page.locator('.messageEditorinputArea[contenteditable="true"]').first();
    if (!(await editor.count())) {
      await cleanupQuoteComposer();
      return { ok: false, code: 'EDITOR_NOT_FOUND', error: '网页版聊天输入框未出现', outcomeKnown: true };
    }
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(bodyText);
    await page.waitForTimeout(300);
    const editorText = normalizeText(await editor.innerText().catch(() => ''));
    if (!editorText.includes(normalizeText(bodyText))) {
      await cleanupQuoteComposer();
      return { ok: false, code: 'EDITOR_INPUT_FAILED', error: '正文没有输入到聊天框', outcomeKnown: true };
    }
    if (dryRun) {
      await cleanupQuoteComposer();
      log('quote: dryRun ok, composer cleared without sending');
      return { ok: true, method: 'rpa-web-daemon', dryRun: true, nativeQuote: true };
    }
    await page.keyboard.press('Enter');
    submitted = true;
    await page.waitForTimeout(2500);
    const confirmed = await page.evaluate(({ expectedBody }) => {
      const normalize = (value) => String(value || '').replace(/[\u200b-\u200d\ufeff]/gu, '').trim();
      const rows = [...document.querySelectorAll('[class*="messageMessageBox"][class*="contentBox"]')];
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index];
        if (!/isFromMe/.test(String(row.className))) continue;
        if (!normalize(row.innerText).includes(normalize(expectedBody))) continue;
        if (row.querySelector('[class*="RefContainer"], [class*="splitReferContainer"], [class*="referContainer"]')) {
          return { ok: true, index };
        }
      }
      return { ok: false, total: rows.length };
    }, { expectedBody: bodyText });
    if (!confirmed.ok) {
      log(`quote: sent but confirmation failed (rows=${confirmed.total})`);
      return {
        ok: false,
        code: 'SEND_NOT_CONFIRMED',
        error: '发送后未确认到带引用块的新消息',
        outcomeKnown: false,
      };
    }
    log(`quote: confirmed native quote at row=${confirmed.index}`);
    return { ok: true, method: 'rpa-web-daemon', nativeQuote: true, note: 'rpa_native_quote' };
  } catch (error) {
    await cleanupQuoteComposer();
    return {
      ok: false,
      code: 'UPSTREAM',
      error: String(error?.message ?? error),
      outcomeKnown: !submitted,
    };
  }
}

async function sendMessage(peerName, text, media = [], options = {}) {
  const dryRun = options.dryRun === true;
  const quoteRequested = options.quote === true;
  const items = Array.isArray(media) ? media : [];
  log(`send start peerLen=${String(peerName).length} textLen=${String(text ?? '').length} media=${items.length} dryRun=${dryRun}`);
  const tempDirs = [];
  try {
    if (!(await ensurePage())) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: `抖音网页版（${browserName === 'msedge' ? 'Edge' : 'Chrome'}）未登录，请运行 node scripts/douyin-rpa-login.mjs 扫码`,
        outcomeKnown: true,
      };
    }
    log(`send: loggedIn=true browser=${browserName} url=${page.url()}`);
    if (!(await ensureConversation(peerName))) {
      return { ok: false, code: 'PEER_NOT_FOUND', error: `网页版找不到会话：${peerName}`, outcomeKnown: true };
    }

    const quoteInfo = quoteFallbackInfo(text);
    if (quoteRequested || quoteInfo) {
      if (items.length > 0) {
        return {
          ok: false,
          code: 'QUOTE_MEDIA_UNSUPPORTED',
          error: '抖音原生引用暂不支持同时发送图片或文件，引用未发送',
          outcomeKnown: true,
        };
      }
      if (!quoteInfo) {
        return {
          ok: false,
          code: 'QUOTE_TARGET_UNRESOLVED',
          error: '引用请求缺少可匹配的引用文本，引用未发送',
          outcomeKnown: true,
        };
      }
      const job = findDouyinQuoteJob({ peerName, text });
      let native = null;
      if (job) {
        native = {
          targetText: job.target.text,
          targetIsSelf: job.target.isSelf === true ? true : job.target.isSelf === false ? false : null,
          bodyText: job.bodyText,
          jobId: job.id,
        };
        log(`quote: job matched targetLen=${native.targetText.length} bodyLen=${native.bodyText.length}`);
      } else {
        native = await parseQuoteFromDom(quoteInfo);
        if (native) log(`quote: parsed fallback targetLen=${native.targetText.length} bodyLen=${native.bodyText.length}`);
      }
      if (!native) {
        return {
          ok: false,
          code: 'QUOTE_TARGET_UNRESOLVED',
          error: '无法从网页版确定被引用的消息，引用未发送',
          outcomeKnown: true,
        };
      }
      const result = await sendNativeQuote({ ...native, dryRun });
      // 成功删除任务；明确未发送的失败也删除，避免旧任务在后续同正文消息里被误认领。
      // 结果不确定（outcomeKnown=false）保留到 TTL，交人工/重发判断。
      if (native.jobId && !dryRun && (result.ok || result.outcomeKnown === true)) {
        removeDouyinQuoteJob(native.jobId);
      }
      return result;
    }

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
      const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/gu, ' ');
      const confirmed = body.includes(text);
      log(`send: text confirmed=${confirmed}`);
      if (!confirmed) return { ok: false, code: 'SEND_NOT_CONFIRMED', error: '发送后页面未出现该消息', outcomeKnown: false };
    }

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
      if (await sendButton.count()) await sendButton.click({ timeout: 8000 });
      else await page.keyboard.press('Enter').catch(() => {});
      await page.waitForTimeout(3000);
      const panelOpen = await page.getByText('发送给', { exact: false }).count();
      if (panelOpen > 0) {
        return { ok: false, code: 'SEND_NOT_CONFIRMED', error: '媒体发送面板未关闭', outcomeKnown: false };
      }
    }

    return { ok: true, method: 'rpa-web-daemon' };
  } catch (error) {
    log(`send error: ${String(error?.message ?? error)}`);
    await cleanupQuoteComposer();
    return { ok: false, code: 'UPSTREAM', error: String(error?.message ?? error), outcomeKnown: false };
  } finally {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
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
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  if (req.method === 'GET' && url.pathname === '/health') {
    try {
      await ensurePage();
    } catch (error) {
      log(`health ensurePage failed: ${error.message}`);
    }
    sendJson(res, 200, { ok: true, loggedIn, pid: process.pid, port: PORT, browser: browserName });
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
      const dryRun = body.dryRun === true;
      const quote = body.quote === true;
      if (peerName === '' || (text === '' && media.length === 0)) {
        sendJson(res, 400, { ok: false, code: 'USAGE', error: '缺少 peerName 或 text/media', outcomeKnown: true });
        return;
      }
      const result = await enqueueSend(peerName, text, media, { dryRun, quote });
      sendJson(res, result.ok ? 200 : 502, result);
    } catch (error) {
      sendJson(res, 502, { ok: false, code: 'UPSTREAM', error: String(error?.message ?? error), outcomeKnown: false });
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
    const state = JSON.parse(readFileSync(STATE, 'utf8'));
    if (state?.pid === process.pid) unlinkSync(STATE);
  } catch {
    // 状态文件不存在/不是本进程写的
  }
  await context?.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref?.();
}

server.on('error', (error) => {
  if (error?.code === 'EADDRINUSE') {
    log(`port ${PORT} already in use; exiting`);
    process.exit(0);
  }
  log(`server error: ${error?.message ?? error}`);
  process.exit(1);
});

try {
  await launchBrowser();
} catch (error) {
  log(`browser launch failed: ${String(error?.message ?? error)}`);
  process.exit(1);
}
pruneDouyinQuoteJobs();
server.listen(PORT, '127.0.0.1', () => {
  writeFileSync(STATE, JSON.stringify({
    port: PORT,
    token: TOKEN,
    pid: process.pid,
    profile: activeProfile,
    browser: browserName,
    headless: HEADLESS,
    startedAt: new Date().toISOString(),
  }, null, 2), { mode: 0o600 });
  log(`daemon listening on 127.0.0.1:${PORT}, browser=${browserName}, loggedIn=${loggedIn}`);
});

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
