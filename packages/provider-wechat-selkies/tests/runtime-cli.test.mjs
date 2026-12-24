import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULT_IMAGE, dataDirFile } from '../src/runtime-spec.js';
import { DATA_MARKER_FILE, parseRuntimeArgs, runRuntimeCommand } from '../src/runtime-cli.js';

function makeTempDir(t, prefix = 'wechat-selkies-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function collector() {
  const lines = [];
  const fn = (line) => lines.push(String(line));
  fn.lines = lines;
  fn.text = () => lines.join('\n');
  return fn;
}

// 可变的假 docker 状态：pull/run/rm 会改变后续 inspect 的结果。
function createScriptedRunner(overrides = {}) {
  const state = {
    cli: true,
    daemon: true,
    imageExists: false,
    container: null,
    pullOk: true,
    buildOk: true,
    exportApi: true,
    runOk: true,
    logLines: ['log-line-1'],
    ...overrides,
  };
  const calls = [];

  function imageInspect() {
    return state.imageExists
      ? { code: 0, stdout: JSON.stringify([{ Id: 'sha256:abc', Size: 1, RepoTags: [DEFAULT_IMAGE] }]), stderr: '' }
      : { code: 1, stdout: '', stderr: 'No such image' };
  }

  function containerInspect() {
    if (!state.container) return { code: 1, stdout: '', stderr: 'No such container' };
    return {
      code: 0,
      stdout: JSON.stringify([{
        Id: 'container-id-1',
        State: { Running: state.container.running, Status: state.container.running ? 'running' : 'exited' },
        Config: { Image: state.container.image },
      }]),
      stderr: '',
    };
  }

  async function run(args) {
    calls.push({ type: 'run', args });
    const [first, second] = args;

    if (first === '--version') {
      return state.cli
        ? { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' }
        : { code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) };
    }
    if (first === 'info') {
      return state.daemon ? { code: 0, stdout: '29.9.2\n', stderr: '' } : { code: 1, stdout: '', stderr: 'Cannot connect' };
    }
    if (first === 'image' && second === 'inspect') return imageInspect();
    if (first === 'container' && second === 'inspect') return containerInspect();
    if (first === 'exec') {
      return state.exportApi
        ? { code: 0, stdout: '', stderr: '' }
        : { code: 1, stdout: '', stderr: 'test: no such file' };
    }
    if (first === 'pull') return state.pullOk ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'pull failed' };
    if (first === 'run') {
      if (!state.runOk) return { code: 1, stdout: '', stderr: 'run failed' };
      state.container = { running: true, image: args[args.length - 1] };
      return { code: 0, stdout: 'new-container-id\n', stderr: '' };
    }
    if (first === 'start') {
      if (state.container) state.container.running = true;
      return { code: 0, stdout: 'container-id-1\n', stderr: '' };
    }
    if (first === 'stop') {
      if (state.container) state.container.running = false;
      return { code: 0, stdout: 'container-id-1\n', stderr: '' };
    }
    if (first === 'rm') {
      state.container = null;
      return { code: 0, stdout: 'container-id-1\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }

  async function stream(args, opts = {}) {
    calls.push({ type: 'stream', args });
    if (args[0] === 'build') {
      if (!state.buildOk) return { ok: false, code: 1, error: new Error('build failed') };
      opts.onLine?.('Step 1/2 : FROM ubuntu');
      opts.onLine?.('Successfully tagged');
      state.imageExists = true;
      return { ok: true, code: 0 };
    }
    if (args[0] === 'pull') {
      if (!state.pullOk) return { ok: false, code: 1, error: new Error('pull failed') };
      opts.onLine?.('Pulling...');
      opts.onLine?.('Done');
      state.imageExists = true;
      return { ok: true, code: 0 };
    }
    if (args[0] === 'load') {
      opts.onLine?.('Loaded image');
      state.imageExists = true;
      return { ok: true, code: 0 };
    }
    if (args[0] === 'logs') {
      for (const line of state.logLines) opts.onLine?.(line);
      return { ok: true, code: 0 };
    }
    return { ok: true, code: 0 };
  }

  return { calls, run, stream, state };
}

function makeDeps(runner, stdout, stderr, extra = {}) {
  return {
    runner,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    randomBytes: (size) => Buffer.alloc(size, 7),
    now: () => 0,
    sleep: async () => {},
    platform: 'win32',
    env: {},
    home: 'C:\\Users\\me',
    stdout,
    stderr,
    ...extra,
  };
}

test('parseRuntimeArgs：命令与选项', () => {
  const { command, options } = parseRuntimeArgs([
    'prepare',
    '--image', 'img:2',
    '--http-port', '40000',
    '--build-context', 'C:\\src\\wechat-selkies',
    '--no-export',
    '--dry-run',
    '--recreate',
  ]);

  assert.equal(command, 'prepare');
  assert.equal(options.image, 'img:2');
  assert.equal(options.httpPort, 40000);
  assert.equal(options.buildContext, 'C:\\src\\wechat-selkies');
  assert.equal(options.enableExport, false);
  assert.equal(options.dryRun, true);
  assert.equal(options.recreate, true);
});

test('parseRuntimeArgs：支持 --key=value', () => {
  const { command, options } = parseRuntimeArgs(['status', '--container=my-box', '--tail=50']);
  assert.equal(command, 'status');
  assert.equal(options.containerName, 'my-box');
  assert.equal(options.tail, 50);
});

test('parseRuntimeArgs：未知命令、未知选项、缺值都抛错', () => {
  assert.throws(() => parseRuntimeArgs(['nope']), /未知命令/);
  assert.throws(() => parseRuntimeArgs(['prepare', '--wat']), /未知选项/);
  assert.throws(() => parseRuntimeArgs(['prepare', '--image']), /缺少值/);
});

test('prepare：daemon 未运行返回 DOCKER_DAEMON_DOWN，不拉镜像', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({ daemon: false });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 1);
  assert.match(stderr.text(), /DOCKER_DAEMON_DOWN/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
  assert.equal(existsSync(configPath), false);
});

test('prepare：镜像不存在且给定 --build-context 时本地构建，成功后写 runtime.env 与配置且密码不打印', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const buildContext = join(dir, 'wechat-selkies-src');
  const runner = createScriptedRunner({ imageExists: false, container: null });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: [
      'prepare',
      '--data-dir', dataDir,
      '--config', configPath,
      '--account', 'acc-1',
      '--build-context', buildContext,
    ],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
  const buildCall = runner.calls.find((call) => call.type === 'stream' && call.args[0] === 'build');
  assert.ok(buildCall, '应调用 docker build');
  assert.deepEqual(buildCall.args, [
    'build',
    '--build-arg',
    'INSTALL_QQ=false',
    '--build-arg',
    'INSTALL_PCMANFM=false',
    '-t',
    DEFAULT_IMAGE,
    buildContext,
  ]);
  assert.ok(runner.calls.some((call) => call.args[0] === 'run'));

  const envFile = dataDirFile(dataDir, 'runtime.env');
  assert.equal(existsSync(envFile), true);
  const envText = readFileSync(envFile, 'utf8');
  const password = envText.match(/^PASSWORD=(.*)$/m)?.[1];
  assert.ok(password, 'runtime.env 应包含 PASSWORD');
  assert.equal(envText.includes(`CUSTOM_USER=abc`), true);
  assert.equal(envText.includes('ENABLE_WECHAT_EXPORT=true'), true);

  // 密码不得出现在终端输出
  assert.equal(stdout.text().includes(password), false);
  assert.equal(stderr.text().includes(password), false);

  if (process.platform !== 'win32') {
    assert.equal(statSync(envFile).mode & 0o777, 0o600);
  }

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(config.wechatSelkies.runtime.image, DEFAULT_IMAGE);
  assert.equal(config.wechatSelkies.runtime.dataDir, dataDir);
  assert.equal(config.wechatSelkies.runtime.containerName, 'allbot-wechat-selkies');
  assert.equal(config.wechatSelkies.runtime.password, password);
  assert.equal(config.wechatSelkies.runtime.enableExport, true);
});

