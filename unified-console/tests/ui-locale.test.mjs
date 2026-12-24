// 界面语言收敛：只保留简体中文。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCALE_DIR = path.join(ROOT, 'ui/app/javascript/dashboard/i18n/locale');

test('只保留 zh_CN 一种语言目录', () => {
  const dirs = readdirSync(LOCALE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(dirs, ['zh_CN']);
});

test('i18n 入口只 glob zh_CN', () => {
  const source = readFileSync(
    path.join(ROOT, 'ui/app/javascript/dashboard/i18n/index.js'),
    'utf8',
  );
  assert.match(source, /locale\/zh_CN/);
  assert.doesNotMatch(source, /locale\/en\//);
});

test('dashboard 入口默认语言与回退语言都是 zh_CN', () => {
  const source = readFileSync(
    path.join(ROOT, 'ui/app/javascript/entrypoints/dashboard.js'),
    'utf8',
  );
  assert.match(source, /locale:\s*'zh_CN'/);
  assert.match(source, /fallbackLocale:\s*'zh_CN'/);
});
