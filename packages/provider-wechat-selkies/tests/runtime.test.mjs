import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';

import { normalizeRuntimeSpec } from '../src/runtime-spec.js';
import {
  buildImage,
  createDockerRunner,
  createRuntimeManager,
  detectDocker,
  inspectContainer,
  inspectImage,
  pullImage,
  startContainer,
  stopContainer,
  verifyExportApi,
  waitHealthy,
} from '../src/runtime.js';

const SPEC = normalizeRuntimeSpec({
  image: 'img:1',
  containerName: 'c',
  dataDir: '/tmp/d',
  password: 'p',
});

function createFakeRunner(responses = {}) {
  const calls = [];
  return {
    calls,
    async run(args, opts = {}) {
      calls.push({ type: 'run', args, opts });
      if (responses.run) return responses.run(args, opts);
      return { code: 0, stdout: '', stderr: '' };
    },
    async stream(args, opts = {}) {
      calls.push({ type: 'stream', args, opts });
      if (responses.stream) return responses.stream(args, opts);
      return { ok: true, code: 0 };
    },
  };
}

function imageInspectOutput(overrides = {}) {
  return JSON.stringify([{
    Id: 'sha256:abc123',
    Size: 123456,
    RepoTags: ['img:1'],
    ...overrides,
  }]);
}

function containerInspectOutput({ running, image = 'img:1' }) {
  return JSON.stringify([{
    Id: 'container-id-1',
    State: { Running: running, Status: running ? 'running' : 'exited' },
    Config: { Image: image },
  }]);
}

test('createDockerRunner.run：使用参数数组调用 execFile，非零退出码不 reject', async () => {
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    callback(null, 'Docker version 29.9.2, build abc\n', '');
  };
  const runner = createDockerRunner({ execFile });

  const result = await runner.run(['--version']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /29\.9\.2/);
  assert.equal(calls[0].file, 'docker');
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal(calls[0].options.windowsHide, true);

  const failing = createDockerRunner({
    execFile: (file, args, options, callback) => {
      const error = new Error('exit 1');
      error.code = 1;
      callback(error, '', 'boom');
    },
  });
  const failed = await failing.run(['info']);
  assert.equal(failed.code, 1);
  assert.equal(failed.stderr, 'boom');
});

test('createDockerRunner.run：ENOENT 返回 code=null 且保留 error', async () => {
  const runner = createDockerRunner({
    execFile: (file, args, options, callback) => {
      const error = new Error('spawn docker ENOENT');
      error.code = 'ENOENT';
      callback(error, '', '');
    },
  });
  const result = await runner.run(['--version']);
  assert.equal(result.code, null);
  assert.equal(result.error.code, 'ENOENT');
});

test('createDockerRunner.stream：逐行回调 stdout/stderr，close 后收尾', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const runner = createDockerRunner({ spawn: () => child });

  const lines = [];
  const promise = runner.stream(['pull', 'img:1'], { onLine: (line) => lines.push(line) });
  child.stdout.emit('data', 'line-1\nline-2\npart');
  child.stderr.emit('data', 'err-1\n');
  child.emit('close', 0);

  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.deepEqual(lines, ['line-1', 'line-2', 'err-1', 'part']);
});

test('createDockerRunner.stream：子进程 error 事件不会造成 unhandled rejection', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const runner = createDockerRunner({ spawn: () => child });

  const promise = runner.stream(['pull', 'img:1']);
  child.emit('error', new Error('spawn failed'));

  const result = await promise;
  assert.equal(result.ok, false);
  assert.match(result.error.message, /spawn failed/);
});

test('detectDocker：CLI 不存在时 ok=false', async () => {
  const runner = createFakeRunner({
    run: () => {
      const error = new Error('spawn docker ENOENT');
      error.code = 'ENOENT';
      return { code: null, stdout: '', stderr: '', error };
    },
  });

  const result = await detectDocker({ runner });
  assert.equal(result.ok, false);
  assert.equal(result.daemonRunning, false);
  assert.equal(result.detail, 'DOCKER_NOT_FOUND');
});

