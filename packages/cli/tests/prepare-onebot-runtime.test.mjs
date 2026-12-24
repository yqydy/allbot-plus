// 一键准备脚本的纯函数：QQ 检测、版本比较、launch 配置合并。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import {
  TESTED_QQ_VERSIONS,
  applyOnebotLaunch,
  buildLaunchSpec,
  compareQqVersion,
  describeQq,
  findQq,
  parseArgs,
  parseRegUninstall,
  uinFromLaunch,
} from '../../../scripts/prepare-onebot-runtime.mjs';

test('准备脚本：解析参数与布尔开关', () => {
  assert.deepEqual(parseArgs(['--qq', 'E:\\qq\\QQ.exe', '--force', '--uin=123']), {
    _: [],
    qq: 'E:\\qq\\QQ.exe',
    force: true,
    uin: '123',
  });
  assert.throws(() => parseArgs(['--qq']), /缺少值/);
});

test('准备脚本：QQ 版本比较', () => {
  assert.equal(compareQqVersion('9.9.33-52230', '9.9.22-40990') > 0, true);
  assert.equal(compareQqVersion('9.9.33-51802', '9.9.33-52230') < 0, true);
  assert.equal(compareQqVersion('未知', '9.9.33-52230'), -1);
});

test('准备脚本：从注册表输出提取卸载路径', () => {
  const output = '    UninstallString    REG_SZ    "C:\\Program Files\\Tencent\\QQNT\\Uninstall.exe"';
  assert.equal(parseRegUninstall(output), 'C:\\Program Files\\Tencent\\QQNT\\Uninstall.exe');
  assert.equal(parseRegUninstall('nothing'), null);
});

test('准备脚本：从 QQ versions 目录读取真实版本', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-qq-detect-'));
  try {
    const app = join(dir, 'versions', '9.9.33-52230', 'resources', 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ version: '9.9.33-52230' }));
    writeFileSync(join(dir, 'QQ.exe'), '');

    const info = describeQq(join(dir, 'QQ.exe'));
    assert.equal(info.version, '9.9.33-52230');
    assert.equal(info.root, dir);

    const found = findQq({ qq: dir });
    assert.equal(found.exe, join(dir, 'QQ.exe'));
    assert.equal(found.version, '9.9.33-52230');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('准备脚本：launch 配置固定 NapCat 路径、环境变量与提权', () => {
  const spec = buildLaunchSpec({
    installDir: 'C:\\AllBot\\napcat',
    qqExe: 'E:\\xiazai\\qq\\QQ.exe',
    uin: '1000000006',
    elevate: true,
  });
  assert.equal(spec.command, 'cmd.exe');
  assert.deepEqual(spec.args, [
    '/c',
    resolve('C:\\AllBot\\napcat', 'launcher.bat'),
    '-q',
    '1000000006',
  ]);
  assert.equal(spec.cwd, resolve('C:\\AllBot\\napcat'));
  assert.equal(spec.elevate, true);
  assert.equal(spec.env, undefined);
});

test('准备脚本：写配置时保留已有端点并创建账号', () => {
  const { config, account } = applyOnebotLaunch(
    { onebot: { accounts: [{ id: 'qq-main', httpUrl: 'http://127.0.0.1:3999' }] } },
    { accountId: 'qq-main', launch: { command: 'nap.exe' } },
  );
  assert.equal(account.httpUrl, 'http://127.0.0.1:3999');
  assert.equal(account.wsUrl, 'ws://127.0.0.1:3001');
  assert.deepEqual(account.launch, { command: 'nap.exe' });

  const created = applyOnebotLaunch({}, { accountId: 'qq-second', launch: { command: 'x' } });
  assert.equal(created.config.onebot.accounts.length, 1);
  assert.equal(created.account.id, 'qq-second');
});

test('准备脚本：沿用已有快速登录 QQ 号', () => {
  assert.equal(uinFromLaunch({ args: ['QQ.exe', 'hook.dll', '-q', '123456'] }), '123456');
  assert.equal(uinFromLaunch({ args: ['QQ.exe'] }), null);
  assert.equal(uinFromLaunch(null), null);
  assert.deepEqual(TESTED_QQ_VERSIONS, ['9.9.33-52230']);
});
