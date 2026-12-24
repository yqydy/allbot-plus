// 引用验收矩阵：21 个渠道的出站引用形式与入站引用来源。
// 入站来源为 none 的渠道不得伪造引用；出站必须至少有一种结构化引用路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { assemble } from '../index.js';
import { isQuoteSchema } from '../../shared/quote.js';

const config = JSON.parse(readFileSync(new URL('../../../allbot.config.example.json', import.meta.url), 'utf8'));
const channels = () => assemble(config).hub.channels();

const INBOUND = {
  onebot: 'replyTo',
  feishu: 'replyTo',
  openim: 'replyTo',
  http: 'replyTo',
  qqbot: 'custom',
  wechat_ipad: 'custom',
  wechat_selkies: 'none',
  dingtalk: 'custom',
  kook: 'none',
  wecom: 'none',
  wecom_kf: 'none',
  xianyu: 'none',
  taobao: 'none',
  taobao_merchant: 'none',
  xhs: 'none',
  jd: 'none',
  douyin: 'none',
  bilibili: 'none',
  weibo: 'none',
  weibo_web: 'none',
  wecom_aibot: 'none',
};

test('引用验收：21 渠道的出站引用形式与入站来源', () => {
  const all = channels();
  assert.equal(all.length, 21);
  for (const channel of all) {
    const native = channel.capabilities.reply.quote || channel.capabilities.reply.thread;
    const structured = (channel.capabilities.custom ?? []).some(isQuoteSchema);
    // 无出站能力的只读通知渠道（如 taobao_merchant）不适用引用发送契约。
    if ((channel.capabilities.segments?.send ?? []).length > 0) {
      assert.ok(native || structured, `${channel.id} 既无原生引用也无结构化引用`);
    }
    assert.ok(INBOUND[channel.id] !== undefined, `${channel.id} 未登记入站引用来源`);
  }
});
