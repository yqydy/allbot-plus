// Adapter HTTP entry: route module discovery, request logging, CORS,
// SPA/static hosting and graceful shutdown. Node 24 built-ins only.

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig, ensureRuntime, PROJECT_ROOT } from './config.mjs';
import { createRouter } from './router.mjs';
import { openStore } from './store.mjs';
import { createAllBotClient } from './allbot/client.mjs';
import { createSkybotClient } from './skybot/client.mjs';
import { sendError, serveFile } from './http.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const UI_DEV_ORIGINS = ['http://127.0.0.1:6178', 'http://localhost:6178'];

function createLogger(logsDir) {
  mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, 'adapter.log');

  function rotateIfNeeded() {
    try {
      const stats = statSync(logPath);
      if (stats.size <= MAX_LOG_BYTES) return;
      const backup = `${logPath}.1`;
      try {
        unlinkSync(backup);
      } catch {
        // No previous backup.
      }
      renameSync(logPath, backup);
    } catch {
      // File does not exist yet.
    }
  }

  function append(level, message) {
    const line = `${new Date().toISOString()} ${level} ${message}`;
    rotateIfNeeded();
    try {
      appendFileSync(logPath, `${line}\n`, 'utf8');
    } catch (error) {
      console.error(`[logger] cannot write ${logPath}: ${error?.message ?? error}`);
    }
    return line;
  }

  return {
    path: logPath,
    info(message) {
      console.log(append('INFO', message));
    },
    warn(message) {
      console.warn(append('WARN', message));
    },
    error(message) {
      console.error(append('ERROR', message));
    },
    access(method, pathname, status, durationMs) {
      const level = status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO';
      append(level, `${method} ${pathname} ${status} ${durationMs}`);
    },
  };
}

async function loadRouteModules(router, ctx) {
  const routesDir = path.join(HERE, 'routes');
  if (!existsSync(routesDir)) return [];

  const files = readdirSync(routesDir)
    .filter((file) => file.endsWith('.mjs'))
    .sort();
  const seenNames = new Set();
  const loaded = [];

  for (const file of files) {
    const modulePath = path.join(routesDir, file);
    const moduleUrl = pathToFileURL(modulePath).href;
    const mod = await import(moduleUrl);
    const name = typeof mod.name === 'string' && mod.name ? mod.name : path.basename(file, '.mjs');
    if (seenNames.has(name)) {
      throw new Error(`duplicate route module name "${name}" (${file})`);
    }
    seenNames.add(name);
    if (typeof mod.register !== 'function') {
      throw new Error(`route module ${file} must export register({ route, config, store, allbot, skybot, log })`);
    }
    try {
      await mod.register(ctx);
    } catch (error) {
      error.message = `route module ${file} (${name}) register failed: ${error.message}`;
      throw error;
    }
    loaded.push(name);
  }
  return loaded;
}

function isStaticEligible(method, pathname) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!pathname || pathname === '/') return true;
  const blockedPrefixes = ['/api', '/auth', '/enterprise', '/cable'];
  for (const prefix of blockedPrefixes) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return false;
  }
  return true;
}

async function handleStatic(req, res, pathname, app) {
  const { distDir, indexFile } = app;
  let relative = '';
  try {
    relative = decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    relative = '';
  }

  if (relative) {
    const target = path.resolve(distDir, relative);
    const insideDist = target === distDir || target.startsWith(`${distDir}${path.sep}`);
    if (insideDist) {
      const cacheControl = relative.includes('/assets/') || relative.startsWith('assets/')
        ? 'public, max-age=3600'
        : 'no-cache';
      if (await serveFile(res, target, { cacheControl })) return;
    }
  }

  const extension = path.extname(relative).toLowerCase();
  if (extension && extension !== '.html') {
    sendError(res, 404, 'NOT_FOUND', '静态资源不存在');
    return;
  }

  if (existsSync(indexFile)) {
    await serveFile(res, indexFile, { cacheControl: 'no-store' });
    return;
  }

  sendError(
    res,
    404,
    'UI_NOT_BUILT',
    '前端尚未构建：请启动 Vite 开发服务器（6178）或先执行 ui 构建',
  );
}

