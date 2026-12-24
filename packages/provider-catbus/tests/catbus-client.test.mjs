import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseCmdShim, resolveWindowsCommand } from '../src/client.js';

const SHIM = [
  '@ECHO off',
  'SET dp0=%~dp0',
  '"%_prog%"  "%dp0%\\node_modules\\catbus-cli\\dist\\cli\\main.js" %*',
].join('\r\n');

test('catbus：解析 npm .cmd shim 的 JS 入口', () => {
  const script = parseCmdShim('C:\\tools\\npm\\catbus.cmd', SHIM);
  assert.equal(script, 'C:\\tools\\npm\\node_modules\\catbus-cli\\dist\\cli\\main.js');
});

test('catbus：不是 npm shim 时返回 null', () => {
  assert.equal(parseCmdShim('C:\\tools\\catbus.cmd', '@echo off\r\ncatbus.exe %*'), null);
});

test('catbus：Windows 下把 .cmd 路径解析成 node + JS 入口', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'catbus-shim-'));
  try {
    const shim = join(dir, 'catbus.cmd');
    writeFileSync(shim, SHIM);
    const resolved = resolveWindowsCommand(shim);
    assert.ok(resolved);
    assert.equal(resolved.command, process.execPath);
    assert.ok(resolved.prefix[0].endsWith(join('node_modules', 'catbus-cli', 'dist', 'cli', 'main.js')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
