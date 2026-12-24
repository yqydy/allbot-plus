import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toDraft } from '../src/inbound-mapper.js';

const JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

function frameWithImage(extra) {
  return {
    msg_id: 'img-1',
    new_msg_id: 2,
    msg_type: 3,
    from_user_name: { str: '123@chatroom' },
    to_user_name: { str: 'wxid_self' },
    content: { str: 'wxid_a:\n' },
    create_time: 1763600000,
    ...extra,
  };
}

for (const [label, extra] of [
  ['img_buf.buffer', { img_buf: { buffer: JPEG_BASE64 } }],
  ['imgBuf.buffer', { imgBuf: { buffer: JPEG_BASE64 } }],
  ['img_buf string', { img_buf: JPEG_BASE64 }],
]) {
  test(`wechat_ipad：图片帧兼容 ${label}`, () => {
    const mediaDir = mkdtempSync(join(tmpdir(), 'ipad-media-'));
    try {
      const draft = toDraft(frameWithImage(extra), { selfWxid: 'wxid_self', mediaDir });
      assert.equal(draft.segments[0].type, 'image');
      assert.equal(draft.segments[0].media.kind, 'uploadId');
    } finally {
      rmSync(mediaDir, { recursive: true, force: true });
    }
  });
}
