// Docker 生命周期与健康检查。
// 所有 docker 调用都走参数数组（execFile/spawn），不拼接 shell 字符串；
// 子进程的 error 事件必须被消费，避免 unhandled rejection 杀掉进程。
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 as win32Path } from 'node:path';

import { buildDockerRunArgs } from './runtime-spec.js';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// docker 子进程必须封顶，避免 daemon 卡住时 status/login.poll 永远挂起。
export const DEFAULT_DOCKER_TIMEOUT_MS = 5000;

function errorText(value) {
  if (!value) return '';
  return String(value).trim();
}

// execFile 超时会带 killed/signal（或 ETIMEDOUT）；统一识别成超时，给出清晰错误。
function isTimeoutError(error) {
  if (!error) return false;
  return error.code === 'ETIMEDOUT'
    || error.name === 'TimeoutError'
    || error.killed === true;
}

// 包装 execFile / spawn，方便测试注入。run() 不因非零退出码 reject，而是返回 { code }。
export function createDockerRunner({
  execFile = nodeExecFile,
  spawn = nodeSpawn,
  docker = 'docker',
} = {}) {
  function run(args, opts = {}) {
    const { docker: binOverride, input, ...rest } = opts;
    const bin = binOverride ?? docker;
    const options = { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...rest };

    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        const callback = (error, stdout, stderr) => {
          const code = error ? (Number.isInteger(error.code) ? error.code : null) : 0;
          done({
            code,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            ...(error ? { error } : {}),
          });
        };
        if (input !== undefined) execFile(bin, args, { ...options, input }, callback);
        else execFile(bin, args, options, callback);
      } catch (error) {
        done({ code: null, stdout: '', stderr: '', error });
      }
    });
  }

  function stream(args, opts = {}) {
    const { docker: binOverride, onLine, signal, env, cwd, ...rest } = opts;
    const bin = binOverride ?? docker;

    return new Promise((resolve) => {
      let child = null;
      let settled = false;
      const buffers = { out: '', err: '' };

      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const flush = () => {
        if (typeof onLine !== 'function') return;
        for (const key of ['out', 'err']) {
          if (buffers[key].trim() !== '') {
            onLine(buffers[key].replace(/\r$/, ''));
            buffers[key] = '';
          }
        }
      };
      const emit = (chunk, key) => {
        if (typeof onLine !== 'function') return;
        buffers[key] += String(chunk);
        let index = buffers[key].indexOf('\n');
        while (index >= 0) {
          const line = buffers[key].slice(0, index).replace(/\r$/, '');
          buffers[key] = buffers[key].slice(index + 1);
          if (line !== '') onLine(line);
          index = buffers[key].indexOf('\n');
        }
      };
      const onAbort = () => {
        try {
          child?.kill();
        } catch {
          // 忽略 kill 失败；close 事件会收尾。
        }
      };

      try {
        child = spawn(bin, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(env ? { env } : {}),
          ...(cwd ? { cwd } : {}),
          ...rest,
        });
      } catch (error) {
        finish({ ok: false, code: null, error });
        return;
      }

      child.stdout?.on?.('data', (chunk) => emit(chunk, 'out'));
      child.stderr?.on?.('data', (chunk) => emit(chunk, 'err'));
      child.once?.('error', (error) => finish({ ok: false, code: null, error }));
      child.once?.('close', (code) => {
        flush();
        finish({ ok: code === 0, code: code ?? null });
      });

      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  return { run, stream };
}

function parseDockerVersion(stdout) {
  const text = String(stdout ?? '');
  const match = text.match(/Docker version\s+([^,\s]+)/i);
  if (match) return match[1];
  const first = text.trim().split(/\s+/)[0];
  return first && first !== 'Docker' ? first : undefined;
}

// 检测 docker CLI 与 daemon。ok 表示 CLI 是否存在；daemonRunning 表示 daemon 是否可用。
export async function detectDocker({ runner, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('detectDocker 需要 runner');

  let version;
  try {
    version = await runner.run(['--version'], { timeout: timeoutMs });
  } catch (error) {
    return { ok: false, daemonRunning: false, detail: 'DOCKER_NOT_FOUND', code: 'DOCKER_NOT_FOUND', error };
  }
  if (isTimeoutError(version?.error)) {
    return {
      ok: false,
      daemonRunning: false,
      detail: 'DOCKER_TIMEOUT',
      code: 'DOCKER_TIMEOUT',
      error: version.error,
    };
  }
  if (!version || version.code !== 0) {
    return {
      ok: false,
      daemonRunning: false,
      detail: 'DOCKER_NOT_FOUND',
      code: 'DOCKER_NOT_FOUND',
      error: version?.error,
    };
  }

  const cliVersion = parseDockerVersion(version.stdout);

  let info;
  try {
    info = await runner.run(['info', '--format', '{{.ServerVersion}}'], { timeout: timeoutMs });
  } catch (error) {
    return { ok: true, cliVersion, daemonRunning: false, detail: 'DOCKER_DAEMON_DOWN', code: 'DOCKER_DAEMON_DOWN', error };
  }
  if (isTimeoutError(info?.error)) {
    return {
      ok: true,
      cliVersion,
      daemonRunning: false,
      detail: 'DOCKER_TIMEOUT',
      code: 'DOCKER_TIMEOUT',
      error: info.error,
    };
  }
  if (!info || info.code !== 0) {
    return {
      ok: true,
      cliVersion,
      daemonRunning: false,
      detail: 'DOCKER_DAEMON_DOWN',
      code: 'DOCKER_DAEMON_DOWN',
      error: info?.error,
      stderr: errorText(info?.stderr),
    };
  }

  const serverVersion = errorText(info.stdout) || undefined;
  return { ok: true, cliVersion, daemonRunning: true, ...(serverVersion ? { serverVersion } : {}) };
}

// 查询镜像是否存在，并解析 ID / 大小。
export async function inspectImage({ runner, image, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('inspectImage 需要 runner');
  let result;
  try {
    result = await runner.run(['image', 'inspect', image], { timeout: timeoutMs });
  } catch (error) {
    return { exists: false, error };
  }
  if (isTimeoutError(result?.error)) {
    return { exists: false, timeout: true, detail: 'DOCKER_TIMEOUT', error: result.error };
  }
  if (!result || result.code !== 0) return { exists: false, detail: errorText(result?.stderr) || undefined };

  try {
    const parsed = JSON.parse(result.stdout);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry) return { exists: false, detail: '镜像信息为空' };
    return { exists: true, id: entry.Id, size: entry.Size, repoTags: entry.RepoTags };
  } catch (error) {
    return { exists: false, detail: '无法解析镜像信息', error };
  }
}

// 流式拉取镜像。onLine 逐行接收 stdout/stderr，便于 CLI 实时显示进度。
export async function pullImage({ runner, image, onLine, signal } = {}) {
  if (!runner) throw new Error('pullImage 需要 runner');
  try {
    const result = await runner.stream(['pull', image], { onLine, signal });
    if (!result?.ok) {
      return {
        ok: false,
        error: result?.error ?? new Error(`docker pull ${image} 失败（退出码 ${result?.code ?? '未知'}）`),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// 从 wechat-selkies 源码本地构建镜像。
// 固定 INSTALL_QQ=false / INSTALL_PCMANFM=false：只装微信与导出 API，避免额外组件拉长构建。
// 默认镜像标签（allbot-wechat-selkies:local）必须由这条命令产出。
export async function buildImage({ runner, image, context, onLine, signal } = {}) {
  if (!runner) throw new Error('buildImage 需要 runner');
  if (!image) throw new Error('buildImage 需要 image');
  if (!context) throw new Error('buildImage 需要 context');
  try {
    const result = await runner.stream(
      ['build', '--build-arg', 'INSTALL_QQ=false', '--build-arg', 'INSTALL_PCMANFM=false', '-t', image, context],
      { onLine, signal },
    );
    if (!result?.ok) {
      return {
        ok: false,
        error: result?.error ?? new Error(`docker build -t ${image} 失败（退出码 ${result?.code ?? '未知'}）`),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// 确认镜像内包含只读导出 API 脚本。发布镜像 1.0.6/latest/edge 没有该文件，
// 因此容器起来后必须显式检查，避免把「容器健康」误报成「入站可用」。
export async function verifyExportApi({ runner, containerName, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('verifyExportApi 需要 runner');
  if (!containerName) throw new Error('verifyExportApi 需要 containerName');
  try {
    const result = await runner.run([
      'exec',
      containerName,
      'test',
      '-f',
      '/scripts/wechat/wechat-export.sh',
    ], { timeout: timeoutMs });
    if (isTimeoutError(result?.error)) {
      return { ok: false, code: 'DOCKER_TIMEOUT', error: result.error };
    }
    if (!result || result.code !== 0) {
      return {
        ok: false,
        code: 'EXPORT_API_MISSING',
        error: new Error('镜像不含导出 API；请用包含导出 API 的镜像或从源码构建'),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'EXPORT_API_MISSING', error };
  }
}

// 从离线 tar 加载镜像（docker load -i），用于无网络环境。
export async function loadImage({ runner, tarPath, onLine, signal } = {}) {
  if (!runner) throw new Error('loadImage 需要 runner');
  try {
    const result = await runner.stream(['load', '-i', tarPath], { onLine, signal });
    if (!result?.ok) {
      return {
        ok: false,
        error: result?.error ?? new Error(`docker load ${tarPath} 失败（退出码 ${result?.code ?? '未知'}）`),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// 查询容器是否存在、是否运行，以及创建时使用的镜像。
export async function inspectContainer({ runner, name, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('inspectContainer 需要 runner');
  let result;
  try {
    result = await runner.run(['container', 'inspect', name], { timeout: timeoutMs });
  } catch (error) {
    return { exists: false, running: false, status: 'absent', ...(isTimeoutError(error) ? { timeout: true, error } : {}) };
  }
  if (isTimeoutError(result?.error)) {
    return { exists: false, running: false, status: 'unknown', timeout: true, error: result.error };
  }
  if (!result || result.code !== 0) return { exists: false, running: false, status: 'absent' };

  try {
    const parsed = JSON.parse(result.stdout);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry) return { exists: false, running: false, status: 'absent' };
    const state = entry.State ?? {};
    return {
      exists: true,
      running: Boolean(state.Running),
      status: state.Status ?? (state.Running ? 'running' : 'exited'),
      image: entry.Config?.Image,
      containerId: entry.Id,
    };
  } catch {
    return { exists: false, running: false, status: 'absent' };
  }
}

function startFailure(message) {
  return new Error(message || '容器启动失败');
}

// 启动容器：
// - running 且镜像一致 → alreadyRunning
// - 已停止且镜像一致 → docker start
// - 镜像不一致 → RECREATE_REQUIRED（由调用方决定是否 --recreate）
// - 不存在 → docker run
export async function startContainer({ runner, spec, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('startContainer 需要 runner');
  if (!spec) throw new Error('startContainer 需要 spec');

  try {
    const state = await inspectContainer({ runner, name: spec.containerName, timeoutMs });
    // inspect 超时不能当成「容器不存在」去 docker run，否则会误建/冲突。
    if (state.timeout) {
      return { ok: false, code: 'DOCKER_TIMEOUT', error: state.error ?? new Error('docker inspect 超时') };
    }

    if (state.exists) {
      if (state.image && spec.image && state.image !== spec.image) {
        return {
          ok: false,
          code: 'RECREATE_REQUIRED',
          error: new Error(`容器镜像 ${state.image} 与配置 ${spec.image} 不一致，需要 --recreate`),
        };
      }
      if (state.running) {
        return { ok: true, alreadyRunning: true, containerId: state.containerId };
      }
      const started = await runner.run(['start', spec.containerName]);
      if (!started || started.code !== 0) {
        return {
          ok: false,
          code: 'CONTAINER_START_FAILED',
          error: started?.error ?? startFailure(errorText(started?.stderr)),
        };
      }
      return { ok: true, started: true, containerId: errorText(started.stdout) || undefined };
    }

    const created = await runner.run(buildDockerRunArgs(spec));
    if (!created || created.code !== 0) {
      return {
        ok: false,
        code: 'CONTAINER_START_FAILED',
        error: created?.error ?? startFailure(errorText(created?.stderr)),
      };
    }
    return { ok: true, created: true, containerId: errorText(created.stdout) || undefined };
  } catch (error) {
    return { ok: false, code: 'CONTAINER_START_FAILED', error };
  }
}

// 停止容器；容器不存在或已停止都视为成功（幂等）。
export async function stopContainer({ runner, name, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('stopContainer 需要 runner');
  try {
    const state = await inspectContainer({ runner, name, timeoutMs });
    if (state.timeout) {
      return { ok: false, code: 'DOCKER_TIMEOUT', error: state.error ?? new Error('docker inspect 超时') };
    }
    if (!state.exists || !state.running) return { ok: true, alreadyStopped: true };

    const result = await runner.run(['stop', name]);
    if (!result || result.code !== 0) {
      return { ok: false, error: result?.error ?? startFailure(errorText(result?.stderr)) };
    }
    return { ok: true, stopped: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// 删除容器；容器不存在视为成功。默认强制删除，但不会删除数据目录。
export async function removeContainer({ runner, name, force = true, timeoutMs = DEFAULT_DOCKER_TIMEOUT_MS } = {}) {
  if (!runner) throw new Error('removeContainer 需要 runner');
  try {
    const state = await inspectContainer({ runner, name, timeoutMs });
    if (state.timeout) {
      return { ok: false, code: 'DOCKER_TIMEOUT', error: state.error ?? new Error('docker inspect 超时') };
    }
    if (!state.exists) return { ok: true, alreadyRemoved: true };

    const args = ['rm', ...(force ? ['-f'] : []), name];
    const result = await runner.run(args);
    if (!result || result.code !== 0) {
      return { ok: false, error: result?.error ?? startFailure(errorText(result?.stderr)) };
    }
    return { ok: true, removed: true };
  } catch (error) {
    return { ok: false, error };
  }
}

// 轮询 /api/health 直到成功或超时。第一次 503、第二次 200 视为成功。
export async function waitHealthy({
  fetchImpl = globalThis.fetch,
  baseUrl,
  timeoutMs = 120000,
  signal,
  intervalMs = 2000,
  sleep = defaultSleep,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('waitHealthy 需要 fetchImpl');
  const url = `${String(baseUrl ?? '').replace(/\/+$/, '')}/api/health`;
  const deadline = Date.now() + timeoutMs;
  let lastDetail = 'NO_RESPONSE';

  while (true) {
    if (signal?.aborted) return { ok: false, detail: 'ABORTED' };

    let requestSignal;
    if (signal) requestSignal = signal;
    else if (typeof AbortSignal?.timeout === 'function') {
      requestSignal = AbortSignal.timeout(Math.max(250, Math.min(intervalMs, 5000)));
    }

    try {
      const response = await fetchImpl(url, requestSignal ? { signal: requestSignal } : {});
      if (response && response.ok) return { ok: true };
      lastDetail = response ? `HTTP_${response.status}` : 'NO_RESPONSE';
    } catch (error) {
      if (signal?.aborted) return { ok: false, detail: 'ABORTED' };
      lastDetail = error?.name === 'AbortError'
        ? 'REQUEST_TIMEOUT'
        : (error?.code ?? error?.message ?? 'FETCH_ERROR');
    }

    if (Date.now() >= deadline) return { ok: false, detail: 'HEALTH_TIMEOUT', lastDetail };
    const remaining = Math.max(0, deadline - Date.now());
    await sleep(Math.min(intervalMs, remaining));
  }
}

// Windows 上显式启动已安装的 Docker Desktop，并轮询 daemon 直到就绪或超时。
// 只在用户传 --start-docker-desktop 时调用；不自动安装 Docker。
export async function startDockerDesktop({
  platform = process.platform,
  env = process.env,
  spawn = nodeSpawn,
  runner,
  sleep = defaultSleep,
  now = Date.now,
  waitMs = 180000,
  intervalMs = 2000,
} = {}) {
  if (!runner) throw new Error('startDockerDesktop 需要 runner');
  if (platform !== 'win32') return { ok: false, detail: 'UNSUPPORTED_PLATFORM' };

  const candidates = [];
  if (env.ProgramFiles) candidates.push(win32Path.join(env.ProgramFiles, 'Docker', 'Docker', 'Docker Desktop.exe'));
  if (env['ProgramFiles(x86)']) {
    candidates.push(win32Path.join(env['ProgramFiles(x86)'], 'Docker', 'Docker', 'Docker Desktop.exe'));
  }
  if (env.LOCALAPPDATA) candidates.push(win32Path.join(env.LOCALAPPDATA, 'Docker', 'Docker Desktop.exe'));

  const exe = candidates.find((file) => existsSync(file));
  if (!exe) return { ok: false, detail: 'DOCKER_DESKTOP_NOT_FOUND' };

  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on?.('error', () => {});
    child.unref?.();
  } catch (error) {
    return { ok: false, detail: error?.message ?? 'DOCKER_DESKTOP_START_FAILED', error };
  }

  const deadline = now() + waitMs;
  const maxAttempts = Math.max(1, Math.ceil(waitMs / Math.max(1, intervalMs)) + 1);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (now() >= deadline) break;
    const detected = await detectDocker({ runner });
    if (detected.ok && detected.daemonRunning) return { ok: true, cliVersion: detected.cliVersion };
    await sleep(intervalMs);
  }
  return { ok: false, detail: 'DOCKER_DAEMON_TIMEOUT' };
}

// 运行环境管理器：把 spec + runner 组合成 prepare/status/start/stop。
// prepare 只负责 Docker 侧动作；数据目录、runtime.env、配置文件写回由 CLI 通过回调完成。
// 镜像缺失时的可操作提示。必须包含本地构建命令与 npm 入口，
// 因为 Docker Hub 的 1.0.6/latest/edge 不含导出 API。
export function imageMissingMessage(image) {
  return `镜像不存在：${image}。Docker Hub 的 1.0.6/latest/edge 不含导出 API；请本地构建：`
    + 'docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false '
    + '-t allbot-wechat-selkies:local <wechat-selkies源码目录>，'
    + '或运行 npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>。';
}

export function createRuntimeManager({
  spec,
  runner,
  fetchImpl = globalThis.fetch,
  logger,
  sleep = defaultSleep,
  platform = process.platform,
  env = process.env,
  spawn = nodeSpawn,
  now = Date.now,
  buildContext,
  dockerTimeoutMs = DEFAULT_DOCKER_TIMEOUT_MS,
} = {}) {
  if (!spec) throw new Error('createRuntimeManager 需要 spec');
  if (!runner) throw new Error('createRuntimeManager 需要 runner');

  const baseUrl = `http://127.0.0.1:${spec.httpPort}`;

  // skipImage：状态/登录轮询只关心容器与健康，跳过镜像 inspect 可省一次 docker 调用，
  // 避免 Windows 冷启动时镜像查询拖慢、把运行中的容器误报成未启动。
  async function status({ skipImage = false } = {}) {
    const docker = await detectDocker({ runner, timeoutMs: dockerTimeoutMs });
    const result = {
      docker,
      image: { exists: false, ...(skipImage ? { skipped: true } : {}) },
      container: { exists: false, running: false, status: 'absent' },
      health: { ok: false, detail: 'SKIPPED' },
      ready: false,
    };

    if (!docker.ok || !docker.daemonRunning) return result;

    if (!skipImage) {
      result.image = await inspectImage({ runner, image: spec.image, timeoutMs: dockerTimeoutMs });
    }
    result.container = await inspectContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs });

    if (result.container.running) {
      result.health = await waitHealthy({
        fetchImpl,
        baseUrl,
        timeoutMs: 1500,
        intervalMs: 250,
        sleep,
      });
    }
    // ready 只表示桌面服务健康；微信是否登录由 provider 另行探测。
    result.ready = Boolean(result.container.running && result.health.ok);
    return result;
  }

  // options:
  // - onLine: 构建/加载镜像的逐行回调
  // - imageTar: 离线镜像 tar 路径（走 docker load，优先于构建）
  // - force: 即使镜像已存在也重新构建/加载
  // - recreate: 删除并重建容器（数据目录保留）
  // - docker: 预检测结果，避免重复 docker --version/info
  // - prepareFilesystem: 启动容器前创建数据目录和 runtime.env 的回调
  async function prepare({
    onLine,
    imageTar,
    force = false,
    recreate = false,
    docker: precomputedDocker,
    prepareFilesystem,
    signal,
  } = {}) {
    let docker = precomputedDocker;
    if (!docker) {
      try {
        docker = await detectDocker({ runner, timeoutMs: dockerTimeoutMs });
      } catch (error) {
        return { ok: false, code: 'DOCKER_NOT_FOUND', error, docker: { ok: false, daemonRunning: false } };
      }
    }
    if (!docker.ok) {
      return { ok: false, code: 'DOCKER_NOT_FOUND', docker, error: new Error('未找到 docker 命令') };
    }
    if (!docker.daemonRunning) {
      return { ok: false, code: 'DOCKER_DAEMON_DOWN', docker, error: new Error('Docker daemon 未运行') };
    }

    let image = await inspectImage({ runner, image: spec.image, timeoutMs: dockerTimeoutMs });
    if (!image.exists || force) {
      if (imageTar) {
        // 离线 tar 优先：加载后直接使用，不再构建。
        const loaded = await loadImage({ runner, tarPath: imageTar, onLine, signal });
        if (!loaded.ok) {
          return { ok: false, code: 'IMAGE_LOAD_FAILED', docker, image, error: loaded.error };
        }
      } else if (buildContext) {
        // 从源码本地构建（默认路径）：发布镜像不含导出 API。
        const built = await buildImage({
          runner,
          image: spec.image,
          context: buildContext,
          onLine,
          signal,
        });
        if (!built.ok) {
          return {
            ok: false,
            code: 'BUILD_FAILED',
            docker,
            image,
            error: built.error ?? new Error(`构建镜像失败：${spec.image}`),
          };
        }
      } else if (!image.exists) {
        // 不复用发布镜像、也不自动 pull：那只会拿到一个没有导出 API 的镜像。
        return {
          ok: false,
          code: 'IMAGE_MISSING',
          docker,
          image,
          error: new Error(imageMissingMessage(spec.image)),
        };
      }
      image = await inspectImage({ runner, image: spec.image, timeoutMs: dockerTimeoutMs });
    }

    if (typeof prepareFilesystem === 'function') await prepareFilesystem();

    const before = await inspectContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs });
    if (before.timeout) {
      return { ok: false, code: 'DOCKER_TIMEOUT', docker, error: before.error ?? new Error('docker inspect 超时') };
    }
    if (before.exists && recreate) {
      const removed = await removeContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs });
      if (!removed.ok) {
        return { ok: false, code: 'CONTAINER_REMOVE_FAILED', docker, error: removed.error };
      }
    }

    const started = await startContainer({ runner, spec, timeoutMs: dockerTimeoutMs });
    if (!started.ok) {
      return {
        ok: false,
        code: started.code ?? 'CONTAINER_START_FAILED',
        error: started.error,
        docker,
        container: before,
      };
    }

    // 容器已经在跑，但导出 API 未必存在（发布镜像就没有）。
    // 不删容器，保留现场供 docker logs 排查，但不能把这种情况报告为成功。
    if (spec.enableExport) {
      const exportApi = await verifyExportApi({
        runner,
        containerName: spec.containerName,
        timeoutMs: dockerTimeoutMs,
      });
      if (!exportApi.ok) {
        return {
          ok: false,
          code: exportApi.code ?? 'EXPORT_API_MISSING',
          docker,
          container: await inspectContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs }),
          error: exportApi.error,
        };
      }
    }

    const healthy = await waitHealthy({ fetchImpl, baseUrl, timeoutMs: 120000, intervalMs: 2000, sleep });
    if (!healthy.ok) {
      return {
        ok: false,
        code: 'HEALTH_TIMEOUT',
        detail: healthy.detail,
        docker,
        container: await inspectContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs }),
        error: new Error('容器启动后健康检查超时'),
      };
    }

    return {
      ok: true,
      spec,
      docker,
      alreadyRunning: Boolean(started.alreadyRunning),
      container: await inspectContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs }),
    };
  }

  // 快速启动：只允许 docker start / docker run（镜像必须已存在），不拉镜像。
  async function start() {
    const docker = await detectDocker({ runner, timeoutMs: dockerTimeoutMs });
    if (!docker.ok) {
      return { ok: false, code: docker.code === 'DOCKER_TIMEOUT' ? 'DOCKER_TIMEOUT' : 'DOCKER_NOT_FOUND', docker, error: new Error(docker.code === 'DOCKER_TIMEOUT' ? 'docker 命令响应超时' : '未找到 docker 命令') };
    }
    if (!docker.daemonRunning) {
      return { ok: false, code: docker.code === 'DOCKER_TIMEOUT' ? 'DOCKER_TIMEOUT' : 'DOCKER_DAEMON_DOWN', docker, error: new Error(docker.code === 'DOCKER_TIMEOUT' ? 'docker 命令响应超时' : 'Docker daemon 未运行') };
    }
    const image = await inspectImage({ runner, image: spec.image, timeoutMs: dockerTimeoutMs });
    if (image.timeout) {
      return { ok: false, code: 'DOCKER_TIMEOUT', docker, error: image.error ?? new Error('docker image inspect 超时') };
    }
    if (!image.exists) {
      return { ok: false, code: 'IMAGE_MISSING', docker, error: new Error(`镜像不存在：${spec.image}`) };
    }
    const result = await startContainer({ runner, spec, timeoutMs: dockerTimeoutMs });
    return { ...result, docker };
  }

  async function stop() {
    return stopContainer({ runner, name: spec.containerName, timeoutMs: dockerTimeoutMs });
  }

  async function remove({ force = true } = {}) {
    return removeContainer({ runner, name: spec.containerName, force, timeoutMs: dockerTimeoutMs });
  }

  return {
    spec,
    runner,
    status,
    prepare,
    start,
    stop,
    remove,
    // 以下字段供调试或扩展使用，不参与 CLI 输出。
    platform,
    env,
    logger,
    spawn,
    now,
    sleep,
  };
}
