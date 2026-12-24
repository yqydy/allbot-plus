// 只读探测：持久 profile 能否在 headless Chrome 下保持登录并打开消息面板。
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

const profile = process.env.DOUYIN_BROWSER_PROFILE
  ?? resolve(homedir(), '.allbot', 'douyin', 'browser-profile');
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chrome',
  headless: true,
  viewport: { width: 1400, height: 950 },
});
const page = context.pages()[0] ?? await context.newPage();
await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(5000);
const modal = await page.locator('text=登录后免费畅享高清视频').count().catch(() => 0);
console.log('LOGIN_MODAL', modal);
await page.getByText('消息', { exact: true }).first().click({ timeout: 10000 }).catch(() => {});
await page.waitForTimeout(4000);
const inputs = await page.locator('input[placeholder="搜索"]').count().catch(() => 0);
const editor = await page.locator('.messageEditorinputArea').count().catch(() => 0);
console.log('PANEL_SEARCH_INPUTS', inputs, 'EDITOR_NODES', editor);
await context.close();
