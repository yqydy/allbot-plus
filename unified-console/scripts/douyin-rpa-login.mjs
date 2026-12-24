#!/usr/bin/env node
// 抖音网页版扫码登录（仅需一次）。默认 Edge，可 --browser chrome 切到 Chrome。
// 登录态只保存在浏览器 profile（~/.allbot/douyin/edge-browser-profile 或 browser-profile）。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const browserArg = (() => {
  const index = argv.indexOf('--browser');
  return index >= 0 ? String(argv[index + 1] ?? '').trim().toLowerCase() : 'edge';
})();
const isChrome = browserArg === 'chrome';
const profile = isChrome
  ? (process.env.DOUYIN_BROWSER_PROFILE || resolve(homedir(), '.allbot', 'douyin', 'browser-profile'))
  : (process.env.DOUYIN_EDGE_PROFILE || resolve(homedir(), '.allbot', 'douyin', 'edge-browser-profile'));
const CONSOLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playwrightPath = [
  process.env.DOUYIN_PLAYWRIGHT_MODULE,
  resolve(process.env.ALLBOT_NEWS_DIR || resolve(CONSOLE_ROOT, '..'), 'scripts', 'douyin-rpa', 'node_modules', 'playwright-core', 'index.mjs'),
  resolve(process.cwd(), 'node_modules', 'playwright-core', 'index.mjs'),
].filter(Boolean).find(candidate => existsSync(candidate));
if (!playwrightPath) {
  console.error('[douyin-rpa-login] 找不到 playwright-core，请设置 DOUYIN_PLAYWRIGHT_MODULE');
  process.exit(1);
}
const { chromium } = await import(pathToFileURL(playwrightPath).href);
const context = await chromium.launchPersistentContext(profile, {
  channel: isChrome ? 'chrome' : 'msedge',
  headless: false,
  viewport: { width: 1280, height: 900 },
});
const page = context.pages()[0] ?? await context.newPage();
await page.goto('https://www.douyin.com/jingxuan', { waitUntil: 'domcontentloaded', timeout: 60000 });
console.log(`[douyin-rpa-login] 请在弹出的 ${isChrome ? 'Chrome' : 'Edge'} 窗口扫码登录抖音网页版`);
const deadline = Date.now() + 5 * 60 * 1000;
let logged = false;
let quiet = 0;
while (Date.now() < deadline) {
  const modal = await page.getByText('登录后免费畅享高清视频').count().catch(() => 0);
  if (modal === 0) quiet += 1;
  else quiet = 0;
  if (quiet >= 2) {
    logged = true;
    break;
  }
  await page.waitForTimeout(2000);
}
console.log(logged ? 'LOGGED_IN' : 'LOGIN_TIMEOUT');
await context.close().catch(() => {});
process.exitCode = logged ? 0 : 1;
