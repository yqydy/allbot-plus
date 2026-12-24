// Minimal method + path router with `:param` support.
// Every handler sees req.params, req.query (plain object) and req.body (JSON).

import { isJsonContentType, readJson, sendError, MAX_JSON_BYTES } from './http.mjs';

function normalizePath(pathname) {
  if (typeof pathname !== 'string' || pathname.length === 0) {
    throw new TypeError('route path must be a non-empty string');
  }
  let value = pathname.trim();
  if (!value.startsWith('/')) value = `/${value}`;
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value;
}

function splitPath(pathname) {
  return pathname.split('/').filter(Boolean);
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * @typedef {{ route: (method: string, path: string, handler: Function, options?: {maxBodyBytes?: number}) => void,
 *   handle: (req: any, res: any, ctx?: any) => Promise<boolean>,
 *   resolve: (method: string, path: string) => ({handler: Function, params: Record<string,string>, path: string, method: string, specificity: number, maxBodyBytes: number|null}|null),
 *   readonly routes: {method: string, path: string}[] }} Router
 */

/** @returns {Router} */
export function createRouter() {
  /** @type {{method: string, path: string, segments: {param: string|null, static: string|null}[], handler: Function}[]} */
  const routes = [];
  const keys = new Set();

  function route(method, pathname, handler, options = {}) {
    const normalizedMethod = String(method ?? '').trim().toUpperCase();
    if (!normalizedMethod) throw new Error('route(method, path, handler): method is required');
    if (typeof handler !== 'function') {
      throw new Error(`route(${normalizedMethod} ${pathname}): handler must be a function`);
    }
    const maxBodyBytes = Number.isInteger(options?.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : null;
    const normalizedPath = normalizePath(pathname);
    const key = `${normalizedMethod} ${normalizedPath}`;
    if (keys.has(key)) {
      const error = new Error(`duplicate route registration: ${key}`);
      error.code = 'DUPLICATE_ROUTE';
      throw error;
    }
    keys.add(key);
    const segments = splitPath(normalizedPath).map((segment) =>
      segment.startsWith(':') && segment.length > 1
        ? { param: segment.slice(1), static: null }
        : { param: null, static: segment },
    );
    routes.push({
      method: normalizedMethod,
      path: normalizedPath,
      segments,
      handler,
      maxBodyBytes,
    });
  }

  function resolve(method, pathname) {
    const normalizedMethod = String(method ?? 'GET').toUpperCase();
    const target = splitPath(pathname).map(safeDecode);
    let best = null;

    for (const entry of routes) {
      const methodMatches =
        entry.method === normalizedMethod ||
        (normalizedMethod === 'HEAD' && entry.method === 'GET');
      if (!methodMatches || entry.segments.length !== target.length) continue;

      const params = {};
      let matched = true;
      let specificity = 0;
      for (let index = 0; index < entry.segments.length; index += 1) {
        const segment = entry.segments[index];
        if (segment.param !== null) {
          params[segment.param] = target[index];
        } else if (segment.static === target[index]) {
          specificity += 1;
        } else {
          matched = false;
          break;
        }
      }
      if (!matched) continue;

      // Static segments win over `:param` regardless of registration order.
      if (!best || specificity > best.specificity) {
        best = {
          handler: entry.handler,
          params,
          path: entry.path,
          method: entry.method,
          specificity,
          maxBodyBytes: entry.maxBodyBytes ?? null,
        };
      }
    }
    return best;
  }

  async function handle(req, res, ctx = {}) {
    const log = ctx?.log ?? console;
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host ?? '127.0.0.1'}`);
    } catch {
      sendError(res, 400, 'BAD_REQUEST', '请求 URL 不合法');
      return false;
    }

    req.path = url.pathname;
    req.query = Object.fromEntries(url.searchParams);
    req.urlObject = url;

    const match = resolve(req.method, url.pathname);
    if (!match) {
      req.resume?.();
      sendError(res, 404, 'NOT_FOUND', '接口不存在');
      return false;
    }

    req.params = match.params;

    if (isJsonContentType(req.headers['content-type'])) {
      try {
        // Routes may opt into a larger JSON limit (e.g. base64 file uploads).
        req.body = await readJson(req, match.maxBodyBytes ?? MAX_JSON_BYTES);
      } catch (error) {
        const status = Number.isInteger(error?.status) ? error.status : 400;
        sendError(res, status, error?.code ?? 'BAD_REQUEST', error?.message ?? '请求体不合法');
        return true;
      }
    } else {
      // Do not consume non-JSON bodies: multipart/octet-stream handlers must
      // be able to read the raw request stream themselves.
      req.body = null;
    }

    try {
      await match.handler(req, res, ctx);
    } catch (error) {
      if (typeof log.error === 'function') {
        log.error(`handler error ${req.method} ${url.pathname}: ${error?.stack ?? error}`);
      } else {
        console.error(error);
      }
      if (!res.headersSent) {
        // Never leak stack traces or internal messages to clients.
        sendError(res, 500, 'INTERNAL', '服务器内部错误');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
    return true;
  }

  return {
    route,
    handle,
    resolve,
    get routes() {
      return routes.map(({ method, path }) => ({ method, path }));
    },
  };
}
