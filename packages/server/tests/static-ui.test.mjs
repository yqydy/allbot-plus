// 静态页面：固定映射、安全头、邮件落地页与路径穿越防护。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test('static：根路径返回登录页与安全头', async () => {
  const ctx = await startApp();
  try {
    const response = await ctx.client.request('GET', '/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(response.text.includes('AllBot'));
  } finally {
    await ctx.cleanup();
  }
});

test('static：收件箱包含三栏聊天结构', async () => {
  const ctx = await startApp();
  try {
    const response = await ctx.client.request('GET', '/');
    assert.equal(response.status, 200);
    for (const id of ['rail-channel-list', 'conversation-search', 'compose-dialog', 'accounts-dialog', 'open-accounts', 'login-flow', 'rename-conversation', 'reply-text', 'messages', 'attach-file', 'file-input', 'quote-preview', 'quote-cancel', 'mention-btn', 'mention-menu', 'mention-search', 'mention-list', 'mention-close']) {
      assert.ok(response.text.includes(`id="${id}"`), id);
    }
    // 平台图片是外部 https 地址，CSP 必须允许。
    assert.match(response.headers.get('content-security-policy'), /img-src[^;]*https:/);
  } finally {
    await ctx.cleanup();
  }
});

test('static：脚本与样式类型正确', async () => {
  const ctx = await startApp();
  try {
    const script = await ctx.client.request('GET', '/app.js');
    assert.equal(script.status, 200);
    assert.match(script.headers.get('content-type'), /text\/javascript/);
    // app.js 以 ES module 导入目录状态模块；静态白名单必须同时放行它。
    assert.ok(script.text.includes('/directory-state.js'));
    const directoryState = await ctx.client.request('GET', '/directory-state.js');
    assert.equal(directoryState.status, 200);
    assert.match(directoryState.headers.get('content-type'), /text\/javascript/);
    assert.ok(directoryState.text.includes('beginDirectoryRequest'));
    assert.ok(script.text.includes('/api/inbox'));
    assert.ok(script.text.includes('/api/auth/instance'));
    assert.ok(script.text.includes('/api/accounts'));
    assert.ok(script.text.includes('peerName'));
    // 私聊历史消息把平台 ID 存成 senderName 时，气泡必须回退到会话昵称。
    assert.ok(script.text.includes('looksLikePlatformId(item.senderName'));
    // 引用回复：气泡要能画出被引用的那条消息，并支持点击定位。
    assert.ok(script.text.includes('quoteNode('));
    assert.ok(script.text.includes('data-message-id'));
    // 平台只给引用内容时用 custom 段承载，页面仍要画成引用块。
    assert.ok(script.text.includes('customQuote('));
    assert.ok(script.text.includes('quote.v1'));
    assert.ok(script.text.includes('payload?.quoteText'));
    // 页面要能发起引用：每条消息有引用按钮，发送时带 replyTo。
    assert.ok(script.text.includes('quote-action'));
    assert.ok(script.text.includes('state.replyTo'));
    assert.ok(script.text.includes('replyTo:'));
    // 平台原生媒体没有 URL 时，也要标出尺寸/大小并说明不可预览。
    assert.ok(script.text.includes('平台媒体'));
    assert.ok(script.text.includes('seg-sticker'));
    // 链接缩略图/描述、位置地图与媒体 caption 要真实渲染，不能只剩占位文字。
    assert.ok(script.text.includes('captionNode('));
    assert.ok(script.text.includes('seg-link-thumb'));
    assert.ok(script.text.includes('openstreetmap.org'));
    // SSE 刷新必须串行并丢弃过期响应，否则旧消息会覆盖新消息。
    assert.ok(script.text.includes('refreshAfterEvent'));
    assert.ok(script.text.includes('openSequence'));
    // 撤回消息要在时间线显示“已撤回”占位，而不是继续展示原文。
    assert.ok(script.text.includes('该消息已撤回'));
    assert.ok(script.text.includes('deletedAt'));

    const style = await ctx.client.request('GET', '/style.css');
    assert.equal(style.status, 200);
    assert.match(style.headers.get('content-type'), /text\/css/);
    assert.ok(style.text.includes('.message-row.deleted'));
  } finally {
    await ctx.cleanup();
  }
});

test('static：保留重置密码页面，移除注册邮箱验证页面', async () => {
  const ctx = await startApp();
  try {
    const reset = await ctx.client.request('GET', '/reset-password');
    assert.equal(reset.status, 200);
    assert.match(reset.headers.get('content-type'), /text\/html/);
    assert.equal((await ctx.client.request('GET', '/verify-email')).status, 404);
  } finally {
    await ctx.cleanup();
  }
});

test('static：未知文件返回 404', async () => {
  const ctx = await startApp();
  try {
    assert.equal((await ctx.client.request('GET', '/nope.js')).status, 404);
    assert.equal((await ctx.client.request('GET', '/nested/app.js')).status, 404);
  } finally {
    await ctx.cleanup();
  }
});

test('static：路径穿越拿不到仓库文件', async () => {
  const ctx = await startApp();
  try {
    for (const path of ['/..%2fpackage.json', '/%2e%2e/package.json', '/..%2f..%2fpackage.json']) {
      const response = await ctx.client.request('GET', path);
      assert.equal(response.status, 404, path);
      assert.ok(!response.text.includes('"name"'), path);
      assert.ok(!response.text.includes('packages'), path);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('static：publicDir 可覆盖', async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'public-test-'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>custom-index</title>', 'utf8');
  const ctx = await startApp({ publicDir: dir });
  try {
    const response = await ctx.client.request('GET', '/');
    assert.equal(response.status, 200);
    assert.ok(response.text.includes('custom-index'));
  } finally {
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
