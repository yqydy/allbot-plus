// 本机媒体存储：页面附件落盘为 <uploadId>.bin + <uploadId>.json，供出站 provider 读取。
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import { defaultMediaDir } from '../../shared/outbound-media.js';

const UPLOAD_ID = /^upl_[0-9a-f-]{36}$/;
const MIME = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$^_.+-]*$/;

function safeFilename(value) {
  const name = String(value ?? 'file').replace(/[\\/\u0000-\u001f]/g, '_').trim();
  return (name || 'file').slice(0, 120);
}

export function createMediaStore({ dir = defaultMediaDir(), maxBytes = 8 * 1024 * 1024 } = {}) {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });

  function save({ filename, mime, data, width, height } = {}) {
    if (typeof data !== 'string' || data === '') return { ok: false, code: 'INVALID_DATA' };
    if (typeof mime !== 'string' || !MIME.test(mime)) return { ok: false, code: 'INVALID_MIME' };

    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0) return { ok: false, code: 'INVALID_DATA' };
    if (bytes.length > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE' };

    const uploadId = `upl_${randomUUID()}`;
    const meta = {
      uploadId,
      filename: safeFilename(filename),
      mime,
      size: bytes.length,
      ...(Number.isInteger(width) && width > 0 ? { width } : {}),
      ...(Number.isInteger(height) && height > 0 ? { height } : {}),
      createdAt: new Date().toISOString(),
    };

    writeFileSync(join(root, `${uploadId}.bin`), bytes);
    writeFileSync(join(root, `${uploadId}.json`), JSON.stringify(meta));
    return { ok: true, upload: meta };
  }

  function get(uploadId) {
    if (typeof uploadId !== 'string' || !UPLOAD_ID.test(uploadId)) return null;
    try {
      const meta = JSON.parse(readFileSync(join(root, `${uploadId}.json`), 'utf8'));
      const path = join(root, `${uploadId}.bin`);
      const stat = statSync(path);
      return { meta, path, size: stat.size };
    } catch {
      return null;
    }
  }

  function read(uploadId) {
    const found = get(uploadId);
    if (!found) return null;
    return { ...found, bytes: readFileSync(found.path) };
  }

  return { save, get, read, root, maxBytes };
}