test('detectDocker：docker --version 超时映射为 DOCKER_TIMEOUT，且传递 timeoutMs', async () => {
  const timeoutError = Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' });
  const runner = createFakeRunner({
    run: () => ({ code: null, stdout: '', stderr: '', error: timeoutError }),
  });

  const result = await detectDocker({ runner, timeoutMs: 1234 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DOCKER_TIMEOUT');
  assert.equal(result.detail, 'DOCKER_TIMEOUT');
  assert.equal(runner.calls[0].opts.timeout, 1234);
});

test('detectDocker：docker info 超时映射为 DOCKER_TIMEOUT（CLI 版本仍保留）', async () => {
  const timeoutError = Object.assign(new Error('timed out'), { killed: true });
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      return { code: null, stdout: '', stderr: '', error: timeoutError };
    },
  });

  const result = await detectDocker({ runner });
  assert.equal(result.ok, true);
  assert.equal(result.cliVersion, '29.9.2');
  assert.equal(result.daemonRunning, false);
  assert.equal(result.code, 'DOCKER_TIMEOUT');
});

test('inspectImage：超时返回 timeout=true，不当成普通缺失', async () => {
  const runner = createFakeRunner({
    run: () => ({ code: null, stdout: '', stderr: '', error: Object.assign(new Error('timed out'), { killed: true }) }),
  });
  const result = await inspectImage({ runner, image: 'img:1' });
  assert.equal(result.exists, false);
  assert.equal(result.timeout, true);
  assert.equal(result.detail, 'DOCKER_TIMEOUT');
});

test('detectDocker：docker info 失败时 daemonRunning=false，但 CLI 版本可解析', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') {
        return { code: 0, stdout: 'Docker version 29.9.2, build abc\n', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
    },
  });

  const result = await detectDocker({ runner });
  assert.equal(result.ok, true);
  assert.equal(result.cliVersion, '29.9.2');
  assert.equal(result.daemonRunning, false);
  assert.equal(result.detail, 'DOCKER_DAEMON_DOWN');
});

test('detectDocker：daemon 可用时返回 serverVersion', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      return { code: 0, stdout: '29.9.2\n', stderr: '' };
    },
  });

  const result = await detectDocker({ runner });
  assert.equal(result.ok, true);
  assert.equal(result.daemonRunning, true);
  assert.equal(result.serverVersion, '29.9.2');
});

test('inspectImage：镜像不存在返回 exists=false', async () => {
  const runner = createFakeRunner({ run: () => ({ code: 1, stdout: '', stderr: 'No such image' }) });
  const result = await inspectImage({ runner, image: 'img:1' });
  assert.equal(result.exists, false);
});

test('inspectImage：解析 Id 与 Size', async () => {
  const runner = createFakeRunner({ run: () => ({ code: 0, stdout: imageInspectOutput(), stderr: '' }) });
  const result = await inspectImage({ runner, image: 'img:1' });
  assert.equal(result.exists, true);
  assert.equal(result.id, 'sha256:abc123');
  assert.equal(result.size, 123456);
  assert.deepEqual(runner.calls[0].args, ['image', 'inspect', 'img:1']);
});

test('pullImage：调用 docker pull，逐行回调，失败保留错误', async () => {
  const lines = [];
  const runner = createFakeRunner({
    stream: (args, opts) => {
      opts.onLine('Pulling from library');
      opts.onLine('Digest: sha256:abc');
      return { ok: true, code: 0 };
    },
  });

  const result = await pullImage({ runner, image: 'img:1', onLine: (line) => lines.push(line) });
  assert.equal(result.ok, true);
  assert.deepEqual(lines, ['Pulling from library', 'Digest: sha256:abc']);
  assert.deepEqual(runner.calls[0].args, ['pull', 'img:1']);

  const failing = createFakeRunner({
    stream: () => ({ ok: false, code: 1, error: new Error('network down') }),
  });
  const failed = await pullImage({ runner: failing, image: 'img:1' });
  assert.equal(failed.ok, false);
  assert.match(failed.error.message, /network down/);
});

