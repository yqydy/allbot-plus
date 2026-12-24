// 媒体代理的共享逻辑：参数校验、本机来源校验、上游错误归一化、流式转发。
//
// 事实源：markdown/unified-console-fidelity-message-matrix.md §2、design.md §5.2。
//
//   GET /api/console/media/upload/:uploadId      → AllBot GET /api/media/:uploadId
//   GET /api/console/media/message/:uuid/:index  → AllBot GET /api/messages/:uuid/media/:index
//
// 安全约束（拒绝变成开放代理）：
//   1. 只接受回环地址发起的请求（adapter 只绑 127.0.0.1，这里再兜一层）；
//   2. Origin 必须缺省、同源，或在白名单内；
//   3. uploadId / messageUuid / index 先本地校验，再交给 AllBot。

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** AllBot media store 的 uploadId 形如 `upl_<uuid>`。 */
export const UPLOAD_ID_PATTERN = /^upl_[0-9a-fA-F-]{36}$/;

/** AMS messageId 允许的字符集（避免路径注入；AllBot 的 id 是 `msg_<uuid>`）。 */
const MESSAGE_ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,200}$/;

/** 媒体索引上限：AMS 单条消息的段数远小于此值。 */
const MAX_MEDIA_INDEX = 9999;

const LOOPBACK_PATTERN = /^(?:::1|::ffff:(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})|127(?:\.\d{1,3}){3})$/i;

