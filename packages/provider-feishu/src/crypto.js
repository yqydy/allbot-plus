// 飞书回调加解密：key = sha256(encryptKey)，IV 取密文前 16 字节，AES-256-CBC。
import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';

export function signature(encryptKey, timestamp, nonce, body) {
  return createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${body}`)
    .digest('hex');
}

export function verifySignature(expected, actual) {
  const left = Buffer.from(String(expected ?? '').toLowerCase());
  const right = Buffer.from(String(actual ?? '').toLowerCase());
  return left.length === right.length && timingSafeEqual(left, right);
}

function removePadding(buffer, blockSize = 16) {
  if (buffer.length === 0) throw new Error('解密结果为空');
  const pad = buffer[buffer.length - 1];
  if (pad < 1 || pad > blockSize || pad > buffer.length) throw new Error('填充非法');
  for (let index = buffer.length - pad; index < buffer.length; index += 1) {
    if (buffer[index] !== pad) throw new Error('填充非法');
  }
  return buffer.subarray(0, buffer.length - pad);
}

export function decryptMessage({ encryptKey, encrypt }) {
  const key = createHash('sha256').update(encryptKey).digest();
  const data = Buffer.from(encrypt, 'base64');
  if (data.length <= 16) throw new Error('密文过短');

  const decipher = createDecipheriv('aes-256-cbc', key, data.subarray(0, 16));
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([
    decipher.update(data.subarray(16)),
    decipher.final(),
  ]);

  return JSON.parse(removePadding(decrypted, 16).toString('utf8'));
}
