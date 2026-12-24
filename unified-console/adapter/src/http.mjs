// HTTP helpers shared by the adapter: JSON bodies, errors, cookies, upstream
// proxying and static files. Node 24 built-ins only.

import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';

export const MAX_JSON_BYTES = 12 * 1024 * 1024;

/** An error that carries an HTTP status and a stable machine-readable code. */
export class HttpError extends Error {
  constructor(status, code, message, options = {}) {
    super(message ?? code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.expose = options.expose ?? status < 500;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

export function mimeTypeFor(filePath) {
  return MIME_TYPES[path.extname(String(filePath)).toLowerCase()] ?? 'application/octet-stream';
}

export function isJsonContentType(header) {
  if (!header) return false;
  const value = String(header).toLowerCase();
  return value.includes('application/json') || value.includes('+json');
}

/**
 * Read the raw request body as a Buffer (multipart/octet-stream handlers use
 * this). Empty bodies become a zero-length Buffer.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<Buffer>}
 */
export async function readRawBody(req, maxBytes = MAX_JSON_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      // Drain the rest so the socket can be reused, then fail the request.
      req.resume();
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `请求体超过上限（${maxBytes} 字节）`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Read and parse a JSON request body.
 * Empty bodies become null. Non-object JSON values are returned as-is.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 */
export async function readJson(req, maxBytes = MAX_JSON_BYTES) {
  const buffer = await readRawBody(req, maxBytes);
  if (buffer.length === 0) return null;
  const text = buffer.toString('utf8');
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new HttpError(400, 'INVALID_JSON', '请求体不是合法的 JSON', { cause: error });
  }
}

/**
 * Write a JSON response. Returns false when the response was already finished.
 */
export function sendJson(res, status, body, headers = {}) {
  if (!res || res.writableEnded || res.destroyed) return false;
  let payload;
  try {
    payload = JSON.stringify(body ?? null);
  } catch (error) {
    payload = JSON.stringify({ ok: false, code: 'SERIALIZE_ERROR', message: String(error?.message ?? error) });
    status = 500;
  }
  const buffer = Buffer.from(payload, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buffer.length),
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(buffer);
  return true;
}

/** Write the contract error envelope `{ok:false, code, message}`. */
export function sendError(res, status, code, message, headers = {}) {
  return sendJson(res, status, { ok: false, code, message: message ?? code }, headers);
}

export function sendNoContent(res, status = 204, headers = {}) {
  if (!res || res.writableEnded || res.destroyed) return false;
  res.writeHead(status, { 'content-length': '0', ...headers });
  res.end();
  return true;
}

/**
 * Parse a Cookie request header into a plain object.
 * @param {string|undefined} cookieHeader
 */
export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of String(cookieHeader).split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value when it is not percent-encoded.
    }
    cookies[name] = value;
  }
  return cookies;
}

/**
 * Serialize a Set-Cookie value. Passing null/undefined deletes the cookie.
 * @param {string} name
 * @param {string|null|undefined} value
 * @param {{path?: string, maxAge?: number, expires?: Date|string|number, httpOnly?: boolean, secure?: boolean, sameSite?: 'Strict'|'Lax'|'None'|boolean, domain?: string, partitioned?: boolean}} [options]
 */
export function serializeCookie(name, value, options = {}) {
  const {
    path: cookiePath = '/',
    maxAge,
    expires,
    httpOnly = true,
    secure = false,
    sameSite = 'Lax',
    domain,
    partitioned = false,
  } = options;

  const deleting = value === null || value === undefined;
  const parts = [`${name}=${encodeURIComponent(deleting ? '' : value)}`];
  if (deleting) {
    parts.push('Max-Age=0');
  } else if (maxAge !== undefined && maxAge !== null) {
    parts.push(`Max-Age=${Math.trunc(maxAge)}`);
  }
  if (expires !== undefined && expires !== null) {
    const date = expires instanceof Date ? expires : new Date(expires);
    if (!Number.isNaN(date.getTime())) parts.push(`Expires=${date.toUTCString()}`);
  }
  if (cookiePath) parts.push(`Path=${cookiePath}`);
  if (domain) parts.push(`Domain=${domain}`);
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  if (sameSite) parts.push(`SameSite=${sameSite === true ? 'Strict' : sameSite}`);
  if (partitioned) parts.push('Partitioned');
  return parts.join('; ');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Proxy a JSON request with a timeout. Network failures/timeouts throw an
 * HttpError; non-2xx responses are returned so callers can map upstream codes.
 *
 * @param {string|URL} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown, timeoutMs?: number, retries?: number}} [options]
 * @returns {Promise<{status:number, ok:boolean, headers:Record<string,string|string[]>, json:any, text:string, latencyMs:number, url:string}>}
 */
