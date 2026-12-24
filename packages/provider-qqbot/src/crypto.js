// QQ 官方机器人 Webhook 的 Ed25519 验签与回调地址验证。
// 算法来自官方文档：Secret 循环补齐到 32 字节作为 seed；签名原文是 timestamp + 原始 body。
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SEED_SIZE = 32;

function seedFromSecret(secret) {
  if (typeof secret !== 'string' || secret === '') {
    throw new Error('Webhook 验签需要 botSecret 或 appSecret');
  }
  const source = Buffer.from(secret, 'utf8');
  const seed = Buffer.alloc(SEED_SIZE);
  for (let index = 0; index < SEED_SIZE; index += 1) {
    seed[index] = source[index % source.length];
  }
  return seed;
}

function deriveEd25519Keys(secret) {
  const key = Buffer.concat([PKCS8_ED25519_PREFIX, seedFromSecret(secret)]);
  const privateKey = createPrivateKey({ key, format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

export function signPayload(secret, payload) {
  const { privateKey } = deriveEd25519Keys(secret);
  return sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('hex');
}

export function verifySignature(secret, timestamp, body, signatureHex) {
  if (typeof signatureHex !== 'string' || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  try {
    const signature = Buffer.from(signatureHex, 'hex');
    if (signature.length !== 64 || (signature[63] & 224) !== 0) return false;
    const { publicKey } = deriveEd25519Keys(secret);
    return verify(
      null,
      Buffer.from(`${timestamp}${body}`, 'utf8'),
      publicKey,
      signature,
    );
  } catch {
    return false;
  }
}

export function validationSignature(secret, eventTs, plainToken) {
  return signPayload(secret, `${eventTs}${plainToken}`);
}