test('prepare：镜像已存在时不拉取；容器已运行返回 alreadyRunning', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
  assert.match(stdout.text(), /已在运行/);
  assert.equal(existsSync(configPath), true);
});

test('prepare：--dry-run 只打印命令，不执行 docker、不写文件', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'not-created');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner();
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath, '--dry-run'],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.equal(runner.calls.length, 0);
  assert.match(stdout.text(), /docker build/);
  assert.match(stdout.text(), /INSTALL_QQ=false/);
  assert.match(stdout.text(), /--build-context/);
  assert.doesNotMatch(stdout.text(), /docker pull/);
  assert.match(stdout.text(), /docker run/);
  assert.equal(existsSync(dataDir), false);
  assert.equal(existsSync(configPath), false);
});

test('prepare：--dry-run 带 --build-context 时打印构建命令而不是拉取', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'not-created');
  const configPath = join(dir, 'allbot.config.json');
  const buildContext = join(dir, 'wechat-selkies-src');
  const runner = createScriptedRunner();
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath, '--dry-run', '--build-context', buildContext],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.equal(runner.calls.length, 0);
  assert.match(stdout.text(), new RegExp(`docker build .* -t ${DEFAULT_IMAGE} `));
  assert.ok(stdout.text().includes(buildContext));
  assert.doesNotMatch(stdout.text(), /docker pull/);
  assert.equal(existsSync(dataDir), false);
  assert.equal(existsSync(configPath), false);
});

