// 渠道目录、登录流代理与账号操作：
//   GET    /api/console/channels?refresh=1
//   GET    /api/console/channels/accounts/status?refresh=1   （轻量状态轮询，TTL 15s）
//   GET    /api/console/accounts?refresh=1
//   POST   /api/console/channels/:channelId/login
//   GET    /api/console/channels/:channelId/login/:flowId
//   POST   /api/console/channels/:channelId/login/:flowId/submit
//   DELETE /api/console/channels/:channelId/login/:flowId
//   POST   /api/console/accounts/:channelId/:accountId/(status|logout|launch)
//
// 状态语义与 AllBot 一致（online|offline|expired|unknown），绝不把 expired 折成 error；
// 上游不可达一律 503 ALLBOT_UNREACHABLE，不伪造状态。
//
// 成功统一 {ok:true,...}；失败 {ok:false,code,message,hint?}。
// 上游状态映射：401→401，404→404，422→422，503→503，其余 4xx→400、5xx→502。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sendError, sendJson } from '../http.mjs';
import { createChannelEnvironmentService } from '../channels/environments.mjs';
import { clearStaleLoginQr } from '../channels/login-preflight.mjs';
import { createChannelService } from '../channels/service.mjs';
import { createChannelPluginStore } from '../channels/plugin-store.mjs';

export const name = 'channels';

const NO_STORE = { 'cache-control': 'no-store' };
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function decodeParam(value) {
  if (typeof value !== 'string' || value === '') return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function wantsRefresh(req) {
  const value = req.query?.refresh;
  return value === '1' || value === 'true';
}

function sendServiceError(res, error, log) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
    ? error.status
    : 502;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'UPSTREAM_ERROR';
  const message = typeof error?.message === 'string' && error.message
    ? error.message
    : '渠道服务请求失败';
  const body = {
    ok: false,
    code,
    message,
    ...(typeof error?.hint === 'string' && error.hint ? { hint: error.hint } : {}),
    ...(typeof error?.loginKind === 'string' && error.loginKind ? { loginKind: error.loginKind } : {}),
    ...(Array.isArray(error?.steps) && error.steps.length ? { steps: error.steps } : {}),
    ...(Array.isArray(error?.missing) && error.missing.length ? { missing: error.missing } : {}),
    ...(typeof error?.channelLabel === 'string' && error.channelLabel
      ? { channelLabel: error.channelLabel }
      : {}),
  };
  if (typeof log?.warn === 'function') {
    log.warn(`channels: ${code} ${status}: ${message}`);
  }
  sendJson(res, status, body, NO_STORE);
}

async function handle(res, log, action) {
  try {
    const body = await action();
    sendJson(res, 200, body, NO_STORE);
  } catch (error) {
    sendServiceError(res, error, log);
  }
}

function runRestartAllbot({ rootDir, runtimeDir, env = process.env, log, timeoutMs = 240000 }) {
  return new Promise(resolve => {
    const script = path.join(rootDir, 'scripts', 'restart-allbot.mjs');
    let output = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, output });
    };
    let child;
    try {
      child = spawn(process.execPath, [script], {
        cwd: rootDir,
        env: { ...env, CONSOLE_RUNTIME_DIR: runtimeDir },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ ok: false, error: error.message });
      return;
    }
    const timer = setTimeout(() => {
      log?.warn?.('channels: 重启 AllBot 超时，终止子进程');
      try { child.kill(); } catch { /* 已退出 */ }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { output += String(chunk); });
    child.stderr?.on('data', chunk => { output += String(chunk); });
    child.once('error', error => finish({ ok: false, error: error.message }));
    child.once('close', code => {
      finish({ ok: code === 0, error: code === 0 ? undefined : `restart-allbot 退出码 ${code}` });
    });
  });
}

