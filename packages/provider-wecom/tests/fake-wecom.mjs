// 假企业微信应用回调：复用 shared 的加密/签名，构造外层与内层 XML。
import { encryptMessage, signature } from '../../shared/wecom-crypto.js';

export { encryptMessage, signature };

export function buildOuterXml({ corpId, agentId = '1000002', encrypt }) {
  return [
    '<xml>',
    `<ToUserName><![CDATA[${corpId}]]></ToUserName>`,
    `<Encrypt><![CDATA[${encrypt}]]></Encrypt>`,
    `<AgentID>${agentId}</AgentID>`,
    '</xml>',
  ].join('');
}

export function buildInnerMessageXml({
  corpId,
  fromUser = 'user-1',
  content = '你好',
  msgType = 'text',
  msgId = 'm1',
  createTime = 1762900000,
  agentId = '1000002',
  extra = '',
} = {}) {
  const parts = [
    '<xml>',
    `<ToUserName><![CDATA[${corpId}]]></ToUserName>`,
    `<FromUserName><![CDATA[${fromUser}]]></FromUserName>`,
    `<CreateTime>${createTime}</CreateTime>`,
    `<MsgType><![CDATA[${msgType}]]></MsgType>`,
  ];

  if (msgType === 'text') parts.push(`<Content><![CDATA[${content}]]></Content>`);
  if (msgId) parts.push(`<MsgId>${msgId}</MsgId>`);
  parts.push(`<AgentID>${agentId}</AgentID>`);
  if (extra) parts.push(extra);
  parts.push('</xml>');
  return parts.join('');
}