function corsHeaders(req, app) {
  const origin = req.headers.origin;
  if (!origin) return {};
  const host = req.headers.host;
  const sameOrigin = Boolean(
    host && (origin === `http://${host}` || origin === `https://${host}`),
  );
  if (!app.allowedOrigins.has(origin) && !sameOrigin) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization,x-csrf-token,x-request-id',
    'access-control-expose-headers': 'x-request-id',
    vary: 'Origin',
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * CSRF guard: browsers always attach `Origin` to cross-origin writes, and
 * `Sec-Fetch-Site` on every request. Reject anything that cannot be a
 * same-origin UI call. Requests without those headers (CLI, Node fetch, e2e)
 * stay allowed — they cannot be triggered by a third-party web page.
 */
function originViolation(req, app) {
  const method = String(req.method ?? 'GET').toUpperCase();
  if (SAFE_METHODS.has(method)) return null;

  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    return `sec-fetch-site=${fetchSite}`;
  }

  const origin = req.headers.origin;
  if (!origin) return null;
  if (origin === 'null') return 'origin=null';
  if (app.allowedOrigins.has(origin)) return null;

  const host = req.headers.host;
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return null;
  return `origin=${origin}`;
}

async function handleRequest(req, res, app) {
  const startedAt = process.hrtime.bigint();
  const requestId = randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);

  const cors = corsHeaders(req, app);
  for (const [key, value] of Object.entries(cors)) res.setHeader(key, value);

  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch {
    pathname = '/';
  }

  let logged = false;
  const writeAccessLog = () => {
    if (logged) return;
    logged = true;
    const durationMs = Math.round(Number(process.hrtime.bigint() - startedAt) / 1e6);
    app.log.access(req.method, pathname, res.statusCode, durationMs);
  };
  res.on('finish', writeAccessLog);
  res.on('close', writeAccessLog);

  try {
    const violation = originViolation(req, app);
    if (violation) {
      app.log.warn(`blocked cross-site ${req.method} ${pathname} (${violation})`);
      sendError(res, 403, 'ORIGIN_FORBIDDEN', '拒绝跨站请求：来源不在允许列表');
      return;
    }

    if (req.method === 'OPTIONS') {
      const requestedMethod = req.headers['access-control-request-method'];
      if (requestedMethod && Object.keys(cors).length === 0) {
        sendError(res, 403, 'CORS_ORIGIN_DENIED', '来源不在允许列表');
        return;
      }
      res.writeHead(204, {
        ...cors,
        'access-control-max-age': '600',
        'content-length': '0',
      });
      res.end();
      return;
    }

    if (app.router.resolve(req.method, pathname)) {
      await app.router.handle(req, res, app.ctx);
      return;
    }

    if (isStaticEligible(req.method, pathname)) {
      await handleStatic(req, res, pathname, app);
      return;
    }

    // No API route and not eligible for static hosting: let the router emit
    // the contract 404 envelope.
    await app.router.handle(req, res, app.ctx);
  } catch (error) {
    app.log.error(`request failed ${req.method} ${pathname}: ${error?.stack ?? error}`);
    if (!res.headersSent) {
      sendError(res, 500, 'INTERNAL', '服务器内部错误');
    } else if (!res.writableEnded) {
      res.destroy();
    }
  }
}

