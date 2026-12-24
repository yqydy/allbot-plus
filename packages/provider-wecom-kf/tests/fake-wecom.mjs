// 假企业微信：独立实现一遍加解密与 XML 构造，用来验证 provider 的验签/解密。
import { createCipheriv, createHash, randomBytes } from 'node:crypto';

export function pad32(buffer) {
  const pad = 32 - (buffer.length % 32);
  return Buffer.concat([buffer, Buffer.alloc(pad, pad)]);
}

export function encryptMessage({ encodingAesKey, corpId, message }) {
  const key = Buffer.from(`${encodingAesKey}=`, 'base64');
  const iv = key.subarray(0, 16);
  const content = Buffer.from(message, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(content.length, 0);

  const plain = Buffer.concat([randomBytes(16), length, content, Buffer.from(corpId, 'utf8')]);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(pad32(plain)), cipher.final()]);
  return encrypted.toString('base64');
}

export function signature(token, timestamp, nonce, encrypt) {
  return createHash('sha1')
    .update([token, timestamp, nonce, encrypt].sort().join(''))
    .digest('hex');
}

export function buildOuterXml({ corpId, agentId = '1000002', encrypt }) {
  return [
    '<xml>',
    `<ToUserName><![CDATA[${corpId}]]></ToUserName>`,
    `<Encrypt><![CDATA[${encrypt}]]></Encrypt>`,
    `<AgentID><![CDATA[${agentId}]]></AgentID>`,
    '</xml>',
  ].join('');
}

export function buildInnerEventXml({ corpId, token, openKfId, event = 'kf_msg_or_event' }) {
  return [
    '<xml>',
    `<ToUserName><![CDATA[${corpId}]]></ToUserName>`,
    '<CreateTime>1762900000</CreateTime>',
    '<MsgType><![CDATA[event]]></MsgType>',
    `<Event><![CDATA[${event}]]></Event>`,
    `<Token><![CDATA[${token}]]></Token>`,
    `<OpenKfId><![CDATA[${openKfId}]]></OpenKfId>`,
    '</xml>',
  ].join('');
}