export function register({
  route,
  allbot,
  skybot,
  store,
  log,
  environments,
  config,
}) {
  const rootDir = path.resolve(config?.rootDir ?? ROOT);
  const runtimeDir = path.resolve(
    config?.runtimeDir
    ?? process.env.CONSOLE_RUNTIME_DIR
    ?? path.join(rootDir, 'runtime')
  );
  const allbotRoot = String(process.env.CONSOLE_ALLBOT_ROOT || path.resolve(ROOT, '..'));
  const pluginStore = createChannelPluginStore({
    runtimeDir,
    rootDir,
    env: process.env,
    log,
  });
  let envService = environments ?? null;
  if (envService === null && config) {
    envService = createChannelEnvironmentService({
      rootDir,
      runtimeDir,
      allbotRoot,
      log: message => log?.info?.(`channel-env: ${message}`),
      restartAllbot: () => runRestartAllbot({ rootDir, runtimeDir, log }),
    });
  }
  const service = createChannelService({
    allbot,
    skybot,
    store,
    log,
    environments: envService,
    pluginStore,
    loginPreflight: ({ channelId, accountId }) => clearStaleLoginQr({
      channelId,
      accountId,
      runtimeDir,
      log: message => log?.info?.(message),
    }),
  });

  route('GET', '/api/console/channels', async (req, res) => {
    await handle(res, log, () => service.listChannels({ refresh: wantsRefresh(req) }));
  });

  // ---- 渠道插件商店（每渠道一个插件包；安装/卸载同时同步插件文件与自带依赖） ----
  route('GET', '/api/console/channel-plugins', async (req, res) => {
    await handle(res, log, () => pluginStore.list());
  });

  route('POST', '/api/console/channel-plugins/:id/install', async (req, res) => {
    const id = decodeParam(req.params.id);
    await handle(res, log, async () => {
      const installed = pluginStore.install(id);
      try {
        const reload = await allbot.reloadPlugins({ channelId: id });
        return { ok: true, plugin: installed.plugin, reload };
      } catch (error) {
        // 安装已写入磁盘但 AllBot 热加载失败：回滚目录，避免页面显示已安装而运行时没有 provider。
        try {
          const handle = pluginStore.beginUninstall(id);
          pluginStore.finishUninstall(handle);
        } catch { /* 回滚失败保留现场，下一次重试覆盖 */ }
        throw error;
      }
    });
  });

  route('POST', '/api/console/channel-plugins/:id/uninstall', async (req, res) => {
    const id = decodeParam(req.params.id);
    await handle(res, log, async () => {
      const handle = pluginStore.beginUninstall(id);
      try {
        await allbot.reloadPlugins({ channelId: id });
      } catch (error) {
        pluginStore.rollbackUninstall(handle);
        throw error;
      }
      pluginStore.finishUninstall(handle);
      return { ok: true, id, uninstalled: true };
    });
  });

  // 比 /api/console/channels 更轻：只读 AllBot /api/accounts，TTL 15s 缓存。
  // 注册顺序无关（router 按静态段优先匹配），放在渠道列表旁边便于阅读。
  route('GET', '/api/console/channels/accounts/status', async (req, res) => {
    await handle(res, log, () => service.listAccountStatuses({ refresh: wantsRefresh(req) }));
  });

  route('GET', '/api/console/accounts', async (req, res) => {
    await handle(res, log, () => service.accounts({ refresh: wantsRefresh(req) }));
  });

  route('GET', '/api/console/channels/environments', async (req, res) => {
    if (!envService) {
      return sendError(res, 503, 'ENV_SERVICE_UNAVAILABLE', '渠道环境服务未启用');
    }
    await handle(res, log, async () => ({
      ok: true,
      channels: await envService.list(),
      refreshedAt: new Date().toISOString(),
    }));
  });

  route('GET', '/api/console/channels/:channelId/environment', async (req, res) => {
    if (!envService) {
      return sendError(res, 503, 'ENV_SERVICE_UNAVAILABLE', '渠道环境服务未启用');
    }
    const channelId = decodeParam(req.params.channelId);
    await handle(res, log, async () => ({
      ok: true,
      environment: await envService.inspect(channelId),
    }));
  });

  route('POST', '/api/console/channels/:channelId/environment/prepare', async (req, res) => {
    if (!envService) {
      return sendError(res, 503, 'ENV_SERVICE_UNAVAILABLE', '渠道环境服务未启用');
    }
    const channelId = decodeParam(req.params.channelId);
    await handle(res, log, async () => ({
      ok: true,
      result: await envService.ensure(channelId, {
        autoInstall: true,
        restartAfterChanges: true,
      }),
    }));
  });

  route('POST', '/api/console/channels/:channelId/login', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const accountId = typeof req.body?.accountId === 'string' && req.body.accountId !== ''
      ? req.body.accountId
      : null;
    await handle(res, log, () => service.startLogin(channelId, { accountId }));
  });

  route('GET', '/api/console/channels/:channelId/login/:flowId', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const flowId = decodeParam(req.params.flowId);
    await handle(res, log, () => service.pollLogin(channelId, flowId));
  });

  route('POST', '/api/console/channels/:channelId/login/:flowId/submit', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const flowId = decodeParam(req.params.flowId);
    const values = req.body?.values ?? {};
    await handle(res, log, () => service.submitLogin(channelId, flowId, values));
  });

  route('DELETE', '/api/console/channels/:channelId/login/:flowId', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const flowId = decodeParam(req.params.flowId);
    await handle(res, log, () => service.cancelLogin(channelId, flowId));
  });

  route('POST', '/api/console/accounts/:channelId/:accountId/status', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const accountId = decodeParam(req.params.accountId);
    await handle(res, log, () => service.accountStatus(channelId, accountId));
  });

  route('POST', '/api/console/accounts/:channelId/:accountId/logout', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const accountId = decodeParam(req.params.accountId);
    await handle(res, log, () => service.accountLogout(channelId, accountId));
  });

  route('POST', '/api/console/accounts/:channelId/:accountId/launch', async (req, res) => {
    const channelId = decodeParam(req.params.channelId);
    const accountId = decodeParam(req.params.accountId);
    await handle(res, log, () => service.accountLaunch(channelId, accountId));
  });
}

export default register;
