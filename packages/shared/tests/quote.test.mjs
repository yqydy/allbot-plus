import test from 'node:test';
import assert from 'node:assert/strict';

import { createQuoteSegment, isQuoteSchema, quoteBlockText, quoteSchemaFor, quoteSegmentsText } from '../quote.js';

test('quoteSchemaFor 把下划线换成连字符', () => {
  assert.equal(quoteSchemaFor('wechat_ipad'), 'wechat-ipad.quote.v1');
  assert.equal(quoteSchemaFor('wecom'), 'wecom.quote.v1');
});

test('isQuoteSchema 接受任意 .quote.vN', () => {
  assert.equal(isQuoteSchema('wechat-ipad.quote.v1'), true);
  assert.equal(isQuoteSchema('qqbot.quote.v2'), true);
  assert.equal(isQuoteSchema('qqbot.ark.v1'), false);
});

test('createQuoteSegment 生成合法 custom 段并截断正文', () => {
  const segment = createQuoteSegment({ providerId: 'wecom', senderName: '张三', text: 'x'.repeat(600) });
  assert.equal(segment.type, 'custom');
  assert.equal(segment.platform, 'wecom');
  assert.equal(segment.schema, 'wecom.quote.v1');
  assert.equal(segment.payload.senderName, '张三');
  assert.equal(segment.payload.text.length, 500);
  assert.ok(segment.payload.text.endsWith('…'));
  assert.match(segment.fallbackText, /^「引用 张三」/);
});

test('quoteBlockText 兼容微信 iPad 的 quoteUser/quoteText', () => {
  const segment = { type: 'custom', schema: 'wechat-ipad.quote.v1', payload: { quoteUser: '李四', quoteText: '原始内容' } };
  assert.equal(quoteBlockText(segment), '「引用 李四」原始内容');
});

test('quoteBlockText 无昵称时只写引用标记', () => {
  const segment = createQuoteSegment({ providerId: 'xianyu', senderName: '', text: '原文' });
  assert.equal(quoteBlockText(segment), '「引用」原文');
  assert.equal(quoteBlockText(segment, { max: 4 }), '「引用」原文');
});

test('quoteSegmentsText 只拼接引用段并保持顺序', () => {
  const a = createQuoteSegment({ providerId: 'xianyu', senderName: 'A', text: '一' });
  const b = createQuoteSegment({ providerId: 'xianyu', senderName: 'B', text: '二' });
  assert.equal(quoteSegmentsText([a, { type: 'text', text: '正文' }, b]), '「引用 A」一「引用 B」二');
});
