// 渠道运行环境清单：解析 md 中的机器块、检测依赖、自动安装并回写 AllBot 配置。
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createChannelEnvironmentService,
  parseChannelManifest,
} from '../adapter/src/channels/environments.mjs';

function withTemp(fn) {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'console-env-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function writeManifest(root, channels) {
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  const body = JSON.stringify({ version: 1, channels }, null, 2);
  writeFileSync(
    path.join(root, 'docs', 'channel-environments.md'),
    `# 渠道环境\n\n\`\`\`json channel-env\n${body}\n\`\`\`\n`
  );
}

function writeRuntimeConfig(root, value) {
  mkdirSync(path.join(root, 'runtime'), { recursive: true });
  writeFileSync(
    path.join(root, 'runtime', 'allbot.config.json'),
    `${JSON.stringify(value, null, 2)}\n`
  );
}

test('parseChannelManifest 读取 json channel-env 块，缺块/坏 JSON 抛错', () => {
  const parsed = parseChannelManifest(
    '# x\n\n```json channel-env\n{"version":1,"channels":{"demo":{}}}\n```\n'
  );
  assert.equal(parsed.version, 1);
  assert.deepEqual(Object.keys(parsed.channels), ['demo']);
  assert.throws(() => parseChannelManifest('# no block'), /channel-env/);
  assert.throws(
    () => parseChannelManifest('```json channel-env\n{bad\n```'),
    /JSON|channel-env/
  );
});

test('inspect：文件、配置与人工缺失项', withTemp(async root => {
  writeManifest(root, {
    demo: {
      label: '演示渠道',
      login: 'qr',
      summary: '演示',
      notQrReason: '演示不支持扫码',
      requires: [
        {
          id: 'marker',
          label: '标记文件',
          detect: { type: 'file', path: '${CONSOLE_ROOT}/marker.txt' },
        },
        {
          id: 'launch',
          label: '启动配置',
          detect: { type: 'config', path: 'demo.launch' },
        },
        {
          id: 'browser',
          label: '浏览器',
          detect: { type: 'file-any', paths: ['${CONSOLE_ROOT}/Chrome.exe', '${CONSOLE_ROOT}/Edge.exe'] },
          manual: { reason: '请安装 Chrome 或 Edge', url: 'https://example.test/edge' },
        },
      ],
    },
  });
  writeRuntimeConfig(root, { demo: { launch: { command: 'run' } } });
  mkdirSync(path.join(root, 'runtime'), { recursive: true });

  const service = createChannelEnvironmentService({
    rootDir: root,
    runtimeDir: path.join(root, 'runtime'),
    allbotRoot: root,
  });
  let report = await service.inspect('demo');
  assert.equal(report.ok, false);
  assert.equal(report.known, true);
  assert.equal(report.notQrReason, '演示不支持扫码');
  assert.deepEqual(report.missing.map(item => item.id).sort(), ['browser', 'marker']);
  const browser = report.missing.find(item => item.id === 'browser');
  assert.equal(browser.reason, '请安装 Chrome 或 Edge');
  assert.equal(browser.url, 'https://example.test/edge');
  assert.equal(report.autoPreparable, false);

  writeFileSync(path.join(root, 'marker.txt'), 'x');
  writeFileSync(path.join(root, 'Edge.exe'), 'x');
  report = await service.inspect('demo');
  assert.equal(report.ok, true);
  assert.equal(report.missing.length, 0);
}));

test('inspect：清单缺失或解析失败时降级，不阻塞登录', withTemp(async root => {
  const service = createChannelEnvironmentService({
    rootDir: root,
    runtimeDir: path.join(root, 'runtime'),
    allbotRoot: root,
  });
  const report = await service.inspect('demo');
  assert.equal(report.known, false);
  assert.equal(report.ok, true);
  assert.ok(service.manifestError);

  mkdirSync(path.join(root, 'docs'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'channel-environments.md'), '```json channel-env\n{bad\n```');
  const broken = createChannelEnvironmentService({
    rootDir: root,
    runtimeDir: path.join(root, 'runtime'),
    allbotRoot: root,
  });
  assert.equal((await broken.inspect('demo')).ok, true);
  assert.ok(broken.manifestError);
  const result = await broken.ensure('demo');
  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
}));