test('prepare：--registry 与 --build-context 同用时构建 tag 不叠加 registry 前缀', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'not-created');
  const configPath = join(dir, 'allbot.config.json');
  const buildContext = join(dir, 'wechat-selkies-src');
  const runner = createScriptedRunner();
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: [
      'prepare',
      '--data-dir', dataDir,
      '--config', configPath,
      '--dry-run',
      '--build-context', buildContext,
      '--registry', 'mirror.example.com',
    ],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), new RegExp(`-t ${DEFAULT_IMAGE} `));
  assert.equal(stdout.text().includes('mirror.example.com'), false);
});

test('prepare：镜像缺失且无 --build-context 返回 IMAGE_MISSING，并提示构建命令', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({ imageExists: false, container: null });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 1);
  assert.match(stderr.text(), /IMAGE_MISSING/);
  assert.match(stderr.text(), /docker build/);
  assert.match(stderr.text(), /INSTALL_QQ=false/);
  assert.match(stderr.text(), /--build-context/);
  assert.equal(runner.calls.some((call) => call.type === 'stream'), false);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
  assert.equal(existsSync(configPath), false);
});

test('prepare：镜像缺少导出 API 时返回 EXPORT_API_MISSING，不删除容器', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({
    imageExists: true,
    container: null,
    exportApi: false,
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 1);
  assert.match(stderr.text(), /EXPORT_API_MISSING/);
  assert.match(stderr.text(), /镜像不含导出 API/);
  assert.match(stderr.text(), /--build-context/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'rm'), false);
  assert.equal(existsSync(configPath), false);
});

test('prepare：镜像不一致默认返回 RECREATE_REQUIRED，不删容器', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: 'old:1' },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 1);
  assert.match(stderr.text(), /RECREATE_REQUIRED/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'rm'), false);
});

test('prepare：--recreate 才删除并重建容器', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: 'old:1' },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath, '--recreate'],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.ok(runner.calls.some((call) => call.args[0] === 'rm'));
  assert.ok(runner.calls.some((call) => call.args[0] === 'run'));
});

