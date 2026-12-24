// 假飞书：独立实现一遍加密与签名，用来验证 provider 的验签/解密。
import { createCipheriv, createHash, randomBytes } from 'node:crypto';

export function encryptMessage({ encryptKey, payload }) {
  const key = createHash('sha256').update(encryptKey).digest();
  const iv = randomBytes(16);
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const pad = 16 - (plain.length % 16);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);

  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([iv, cipher.update(padded), cipher.final()]);
  return encrypted.toString('base64');
}

export function signature(encryptKey, timestamp, nonce, body) {
  return createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${body}`)
    .digest('hex');
}
