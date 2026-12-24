#!/usr/bin/env node
// 构建统一控制台 UI 的生产产物（默认输出 ui/dist-standalone），
// 供 scripts/ui-static-server.mjs 托管。
//
//   node scripts/build-ui.mjs
//
// 与 Vite dev server 共用 vite.standalone.config.ts，只是走 build 而不是 serve。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(ROOT, 'ui');
const DIST = process.env.UI_DIST_DIR || path.join(UI_DIR, 'dist-standalone');
const VITE = path.join(UI_DIR, 'node_modules', 'vite', 'bin', 'vite.js');

if (!existsSync(VITE)) {
  console.error(`[build-ui] 找不到 vite：${VITE}\n  先在 ui/ 下安装依赖（ui/node_modules 是 junction）。`);
  process.exit(1);
}

const started = Date.now();
console.log(`[build-ui] vite build → ${DIST}`);

const result = spawnSync(
  process.execPath,
  [
    VITE,
    'build',
    '--config',
    'vite.standalone.config.ts',
    '--outDir',
    DIST,
    '--emptyOutDir',
  ],
  { cwd: UI_DIR, stdio: 'inherit', windowsHide: true, env: process.env }
);

const seconds = ((Date.now() - started) / 1000).toFixed(1);

if (result.status !== 0) {
  console.error(`[build-ui] 构建失败（exit ${result.status ?? 'n/a'}，${seconds}s）`);
  process.exit(result.status ?? 1);
}
if (!existsSync(path.join(DIST, 'index.html'))) {
  console.error('[build-ui] 构建完成但缺少 index.html，产物不完整');
  process.exit(1);
}

console.log(`[build-ui] 完成（${seconds}s）→ ${DIST}`);
