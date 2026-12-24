#!/usr/bin/env node
// 抖音网页版发送兜底：Playwright 驱动官方网页版 UI，在消息面板里找到对方会话并发送文本。
// 仅在 SDK 桌面 HTTP 端点被平台拒绝（10509 等）时使用；不修改设备指纹、不模拟 App。
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

const peerName = String(flag('peer-name') ?? '').trim();
const text = flag('text') ?? '';
const profile = flag('profile')
  ?? process.env.DOUYIN_BROWSER_PROFILE
  ?? resolve(homedir(), '.allbot', 'douyin', 'browser-profile');
const timeoutMs = Number(flag('timeout-ms') ?? 60000);

function exitWith(value, code) {
  const line = `${JSON.stringify(value)}\n`;
  const timer = setTimeout(() => process.exit(code), 500);
  timer.unref?.();
  process.stdout.write(line, () => {
    clearTimeout(timer);
    process.exit(code);
  });
}

class Stop extends Error {}

function fail(code, message, outcomeKnown = true) {
  exitWith({ ok: false, code, error: message, method: 'rpa-web', outcomeKnown }, 1);
  // exitWith 是异步 flush；用哨兵停止后续 UI 操作。
  throw new Stop(message);
}

let context;
try {
  if (!peerName) fail('USAGE', '缺少 --peer-name');
  if (typeof text !== 'string' || text === '') fail('USAGE', '缺少 --text');

  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1400, height: 950 },
  });
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForTimeout(4000);

  const loginModal = await page.locator('text=登录后免费畅享高清视频').count().catch(() => 0);
  if (loginModal > 0) fail('AUTH_REQUIRED', '抖音网页版未登录，请先运行 node scripts/douyin-rpa/login.mjs');

  await page.getByText('消息', { exact: true }).first().click({ timeout: 10000 });
  await page.waitForTimeout(3500);

  const stripped = peerName.replace(/\*+$/, '');

  async function clickVisibleByName(name) {
    const locator = page.getByText(name, { exact: false });
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        await candidate.click({ timeout: 10000 });
        return true;
      }
    }
    return false;
  }

  // 先直接点可见的会话（列表按最近活跃排序，对方通常在前几条）；不行再用面板搜索过滤。
  let clicked = await clickVisibleByName(peerName);
  if (!clicked && stripped !== peerName) clicked = await clickVisibleByName(stripped);
  if (!clicked) {
    const search = page.locator('input[placeholder="搜索"]').last();
    if (await search.count()) {
      await search.fill(peerName);
      await search.press('Enter').catch(() => {});
      await page.waitForTimeout(2000);
    }
    clicked = await clickVisibleByName(peerName);
    if (!clicked && stripped !== peerName) clicked = await clickVisibleByName(stripped);
  }
  if (!clicked) fail('PEER_NOT_FOUND', `网页版消息列表找不到会话：${peerName}`);
  await page.waitForTimeout(3500);

  const editor = page.locator('.messageEditorinputArea[contenteditable="true"]').first();
  if (!(await editor.count())) fail('EDITOR_NOT_FOUND', '网页版聊天输入框未出现');
  await editor.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(text);
  await page.waitForTimeout(500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(4000);

  const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
  if (!body.includes(text)) fail('SEND_NOT_CONFIRMED', '发送后页面未出现该消息', false);
  exitWith({ ok: true, method: 'rpa-web' }, 0);
} catch (error) {
  if (!(error instanceof Stop)) {
    exitWith({ ok: false, code: 'UPSTREAM', error: String(error?.message ?? error), method: 'rpa-web', outcomeKnown: false }, 1);
  }
} finally {
  await context?.close().catch(() => {});
}