test('buildImage：固定 build args、镜像 tag 与上下文，逐行回调', async () => {
  const lines = [];
  const runner = createFakeRunner({
    stream: (args, opts) => {
      opts.onLine('Step 1/2 : FROM ubuntu');
      opts.onLine('Successfully tagged');
      return { ok: true, code: 0 };
    },
  });

  const result = await buildImage({
    runner,
    image: 'allbot-wechat-selkies:local',
    context: '/src/wechat-selkies',
    onLine: (line) => lines.push(line),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(lines, ['Step 1/2 : FROM ubuntu', 'Successfully tagged']);
  assert.deepEqual(runner.calls[0].args, [
    'build',
    '--build-arg',
    'INSTALL_QQ=false',
    '--build-arg',
    'INSTALL_PCMANFM=false',
    '-t',
    'allbot-wechat-selkies:local',
    '/src/wechat-selkies',
  ]);
  assert.equal(runner.calls[0].type, 'stream');
});

test('buildImage：构建失败映射为 { ok:false, error }', async () => {
  const runner = createFakeRunner({
    stream: () => ({ ok: false, code: 1, error: new Error('build failed') }),
  });

  const result = await buildImage({
    runner,
    image: 'allbot-wechat-selkies:local',
    context: '/src/wechat-selkies',
  });

  assert.equal(result.ok, false);
  assert.match(result.error.message, /build failed/);
});

test('verifyExportApi：容器内存在导出脚本时返回 ok', async () => {
  const runner = createFakeRunner({ run: () => ({ code: 0, stdout: '', stderr: '' }) });

  const result = await verifyExportApi({ runner, containerName: 'c' });
  assert.equal(result.ok, true);
  assert.deepEqual(runner.calls[0].args, [
    'exec',
    'c',
    'test',
    '-f',
    '/scripts/wechat/wechat-export.sh',
  ]);
});

test('verifyExportApi：导出脚本缺失时返回 EXPORT_API_MISSING', async () => {
  const runner = createFakeRunner({ run: () => ({ code: 1, stdout: '', stderr: '' }) });

  const result = await verifyExportApi({ runner, containerName: 'c' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXPORT_API_MISSING');
  assert.match(result.error.message, /镜像不含导出 API/);
});

test('startContainer：running 且镜像一致返回 alreadyRunning', async () => {
  const runner = createFakeRunner({
    run: () => ({ code: 0, stdout: containerInspectOutput({ running: true }), stderr: '' }),
  });

  const result = await startContainer({ runner, spec: SPEC });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, true);
  assert.equal(runner.calls.length, 1);
  assert.deepEqual(runner.calls[0].args, ['container', 'inspect', 'c']);
});

test('startContainer：stopped 容器执行 docker start', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === 'container') {
        return { code: 0, stdout: containerInspectOutput({ running: false }), stderr: '' };
      }
      if (args[0] === 'start') return { code: 0, stdout: 'container-id-1\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
  });

  const result = await startContainer({ runner, spec: SPEC });
  assert.equal(result.ok, true);
  assert.equal(result.started, true);
  assert.deepEqual(runner.calls[1].args, ['start', 'c']);
});

test('startContainer：镜像不一致返回 RECREATE_REQUIRED', async () => {
  const runner = createFakeRunner({
    run: () => ({ code: 0, stdout: containerInspectOutput({ running: true, image: 'old:1' }), stderr: '' }),
  });

  const result = await startContainer({ runner, spec: SPEC });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'RECREATE_REQUIRED');
});

test('startContainer：容器不存在时执行 docker run 参数数组', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === 'container') return { code: 1, stdout: '', stderr: 'No such container' };
      if (args[0] === 'run') return { code: 0, stdout: 'new-container-id\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
  });

  const result = await startContainer({ runner, spec: SPEC });
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.containerId, 'new-container-id');

  const runCall = runner.calls.find((call) => call.args[0] === 'run');
  assert.ok(runCall);
  assert.equal(runCall.args[1], '-d');
  assert.ok(runCall.args.includes('--name'));
  assert.ok(runCall.args.includes('c'));
  assert.ok(runCall.args.includes('img:1'));
});

test('stopContainer：容器不存在或已停止都返回成功', async () => {
  const missing = createFakeRunner({ run: () => ({ code: 1, stdout: '', stderr: 'No such container' }) });
  const missingResult = await stopContainer({ runner: missing, name: 'c' });
  assert.equal(missingResult.ok, true);
  assert.equal(missingResult.alreadyStopped, true);

  const stopped = createFakeRunner({ run: () => ({ code: 0, stdout: containerInspectOutput({ running: false }), stderr: '' }) });
  const stoppedResult = await stopContainer({ runner: stopped, name: 'c' });
  assert.equal(stoppedResult.ok, true);
  assert.equal(stoppedResult.alreadyStopped, true);
  assert.equal(stopped.calls.length, 1);
});

