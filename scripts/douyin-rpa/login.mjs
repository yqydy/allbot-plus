// 持久浏览器扫码登录（仅一次）。登录态保存在独立 profile，不写入仓库。
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const PROFILE = process.env.DOUYIN_BROWSER_PROFILE
  ?? resolve(homedir(), '.allbot', 'douyin', 'browser-profile');

const context = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chrome',
  headless: false,
  viewport: { width: 1280, height: 900 },
});
const page = context.pages()[0] ?? await context.newPage();
await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
console.log('[douyin-rpa] 请在弹出的 Chrome 窗口用抖音 App 扫码登录');

const deadline = Date.now() + 5 * 60 * 1000;
let logged = false;
let quiet = 0;
while (Date.now() < deadline) {
  const modal = await page.locator('text=登录后免费畅享高清视频').count().catch(() => 0);
  const loginButton = await page.locator('button:has-text("登录")').count().catch(() => 0);
  if (modal === 0 && loginButton === 0) quiet += 1;
  else quiet = 0;
  if (quiet >= 2) {
    logged = true;
    break;
  }
  await page.waitForTimeout(2000);
}

console.log(logged ? 'LOGGED_IN' : 'LOGIN_TIMEOUT');
if (logged) {
  await page.screenshot({ path: 'temp/douyin-rpa-logged.png' });
  console.log('[douyin-rpa] 登录态已保存到 profile');
}
await context.close();
