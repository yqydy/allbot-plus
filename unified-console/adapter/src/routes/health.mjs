// Public health endpoints:
//   GET /api/healthz        -> {ok:true}
//   GET /api/console/status -> adapter + upstream health for UI/diagnostics
// All responses are cache-control: no-store.

import net from 'node:net';

import { sendJson } from '../http.mjs';

export const name = 'health';

const NO_STORE = { 'cache-control': 'no-store' };
const VERSION = '0.1.0';
// 知识库向量后端（pgvector 容器）的只读探测目标；可用环境变量覆盖。
const KB_PROBE_HOST = String(process.env.CONSOLE_PGVECTOR_HOST ?? '').trim() || '127.0.0.1';
const KB_PROBE_PORT = Number(process.env.CONSOLE_PGVECTOR_PORT) || 55432;

function withTimeout(promise, timeoutMs, fallback) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function probeUi(devUrl) {
  if (!devUrl) return false;
  try {
    const response = await fetch(devUrl, { signal: AbortSignal.timeout(1000) });
    await response.text().catch(() => '');
    return response.status === 200;
  } catch {
    return false;
  }
}

function normalizeProbe(result, fallbackError) {
  const reachable = Boolean(result?.ok ?? result?.reachable ?? false);
  return {
    reachable,
    latencyMs: Number.isFinite(result?.latencyMs) ? result.latencyMs : null,
    ...(reachable ? {} : { error: result?.error ?? fallbackError }),
  };
}

/** 只测 TCP 端口（不握手、不查询），用于判断 pgvector 容器是否在跑。 */
function probeTcp(host, port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (reachable, error = null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable, ...(reachable ? {} : { error: error ?? 'unreachable' }) });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, 'timeout'));
    socket.once('error', (error) => finish(false, error?.code ?? error?.message ?? 'error'));
    socket.connect(port, host);
  });
}

export function register({ route, config, store, allbot, skybot, log }) {
  route('GET', '/api/healthz', async (req, res) => {
    sendJson(res, 200, { ok: true }, NO_STORE);
  });

  route('GET', '/api/console/status', async (req, res) => {
    const startedAt = Date.now();

    const allbotPromise = (async () => {
      if (typeof allbot?.health !== 'function') return { ok: false, error: 'allbot client missing health()' };
      return allbot.health();
    })().catch((error) => ({ ok: false, error: error?.message ?? String(error) }));
    const skybotPromise = (async () => {
      if (typeof skybot?.health !== 'function') return { ok: false, error: 'skybot client missing health()' };
      return skybot.health();
    })().catch((error) => ({ ok: false, error: error?.message ?? String(error) }));

    const [allbotResult, skybotResult, uiServed, kbProbe] = await Promise.all([
      withTimeout(allbotPromise, 2500, { ok: false, error: 'timeout' }),
      withTimeout(skybotPromise, 2500, { ok: false, error: 'timeout' }),
      probeUi(config.ui?.devUrl),
      probeTcp(KB_PROBE_HOST, KB_PROBE_PORT),
    ]);

    let rules = 0;
    let lastEventAt = null;
    try {
      rules = store.listBindings().length;
      const [latest] = store.listAiEvents({ limit: 1 });
      lastEventAt = latest?.at ?? null;
    } catch (error) {
      log?.warn?.(`status: store query failed: ${error?.message ?? error}`);
    }

    const allbotOut = {
      ...normalizeProbe(allbotResult, 'allbot unreachable'),
      baseUrl: config.allbot?.baseUrl ?? null,
    };
    if (Number.isFinite(allbotResult?.conversations)) allbotOut.conversations = allbotResult.conversations;
    if (Number.isFinite(allbotResult?.channels)) allbotOut.channels = allbotResult.channels;

    const skybotOut = {
      ...normalizeProbe(skybotResult, 'skybot unreachable'),
      baseUrl: config.skybot?.baseUrl ?? null,
      pluginRuntimeConnected: Boolean(skybotResult?.pluginRuntimeConnected),
    };

    sendJson(
      res,
      200,
      {
        ok: true,
        version: config.version ?? VERSION,
        allbot: allbotOut,
        skybot: skybotOut,
        ui: {
          devUrl: config.ui?.devUrl ?? null,
          served: Boolean(uiServed),
        },
        // 知识库向量库健康（P2-06）：容器/端口不通时 KB 入库会失败，页面可据此给提示。
        kb: {
          vdb: 'pgvector',
          host: KB_PROBE_HOST,
          port: KB_PROBE_PORT,
          reachable: kbProbe.reachable === true,
          ...(kbProbe.reachable === true ? {} : { error: kbProbe.error ?? 'unreachable' }),
        },
        ai: {
          watching: globalThis.__consoleAiEngine?.status?.().watching ?? false,
          rules,
          lastEventAt,
        },
        latencyMs: Date.now() - startedAt,
      },
      NO_STORE,
    );
  });
}
