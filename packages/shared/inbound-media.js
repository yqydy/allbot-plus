// 入站媒体落盘：把平台给的字节保存为 AllBot uploadId，页面即可稳定预览，
// 不再依赖会过期的临时 URL 或 256 KiB 内联上限。
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { defaultMediaDir } from './outbound-media.js';

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

function safeName(value, fallback = 'file') {
  const name = String(value ?? fallback).replace(/[\\/\u0000-\u001f]/g, '_').trim();
  return (name || fallback).slice(0, 120);
}

const IMAGE_MIME_BY_EXTENSION = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.avif': 'image/avif',
};

/**
 * 只按文件头嗅探常见图片格式。平台返回的 content-type 常被写成
 * application/octet-stream（或与字节不一致），落盘前必须用实际字节纠正。
 * 返回 MIME 或 null；不认识的格式不猜测。
 */
export function sniffImageMime(bytes) {
  if (!Buffer.isBuffer(bytes)) {
    if (bytes instanceof Uint8Array) bytes = Buffer.from(bytes);
    else return null;
  }
  if (bytes.length < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50
    && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 6) {
    const head = bytes.toString('ascii', 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp') {
    const brands = new Set();
    for (let offset = 8; offset + 4 <= Math.min(bytes.length, 32); offset += 4) {
      brands.add(bytes.toString('ascii', offset, offset + 4));
    }
    if (brands.has('avif') || brands.has('avis')) return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].some((brand) => brands.has(brand))) {
      return 'image/heic';
    }
  }
  return null;
}

/** 按 MIME 返回图片扩展名（含点），未知返回空串。 */
export function imageExtensionForMime(mime) {
  const normalized = String(mime ?? '').split(';')[0].trim().toLowerCase();
  if (normalized === 'image/jpeg') return '.jpg';
  for (const [extension, value] of Object.entries(IMAGE_MIME_BY_EXTENSION)) {
    if (value === normalized) return extension;
  }
  return '';
}

/** 给缺少扩展名的文件名补上图片扩展名；已有任意扩展名时保持原样。 */
export function ensureImageFilename(filename, mime, fallback = 'image') {
  const name = safeName(filename, fallback);
  if (/\.[A-Za-z0-9]{2,5}$/.test(name)) return name;
  return `${name}${imageExtensionForMime(mime) || '.bin'}`;
}

export function saveInboundBytes({
  bytes,
  mime,
  filename,
  width,
  height,
  dir = defaultMediaDir(),
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) return null;
  if (bytes.length > maxBytes) return null;

  const mediaMime = String(mime || 'application/octet-stream').split(';')[0].trim()
    || 'application/octet-stream';
  const name = safeName(filename);
  const uploadId = `upl_${randomUUID()}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `${uploadId}.bin`), bytes);
    writeFileSync(resolve(dir, `${uploadId}.json`), JSON.stringify({
      uploadId,
      filename: name,
      mime: mediaMime,
      size: bytes.length,
      ...(Number.isInteger(width) && width > 0 ? { width } : {}),
      ...(Number.isInteger(height) && height > 0 ? { height } : {}),
      sha256,
      createdAt: new Date().toISOString(),
    }));
  } catch {
    return null;
  }

  return {
    kind: 'uploadId',
    uploadId,
    mime: mediaMime,
    size: bytes.length,
    filename: name,
    sha256,
    ...(Number.isInteger(width) && width > 0 ? { width } : {}),
    ...(Number.isInteger(height) && height > 0 ? { height } : {}),
  };
}

const PRIVATE_HOST = /^(localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;

export function isPublicHttpUrl(value) {
  if (typeof value !== 'string' || value === '') return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return !PRIVATE_HOST.test(parsed.hostname);
}

export async function cacheInboundUrl({
  url,
  mime,
  filename,
  width,
  height,
  fetchImpl = globalThis.fetch,
  dir,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = 8000,
} = {}) {
  if (!isPublicHttpUrl(url) || typeof fetchImpl !== 'function') return null;
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  try {
    const response = await fetchImpl(url, { ...(signal ? { signal } : {}) });
    if (!response?.ok) return null;
    const length = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(length) && length > maxBytes) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers?.get?.('content-type');
    return saveInboundBytes({
      bytes,
      mime: contentType || mime,
      filename,
      width,
      height,
      dir,
      maxBytes,
    });
  } catch {
    return null;
  }
}

export function saveInboundBase64({ data, mime, filename, width, height, dir, maxBytes } = {}) {
  if (typeof data !== 'string' || data.trim() === '') return null;
  let bytes;
  try {
    bytes = Buffer.from(data.trim(), 'base64');
  } catch {
    return null;
  }
  return saveInboundBytes({ bytes, mime, filename, width, height, dir, maxBytes });
}
