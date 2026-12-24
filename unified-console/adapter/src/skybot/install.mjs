// Plugin installation primitives shared by the marketplace proxy.
//
// The kit's own `/api/v1/plugins/install/marketplace` hangs in its download
// stage on this host, so the adapter downloads the .lbpkg itself and then
// uploads it through the same `/install/local` + permissions-confirm flow the
// WebUI uses. Keeping those steps here (instead of inside the route module)
// lets the marketplace bootstrap and the HTTP route share one implementation.
//
// Node 24 built-ins only.

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Public Marketplace host (override for a private Space mirror in tests). */
export function spaceBaseUrl() {
  const value = process.env.CONSOLE_SKYBOT_SPACE_URL
    || process.env.CONSOLE_SPACE_URL
    || '';
  return String(value).replace(/\/+$/, '');
}

export const LANG_BOT_VERSION = '4.12.1';
export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const DOWNLOAD_RETRIES = 3;
export const INSTALL_TASK_TIMEOUT_MS = 180_000;
export const INSTALL_TASK_INTERVAL_MS = 1_500;
/**
 * 安装**总流程**上限（下载 → 上传 → 任务 → 权限 → 启用）。
 * UI 客户端等待 240s，服务端必须在它之前给出 `INSTALL_TIMEOUT`，不能出现
 * 「UI 报失败、服务端还在装」的状态。
 */
export const INSTALL_TOTAL_TIMEOUT_MS = 180_000;
export const PACKAGE_MAX_BYTES = 64 * 1024 * 1024;

const PLUGIN_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const enc = (value) => encodeURIComponent(String(value ?? ''));