/** 代理错误：路由层直接映射为 `{ok:false,code,message}`。 */
export class MediaProxyError extends Error {
  constructor(status, code, message, options = {}) {
    super(message ?? code);
    this.name = 'MediaProxyError';
    this.status = status;
    this.code = code;
    if (options.upstreamCode !== undefined) this.upstreamCode = options.upstreamCode;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/** socket.remoteAddress 是否是本机回环地址。 */
export function isLoopbackAddress(address) {
  const value = String(address ?? '').trim();
  if (value === '') return false;
  return LOOPBACK_PATTERN.test(value);
}

/**
 * 请求是否属于「本机来源」：回环 socket + 同源/白名单 Origin。
 * 无 Origin 的请求（<img>、curl、测试）按同源处理。
 */
export function isLocalRequest(req, { allowedOrigins = [] } = {}) {
  const remote = req?.socket?.remoteAddress ?? req?.connection?.remoteAddress ?? req?.ip;
  if (!isLoopbackAddress(remote)) return false;

  const origin = req?.headers?.origin;
  if (!origin) return true;
  if (origin === 'null') return false;

  const host = req?.headers?.host;
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return true;

  const allowlist = new Set(Array.isArray(allowedOrigins) ? allowedOrigins : []);
  return allowlist.has(origin);
}

/** 由 adapter 配置推导允许的 Origin（UI dev server + adapter 自身）。 */
export function allowedOriginsOf(config = {}) {
  const origins = new Set();
  const uiUrl = config?.ui?.devUrl;
  if (typeof uiUrl === 'string' && uiUrl.trim() !== '') origins.add(uiUrl.trim().replace(/\/+$/, ''));
  const port = Number.isInteger(config?.port) ? config.port : 6180;
  origins.add(`http://127.0.0.1:${port}`);
  origins.add(`http://localhost:${port}`);
  return [...origins];
}

/** 校验并返回 uploadId；非法时抛 400。 */
export function validateUploadId(value) {
  const uploadId = typeof value === 'string' ? value.trim() : '';
  if (!UPLOAD_ID_PATTERN.test(uploadId)) {
    throw new MediaProxyError(400, 'INVALID_UPLOAD_ID', 'uploadId 不合法（应形如 upl_<uuid>）');
  }
  return uploadId;
}

/** 校验并返回 { messageUuid, index }；非法时抛 400。 */
export function validateMessageMediaRef(messageUuid, rawIndex) {
  const uuid = typeof messageUuid === 'string' ? messageUuid.trim() : '';
  if (!MESSAGE_ID_PATTERN.test(uuid)) {
    throw new MediaProxyError(400, 'INVALID_MESSAGE_ID', 'messageUuid 不合法');
  }
  const indexText = typeof rawIndex === 'string' ? rawIndex.trim() : String(rawIndex ?? '');
  if (!/^\d{1,4}$/.test(indexText)) {
    throw new MediaProxyError(400, 'INVALID_MEDIA_INDEX', '媒体索引必须是非负整数');
  }
  const index = Number(indexText);
  if (index > MAX_MEDIA_INDEX) {
    throw new MediaProxyError(400, 'INVALID_MEDIA_INDEX', '媒体索引超出范围');
  }
  return { messageUuid: uuid, index };
}

/** uploadId → AllBot 上游路径。 */
export function upstreamUploadPath(uploadId) {
  return `/api/media/${encodeURIComponent(uploadId)}`;
}

/** (messageUuid, index) → AllBot 上游路径。 */
export function upstreamMessageMediaPath(messageUuid, index) {
  return `/api/messages/${encodeURIComponent(messageUuid)}/media/${index}`;
}

/** 解析上游错误体（Buffer）里的 code/message；解析失败时退回状态码。 */
export function parseUpstreamError(status, body) {
  let payload = null;
  const text = Buffer.isBuffer(body) ? body.toString('utf8').slice(0, 2000) : '';
  if (text.trim() !== '') {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  const code = typeof payload?.code === 'string' && payload.code !== ''
    ? payload.code
    : `UPSTREAM_HTTP_${status}`;
  const message = typeof payload?.message === 'string' && payload.message !== ''
    ? payload.message
    : (text.trim() !== '' ? text.slice(0, 200) : `AllBot 返回 HTTP ${status}`);
  return { code, message };
}

/**
 * 上游状态 → 契约错误。
 * 404 统一为 MEDIA_NOT_FOUND（不暴露 AllBot 内部 code，但保留 upstreamCode 便于排查）。
 */
export function toMediaProxyError(status, body) {
  const parsed = parseUpstreamError(status, body);
  if (status === 404) {
    return new MediaProxyError(404, 'MEDIA_NOT_FOUND', '媒体不存在或已过期', {
      upstreamCode: parsed.code,
    });
  }
  if (status === 401 || status === 403) {
    return new MediaProxyError(401, 'MEDIA_UNAUTHORIZED', 'AllBot 会话无效，无法读取媒体', {
      upstreamCode: parsed.code,
    });
  }
  if (status === 413) {
    return new MediaProxyError(413, 'MEDIA_TOO_LARGE', parsed.message, { upstreamCode: parsed.code });
  }
  const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502;
  return new MediaProxyError(safeStatus, parsed.code, parsed.message, { upstreamCode: parsed.code });
}

/** AllBot 客户端异常 → 契约错误。 */
export function toMediaProxyErrorFromClient(error) {
  if (error instanceof MediaProxyError) return error;
  if (error?.transport || error?.code === 'ALLBOT_UNREACHABLE') {
    return new MediaProxyError(503, 'MEDIA_UPSTREAM_UNREACHABLE', 'AllBot 不可达，无法读取媒体', {
      upstreamCode: error?.code,
    });
  }
  if (error?.code === 'UPSTREAM_TIMEOUT') {
    return new MediaProxyError(504, 'MEDIA_UPSTREAM_TIMEOUT', 'AllBot 读取媒体超时', {
      upstreamCode: error?.code,
    });
  }
  if (error?.code === 'ALLBOT_AUTH_FAILED') {
    return new MediaProxyError(401, 'MEDIA_UNAUTHORIZED', 'AllBot 登录失败，无法读取媒体', {
      upstreamCode: error?.code,
    });
  }
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
    ? error.status
    : 502;
  return new MediaProxyError(status, error?.code || 'MEDIA_UPSTREAM_FAILED', error?.message || '读取媒体失败', {
    upstreamCode: error?.code,
  });
}

/** 允许在浏览器内联渲染的 MIME；其余一律强制下载（不允许本地 origin 执行脚本）。 */
const INLINE_MIME_PATTERN = /^(?:image\/|video\/|audio\/|application\/pdf$|text\/plain$|application\/octet-stream$)/i;

/**
 * 即使命中 image/* 也会被浏览器当文档执行脚本的类型（SVG 可带 <script>），
 * 以及与 HTML/XML 相关的类型：一律强制下载，不内联。
 */
const DOWNLOAD_ONLY_MIME = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
]);

/** 抽出 `type/subtype`（忽略 charset 等参数）；形状不合法时返回空串。 */
export function sanitizeMimeType(value) {
  const raw = String(value ?? '').split(';')[0].trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(raw)) return '';
  return raw;
}