test('prepare：原子合并配置，保留其它键和已有 wechatSelkies 内容', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, JSON.stringify({ other: 1, wechatSelkies: { keep: true } }, null, 2));

  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(config.other, 1);
  assert.equal(config.wechatSelkies.keep, true);
  assert.equal(config.wechatSelkies.runtime.httpPort, 39000);
  assert.equal(config.wechatSelkies.runtime.containerName, 'allbot-wechat-selkies');
});

test('status：输出 docker / image / container / health 四行', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['status', '--data-dir', dataDir],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /docker: ok/);
  assert.match(stdout.text(), /image: .*已存在/);
  assert.match(stdout.text(), /container: allbot-wechat-selkies running/);
  assert.match(stdout.text(), /health: ok/);
});

test('start：容器已运行保持幂等，不重复 docker start', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['start', '--data-dir', dataDir],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /已在运行/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'start'), false);
});

test('start：镜像缺失返回 IMAGE_MISSING，不执行 docker run', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({ imageExists: false, container: null });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['start', '--data-dir', dataDir],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 1);
  assert.match(stderr.text(), /IMAGE_MISSING/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'run'), false);
});

test('stop：容器不存在也视为成功（幂等）', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({ container: null });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['stop', '--data-dir', dataDir],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /未运行/);
});

test('logs：输出容器日志', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({ logLines: ['hello-log'] });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['logs', '--data-dir', dataDir],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /hello-log/);
  const logCall = runner.calls.find((call) => call.args[0] === 'logs');
  assert.deepEqual(logCall.args, ['logs', '--tail', '200', 'allbot-wechat-selkies']);
});

test('remove：默认保留数据目录；--purge-data 必须再加 --confirm', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({ container: { running: false, image: DEFAULT_IMAGE } });
  const stdout = collector();
  const stderr = collector();
  const deps = makeDeps(runner, stdout, stderr);

  // 先造一个数据目录，验证默认 remove 只删容器、保留数据
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'keep.txt'), 'keep');

  assert.equal(await runRuntimeCommand({ argv: ['remove', '--data-dir', dataDir], deps }), 0);
  assert.equal(existsSync(dataDir), true);

  // purge-data 缺少 confirm：拒绝，退出码 2
  const stdout2 = collector();
  const stderr2 = collector();
  const deps2 = makeDeps(runner, stdout2, stderr2);
  assert.equal(await runRuntimeCommand({ argv: ['remove', '--data-dir', dataDir, '--purge-data'], deps: deps2 }), 2);
  assert.match(stderr2.text(), /二次确认/);
  assert.equal(existsSync(dataDir), true);

  // purge-data + confirm 才删除数据目录；数据目录必须带 prepare/start 写入的标记
  writeFileSync(join(dataDir, DATA_MARKER_FILE), JSON.stringify({ containerName: 'allbot-wechat-selkies' }));
  const stdout3 = collector();
  const stderr3 = collector();
  const deps3 = makeDeps(runner, stdout3, stderr3);
  assert.equal(await runRuntimeCommand({ argv: ['remove', '--data-dir', dataDir, '--purge-data', '--confirm'], deps: deps3 }), 0);
  assert.equal(existsSync(dataDir), false);
});

test('remove --purge-data --confirm：数据目录缺少标记时拒绝删除，容器也不删除', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const runner = createScriptedRunner({ container: { running: false, image: DEFAULT_IMAGE } });
  const stdout = collector();
  const stderr = collector();
  const deps = makeDeps(runner, stdout, stderr);

  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'keep.txt'), 'keep');

  const code = await runRuntimeCommand({
    argv: ['remove', '--data-dir', dataDir, '--purge-data', '--confirm'],
    deps,
  });

  assert.equal(code, 2);
  assert.match(stderr.text(), /标记/);
  assert.equal(existsSync(dataDir), true);
  assert.equal(runner.calls.some((call) => call.args[0] === 'rm'), false);
});

