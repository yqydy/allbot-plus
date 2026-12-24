// 出站媒体解析：把 AMS MediaRef 变成 URL、平台 native id 或字节。
// 只做通用解析；具体上传端点由各 provider 负责。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const UPLOAD_ID = /^upl_[0-9a-f-]{36}$/;

const MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/heic': '.heic',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
};

/** MIME → 常用扩展名（含点）；未知返回空串，由调用方决定兜底。 */
export function extensionForMime(mime) {
  const normalized = String(mime ?? '').split(';')[0].trim().toLowerCase();
  return MIME_EXTENSIONS[normalized] ?? '';
}

/** 只读取 upload 元数据（不读大文件字节），用于恢复原始文件名/MIME。 */
export function readUploadMeta(uploadId, { dir = defaultMediaDir() } = {}) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId)) return null;
  try {
    const meta = JSON.parse(readFileSync(resolve(dir, `${uploadId}.json`), 'utf8'));
    return meta && typeof meta === 'object' ? meta : null;
  } catch {
    return null;
  }
}

export function defaultMediaDir() {
  return process.env.ALLBOT_MEDIA_DIR ?? resolve(process.cwd(), 'allbot.media');
}

export function uploadPath(uploadId, { dir = defaultMediaDir() } = {}) {
  if (typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId)) return null;
  return resolve(dir, `${uploadId}.bin`);
}

export function readUpload(uploadId, { dir = defaultMediaDir() } = {}) {
  const path = uploadPath(uploadId, { dir });
  if (!path) return null;
  try {
    const meta = JSON.parse(readFileSync(resolve(dir, `${uploadId}.json`), 'utf8'));
    const bytes = readFileSync(path);
    return { meta, bytes, path };
  } catch {
    return null;
  }
}

export function mediaUrl(media) {
  return media?.kind === 'url' ? media.url : null;
}

export function mediaMime(media, fallback = 'application/octet-stream') {
  return media?.mime ?? fallback;
}

export function mediaFilename(media, fallback = 'file') {
  return media?.filename ?? fallback;
}

export async function mediaBytes(media, { fetchImpl = globalThis.fetch, signal } = {}) {
  if (!media || typeof media !== 'object') {
    return { ok: false, error: '缺少媒体引用', retryable: false, code: 'MEDIA_UNRESOLVED' };
  }
  if (media.kind === 'data') {
    try {
      return {
        ok: true,
        bytes: Buffer.from(String(media.data), 'base64'),
        mime: mediaMime(media),
        filename: media.filename,
      };
    } catch {
      return { ok: false, error: 'base64 媒体解码失败', retryable: false, code: 'MEDIA_UNRESOLVED' };
    }
  }
  if (media.kind === 'url') {
    try {
      const response = await fetchImpl(media.url, { signal });
      if (!response.ok) {
        return {
          ok: false,
          error: `下载媒体失败：HTTP ${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
          code: 'MEDIA_UNRESOLVED',
        };
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers?.get?.('content-type')?.split(';')[0] ?? mediaMime(media);
      return { ok: true, bytes: buffer, mime: contentType, filename: media.filename };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
    }
  }
  if (media.kind === 'uploadId') {
    const found = readUpload(media.uploadId);
    if (!found) {
      return { ok: false, error: '上传文件不存在或已清理', retryable: false, code: 'MEDIA_UNRESOLVED' };
    }
    return {
      ok: true,
      bytes: found.bytes,
      mime: found.meta.mime ?? mediaMime(media),
      filename: found.meta.filename ?? media.filename,
      path: found.path,
    };
  }
  if (media.kind === 'native') {
    return {
      ok: false,
      error: 'native 媒体不能直接上传；请使用 url 或重新上传',
      retryable: false,
      code: 'MEDIA_UNRESOLVED',
    };
  }
  return { ok: false, error: '未知媒体类型', retryable: false, code: 'MEDIA_UNRESOLVED' };
}
