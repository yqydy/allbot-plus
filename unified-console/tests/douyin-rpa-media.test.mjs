// 抖音网页版 RPA（scripts/douyin-edge-rpa.mjs）行为测试：
// 用假 playwright 模块启动真实脚本，不打开浏览器、不联网。
// 覆盖：图片按字节嗅探生成合法扩展名临时文件、file 保留原路径、非图片明确失败、
// 带附件引用拒绝、原生引用成功写 nativeQuote/note 并清理任务、RPA 未确认引用失败。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE_RPA = path.join(ROOT, 'scripts', 'douyin-edge-rpa.mjs');

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PDF_BYTES = Buffer.from('%PDF-1.4\n%fake\n');

const FAKE_PLAYWRIGHT = `
import { appendFileSync, readFileSync } from 'node:fs';
const LOG = process.env.DOUYIN_FAKE_LOG || '';
function log(value) {
  if (LOG) appendFileSync(LOG, JSON.stringify(value) + '\\n', 'utf8');
}
function createPage() {
  const state = { editorText: '' };
  const makeLocator = (selector) => {
    const locator = {
      async count() {
        if (selector.includes('登录后免费') || selector.includes('发送给')) return 0;
        if (selector.includes('button:has-text("发送")')) return 0;
        if (selector.includes('conversationConversationItemtitle')) return 0;
        if (selector.includes('data-stack-layer')) return 0;
        if (selector.includes('getByText:')) return 1;
        if (selector.includes('messageMessageBox')) return 1;
        if (selector.includes('MessageOperatePopBodybuttonItem')) return 1;
        if (selector.includes('MsgInputReferenceref_box')) return 1;
        if (selector.includes('messageEditorinputArea')) return 1;
        if (selector.includes('input[type="file"]')) return 1;
        if (selector.includes('semi-upload-hidden-input')) return 1;
        if (selector.includes('input[placeholder="搜索"]')) return 1;
        if (selector.includes('MessageItemTextbubbleTextContent')) return 1;
        return 0;
      },
      async isVisible() { return true; },
      async click() {},
      async fill() {},
      async press() {},
      first() { return locator; },
      last() { return locator; },
      nth() { return locator; },
      filter() { return locator; },
      async getAttribute(name) {
        if (name === 'accept' && selector.includes('input[type="file"]')) return 'image/*';
        if (name === 'class' && selector.includes('messageMessageBox')) {
          return 'messageMessageBox contentBox';
        }
        return '';
      },
      async allInnerTexts() {
        return selector.includes('MessageItemTextbubbleTextContent') ? ['被引用原文'] : [];
      },
      async innerText() { return state.editorText; },
      async boundingBox() { return { x: 10, y: 10, width: 100, height: 30 }; },
      async setInputFiles(files) {
        const list = Array.isArray(files) ? files : [files];
        const records = list.map((file) => {
          const bytes = readFileSync(file);
          return {
            path: file,
            basename: file.split(/[\\\\/]/).pop(),
            size: bytes.length,
            head: bytes.subarray(0, 8).toString('hex'),
          };
        });
        log({ type: 'setInputFiles', files: records });
      },
      async evaluateAll() { return []; },
      async waitFor() {},
      locator(sub) { return makeLocator(sub); },
      async evaluate() { return null; },
    };
    return locator;
  };
  const page = {
    setDefaultTimeout() {},
    async goto() {},
    async waitForTimeout() {},
    url() { return 'https://www.douyin.com/jingxuan'; },
    isClosed() { return false; },
    locator(selector) { return makeLocator(selector); },
    getByText(text) { return makeLocator('getByText:' + String(text)); },
    keyboard: {
      async press(key) { if (key === 'Backspace' || key === 'Control+A') state.editorText = ''; },
      async insertText(text) { state.editorText = String(text); },
    },
    mouse: { async click() {} },
    async evaluate(fn) {
      const source = String(fn);
      if (source.includes('RefContainer')) {
        return {
          ok: process.env.DOUYIN_FAKE_QUOTE_CONFIRM !== '0',
          index: 0,
          total: 1,
        };
      }
      return undefined;
    },
  };
  return page;
}
export const chromium = {
  async launchPersistentContext() {
    const page = createPage();
    return {
      pages: () => [page],
      async newPage() { return page; },
      async close() {},
    };
  },
};
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForFile(file, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`等待文件超时：${file}`);
}

async function startFakeRpa({ dir, quoteConfirm = true }) {
  const pwPath = path.join(dir, 'fake-playwright.mjs');
  writeFileSync(pwPath, FAKE_PLAYWRIGHT);
  const jobsDir = path.join(dir, 'jobs');
  mkdirSync(jobsDir, { recursive: true });
  const logFile = path.join(dir, 'fake.log');
  const stateFile = path.join(dir, 'state.json');
  const port = await freePort();
  const child = spawn(process.execPath, [EDGE_RPA], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DOUYIN_PLAYWRIGHT_MODULE: pwPath,
      DOUYIN_RPA_PORT: String(port),
      DOUYIN_RPA_STATE: stateFile,
      DOUYIN_RPA_LOG: path.join(dir, 'rpa.log'),
      DOUYIN_EDGE_PROFILE: path.join(dir, 'edge-profile'),
      DOUYIN_BROWSER_PROFILE: path.join(dir, 'chrome-profile'),
      DOUYIN_FAKE_LOG: logFile,
      DOUYIN_FAKE_QUOTE_CONFIRM: quoteConfirm ? '1' : '0',
      CONSOLE_QUOTE_JOBS_DIR: jobsDir,
      ALLBOT_NEWS_DIR: dir,
    },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  try {
    await waitForFile(stateFile);
  } catch (error) {
    child.kill();
    throw new Error(`${error.message}\n${output}`);
  }
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  return {
    port: state.port,
    token: state.token,
    jobsDir,
    logFile,
    async send(body) {
      const response = await fetch(`http://127.0.0.1:${state.port}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rpa-token': state.token },
        body: JSON.stringify(body),
      });
      return { status: response.status, json: await response.json() };
    },
    async stop() {
      try {
        await fetch(`http://127.0.0.1:${state.port}/shutdown`, {
          method: 'POST',
          headers: { 'x-rpa-token': state.token },
        });
      } catch {
        // 忽略关闭失败
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill(); resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

function readFakeLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeQuoteJob(jobsDir, { id = 'job-1', bodyText = '正文', targetText = '被引用原文', peerName = '示例用户' } = {}) {
  writeFileSync(path.join(jobsDir, `${Date.now()}-${id}.json`), JSON.stringify({
    version: 1,
    id,
    channel: 'douyin',
    createdAt: new Date().toISOString(),
    conversationUuid: 'conv-rpa',
    peerName,
    peerNameKey: peerName,
    bodyText,
    target: { messageId: 't1', nativeId: 'n1', text: targetText, isSelf: false, senderName: peerName },
  }));
}

test('douyin RPA：图片走嗅探后的合法扩展名临时文件，file 保留原路径，非图片/带附件引用明确失败', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'douyin-rpa-media-'));
  const rpa = await startFakeRpa({ dir });
  try {
    const imagePath = path.join(dir, 'upl_upload.bin');
    writeFileSync(imagePath, PNG_BYTES);
    const filePath = path.join(dir, '报告.pdf');
    writeFileSync(filePath, PDF_BYTES);

    const imageResult = await rpa.send({
      peerName: '示例用户',
      text: '',
      media: [{ type: 'image', path: imagePath, filename: 'upl_upload.bin', mime: 'application/octet-stream' }],
    });
    assert.equal(imageResult.status, 200, JSON.stringify(imageResult.json));
    let entries = readFakeLog(rpa.logFile).filter((entry) => entry.type === 'setInputFiles');
    assert.equal(entries.length, 1);
    let uploaded = entries[0].files[0];
    assert.match(uploaded.basename, /^upl_upload\.png$/, '图片临时文件必须按字节嗅探改成 .png');
    assert.equal(uploaded.size, PNG_BYTES.length);
    assert.equal(uploaded.head, PNG_BYTES.subarray(0, 8).toString('hex'));

    const fileResult = await rpa.send({
      peerName: '示例用户',
      text: '',
      media: [{ type: 'file', path: filePath, filename: '报告.pdf', mime: 'application/pdf' }],
    });
    assert.equal(fileResult.status, 200, JSON.stringify(fileResult.json));
    entries = readFakeLog(rpa.logFile).filter((entry) => entry.type === 'setInputFiles');
    assert.equal(entries.length, 2);
    uploaded = entries[1].files[0];
    assert.equal(uploaded.path, filePath, 'file 类型必须保留原路径/文件名走文件输入');
    assert.equal(uploaded.size, PDF_BYTES.length);

    const notImage = await rpa.send({
      peerName: '示例用户',
      text: '',
      media: [{ type: 'image', path: filePath, filename: 'fake.png', mime: 'image/png' }],
    });
    assert.equal(notImage.status, 502);
    assert.equal(notImage.json.code, 'MEDIA_UNRESOLVED');
    assert.match(notImage.json.error, /不是可识别的图片格式/);
    assert.equal(readFakeLog(rpa.logFile).filter((entry) => entry.type === 'setInputFiles').length, 2);

    const quoteWithMedia = await rpa.send({
      peerName: '示例用户',
      text: '「引用 示例用户」被引用原文正文',
      quote: true,
      media: [{ type: 'image', path: imagePath, filename: 'upl_upload.bin' }],
    });
    assert.equal(quoteWithMedia.status, 502);
    assert.equal(quoteWithMedia.json.code, 'QUOTE_MEDIA_UNSUPPORTED');
    assert.equal(readFakeLog(rpa.logFile).filter((entry) => entry.type === 'setInputFiles').length, 2);
  } finally {
    await rpa.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin RPA：原生引用成功返回 nativeQuote/note 并清理任务', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'douyin-rpa-quote-'));
  const rpa = await startFakeRpa({ dir });
  try {
    writeQuoteJob(rpa.jobsDir, { id: 'job-ok' });
    const result = await rpa.send({
      peerName: '示例用户',
      text: '「引用 示例用户」被引用原文正文',
      quote: true,
    });
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.ok, true);
    assert.equal(result.json.nativeQuote, true);
    assert.equal(result.json.note, 'rpa_native_quote');
    assert.deepEqual(readdirSync(rpa.jobsDir).filter((name) => name.endsWith('.json')), []);

    // 没有任务且当前 DOM 无法匹配引用目标：明确失败，不发字面文本
    const unresolved = await rpa.send({
      peerName: '示例用户',
      text: '「引用 示例用户」被引用原文正文',
      quote: true,
    });
    assert.equal(unresolved.status, 502);
    assert.equal(unresolved.json.ok, false);
    assert.ok(['QUOTE_TARGET_UNRESOLVED', 'QUOTE_TARGET_NOT_FOUND', 'QUOTE_MENU_NOT_FOUND'].includes(unresolved.json.code));
  } finally {
    await rpa.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('douyin RPA：发送后未确认引用块返回失败，不伪装成功', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'douyin-rpa-quote-fail-'));
  const rpa = await startFakeRpa({ dir, quoteConfirm: false });
  try {
    writeQuoteJob(rpa.jobsDir, { id: 'job-unconfirmed' });
    const result = await rpa.send({
      peerName: '示例用户',
      text: '「引用 示例用户」被引用原文正文',
      quote: true,
    });
    assert.equal(result.status, 502, JSON.stringify(result.json));
    assert.equal(result.json.ok, false);
    assert.equal(result.json.code, 'SEND_NOT_CONFIRMED');
    assert.equal(result.json.outcomeKnown, false);
  } finally {
    await rpa.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