test('remove --purge-data --confirm：--data-dir . 命中当前目录/仓库根时拒绝', async (t) => {
  const dir = makeTempDir(t);
  const runner = createScriptedRunner({ container: { running: false, image: DEFAULT_IMAGE } });
  const stdout = collector();
  const stderr = collector();
  const deps = makeDeps(runner, stdout, stderr);

  const code = await runRuntimeCommand({
    argv: ['remove', '--data-dir', '.', '--purge-data', '--confirm'],
    deps,
  });

  assert.equal(code, 2);
  assert.match(stderr.text(), /当前工作目录|仓库根目录/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'rm'), false);
  assert.equal(existsSync(dir), true);
});

test('status/stop 从 --config 的 wechatSelkies.runtime 读取目标，CLI 显式选项覆盖', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'custom-data');
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, JSON.stringify({
    wechatSelkies: {
      runtime: {
        image: 'custom:image',
        dataDir,
        containerName: 'custom-box',
        httpPort: 41000,
        httpsPort: 41001,
        exportPort: 41002,
        password: 'config-secret-password',
      },
    },
  }));

  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: 'custom:image' },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['status', '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /custom:image/);
  assert.match(stdout.text(), /custom-box running/);
  // 密码不得进入输出
  assert.equal(stdout.text().includes('config-secret-password'), false);
  assert.equal(stderr.text().includes('config-secret-password'), false);
  // 探测目标来自配置
  assert.ok(runner.calls.some((call) => call.args[0] === 'image' && call.args[2] === 'custom:image'));
  assert.ok(runner.calls.some((call) => call.args[0] === 'container' && call.args[2] === 'custom-box'));

  const stopRunner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: 'custom:image' },
  });
  const stopStdout = collector();
  const stopStderr = collector();
  const stopCode = await runRuntimeCommand({
    argv: ['stop', '--config', configPath],
    deps: makeDeps(stopRunner, stopStdout, stopStderr),
  });
  assert.equal(stopCode, 0);
  assert.ok(stopRunner.calls.some((call) => call.args[0] === 'stop' && call.args[1] === 'custom-box'));

  // 显式 --container 覆盖配置
  const overrideRunner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: 'custom:image' },
  });
  const overrideStdout = collector();
  const overrideStderr = collector();
  const overrideCode = await runRuntimeCommand({
    argv: ['status', '--config', configPath, '--container', 'override-box'],
    deps: makeDeps(overrideRunner, overrideStdout, overrideStderr),
  });
  assert.equal(overrideCode, 0);
  assert.match(overrideStdout.text(), /override-box running/);
  assert.ok(overrideRunner.calls.some((call) => call.args[0] === 'container' && call.args[2] === 'override-box'));
});

test('status/stop 未给 --config 时默认读取 cwd 的 allbot.config.json（容器与端口）', async (t) => {
  const dir = makeTempDir(t);
  const cwd = join(dir, 'work');
  const dataDir = join(dir, 'cfg-data');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'allbot.config.json'), JSON.stringify({
    wechatSelkies: {
      runtime: {
        image: 'cfg:image',
        dataDir,
        containerName: 'cfg-box',
        httpPort: 42000,
        httpsPort: 42001,
        exportPort: 42002,
        password: 'cfg-password',
      },
    },
  }));

  const previousCwd = process.cwd();
  process.chdir(cwd);
  try {
    const runner = createScriptedRunner({
      imageExists: true,
      container: { running: true, image: 'cfg:image' },
    });
    const stdout = collector();
    const stderr = collector();
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(String(url));
      return { ok: true, status: 200 };
    };

    const code = await runRuntimeCommand({
      argv: ['status'],
      deps: makeDeps(runner, stdout, stderr, { fetchImpl }),
    });

    assert.equal(code, 0);
    assert.match(stdout.text(), /cfg:image 已存在/);
    assert.match(stdout.text(), /cfg-box running/);
    assert.ok(runner.calls.some((call) => call.args[0] === 'container' && call.args[2] === 'cfg-box'));
    assert.ok(runner.calls.some((call) => call.args[0] === 'image' && call.args[2] === 'cfg:image'));
    // 健康检查走配置里的 httpPort
    assert.ok(urls.some((url) => url === 'http://127.0.0.1:42000/api/health'));

    const stopRunner = createScriptedRunner({
      imageExists: true,
      container: { running: true, image: 'cfg:image' },
    });
    const stopStdout = collector();
    const stopStderr = collector();
    const stopCode = await runRuntimeCommand({
      argv: ['stop'],
      deps: makeDeps(stopRunner, stopStdout, stopStderr),
    });
    assert.equal(stopCode, 0);
    assert.ok(stopRunner.calls.some((call) => call.args[0] === 'stop' && call.args[1] === 'cfg-box'));
  } finally {
    process.chdir(previousCwd);
  }
});

