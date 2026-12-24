// 全渠道引用能力契约：每个渠道必须显式声明 reply 三个布尔；
// 没有原生引用的渠道必须声明自己的结构化引用段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { assemble } from '../index.js';
import { quoteSchemaFor } from '../../shared/quote.js';

const config = JSON.parse(readFileSync(new URL('../../../allbot.config.example.json', import.meta.url), 'utf8'));
const channels = () => assemble(config).hub.channels();

test('引用契约：每个渠道显式声明 reply', () => {
  for (const channel of channels()) {
    for (const mode of ['quote', 'thread', 'passive']) {
      assert.equal(typeof channel.capabilities?.reply?.[mode], 'boolean', `${channel.id}.${mode}`);
    }
  }
});

test('引用契约：无原生引用的渠道必须声明结构化引用段', () => {
  for (const channel of channels()) {
    // 无出站能力的只读通知渠道不适用引用发送契约。
    if ((channel.capabilities.segments?.send ?? []).length === 0) continue;
    const native = channel.capabilities.reply.quote || channel.capabilities.reply.thread;
    if (native) continue;
    assert.ok(channel.capabilities.segments.send.includes('custom'), `${channel.id} 未声明 custom 出站`);
    assert.ok(
      (channel.capabilities.custom ?? []).includes(quoteSchemaFor(channel.id)),
      `${channel.id} 缺 ${quoteSchemaFor(channel.id)}`,
    );
  }
});