test('ensure：缺少自动可装依赖时执行安装命令并重新检测成功', withTemp(async root => {
  writeManifest(root, {
    demo: {
      label: '演示渠道',
      login: 'qr',
      requires: [
        {
          id: 'tool',
          label: '演示工具',
          detect: { type: 'file', path: '${CONSOLE_ROOT}/tool.txt' },
          install: {
            type: 'command',
            command: process.execPath,
            args: ['${CONSOLE_ROOT}/install-tool.mjs'],
            timeoutMs: 20000,
          },
        },
      ],
    },
  });
  writeFileSync(
    path.join(root, 'install-tool.mjs'),
    "import { writeFileSync } from 'node:fs'; writeFileSync('tool.txt', 'installed');\n"
  );
  const service = createChannelEnvironmentService({
    rootDir: root,
    runtimeDir: path.join(root, 'runtime'),
    allbotRoot: root,
  });
  const before = await service.inspect('demo');
  assert.equal(before.ok, false);
  assert.equal(before.autoPreparable, true);

  const result = await service.ensure('demo');
  assert.equal(result.ok, true);
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0].ok, true);
  assert.ok(existsSync(path.join(root, 'tool.txt')));
}));

test('ensure：人工缺失项不执行安装，返回原因与链接', withTemp(async root => {
  writeManifest(root, {
    demo: {
      label: '演示渠道',
      login: 'qr',
      requires: [
        {
          id: 'manual',
          label: '人工环境',
          detect: { type: 'file', path: '${CONSOLE_ROOT}/must-exist' },
          manual: { reason: '需要人工安装', url: 'https://example.test/manual' },
        },
      ],
    },
  });
  const service = createChannelEnvironmentService({
    rootDir: root,
    runtimeDir: path.join(root, 'runtime'),
    allbotRoot: root,
  });
  const result = await service.ensure('demo');
  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 0);
  assert.equal(result.inspection.missing[0].reason, '需要人工安装');
  assert.equal(result.inspection.missing[0].url, 'https://example.test/manual');
}));

test('ensure：安装后写回配置并调用重启 AllBot 回调', withTemp(async root => {
  writeManifest(root, {
    demo: {
      label: '演示渠道',
      login: 'qr',
      requires: [
        {
          id: 'fakebili',
          label: '演示 CLI',
          detect: {
            type: 'command',
            names: ['fakebili'],
            extraDirs: ['${CONSOLE_ROOT}/bin'],
          },
          install: {
            type: 'command',
            command: process.execPath,
            args: ['${CONSOLE_ROOT}/install-cli.mjs'],
            timeoutMs: 20000,
            writeConfig: {
              path: 'bilibili.binPath',
              command: 'fakebili',
              extraDirs: ['${CONSOLE_ROOT}/bin'],
            },
            changesAllbotConfig: true,
          },
        },
      ],
    },
  });
  writeRuntimeConfig(root, {});
  writeFileSync(
    path.join(root, 'install-cli.mjs'),
    "import { mkdirSync, writeFileSync } from 'node:fs'; mkdirSync('bin', { recursive: true }); writeFileSync('bin/fakebili.cmd', '@echo off\\r\\n');\n"
  );
  let restarted = 0;
  const service = createChannelEnvironmentService({
    rootDir: root,
    runtimeDir: path.join(root, 'runtime'),
    allbotRoot: root,
    restartAllbot: async () => {
      restarted += 1;
      return { ok: true };
    },
  });
  const result = await service.ensure('demo', { restartAfterChanges: true });
  assert.equal(result.ok, true);
  assert.equal(result.restartRequired, true);
  assert.equal(result.restarted, true);
  assert.equal(restarted, 1);
  const config = JSON.parse(
    readFileSync(path.join(root, 'runtime', 'allbot.config.json'), 'utf8')
  );
  assert.match(String(config.bilibili?.binPath), /fakebili\.cmd$/);
}));

test('仓库 docs/channel-environments.md 覆盖全部 20 个渠道与关键依赖', () => {
  const markdown = readFileSync(
    new URL('../docs/channel-environments.md', import.meta.url),
    'utf8'
  );
  const parsed = parseChannelManifest(markdown);
  const ids = Object.keys(parsed.channels);
  assert.equal(ids.length, 20);
  for (const id of [
    'qqbot', 'wecom_kf', 'wecom', 'feishu', 'dingtalk', 'onebot', 'xianyu',
    'taobao', 'xhs', 'douyin', 'jd', 'http', 'bilibili', 'weibo', 'weibo_web',
    'wechat_ipad', 'wecom_aibot', 'openim', 'kook', 'wechat_selkies',
  ]) {
    assert.ok(parsed.channels[id], `缺少渠道 ${id}`);
  }
  assert.ok(parsed.channels.onebot.requires.some(item => item.id === 'napcat' && item.install));
  const onebotInstall = parsed.channels.onebot.requires.find(item => item.id === 'napcat').install;
  assert.ok(
    onebotInstall.args.some(arg => String(arg).includes('prepare-onebot-env.mjs')),
    'OneBot 环境准备应走只写 launch 的包装脚本，不预建占位账号'
  );
  assert.ok(parsed.channels.bilibili.requires.some(item => item.id === 'bili-cli' && item.install?.writeConfig));
  assert.ok(parsed.channels.qqbot.notQrReason);
  assert.ok(parsed.channels.onebot.login === 'qr');
});