export async function proxyJson(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 5000,
    retries = 0,
  } = options;

  const methodUpper = String(method).toUpperCase();
  const attempts = Math.max(0, Number(retries) || 0) + 1;
  const idempotent = methodUpper === 'GET' || methodUpper === 'HEAD' || methodUpper === 'OPTIONS';
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const startedAt = Date.now();
    try {
      const requestHeaders = { accept: 'application/json', ...headers };
      /** @type {RequestInit} */
      const init = {
        method: methodUpper,
        headers: requestHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (body !== undefined && body !== null) {
        if (typeof body === 'string' || body instanceof Uint8Array) {
          init.body = body;
        } else {
          init.body = JSON.stringify(body);
          const hasContentType = Object.keys(requestHeaders).some(
            (key) => key.toLowerCase() === 'content-type',
          );
          if (!hasContentType) requestHeaders['content-type'] = 'application/json';
        }
      }

      const response = await fetch(url, init);
      const text = await response.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }

      const responseHeaders = {};
      for (const [key, value] of response.headers) responseHeaders[key] = value;
      if (typeof response.headers.getSetCookie === 'function') {
        const cookies = response.headers.getSetCookie();
        if (cookies.length === 1) responseHeaders['set-cookie'] = cookies[0];
        else if (cookies.length > 1) responseHeaders['set-cookie'] = cookies;
      }

      const result = {
        status: response.status,
        ok: response.ok,
        headers: responseHeaders,
        json,
        text,
        latencyMs: Date.now() - startedAt,
        url: String(url),
      };

      // Only retry idempotent calls on server-side failures.
      if (idempotent && response.status >= 500 && attempt < attempts) {
        await sleep(150 * attempt);
        continue;
      }
      return result;
    } catch (error) {
      lastError = error;
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      if (attempt < attempts) {
        await sleep(150 * attempt);
        continue;
      }
      throw new HttpError(
        timedOut ? 504 : 502,
        timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
        timedOut
          ? `上游请求超时（${timeoutMs}ms）`
          : `上游不可达：${error?.message ?? error}`,
        { cause: error },
      );
    }
  }

  throw new HttpError(
    502,
    'UPSTREAM_UNREACHABLE',
    `上游不可达：${lastError?.message ?? lastError}`,
    { cause: lastError },
  );
}

/**
 * Serve a file with a MIME type. Returns false when the path is not a regular
 * file (the caller decides on an SPA fallback or 404).
 * @param {import('node:http').ServerResponse} res
 * @param {string} filePath
 * @param {{headers?: Record<string,string>, cacheControl?: string}} [options]
 */
export async function serveFile(res, filePath, options = {}) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  if (res.writableEnded || res.destroyed) return false;

  const { headers = {}, cacheControl = 'no-cache' } = options;
  res.writeHead(200, {
    'content-type': mimeTypeFor(filePath),
    'content-length': String(stat.size),
    'last-modified': stat.mtime.toUTCString(),
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    ...headers,
  });

  if (res.req?.method === 'HEAD') {
    res.end();
    return true;
  }

  await new Promise((resolve) => {
    const stream = createReadStream(filePath);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    stream.on('error', (error) => {
      if (!res.writableEnded) res.destroy(error);
      finish();
    });
    stream.on('end', finish);
    res.on('close', () => {
      stream.destroy();
      finish();
    });
    stream.pipe(res);
  });
  return true;
}