function headerValue(upstreamHeaders, name) {
  if (typeof upstreamHeaders?.get === 'function') return upstreamHeaders.get(name);
  return upstreamHeaders?.[name];
}

/** Content-Disposition 里的文件名只保留 ASCII 安全字符，避免响应头注入。 */
function safeDownloadName(value, fallback) {
  const name = String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  return name || fallback;
}

/**
 * 只透出与媒体有关的响应头，避免把上游 cookie 等带到浏览器。
 *
 * 安全边界（P1-1 存储型 XSS）：上游 `content-type` 不可信——`media.kind='data'`、
 * 上传接口都能携带任意 MIME。只有白名单 MIME 原样内联；其余强制
 * `application/octet-stream` + `Content-Disposition: attachment`。所有响应统一加
 * nosniff / CSP sandbox / CORP same-origin，即使 MIME 判断被绕过也不会在本机 origin
 * 执行脚本。
 *
 * @param {any} upstreamHeaders 上游 Headers 对象或普通对象
 * @param {{filename?: string}} [options] 下载文件名提示（只用于 attachment 分支）
 */
export function mediaResponseHeaders(upstreamHeaders, options = {}) {
  const headers = {};
  const rawContentType = headerValue(upstreamHeaders, 'content-type');
  const contentLength = headerValue(upstreamHeaders, 'content-length');
  const mime = sanitizeMimeType(rawContentType);
  const inline = mime !== ''
    && INLINE_MIME_PATTERN.test(mime)
    && !DOWNLOAD_ONLY_MIME.has(mime);

  if (inline) {
    headers['content-type'] = typeof rawContentType === 'string' && rawContentType.trim() !== ''
      ? rawContentType.trim()
      : mime;
  } else {
    headers['content-type'] = 'application/octet-stream';
    const filename = safeDownloadName(options.filename, 'download.bin');
    headers['content-disposition'] = `attachment; filename="${filename}"`;
  }

  if (contentLength) headers['content-length'] = String(contentLength);
  headers['cache-control'] = 'private, max-age=300';
  headers['x-content-type-options'] = 'nosniff';
  headers['content-security-policy'] = 'sandbox';
  headers['cross-origin-resource-policy'] = 'same-origin';
  return headers;
}

/**
 * 把 AllBot 的媒体响应流式转发给浏览器。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{status:number, headers:any, body:any}} upstream
 * @param {{filename?: string}} [options]
 * @returns {Promise<void>}
 */
export async function pipeUpstreamMedia(req, res, upstream, options = {}) {
  res.writeHead(upstream.status, mediaResponseHeaders(upstream.headers, options));

  if (String(req.method ?? 'GET').toUpperCase() === 'HEAD') {
    await upstream.body?.cancel?.().catch(() => {});
    res.end();
    return;
  }
  if (!upstream.body) {
    res.end();
    return;
  }

  const source = typeof upstream.body.getReader === 'function'
    ? Readable.fromWeb(upstream.body)
    : Readable.from(upstream.body);

  const abort = () => {
    source.destroy();
    upstream.body?.cancel?.().catch(() => {});
  };
  res.once('close', abort);

  try {
    await pipeline(source, res);
  } finally {
    res.off('close', abort);
  }
}