/** 总流程超时错误：路由层映射为 `{ok:false,code:'INSTALL_TIMEOUT'}` + 504。 */
function installTimeoutError(timeoutMs) {
  const budget = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${Math.round(timeoutMs)}ms`;
  return new MarketplaceError(
    'INSTALL_TIMEOUT',
    `插件安装超过 ${budget} 总时限，已中止并清理临时包`,
    { status: 504, detail: { timeout_ms: timeoutMs } },
  );
}

/** 距离总 deadline 还剩多少毫秒。 */
function remainingMs(deadlineAt) {
  return Math.max(0, Number(deadlineAt) - Date.now());
}

/** 把单步 timeout 压进总 deadline，避免「每一步都不超时，加起来超时」。 */
function budgetOf(deadlineAt, cap) {
  // `null`/`undefined`/0 表示没有总 deadline（例如独立的卸载任务）。
  if (deadlineAt === null || deadlineAt === undefined) return cap;
  const deadline = Number(deadlineAt);
  if (!Number.isFinite(deadline) || deadline <= 0) return cap;
  return Math.max(1, Math.min(cap, remainingMs(deadline)));
}

function throwIfAborted(signal) {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : installTimeoutError(INSTALL_TOTAL_TIMEOUT_MS);
  }
}

/**
 * 清理 `runtime/temp` 下属于本插件的残留包。
 * 下载中途超时可能已经落盘；总流程返回前必须把这些文件删掉。
 */
async function purgeTempPackages(runtimeDir, author, name) {
  if (!runtimeDir || !author || !name) return;
  const tempDir = path.join(runtimeDir, 'temp');
  const prefix = `${author}-${name}-`.replace(/[^A-Za-z0-9._-]/g, '_');
  let entries = [];
  try {
    entries = await readdir(tempDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith('.lbpkg'))
      .map((entry) => rm(path.join(tempDir, entry), { force: true }).catch(() => {})),
  );
}

// ---------------------------------------------------------------------------
// 安装来源记录（P2-01）
//
// kit 只在插件自身 `install_source` 里记录 `/install/local`，通过市场安装也会
// 落成 "local"，UI 就无法区分「市场安装」与「本地 .lbpkg」。适配层成功安装后
// 在 runtime 里记一条来源，`/marketplace/installed` 用它覆盖展示。
// ---------------------------------------------------------------------------

const INSTALL_SOURCE_FILE = 'marketplace-sources.json';

/** `author/name` 归一化键（大小写不敏感）。 */
export function installSourceKey(author, name) {
  return `${String(author ?? '').trim().toLowerCase()}/${String(name ?? '').trim().toLowerCase()}`;
}

function installSourcePath(runtimeDir) {
  return path.join(runtimeDir, INSTALL_SOURCE_FILE);
}

/** 读取来源记录；文件缺失/损坏时返回空对象（不阻塞已安装列表）。 */
export async function readInstallSources(runtimeDir) {
  if (!runtimeDir) return {};
  try {
    const raw = await readFile(installSourcePath(runtimeDir), 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

async function writeInstallSources(runtimeDir, sources) {
  const target = installSourcePath(runtimeDir);
  const temp = `${target}.${process.pid}.tmp`;
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(temp, `${JSON.stringify(sources, null, 2)}\n`, 'utf8');
  await rename(temp, target);
}

/** 成功安装后记录来源；失败只告警（来源展示是辅助信息，不能影响安装结果）。 */
export async function recordInstallSource(runtimeDir, author, name, source = 'marketplace', log = null) {
  if (!runtimeDir) return false;
  const normalized = source === 'marketplace' || source === 'local' || source === 'github'
    ? source
    : 'marketplace';
  try {
    const sources = await readInstallSources(runtimeDir);
    sources[installSourceKey(author, name)] = {
      source: normalized,
      at: new Date().toISOString(),
    };
    await writeInstallSources(runtimeDir, sources);
    return true;
  } catch (error) {
    log?.warn?.(`marketplace install source not recorded ${author}/${name}: ${error?.message ?? error}`);
    return false;
  }
}

/** 卸载后移除来源记录（幂等）。 */
export async function forgetInstallSource(runtimeDir, author, name, log = null) {
  if (!runtimeDir) return false;
  try {
    const sources = await readInstallSources(runtimeDir);
    const key = installSourceKey(author, name);
    if (!Object.hasOwn(sources, key)) return false;
    delete sources[key];
    await writeInstallSources(runtimeDir, sources);
    return true;
  } catch (error) {
    log?.warn?.(`marketplace install source not removed ${author}/${name}: ${error?.message ?? error}`);
    return false;
  }
}

/**
 * One error shape for every marketplace failure. Routes translate it to the
 * contract envelope `{ok:false, code, message, detail}`.
 */
export class MarketplaceError extends Error {
  constructor(code, message, options = {}) {
    super(message ?? code);
    this.name = 'MarketplaceError';
    this.code = code;
    this.status = Number.isInteger(options.status) ? options.status : 502;
    this.detail = options.detail ?? null;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function assertPluginIdentity(author, name) {
  if (!PLUGIN_SEGMENT.test(String(author ?? ''))) {
    throw new MarketplaceError('INVALID_BODY', `插件作者不合法：${String(author ?? '')}`, { status: 400 });
  }
  if (!PLUGIN_SEGMENT.test(String(name ?? ''))) {
    throw new MarketplaceError('INVALID_BODY', `插件名称不合法：${String(name ?? '')}`, { status: 400 });
  }
}

export function assertVersion(version) {
  if (!VERSION_SEGMENT.test(String(version ?? ''))) {
    throw new MarketplaceError('INVALID_BODY', `插件版本不合法：${String(version ?? '')}`, { status: 400 });
  }
}

/** Run one kit call and turn `{ok:false}` into a MarketplaceError. */
export async function callKit(skybot, method, apiPath, options = {}) {
  const {
    body,
    query,
    timeoutMs,
    code = 'SKYBOT_UNREACHABLE',
    status,
  } = options;
  if (!skybot || typeof skybot.call !== 'function') {
    throw new MarketplaceError('SKYBOT_UNREACHABLE', 'SkyBot 客户端不可用', { status: 503 });
  }
  const result = await skybot.call(method, apiPath, { body, query, timeoutMs });
  if (result?.ok) return result;

  const failureCode = result?.code === 'SKYBOT_UNREACHABLE'
    ? 'SKYBOT_UNREACHABLE'
    : result?.code === 'UPSTREAM_TIMEOUT'
      ? 'UPSTREAM_TIMEOUT'
      : code;
  const failureStatus = code === 'SKYBOT_UNREACHABLE' && result?.code === 'SKYBOT_UNREACHABLE'
    ? 503
    : result?.code === 'UPSTREAM_TIMEOUT'
      ? 504
      : Number.isInteger(status)
        ? status
        : Number.isInteger(result?.status) && result.status >= 400
          ? result.status
          : 502;
  throw new MarketplaceError(
    failureCode,
    result?.msg ?? 'SkyBot 请求失败',
    {
      status: failureStatus,
      detail: {
        upstream_code: result?.code ?? null,
        upstream_status: result?.status ?? null,
        upstream_data: result?.data ?? null,
      },
    },
  );
}

/**
 * Kit plugin record, or null when the plugin is not installed.
 * A 404 is the expected "missing" answer, not an error.
 */
export async function getInstalledPlugin(skybot, author, name) {
  assertPluginIdentity(author, name);
  const result = await skybot.call(
    'GET',
    `/api/v1/plugins/${enc(author)}/${enc(name)}`,
    { timeoutMs: 15_000 },
  );
  if (result?.ok) return result.data?.plugin ?? result.data ?? null;
  if (result?.status === 404) return null;
  throw new MarketplaceError(
    'SKYBOT_UNREACHABLE',
    result?.msg ?? '查询插件安装状态失败',
    { status: result?.status === 503 ? 503 : 502, detail: { upstream_code: result?.code ?? null } },
  );
}

/**
 * Download one marketplace package into `tempDir`.
 * @returns {Promise<{filePath:string,fileName:string,version:string,size:number,sha256:string,url:string}>}
 */
export async function downloadPackage(options) {
  const {
    author,
    name,
    version,
    tempDir,
    log,
    fetchImpl = fetch,
    timeoutMs = DOWNLOAD_TIMEOUT_MS,
    retries = DOWNLOAD_RETRIES,
    deadlineAt = null,
    totalTimeoutMs = INSTALL_TOTAL_TIMEOUT_MS,
    signal = null,
  } = options;
  assertPluginIdentity(author, name);
  assertVersion(version);

  const url = `${spaceBaseUrl()}/api/v1/marketplace/plugins/download/${enc(author)}/${enc(name)}/${enc(version)}`;
  const attempts = Math.max(0, Number(retries) || 0) + 1;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const startedAt = Date.now();
    throwIfAborted(signal);
    if (deadlineAt && remainingMs(deadlineAt) <= 0) throw installTimeoutError(totalTimeoutMs);
    try {
      const attemptTimeoutMs = budgetOf(deadlineAt, timeoutMs);
      const attemptSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(attemptTimeoutMs)])
        : AbortSignal.timeout(attemptTimeoutMs);
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/octet-stream, application/zip, */*' },
        redirect: 'follow',
        signal: attemptSignal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        lastError = new MarketplaceError(
          'MARKETPLACE_DOWNLOAD_FAILED',
          `下载插件包失败：HTTP ${response.status}`,
          {
            status: response.status === 404 ? 404 : 502,
            detail: { url, attempt, status: response.status, body: text.slice(0, 300) },
          },
        );
        // 404/403 will not improve on retry; 429 and 5xx may.
        if (response.status >= 400 && response.status < 500 && response.status !== 429) throw lastError;
      } else {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length === 0) {
          lastError = new MarketplaceError('MARKETPLACE_DOWNLOAD_FAILED', '下载的插件包为空', {
            status: 502,
            detail: { url, attempt },
          });
        } else if (buffer.length > PACKAGE_MAX_BYTES) {
          throw new MarketplaceError('MARKETPLACE_DOWNLOAD_FAILED', '插件包超过 64MB 上限', {
            status: 502,
            detail: { url, attempt, size: buffer.length },
          });
        } else if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
          throw new MarketplaceError('MARKETPLACE_DOWNLOAD_FAILED', '下载内容不是 .lbpkg（zip）包', {
            status: 502,
            detail: { url, attempt, size: buffer.length },
          });
        } else {
          await mkdir(tempDir, { recursive: true });
          const safe = `${author}-${name}-${version}-${randomUUID().slice(0, 8)}.lbpkg`
            .replace(/[^A-Za-z0-9._-]/g, '_');
          const filePath = path.join(tempDir, safe);
          await writeFile(filePath, buffer);
          const sha256 = createHash('sha256').update(buffer).digest('hex');
          log?.info?.(
            `marketplace download ok ${author}/${name}@${version} ${buffer.length}B `
            + `${Date.now() - startedAt}ms attempt=${attempt}`,
          );
          return { filePath, fileName: safe, version, size: buffer.length, sha256, url };
        }
      }
    } catch (error) {
      // 总 deadline 触发的 abort 必须原样抛出，不能退化成「下载失败」后重试。
      throwIfAborted(signal);
      if (deadlineAt && remainingMs(deadlineAt) <= 0) throw installTimeoutError(totalTimeoutMs);
      if (error instanceof MarketplaceError) {
        lastError = error;
        if (error.status === 404) throw error;
      } else {
        lastError = new MarketplaceError(
          'MARKETPLACE_DOWNLOAD_FAILED',
          `下载插件包失败：${error?.message ?? error}`,
          { status: 502, detail: { url, attempt }, cause: error },
        );
      }
    }

    if (attempt < attempts) {
      log?.warn?.(`marketplace download retry ${author}/${name}@${version} attempt=${attempt}/${attempts}`);
      await sleep(400 * attempt);
    }
  }

  throw lastError ?? new MarketplaceError('MARKETPLACE_DOWNLOAD_FAILED', '下载插件包失败', {
    status: 502,
    detail: { url },
  });
}

/** Upload a downloaded package to the kit and return the install task id. */
export async function uploadPackage(skybot, packageInfo, options = {}) {
  const {
    timeoutMs = 120_000,
    deadlineAt = null,
    totalTimeoutMs = INSTALL_TOTAL_TIMEOUT_MS,
    signal = null,
  } = options;
  throwIfAborted(signal);
  const buffer = await readFile(packageInfo.filePath);
  const formData = new FormData();
  formData.append(
    'file',
    new Blob([buffer], { type: 'application/zip' }),
    packageInfo.fileName || path.basename(packageInfo.filePath),
  );

  const result = await skybot.upload('/api/v1/plugins/install/local', formData, {
    timeoutMs: budgetOf(deadlineAt, timeoutMs),
  });
  if (!result?.ok) {
    if (deadlineAt && remainingMs(deadlineAt) <= 0) throw installTimeoutError(totalTimeoutMs);
    throw new MarketplaceError(
      'INSTALL_TASK_FAILED',
      `插件包上传失败：${result?.msg ?? result?.code ?? 'unknown'}`,
      {
        status: Number.isInteger(result?.status) && result.status >= 400 ? result.status : 502,
        detail: { upstream_code: result?.code ?? null, upstream_status: result?.status ?? null },
      },
    );
  }

  const taskId = result.data?.task_id ?? result.data?.taskId ?? null;
  if (taskId === null || taskId === undefined) {
    throw new MarketplaceError('INSTALL_TASK_FAILED', '插件安装接口未返回 task_id', {
      status: 502,
      detail: { data: result.data ?? null },
    });
  }
  return taskId;
}

function trimLog(value, max = 4000) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(-max) : text;
}

/** Compact component list for the API contract (`{kind, rel_path}`). */
function summarizeComponents(plugin) {
  const components = Array.isArray(plugin?.components) ? plugin.components : [];
  return components
    .map((component) => ({
      kind: component?.manifest?.manifest?.kind ?? null,
      rel_path: component?.manifest?.rel_path ?? null,
    }))
    .filter((component) => component.kind || component.rel_path);
}

/** Poll `/api/v1/system/tasks/:id` until the task reports `runtime.done`. */
export async function waitForTask(skybot, taskId, options = {}) {
  const {
    timeoutMs = INSTALL_TASK_TIMEOUT_MS,
    intervalMs = INSTALL_TASK_INTERVAL_MS,
    log,
    deadlineAt = null,
    totalTimeoutMs = INSTALL_TOTAL_TIMEOUT_MS,
    signal = null,
  } = options;
  const startedAt = Date.now();
  const windowMs = budgetOf(deadlineAt, timeoutMs);
  let lastTask = null;
  let lastError = null;

  while (Date.now() - startedAt < windowMs) {
    throwIfAborted(signal);
    const result = await skybot.call('GET', `/api/v1/system/tasks/${enc(taskId)}`, {
      timeoutMs: budgetOf(deadlineAt, 15_000),
    });

    if (!result?.ok) {
      lastError = result;
      if (result?.status === 404) {
        throw new MarketplaceError('INSTALL_TASK_FAILED', `安装任务 ${taskId} 不存在（kit 可能已重启）`, {
          status: 502,
          detail: { taskId, upstream_code: result?.code ?? null },
        });
      }
    } else {
      lastTask = result.data ?? null;
      const runtime = lastTask?.runtime ?? {};
      if (runtime.done) {
        if (runtime.exception) {
          throw new MarketplaceError('INSTALL_TASK_FAILED', `安装任务失败：${runtime.exception}`, {
            status: 502,
            detail: {
              taskId,
              exception: runtime.exception,
              exception_traceback: runtime.exception_traceback ?? null,
              metadata: lastTask?.task_context?.metadata ?? null,
              log: trimLog(lastTask?.task_context?.log),
            },
          });
        }
        const elapsedMs = Date.now() - startedAt;
        log?.info?.(`marketplace install task ${taskId} done in ${elapsedMs}ms`);
        return lastTask;
      }
    }
    await sleep(intervalMs);
  }

  throwIfAborted(signal);
  if (deadlineAt && remainingMs(deadlineAt) <= 0) throw installTimeoutError(totalTimeoutMs);
  throw new MarketplaceError(
    'INSTALL_TASK_FAILED',
    `安装任务超过 ${Math.round(windowMs / 1000)}s 未完成`,
    {
      status: 504,
      detail: {
        taskId,
        last_task: lastTask,
        last_error: lastError
          ? { code: lastError.code ?? null, status: lastError.status ?? null, msg: lastError.msg ?? null }
          : null,
      },
    },
  );
}

/**
 * Confirm declared permissions. Capabilities that are `grantable` are granted;
 * workspace operations stay empty by design (permission grants are opt-in).
 * A compatibility-mode plugin (legacy manifest without spec.permissions) needs
 * its full legacy capability list, so grantable filtering is skipped there.
 */
export async function confirmPermissions(skybot, { author, name, log }) {
  assertPluginIdentity(author, name);
  const path = `/api/v1/plugins/${enc(author)}/${enc(name)}/permissions`;
  const current = await callKit(skybot, 'GET', path, {
    timeoutMs: 15_000,
    code: 'PERMISSION_FAILED',
  });
  const data = current.data ?? {};
  const rows = Array.isArray(data.permissions) ? data.permissions : [];
  const compatibilityMode = data.compatibility_mode === true;
  const capabilities = rows
    .filter((row) => (row?.category ?? 'capabilities') === 'capabilities')
    .filter((row) => compatibilityMode || row?.grantable !== false)
    .map((row) => row?.id)
    .filter((id) => typeof id === 'string' && id);

  const result = await callKit(skybot, 'PUT', path, {
    body: { capabilities, workspace_operations: [], confirm: true },
    timeoutMs: 30_000,
    code: 'PERMISSION_FAILED',
  });
  const updated = result.data ?? {};
  log?.info?.(
    `marketplace permissions confirmed ${author}/${name} `
    + `capabilities=${capabilities.length} enabled=${updated.enabled === true}`,
  );
  return {
    payload: updated,
    capabilities,
    compatibilityMode,
    pendingConfirmation: updated.pending_confirmation === true,
    enabled: updated.enabled === true,
  };
}

/**
 * Wait until the kit reports the plugin as enabled (post-permission load).
 * Confirming permissions only schedules activation; a fresh Runner plugin can
 * take tens of seconds to mount inside the plugin runtime, so the default
 * window is deliberately generous.
 */
export async function waitForEnabled(skybot, {
  author,
  name,
  timeoutMs = 90_000,
  intervalMs = 1_000,
  deadlineAt = null,
  signal = null,
}) {
  const startedAt = Date.now();
  const windowMs = budgetOf(deadlineAt, timeoutMs);
  let last = null;
  while (Date.now() - startedAt < windowMs) {
    if (signal?.aborted === true) return last;
    const plugin = await getInstalledPlugin(skybot, author, name);
    last = plugin;
    if (plugin?.enabled === true) return plugin;
    await sleep(intervalMs);
  }
  return last;
}

/**
 * Full install pipeline wrapped in a hard total deadline (default 180s).
 *
 * The route used to have no server-side budget: a slow download could keep
 * installing long after the UI had given up (195s), which produced duplicate
 * installs on retry. `installPackage` now aborts the fetch, bounds every poll,
 * returns `INSTALL_TIMEOUT` and purges the staged package before returning.
 *
 * @param {object} options
 * @param {number} [options.timeoutMs] total budget; injectable for tests
 */
export async function installPackage(options = {}) {
  const { author, name, runtimeDir } = options;
  const configured = Number(options.timeoutMs);
  const totalTimeoutMs = Number.isFinite(configured) && configured > 0
    ? configured
    : INSTALL_TOTAL_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(installTimeoutError(totalTimeoutMs));
  }, totalTimeoutMs);

  const deadlineRejected = new Promise((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => {
      reject(controller.signal.reason ?? installTimeoutError(totalTimeoutMs));
    }, { once: true });
  });
  // The timeout branch above is the only rejecter; keep the promise chain calm
  // when the pipeline wins.
  deadlineRejected.catch(() => {});

  try {
    const pipeline = installPipeline({
      ...options,
      timeoutMs: totalTimeoutMs,
      deadlineAt: Date.now() + totalTimeoutMs,
      totalTimeoutMs,
      signal: controller.signal,
    });
    // 超时后 race 立即返回，流水线还会走到下一个可中断点；吞掉它后续的 rejection。
    pipeline.catch(() => {});
    const result = await Promise.race([pipeline, deadlineRejected]);
    // kit 对 `/install/local` 一律记 `install_source: local`；这里记录真实入口，
    // `/marketplace/installed` 用它把市场安装标成 `marketplace`（P2-01）。
    await recordInstallSource(runtimeDir, author, name, options.source ?? 'marketplace', options.log);
    return result;
  } catch (error) {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error
        ? controller.signal.reason
        : installTimeoutError(totalTimeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    // 超时可能落在「包已落盘、上传还没开始」的窗口：兜底清掉本插件的残留临时包。
    await purgeTempPackages(runtimeDir, author, name).catch(() => {});
  }
}

/**
 * Download -> upload -> wait task -> confirm permissions -> wait for enabled.
 * Resolves an already-present plugin first (idempotent). The caller resolves
 * `version` from the marketplace detail.
 */
async function installPipeline(options) {
  const {
    skybot,
    author,
    name,
    version,
    runtimeDir,
    log,
    autoConfirmPermissions = true,
    allowIncompatible = false,
    deadlineAt = null,
    totalTimeoutMs = INSTALL_TOTAL_TIMEOUT_MS,
    signal = null,
  } = options;
  assertPluginIdentity(author, name);

  const warnings = [];
  const existing = await getInstalledPlugin(skybot, author, name);
  throwIfAborted(signal);
  if (existing) {
    let current = existing;
    const permissionStatus = existing.permission_status ?? {};
    if (autoConfirmPermissions && (existing.enabled !== true || permissionStatus.pending_confirmation === true)) {
      await confirmPermissions(skybot, { author, name, log });
      throwIfAborted(signal);
      current = await waitForEnabled(skybot, { author, name, deadlineAt, signal }) ?? existing;
    }
    warnings.push('already_installed');
    if (current.enabled !== true) warnings.push('not_enabled');
    return {
      author,
      name,
      version: current?.manifest?.manifest?.metadata?.version ?? version ?? null,
      enabled: current?.enabled === true,
      components: summarizeComponents(current ?? existing),
      permissions: null,
      warnings,
      taskId: null,
      installed: true,
    };
  }

  if (!version) {
    throw new MarketplaceError('INVALID_BODY', `无法确定 ${author}/${name} 的版本`, { status: 400 });
  }

  const tempDir = path.join(runtimeDir, 'temp');
  let downloaded = null;
  let taskId = null;
  try {
    downloaded = await downloadPackage({
      author,
      name,
      version,
      tempDir,
      log,
      deadlineAt,
      totalTimeoutMs,
      signal,
    });
    taskId = await uploadPackage(skybot, downloaded, {
      log,
      deadlineAt,
      totalTimeoutMs,
      signal,
    });
    const task = await waitForTask(skybot, taskId, {
      log,
      deadlineAt,
      totalTimeoutMs,
      signal,
    });

    if (task?.task_context?.metadata?.pending_permission_confirmation) {
      log?.info?.(`marketplace plugin ${author}/${name} awaits permission confirmation`);
    }

    let permissionResult = null;
    if (autoConfirmPermissions) {
      permissionResult = await confirmPermissions(skybot, { author, name, log });
      throwIfAborted(signal);
    } else {
      warnings.push('permissions_pending');
    }

    const plugin = await waitForEnabled(skybot, { author, name, deadlineAt, signal });
    if (!plugin) {
      throw new MarketplaceError('INSTALL_TASK_FAILED', '安装任务完成但查不到插件信息', {
        status: 502,
        detail: { taskId },
      });
    }
    if (plugin.enabled !== true) {
      warnings.push('not_enabled');
    }

    return {
      author,
      name,
      version: plugin?.manifest?.manifest?.metadata?.version ?? version,
      enabled: plugin.enabled === true,
      components: summarizeComponents(plugin),
      permissions: permissionResult
        ? {
          capabilities: permissionResult.capabilities,
          pending_confirmation: permissionResult.pendingConfirmation,
        }
        : null,
      warnings,
      taskId,
      installed: true,
    };
  } finally {
    if (downloaded?.filePath) {
      await rm(downloaded.filePath, { force: true }).catch(() => {});
    }
  }
}
