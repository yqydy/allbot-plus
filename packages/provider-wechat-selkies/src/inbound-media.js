// 入站图片落盘：写成 <uploadId>.bin + <uploadId>.json（与 server/src/media.js 同格式），
// 消息段只引用 uploadId，避免把大段 base64 写进 SQLite。
// UI 模式没有媒体字节，字节来自微信客户端在渲染图片气泡时生成的 ImageTemp 解密副本。
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { defaultMediaDir } from '../../shared/outbound-media.js';

const MAX_BYTES = 8 * 1024 * 1024;

function detectMime(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  // 微信 ImageTemp 常是 wxgf（HEVC）容器，浏览器不能直接显示；调用方先转成 PNG。
  return null;
}

export function isDisplayableImage(bytes) {
  return Boolean(bytes && bytes.length > 0 && detectMime(bytes) !== null);
}

function safeName(value) {
  const name = String(value ?? 'image').replace(/[\\/\u0000-\u001f]/g, '_').trim();
  return (name || 'image').slice(0, 120);
}

export function isImageText(text) {
  return /^(?:\[图片\]|图片)$/u.test(String(text ?? '').trim());
}

export function saveInboundImage({
  bytes,
  messageId = '',
  mediaDir = defaultMediaDir(),
  maxBytes = MAX_BYTES,
} = {}) {
  try {
    if (!bytes || bytes.length === 0 || bytes.length > maxBytes) return null;
    const mime = detectMime(bytes);
    if (mime === null) return null;
    const ext = mime === 'image/jpeg' ? 'jpg' : (mime.split('/')[1] ?? 'bin');
    const uploadId = `upl_${randomUUID()}`;
    const filename = safeName(
      `wechat-${String(messageId).replace(/[^0-9a-zA-Z_-]/g, '_').slice(0, 40)}.${ext}`,
    );

    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(join(mediaDir, `${uploadId}.bin`), bytes);
    writeFileSync(join(mediaDir, `${uploadId}.json`), JSON.stringify({
      uploadId,
      filename,
      mime,
      size: bytes.length,
      createdAt: new Date().toISOString(),
    }));

    return { kind: 'uploadId', uploadId, mime, size: bytes.length, filename };
  } catch {
    return null;
  }
}
