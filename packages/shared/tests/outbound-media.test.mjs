// 出站媒体：uploadId 读取、路径校验与非法 id。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extensionForMime, mediaBytes, readUpload, readUploadMeta, uploadPath } from '../outbound-media.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function withMediaDir() {
  const dir = mkdtempSync(join(ROOT, 'temp', 'media-shared-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  return {
    dir,
    cleanup() {
      if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
      else process.env.ALLBOT_MEDIA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('uploadId：读取落盘媒体与元数据', async () => {
  const ctx = withMediaDir();
  try {
    const uploadId = 'upl_11111111-1111-1111-1111-111111111111';
    writeFileSync(join(ctx.dir, `${uploadId}.bin`), Buffer.from('hello'));
    writeFileSync(join(ctx.dir, `${uploadId}.json`), JSON.stringify({
      uploadId,
      filename: 'hello.txt',
      mime: 'text/plain',
      size: 5,
    }));

    const found = readUpload(uploadId);
    assert.equal(found.bytes.toString(), 'hello');
    assert.equal(found.meta.filename, 'hello.txt');

    const resolved = await mediaBytes({ kind: 'uploadId', uploadId });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.bytes.toString(), 'hello');
    assert.equal(resolved.mime, 'text/plain');
    assert.equal(resolved.filename, 'hello.txt');
    assert.equal(readUploadMeta(uploadId).mime, 'text/plain');
    assert.equal(readUploadMeta('upl_not-a-uuid'), null);
    assert.equal(extensionForMime('image/jpeg'), '.jpg');
    assert.equal(extensionForMime('application/octet-stream'), '');
  } finally {
    ctx.cleanup();
  }
});

test('uploadId：非法 id 不解析路径', () => {
  assert.equal(uploadPath('../etc/passwd'), null);
  assert.equal(uploadPath('upl_not-a-uuid'), null);
  assert.equal(readUpload('../../secret'), null);
});

test('uploadId：文件不存在时返回 MEDIA_UNRESOLVED', async () => {
  const ctx = withMediaDir();
  try {
    const resolved = await mediaBytes({
      kind: 'uploadId',
      uploadId: 'upl_22222222-2222-2222-2222-222222222222',
    });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.code, 'MEDIA_UNRESOLVED');
  } finally {
    ctx.cleanup();
  }
});