test('stopContainer：运行中的容器执行 docker stop', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === 'container') return { code: 0, stdout: containerInspectOutput({ running: true }), stderr: '' };
      return { code: 0, stdout: 'c\n', stderr: '' };
    },
  });

  const result = await stopContainer({ runner, name: 'c' });
  assert.equal(result.ok, true);
  assert.equal(result.stopped, true);
  assert.deepEqual(runner.calls[1].args, ['stop', 'c']);
});

test('waitHealthy：第一次 503、第二次 200 视为成功', async () => {
  let attempts = 0;
  const sleeps = [];
  const result = await waitHealthy({
    baseUrl: 'http://127.0.0.1:39000',
    timeoutMs: 5000,
    intervalMs: 50,
    sleep: async (ms) => { sleeps.push(ms); },
    fetchImpl: async (url) => {
      attempts += 1;
      assert.equal(url, 'http://127.0.0.1:39000/api/health');
      return attempts === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(attempts, 2);
  assert.equal(sleeps.length, 1);
});

test('waitHealthy：超时返回 HEALTH_TIMEOUT', async () => {
  const result = await waitHealthy({
    baseUrl: 'http://127.0.0.1:39000',
    timeoutMs: 10,
    intervalMs: 1,
    sleep: async () => {},
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.detail, 'HEALTH_TIMEOUT');
});

test('waitHealthy：真实本地 HTTP 服务返回 200', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      response.statusCode = 200;
      response.end('ok');
      return;
    }
    response.statusCode = 404;
    response.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  const result = await waitHealthy({
    baseUrl: `http://127.0.0.1:${port}`,
    timeoutMs: 2000,
    intervalMs: 20,
  });
  assert.equal(result.ok, true);
});

test('createRuntimeManager.prepare：daemon 未运行返回 DOCKER_DAEMON_DOWN，不拉镜像', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      return { code: 1, stdout: '', stderr: 'Cannot connect' };
    },
  });
  let fetchCalled = false;
  const runtime = createRuntimeManager({
    spec: SPEC,
    runner,
    fetchImpl: async () => { fetchCalled = true; return { ok: true, status: 200 }; },
    sleep: async () => {},
  });

  const result = await runtime.prepare({});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DOCKER_DAEMON_DOWN');
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
  assert.equal(fetchCalled, false);
});

test('createRuntimeManager.prepare：镜像存在且容器已运行时不拉镜像、不重复启动', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      if (args[0] === 'info') return { code: 0, stdout: '29.9.2\n', stderr: '' };
      if (args[0] === 'image') return { code: 0, stdout: imageInspectOutput(), stderr: '' };
      if (args[0] === 'container') return { code: 0, stdout: containerInspectOutput({ running: true }), stderr: '' };
      if (args[0] === 'exec') return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
  });
  let filesystemPrepared = false;
  const runtime = createRuntimeManager({
    spec: SPEC,
    runner,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    sleep: async () => {},
  });

  const result = await runtime.prepare({
    prepareFilesystem: () => { filesystemPrepared = true; },
  });

  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, true);
  assert.equal(filesystemPrepared, true);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
  assert.equal(runner.calls.some((call) => call.args[0] === 'run' || call.args[0] === 'start'), false);
  // 导出启用时必须检查导出 API；假 runner 返回 0 表示通过。
  assert.ok(runner.calls.some((call) => call.args[0] === 'exec'));
});

