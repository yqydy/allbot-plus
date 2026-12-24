import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  cacheInboundUrl,
  ensureImageFilename,
  isPublicHttpUrl,
  saveInboundBase64,
  saveInboundBytes,
  sniffImageMime,
} from '../inbound-media.js';

test('sniffImageMime 按魔数识别图片，未知字节返回 null', () => {
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
  assert.equal(sniffImageMime(Buffer.from('GIF89a')), 'image/gif');
  assert.equal(sniffImageMime(Buffer.concat([
    Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'),
  ])), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('not-an-image')), null);
  // HEIC/AVIF 是 ISO-BMFF：ftyp 后跟品牌
  assert.equal(sniffImageMime(Buffer.from([
    0, 0, 0, 24, ...Buffer.from('ftyp'), ...Buffer.from('heic'),
  ])), 'image/heic');
  assert.equal(sniffImageMime(Buffer.from([
    0, 0, 0, 24, ...Buffer.from('ftyp'), ...Buffer.from('avif'),
  ])), 'image/avif');
});

test('ensureImageFilename 只给缺扩展名的文件补真实图片扩展名', () => {
  assert.equal(ensureImageFilename('photo', 'image/jpeg'), 'photo.jpg');
  assert.equal(ensureImageFilename('photo.png', 'image/jpeg'), 'photo.png');
  assert.equal(ensureImageFilename('bad/name', 'image/webp'), 'bad_name.webp');
  assert.equal(ensureImageFilename('', 'image/png', 'douyin-image'), 'douyin-image.png');
});

test('saveInboundBytes 落盘为 uploadId 并写出元数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-inbound-media-'));
  try {
    const media = saveInboundBytes({
      bytes: Buffer.from('hello'),
      mime: 'image/png',
      filename: 'a.png',
      width: 10,
      height: 20,
      dir,
    });
    assert.equal(media.kind, 'uploadId');
    assert.match(media.uploadId, /^upl_/);
    assert.equal(media.mime, 'image/png');
    assert.equal(media.size, 5);
    assert.equal(media.width, 10);
    assert.equal(media.height, 20);
    assert.equal(readFileSync(join(dir, `${media.uploadId}.bin`), 'utf8'), 'hello');
    const meta = JSON.parse(readFileSync(join(dir, `${media.uploadId}.json`), 'utf8'));
    assert.equal(meta.filename, 'a.png');
    assert.equal(meta.mime, 'image/png');
    assert.equal(meta.sha256.length, 64);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveInboundBytes 空字节或超过上限返回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-inbound-media-'));
  try {
    assert.equal(saveInboundBytes({ bytes: Buffer.alloc(0), mime: 'image/png', dir }), null);
    assert.equal(saveInboundBytes({
      bytes: Buffer.from('12345'), mime: 'image/png', dir, maxBytes: 4,
    }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isPublicHttpUrl 拒绝内网、file 与带凭据的地址', () => {
  assert.equal(isPublicHttpUrl('https://cdn.example/a.png'), true);
  assert.equal(isPublicHttpUrl('http://127.0.0.1/a.png'), false);
  assert.equal(isPublicHttpUrl('http://localhost/a.png'), false);
  assert.equal(isPublicHttpUrl('http://192.168.1.2/a.png'), false);
  assert.equal(isPublicHttpUrl('file:///etc/passwd'), false);
  assert.equal(isPublicHttpUrl('https://user:pass@cdn.example/a.png'), false);
});

test('cacheInboundUrl 下载公网媒体并落盘为 uploadId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-inbound-url-'));
  try {
    const media = await cacheInboundUrl({
      url: 'https://cdn.example/a.png',
      filename: 'a.png',
      dir,
      fetchImpl: async () => ({
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        async arrayBuffer() { return Uint8Array.from(Buffer.from('url-bytes')).buffer; },
      }),
    });
    assert.equal(media.kind, 'uploadId');
    assert.equal(media.mime, 'image/png');
    assert.equal(readFileSync(join(dir, `${media.uploadId}.bin`), 'utf8'), 'url-bytes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cacheInboundUrl 对内网、超限与失败响应返回 null', async () => {
  assert.equal(await cacheInboundUrl({ url: 'http://127.0.0.1/a.png', fetchImpl: async () => { throw new Error('should not fetch'); } }), null);
  const dir = mkdtempSync(join(tmpdir(), 'allbot-inbound-url-'));
  try {
    const media = await cacheInboundUrl({
      url: 'https://cdn.example/a.png',
      dir,
      maxBytes: 4,
      fetchImpl: async () => ({
        ok: true,
        headers: { get: () => 'image/png' },
        async arrayBuffer() { return Uint8Array.from(Buffer.from('12345')).buffer; },
      }),
    });
    assert.equal(media, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saveInboundBase64 解码后落盘，非法 base64 不抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-inbound-media-'));
  try {
    const media = saveInboundBase64({
      data: Buffer.from('abc').toString('base64'),
      mime: 'application/pdf',
      filename: 'a.pdf',
      dir,
    });
    assert.equal(media.kind, 'uploadId');
    assert.ok(existsSync(join(dir, `${media.uploadId}.bin`)));
    assert.equal(media.filename, 'a.pdf');
    assert.equal(saveInboundBase64({ data: '', dir }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