/** Build the application object without listening. */
export async function createApp({ rootDir = ROOT, config } = {}) {
  const resolvedConfig = config ?? loadConfig({ rootDir });
  const dirs = ensureRuntime(resolvedConfig);
  const log = createLogger(dirs.logsDir);
  const store = openStore(dirs.runtimeDir);
  const allbot = createAllBotClient(resolvedConfig, store);
  const skybot = createSkybotClient(resolvedConfig);
  const router = createRouter();
  // 路由模块可以注册退出钩子（后台订阅/定时器）；close() 时统一清理，
  // 否则进程（尤其测试进程）会因为残留的 AllBot SSE 连接不退出。
  const shutdownHooks = [];

  const ctx = {
    route: router.route,
    config: resolvedConfig,
    store,
    allbot,
    skybot,
    ai: undefined,
    log,
    onShutdown(hook) {
      if (typeof hook === 'function') shutdownHooks.push(hook);
    },
  };

  let routeNames = [];
  try {
    routeNames = await loadRouteModules(router, ctx);
  } catch (error) {
    try {
      store.close();
    } catch {
      // Already closed.
    }
    throw error;
  }

  const distDir = resolvedConfig.ui?.distDirPath
    ?? path.resolve(resolvedConfig.rootDir ?? rootDir, resolvedConfig.ui?.distDir ?? 'ui/dist');
  const allowedOrigins = new Set([
    ...UI_DEV_ORIGINS,
    `http://127.0.0.1:${resolvedConfig.port}`,
    `http://localhost:${resolvedConfig.port}`,
  ]);

  log.info(`routes: ${routeNames.join(', ') || '(none)'}`);

  return {
    config: resolvedConfig,
    dirs,
    log,
    store,
    allbot,
    skybot,
    router,
    ctx,
    routeNames,
    distDir,
    indexFile: path.join(distDir, 'index.html'),
    allowedOrigins,
    shutdownHooks,
  };
}

/** Build the app and start listening on config.port / config.host. */
export async function startServer(options = {}) {
  const app = await createApp(options);
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, app);
  });
  server.on('clientError', (error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  const host = app.config.host || '127.0.0.1';
  try {
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(app.config.port, host);
    });
  } catch (error) {
    app.log.error(
      `adapter failed to listen on ${host}:${app.config.port}: ${error?.message ?? error}`,
    );
    try {
      app.store.close();
    } catch {
      // Already closed.
    }
    throw error;
  }

  const url = `http://${host}:${app.config.port}`;
  app.log.info(`adapter listening on ${url}`);

  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    // 先停后台订阅（AllBot SSE 等），否则连接会一直把事件循环挂在 running。
    for (const hook of app.shutdownHooks.splice(0).reverse()) {
      try {
        await hook();
      } catch (error) {
        app.log.warn(`adapter shutdown hook failed: ${error?.message ?? error}`);
      }
    }
    try {
      globalThis.__consoleAiEngine?.stop?.();
    } catch (error) {
      app.log.warn(`adapter ai engine stop failed: ${error?.message ?? error}`);
    }
    if (globalThis.__consoleAiEngine) {
      delete globalThis.__consoleAiEngine;
      delete globalThis.__consoleAiStore;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      server.closeAllConnections?.();
    });
    try {
      app.store.close();
    } catch {
      // Already closed.
    }
    app.log.info('adapter stopped');
  }

  return { ...app, server, url, close };
}

async function main() {
  let app;
  try {
    app = await startServer();
  } catch (error) {
    console.error(`adapter failed to start: ${error?.stack ?? error}`);
    process.exitCode = 1;
    return;
  }

  const shutdown = async (signal) => {
    app.log.info(`received ${signal}, shutting down`);
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('uncaughtException', (error) => {
    app.log.error(`uncaughtException: ${error?.stack ?? error}`);
    process.exit(1);
  });
  process.once('unhandledRejection', (error) => {
    app.log.error(`unhandledRejection: ${error?.stack ?? error}`);
    process.exit(1);
  });
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  const resolved = path.resolve(process.argv[1]);
  const self = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? resolved.toLowerCase() === self.toLowerCase()
    : resolved === self;
})();

if (invokedDirectly) {
  void main();
}

export { ROOT, PROJECT_ROOT, createLogger };