test('createRuntimeManager.prepare：镜像缺失且有 buildContext 时构建而不是拉取', async () => {
  let imageExists = false;
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      if (args[0] === 'info') return { code: 0, stdout: '29.9.2\n', stderr: '' };
      if (args[0] === 'image') {
        return imageExists
          ? { code: 0, stdout: imageInspectOutput(), stderr: '' }
          : { code: 1, stdout: '', stderr: 'No such image' };
      }
      if (args[0] === 'container') return { code: 1, stdout: '', stderr: 'No such container' };
      if (args[0] === 'run') return { code: 0, stdout: 'new-container-id\n', stderr: '' };
      if (args[0] === 'exec') return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
    stream: (args) => {
      if (args[0] === 'build') {
        imageExists = true;
        return { ok: true, code: 0 };
      }
      return { ok: true, code: 0 };
    },
  });
  const runtime = createRuntimeManager({
    spec: SPEC,
    runner,
    buildContext: '/src/wechat-selkies',
    fetchImpl: async () => ({ ok: true, status: 200 }),
    sleep: async () => {},
  });

  const result = await runtime.prepare({});
  assert.equal(result.ok, true);

  const buildCall = runner.calls.find((call) => call.args[0] === 'build');
  assert.ok(buildCall);
  assert.deepEqual(buildCall.args, [
    'build',
    '--build-arg',
    'INSTALL_QQ=false',
    '--build-arg',
    'INSTALL_PCMANFM=false',
    '-t',
    'img:1',
    '/src/wechat-selkies',
  ]);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
});

test('createRuntimeManager.prepare：镜像缺失且无 buildContext 返回 IMAGE_MISSING 与构建提示', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      if (args[0] === 'info') return { code: 0, stdout: '29.9.2\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'No such image' };
    },
  });
  const runtime = createRuntimeManager({ spec: SPEC, runner, sleep: async () => {} });

  const result = await runtime.prepare({});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_MISSING');
  assert.match(result.error.message, /docker build/);
  assert.match(result.error.message, /INSTALL_QQ=false/);
  assert.match(result.error.message, /--build-context/);
  assert.equal(runner.calls.some((call) => call.type === 'stream'), false);
  assert.equal(runner.calls.some((call) => call.args[0] === 'pull'), false);
});

test('createRuntimeManager.prepare：导出 API 缺失返回 EXPORT_API_MISSING，不删除容器', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      if (args[0] === 'info') return { code: 0, stdout: '29.9.2\n', stderr: '' };
      if (args[0] === 'image') return { code: 0, stdout: imageInspectOutput(), stderr: '' };
      if (args[0] === 'container') return { code: 1, stdout: '', stderr: 'No such container' };
      if (args[0] === 'run') return { code: 0, stdout: 'new-container-id\n', stderr: '' };
      if (args[0] === 'exec') return { code: 1, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    },
  });
  let fetchCalled = false;
  const runtime = createRuntimeManager({
    spec: SPEC,
    runner,
    fetchImpl: async () => {
      fetchCalled = true;
      return { ok: true, status: 200 };
    },
    sleep: async () => {},
  });

  const result = await runtime.prepare({});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EXPORT_API_MISSING');
  assert.match(result.error.message, /镜像不含导出 API/);
  assert.equal(runner.calls.some((call) => call.args[0] === 'rm'), false);
  assert.equal(fetchCalled, false);
});

test('createRuntimeManager.status：docker 缺失时快速返回 offline 结构', async () => {
  const runner = createFakeRunner({
    run: () => ({ code: null, stdout: '', stderr: '', error: new Error('ENOENT') }),
  });
  const runtime = createRuntimeManager({ spec: SPEC, runner, sleep: async () => {} });

  const result = await runtime.status();
  assert.equal(result.docker.ok, false);
  assert.equal(result.image.exists, false);
  assert.equal(result.container.exists, false);
  assert.equal(result.ready, false);
});

test('createRuntimeManager.status({skipImage:true})：跳过镜像检查仍报告运行/健康', async () => {
  const runner = createFakeRunner({
    run: (args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build abc', stderr: '' };
      if (args[0] === 'info') return { code: 0, stdout: '29.9.2\n', stderr: '' };
      if (args[0] === 'container') return { code: 0, stdout: containerInspectOutput({ running: true }), stderr: '' };
      if (args[0] === 'image') return { code: 0, stdout: imageInspectOutput(), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const runtime = createRuntimeManager({
    spec: SPEC,
    runner,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    sleep: async () => {},
  });

  const result = await runtime.status({ skipImage: true });
  assert.equal(result.image.skipped, true);
  assert.equal(result.container.running, true);
  assert.equal(result.health.ok, true);
  assert.equal(result.ready, true);
  // 只跳过 image inspect；容器 inspect 与健康检查仍然执行。
  assert.equal(runner.calls.some((call) => call.args[0] === 'image'), false);
  assert.equal(runner.calls.some((call) => call.args[0] === 'container'), true);
});
