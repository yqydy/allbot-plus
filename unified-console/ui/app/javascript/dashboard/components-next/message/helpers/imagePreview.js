// 消息图片预览的纯函数与预加载器：
// - 统一取图片地址（dataUrl 优先，兼容旧外链字段），不影响 uploadId/data URL；
// - 识别 Chromium 不能解码的 HEIC/HEIF（按 MIME、文件名/扩展名、data URL 判断）；
// - 图片预加载器统一不带 Referer，避免 KOOK 外链图床按 Referer 返回 403。
// 不依赖 Vue/DOM，可在 node:test 中直接 import。

const isPlainObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const imageSourceOf = attachment => {
  if (!isPlainObject(attachment)) return '';
  const candidates = [
    attachment.dataUrl,
    attachment.thumbUrl,
    attachment.fileUrl,
    attachment.externalUrl,
  ];
  const source = candidates.find(
    value => typeof value === 'string' && value.trim() !== ''
  );
  return source ? source.trim() : '';
};

const normalizeMime = value => {
  if (typeof value !== 'string') return '';
  return value.split(';')[0].trim().toLowerCase();
};

const mimeOf = attachment => {
  if (!isPlainObject(attachment)) return '';
  return normalizeMime(
    attachment.contentType ??
      attachment.content_type ??
      attachment.mime ??
      attachment.mimeType ??
      attachment.mime_type
  );
};

const HEIC_MIME_PATTERN = /^image\/(?:x-)?hei[cf](?:-sequence)?$/i;
const NEUTRAL_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/unknown',
]);

const hasHeicSuffix = value => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const bare = trimmed.replace(/^\./, '').toLowerCase();
  if (bare === 'heic' || bare === 'heif') return true;
  const path = trimmed.split(/[?#]/)[0];
  return /\.(?:heic|heif)$/i.test(path);
};

/**
 * 不支持的图片类型（当前仅 HEIC/HEIF）→ 'heic'；其它/可解码类型返回 null。
 * 明确的非 HEIC MIME 优先（不凭文件名猜测）；MIME 缺失或为 octet-stream 时
 * 才看文件名/扩展名/data URL 的 MIME/URL 路径。
 */
export const unsupportedImageKindOf = attachment => {
  if (!isPlainObject(attachment)) return null;
  const mime = mimeOf(attachment);
  if (mime && !NEUTRAL_MIMES.has(mime)) {
    return HEIC_MIME_PATTERN.test(mime) ? 'heic' : null;
  }

  const source = imageSourceOf(attachment);
  if (source) {
    const dataMime = /^data:([^;,]+)/i.exec(source)?.[1] ?? '';
    if (HEIC_MIME_PATTERN.test(normalizeMime(dataMime))) return 'heic';
  }

  const nameCandidates = [
    attachment.filename,
    attachment.fileName,
    attachment.name,
    attachment.extension,
  ];
  if (nameCandidates.some(hasHeicSuffix)) return 'heic';

  if (source && !/^data:/i.test(source) && hasHeicSuffix(source)) return 'heic';
  return null;
};

/** 给下载/打开入口一个尽量稳定的文件名（HEIC 缺文件名时给 image.heic）。 */
export const imageDownloadNameOf = attachment => {
  if (!isPlainObject(attachment)) return '';
  const explicit = ['filename', 'fileName', 'name']
    .map(key => attachment[key])
    .find(value => typeof value === 'string' && value.trim());
  if (explicit) return explicit.trim();

  const mime = mimeOf(attachment);
  if (HEIC_MIME_PATTERN.test(mime)) {
    return mime.includes('heif') ? 'image.heif' : 'image.heic';
  }
  const extension = String(attachment.extension ?? '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase();
  if (extension) return `image.${extension}`;

  const source = imageSourceOf(attachment);
  if (source && !/^data:/i.test(source)) {
    const clean = source.split(/[?#]/)[0];
    const base = clean.split('/').filter(Boolean).pop();
    if (base) {
      try {
        return decodeURIComponent(base);
      } catch {
        return base;
      }
    }
  }
  return '';
};

const defaultSleep = ms =>
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

/**
 * 加载一张图片（用于渲染前的预加载/重试）。必须不带 Referer：
 * KOOK 的 img.kookapp.cn 在有 Referer: http://127.0.0.1:<port>/ 时返回 403。
 */
export const loadImageOnce = (url, { ImageCtor } = {}) =>
  new Promise((resolve, reject) => {
    if (!url) {
      reject(new Error('IMAGE_URL_MISSING'));
      return;
    }
    const Ctor = ImageCtor ?? globalThis.Image;
    if (typeof Ctor !== 'function') {
      reject(new Error('IMAGE_LOADER_UNAVAILABLE'));
      return;
    }
    let image;
    try {
      image = new Ctor();
    } catch (error) {
      reject(error);
      return;
    }
    // 属性赋值会反射成 referrerpolicy="no-referrer"；必须在 src 之前设置。
    image.referrerPolicy = 'no-referrer';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('IMAGE_LOAD_FAILED'));
    image.src = url;
  });

export const loadImageWithRetry = async (
  url,
  { maxRetry = 3, retryDelayMs = 1000, sleep = defaultSleep, ImageCtor } = {}
) => {
  const attempts = Math.max(1, Math.trunc(Number(maxRetry)) || 1);
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await loadImageOnce(url, { ImageCtor });
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) {
        await sleep(retryDelayMs * (attempt + 1));
      }
    }
  }
  throw lastError ?? new Error('IMAGE_LOAD_FAILED');
};
