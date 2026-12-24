import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isDisplayableImage, saveInboundImage } from '../src/inbound-media.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
// 微信 ImageTemp 的 wxgf（HEVC）容器头；浏览器不能直接显示，必须先用 ffmpeg 转码。
const WXGF = Buffer.from('7778676613000205000500000000', 'hex');

test('isDisplayableImage：只认浏览器可直接显示的图片格式', () => {
  assert.equal(isDisplayableImage(PNG), true);
  assert.equal(isDisplayableImage(JPEG), true);
  assert.equal(isDisplayableImage(WXGF), false);
  assert.equal(isDisplayableImage(Buffer.alloc(0)), false);
  assert.equal(isDisplayableImage(null), false);
});

test('saveInboundImage：wxgf 不落盘，PNG 写成 uploadId 元数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-inbound-media-'));
  try {
    assert.equal(saveInboundImage({ bytes: WXGF, mediaDir: dir }), null);

    const media = saveInboundImage({ bytes: PNG, mediaDir: dir, messageId: 'm1' });
    assert.ok(media);
    assert.equal(media.kind, 'uploadId');
    assert.equal(media.mime, 'image/png');
    const meta = JSON.parse(readFileSync(join(dir, `${media.uploadId}.json`), 'utf8'));
    assert.equal(meta.mime, 'image/png');
    assert.deepEqual(readFileSync(join(dir, `${media.uploadId}.bin`)), PNG);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
