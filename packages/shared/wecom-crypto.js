// 企业微信加解密（客服 / 自建应用 / 公众号共用同一套 AES 方案）。
// key = Base64(EncodingAESKey + '=')，IV = key[:16]，PKCS7 块长 32，
// 明文 = random16 + msg_len(4) + msg + receiveid，签名 = sha1(sort(token,timestamp,nonce,encrypt))。
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export function signature(token, timestamp, nonce, encrypt) {
  return createHash('sha1')
    .update([token, timestamp, nonce, encrypt].sort().join(''))
    .digest('hex');
}

export function verifySignature(expected, actual) {
  const left = Buffer.from(String(expected ?? '').toLowerCase());
  const right = Buffer.from(String(actual ?? '').toLowerCase());
  return left.length === right.length && timingSafeEqual(left, right);
}

function addPadding(buffer, blockSize) {
  const pad = blockSize - (buffer.length % blockSize);
  return Buffer.concat([buffer, Buffer.alloc(pad, pad)]);
}

function removePadding(buffer, blockSize) {
  if (buffer.length === 0) throw new Error('解密结果为空');
  const pad = buffer[buffer.length - 1];
  if (pad < 1 || pad > blockSize || pad > buffer.length) throw new Error('填充非法');
  for (let index = buffer.length - pad; index < buffer.length; index += 1) {
    if (buffer[index] !== pad) throw new Error('填充非法');
  }
  return buffer.subarray(0, buffer.length - pad);
}

function resolveKey(encodingAesKey) {
  const key = Buffer.from(`${encodingAesKey}=`, 'base64');
  if (key.length !== 32) throw new Error('encodingAesKey 非法');
  return key;
}

export function decryptMessage({ encodingAesKey, corpId, receiveId, encrypt }) {
  const expectedReceiveId = receiveId ?? corpId;
  const key = resolveKey(encodingAesKey);
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(encrypt, 'base64')),
    decipher.final(),
  ]);
  const plain = removePadding(decrypted, 32);

  if (plain.length < 20) throw new Error('解密结果过短');
  const messageLength = plain.readUInt32BE(16);
  const messageEnd = 20 + messageLength;
  if (messageEnd > plain.length) throw new Error('消息长度非法');

  const message = plain.subarray(20, messageEnd).toString('utf8');
  const actualReceiveId = plain.subarray(messageEnd).toString('utf8');
  if (actualReceiveId !== expectedReceiveId) throw new Error('receiveId 不匹配');

  return message;
}

// 供测试回环和未来被动回复加密使用。
export function encryptMessage({ encodingAesKey, corpId, receiveId, message }) {
  const targetReceiveId = receiveId ?? corpId;
  const key = resolveKey(encodingAesKey);
  const content = Buffer.from(message, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(content.length, 0);

  const plain = Buffer.concat([randomBytes(16), length, content, Buffer.from(targetReceiveId, 'utf8')]);
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(addPadding(plain, 32)), cipher.final()]).toString('base64');
}
