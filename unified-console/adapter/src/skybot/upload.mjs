// Upload helpers for the SkyBot proxy: accept JSON `{fileName, base64}` (the
// documented UI path) or a raw multipart request, and normalise both to bytes
// that we re-post to the kit as multipart form-data.
//
// Node 24 built-ins only (global FormData/Blob, Buffer).

import { HttpError, readRawBody } from '../http.mjs';

/** Hard limit the kernel enforces on document/plugin uploads. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Slack for multipart headers/boundaries on top of the file limit. */
const MULTIPART_OVERHEAD = 1024 * 1024;
const DEFAULT_FILE_NAME = 'upload.bin';

function humanMb(bytes) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10}MB`;
}

/**
 * Decode a base64 (or `data:` URL) payload.
 * @param {string} input
 * @param {{fileName?: string, maxBytes?: number, mimeType?: string}} [options]
 */
export function decodeBase64File(input, options = {}) {
  const { maxBytes = MAX_UPLOAD_BYTES } = options;
  let fileName = options.fileName || DEFAULT_FILE_NAME;
  let mimeType = options.mimeType ?? null;

  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, 'INVALID_BASE64', 'base64 内容为空');
  }

  let value = input.trim();
  const dataUrl = /^data:([^;,]*)((?:;[^,]*)*),/i.exec(value);
  if (dataUrl) {
    if (dataUrl[1]) mimeType = mimeType ?? dataUrl[1];
    if (!/;base64/i.test(dataUrl[2] ?? '')) {
      throw new HttpError(400, 'INVALID_BASE64', 'data URL 不是 base64 编码');
    }
    value = value.slice(dataUrl[0].length);
  }

  const normalized = value.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new HttpError(400, 'INVALID_BASE64', 'base64 内容不合法');
  }

  // Reject obviously oversized payloads before allocating the buffer:
  // base64 expands 3 bytes into 4 characters.
  if (Math.floor((normalized.length * 3) / 4) > maxBytes + 2) {
    throw new HttpError(
      413,
      'PAYLOAD_TOO_LARGE',
      `文件超过上限（${humanMb(maxBytes)}），请改用 multipart 上传或压缩后重试`,
    );
  }

  const bytes = Buffer.from(normalized, 'base64');
  if (bytes.length === 0) {
    throw new HttpError(400, 'INVALID_BASE64', 'base64 解码后为空');
  }
  if (bytes.length > maxBytes) {
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `文件超过上限（${humanMb(maxBytes)}）`);
  }
  return { fileName, mimeType, bytes };
}

function parseHeaders(text) {
  const headers = {};
  for (const line of String(text).split('\r\n')) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return headers;
}

function decodeDispositionValue(raw) {
  const value = String(raw ?? '').trim();
  // RFC 5987: filename*=UTF-8''%E4%B8%AD.txt
  const extended = /^[^']*'[^']*'(.*)$/.exec(value);
  if (extended) {
    try {
      return decodeURIComponent(extended[1]);
    } catch {
      return extended[1];
    }
  }
  return value;
}

/**
 * Minimal multipart/form-data parser: splits on the boundary, keeps part
 * headers and the raw bytes. Good enough for browser uploads from the console.
 * @param {Buffer} buffer
 * @param {string} contentType
 * @returns {{name: string|null, filename: string|null, contentType: string, headers: Record<string,string>, data: Buffer}[]}
 */
export function parseMultipart(buffer, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType ?? ''));
  if (!boundaryMatch) {
    throw new HttpError(400, 'INVALID_UPLOAD', 'multipart 请求缺少 boundary');
  }
  const boundary = Buffer.from(`--${(boundaryMatch[1] ?? boundaryMatch[2]).trim()}`, 'utf8');
  const parts = [];
  let cursor = buffer.indexOf(boundary);

  while (cursor !== -1) {
    let start = cursor + boundary.length;
    // Closing delimiter: "--<boundary>--".
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break;
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;

    const headerEnd = buffer.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;

    const headers = parseHeaders(buffer.slice(start, headerEnd).toString('utf8'));
    const dataStart = headerEnd + 4;
    const next = buffer.indexOf(boundary, dataStart);
    if (next === -1) break;

    let dataEnd = next;
    if (buffer[dataEnd - 2] === 0x0d && buffer[dataEnd - 1] === 0x0a) dataEnd -= 2;

    const disposition = headers['content-disposition'] ?? '';
    const nameMatch = /;\s*name="([^"]*)"/i.exec(disposition);
    const filenameMatch = /;\s*filename\*?=(?:"([^"]*)"|([^;]+))/i.exec(disposition);
    const rawFilename = filenameMatch ? (filenameMatch[1] ?? filenameMatch[2]) : null;

    parts.push({
      name: nameMatch ? nameMatch[1] : null,
      filename: rawFilename === null ? null : decodeDispositionValue(rawFilename),
      contentType: headers['content-type'] ?? 'application/octet-stream',
      headers,
      data: buffer.subarray(dataStart, dataEnd),
    });

    cursor = next;
  }

  return parts;
}

/**
 * Pick the uploaded file part. Both `file` (what the kit sends) and `files`
 * (a common browser name) are accepted, falling back to the first part that
 * carries a filename.
 */
export function pickUploadPart(parts) {
  const files = (parts ?? []).filter((part) => part.filename && part.filename.length > 0);
  return files.find((part) => part.name === 'file')
    ?? files.find((part) => part.name === 'files')
    ?? files[0]
    ?? null;
}

/** Plain (non-file) multipart fields as UTF-8 strings. */
export function partsToFields(parts) {
  const fields = {};
  for (const part of parts ?? []) {
    if (part.filename) continue;
    if (!part.name) continue;
    fields[part.name] = part.data.toString('utf8');
  }
  return fields;
}

/**
 * Normalise one upload request into `{fileName, mimeType, bytes, fields}`.
 *
 * Sources, in order:
 * 1. JSON body parsed by the router: `{fileName, base64}` or `{file_id}`;
 * 2. `multipart/form-data`: the request stream is still unread (router leaves
 *    non-JSON bodies alone), so parse it here;
 * 3. raw `application/octet-stream` with `x-file-name`.
 *
 * @returns {Promise<{fileName?: string, mimeType?: string, bytes?: Buffer, fields?: object, existingFileId?: string}|null>}
 */
export async function readUpload(req, options = {}) {
  const { maxBytes = MAX_UPLOAD_BYTES } = options;
  const body = req?.body;

  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
    const existingFileId = body.file_id ?? body.fileId;
    if (typeof existingFileId === 'string' && existingFileId) {
      return { existingFileId, fields: body };
    }
    const base64 = body.base64 ?? body.contentBase64 ?? body.data;
    if (typeof base64 === 'string' && base64) {
      const decoded = decodeBase64File(base64, {
        fileName: body.fileName ?? body.filename ?? body.name,
        mimeType: body.mimeType ?? body.contentType,
        maxBytes,
      });
      return { ...decoded, fields: body };
    }
    return null;
  }

  const contentType = String(req?.headers?.['content-type'] ?? '');
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const raw = await readRawBody(req, maxBytes + MULTIPART_OVERHEAD);
    const parts = parseMultipart(raw, contentType);
    const file = pickUploadPart(parts);
    if (!file) {
      throw new HttpError(400, 'INVALID_UPLOAD', 'multipart 请求中没有文件字段（file 或 files）');
    }
    if (file.data.length > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `文件超过上限（${humanMb(maxBytes)}）`);
    }
    return {
      fileName: file.filename || DEFAULT_FILE_NAME,
      mimeType: file.contentType,
      bytes: file.data,
      fields: partsToFields(parts),
    };
  }

  if (contentType.toLowerCase().startsWith('application/octet-stream')) {
    const raw = await readRawBody(req, maxBytes);
    if (raw.length === 0) return null;
    return {
      fileName: typeof req.headers['x-file-name'] === 'string'
        ? decodeURIComponent(req.headers['x-file-name'])
        : DEFAULT_FILE_NAME,
      mimeType: 'application/octet-stream',
      bytes: raw,
      fields: {},
    };
  }

  return null;
}

/** Build the multipart body the kit expects (`file` field, like kit kb.py). */
export function toFormData(bytes, fileName, mimeType, extraFields = {}) {
  const formData = new FormData();
  const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
  formData.append('file', blob, fileName || DEFAULT_FILE_NAME);
  for (const [key, value] of Object.entries(extraFields ?? {})) {
    if (value === undefined || value === null) continue;
    formData.append(key, String(value));
  }
  return formData;
}

/** `true` for the usual ways a client says "yes" in a query/body field. */
export function isTruthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  return false;
}

/** RFC 6266-ish filename for a Blob download/upload label. */
export function safeFileName(value, fallback = DEFAULT_FILE_NAME) {
  const name = typeof value === 'string' ? value.trim().replace(/[\\/]+/g, '_') : '';
  return name || fallback;
}