test('prepare 未给 --config 时写入 cwd 的 ./allbot.config.json', async (t) => {
  const dir = makeTempDir(t);
  const cwd = join(dir, 'work');
  const dataDir = join(dir, 'data');
  mkdirSync(cwd, { recursive: true });

  const previousCwd = process.cwd();
  process.chdir(cwd);
  try {
    const configPath = join(cwd, 'allbot.config.json');
    const runner = createScriptedRunner({
      imageExists: true,
      container: { running: true, image: DEFAULT_IMAGE },
    });
    const stdout = collector();
    const stderr = collector();

    const code = await runRuntimeCommand({
      argv: ['prepare', '--data-dir', dataDir],
      deps: makeDeps(runner, stdout, stderr),
    });

    assert.equal(code, 0);
    assert.equal(existsSync(configPath), true);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(config.wechatSelkies.runtime.containerName, 'allbot-wechat-selkies');
    assert.equal(config.wechatSelkies.runtime.dataDir, dataDir);
    assert.ok(config.wechatSelkies.runtime.password);
  } finally {
    process.chdir(previousCwd);
  }
});

test('配置 runtime 的 container 别名生效', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'alias-data');
  const configPath = join(dir, 'allbot.config.json');
  writeFileSync(configPath, JSON.stringify({
    wechatSelkies: {
      runtime: {
        image: 'alias:image',
        dataDir,
        container: 'alias-box',
      },
    },
  }));

  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: 'alias:image' },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['status', '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /alias-box running/);
  assert.ok(runner.calls.some((call) => call.args[0] === 'container' && call.args[2] === 'alias-box'));
});

test('配置 runtime 的 password 为空串时不覆盖已有 runtime.env 密码', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  mkdirSync(dataDir, { recursive: true });
  const envFile = dataDirFile(dataDir, 'runtime.env');
  writeFileSync(envFile, 'PASSWORD=existing-password\n');
  writeFileSync(dataDirFile(dataDir, DATA_MARKER_FILE), JSON.stringify({ containerName: 'allbot-wechat-selkies' }));
  writeFileSync(configPath, JSON.stringify({
    wechatSelkies: {
      runtime: {
        image: DEFAULT_IMAGE,
        dataDir,
        password: '',
      },
    },
  }));

  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: false, image: DEFAULT_IMAGE },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['start', '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  const envText = readFileSync(envFile, 'utf8');
  assert.match(envText, /^PASSWORD=existing-password$/m);
});

test('prepare 写入的数据目录带标记文件，且标记不含密码', async (t) => {
  const dir = makeTempDir(t);
  const dataDir = join(dir, 'data');
  const configPath = join(dir, 'allbot.config.json');
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const stdout = collector();
  const stderr = collector();

  const code = await runRuntimeCommand({
    argv: ['prepare', '--data-dir', dataDir, '--config', configPath],
    deps: makeDeps(runner, stdout, stderr),
  });

  assert.equal(code, 0);
  const marker = dataDirFile(dataDir, DATA_MARKER_FILE);
  assert.equal(existsSync(marker), true);
  const markerText = readFileSync(marker, 'utf8');
  assert.equal(JSON.parse(markerText).containerName, 'allbot-wechat-selkies');
  assert.equal(markerText.includes('PASSWORD'), false);
});
