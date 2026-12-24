// 渠道子进程窗口隐藏契约：Windows 下由 GUI/无控制台进程（Electron 壳、隐藏服务）
// 拉起控制台子系统子进程时，缺 windowsHide 会在桌面闪黑框，必须统一隐藏。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');
const count = (source, needle) => source.split(needle).length - 1;

test('渠道 provider 的控制台子进程调用都带 windowsHide', () => {
  const expectations = [
    ['packages/provider-douyin/index.js', 3],
    ['packages/provider-bilibili/src/cli.js', 1],
    ['packages/provider-catbus/src/client.js', 5],
    ['packages/provider-catbus/src/jd-account.js', 2],
    ['packages/provider-catbus/src/taobao-accounts.js', 2],
    ['packages/provider-weibo-web/src/account-login.js', 2],
  ];
  for (const [file, min] of expectations) {
    const source = read(file);
    assert.ok(
      count(source, 'windowsHide: true') >= min,
      `${file} 至少 ${min} 处 spawn 需要 windowsHide: true`,
    );
  }
});

test('onebot 非提权启动隐藏窗口，提权启动保留 UAC 可见', () => {
  const source = read('packages/provider-onebot/index.js');
  assert.match(source, /windowsHide:\s*!elevate/);
  assert.doesNotMatch(source, /windowsHide:\s*false/);
});

test('渠道登录/辅助脚本的控制台子进程隐藏，登录浏览器保持可见', () => {
  const taobao = read('scripts/taobao-login.mjs');
  assert.ok(count(taobao, 'windowsHide: true') >= 1, 'taobao-login 的 catbus 子进程需要隐藏');
});

test('抖音网页版旧发送 daemon 支持后台 headless 开关', () => {
  const source = read('scripts/douyin-rpa/daemon.mjs');
  assert.match(source, /process\.env\.DOUYIN_RPA_HEADLESS/);
  assert.match(source, /headless:\s*HEADLESS/);
});
