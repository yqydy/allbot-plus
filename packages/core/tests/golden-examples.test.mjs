// 黄金样本按场景校验：文档里的 JSON 必须能通过 core 的真实 AMS 校验函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import {
  AMS_VERSION,
  deriveText,
  normalizeAmsOutgoing,
  normalizeInboundSegments,
  prepareAmsDelivery,
  validateExtensions,
  validateReplyTo,
} from '../ams.js';

const examplesDir = new URL('../../../docs/ams-v1/examples/', import.meta.url);
const messageSamples = readdirSync(examplesDir).filter((name) => /^message-.*\.json$/.test(name));

function load(name) {
  return JSON.parse(readFileSync(new URL(name, examplesDir), 'utf8'));
}

test('黄金样本：所有 message-*.json 通过 AMS 入站校验', () => {
  assert.ok(messageSamples.length > 0, '未找到 message-*.json 黄金样本');
  for (const name of messageSamples) {
    const sample = load(name);
    assert.equal(sample.protocolVersion, AMS_VERSION, `${name}.protocolVersion`);
    for (const field of ['messageId', 'nativeId', 'direction', 'connectionId']) {
      assert.equal(typeof sample[field], 'string', `${name}.${field} 必须是字符串`);
      assert.ok(sample[field].length > 0, `${name}.${field} 不能为空`);
    }
    const segments = normalizeInboundSegments(sample.segments);
    if (sample.replyTo !== undefined && sample.replyTo !== null) {
      validateReplyTo(sample.replyTo);
    }
    validateExtensions(sample.extensions);
    assert.equal(deriveText(segments), sample.text, `${name}.text 必须与 segments 摘要一致`);
  }
});

test('黄金样本：复杂消息同时覆盖回复、图片、文件、表情、卡片与 custom', () => {
  const sample = load('message-complex.json');
  const types = sample.segments.map((segment) => segment.type);

  assert.ok(types.includes('text'));
  assert.ok(types.includes('image'));
  assert.ok(types.includes('file'));
  assert.ok(types.includes('sticker'));
  assert.ok(types.includes('card'));
  assert.ok(types.includes('custom'));

  // 回复是消息级字段，不是段。
  assert.equal(sample.replyTo.mode, 'quote');
  assert.ok(sample.replyTo.messageId);
  assert.ok(sample.replyTo.nativeMessageId);
  assert.ok(!types.includes('reply'));

  const card = sample.segments.find((segment) => segment.type === 'card');
  assert.ok(card.fallbackText, 'card.fallbackText 必填');
  assert.ok(card.blocks.length > 0);

  const custom = sample.segments.find((segment) => segment.type === 'custom');
  assert.ok(custom.description.length >= 2, 'custom.description 必须写清内容');
  assert.equal(custom.visibility, 'public');
});

function outgoingFrom(sample) {
  return normalizeAmsOutgoing({
    protocolVersion: '1.0',
    idempotencyKey: 'web:owner:complex-1',
    target: {
      connectionId: sample.connectionId,
      conversationId: sample.conversation.conversationId,
    },
    segments: sample.segments,
    replyTo: sample.replyTo,
    fallbackPolicy: 'reject',
    extensions: sample.extensions,
  });
}

const targetProvider = {
  id: 'douyin',
  amsPlatform: 'douyin',
  capabilities: {
    segments: { send: ['text', 'mention', 'image', 'file', 'sticker', 'card', 'custom'] },
    reply: { quote: true, thread: false, passive: false },
    custom: ['douyin.productCard.v1'],
    extensions: { send: ['douyin.order'] },
  },
};

test('黄金样本：复杂消息走出站命令时 replyTo 与各段保持结构', () => {
  const sample = load('message-complex.json');
  const result = prepareAmsDelivery(outgoingFrom(sample), targetProvider, 'reject');

  assert.equal(result.ok, true);
  assert.deepEqual(result.segments.map((segment) => segment.type), sample.segments.map((segment) => segment.type));
  assert.deepEqual(result.replyTo, sample.replyTo);
  assert.deepEqual(Object.keys(result.extensions), ['douyin.order']);
  assert.equal(result.transformations.length, 0);
});

test('黄金样本：目标不支持原生引用时 replyTo 降级为文本前缀并留痕', () => {
  const sample = load('message-complex.json');
  const withoutQuote = {
    ...targetProvider,
    capabilities: {
      ...targetProvider.capabilities,
      reply: { quote: false, thread: false, passive: false },
    },
  };
  const result = prepareAmsDelivery(outgoingFrom(sample), withoutQuote, 'text');

  assert.equal(result.ok, true);
  assert.equal(result.replyTo, undefined);
  assert.deepEqual(result.segments[0], { type: 'text', text: sample.replyTo.fallbackText });
  assert.deepEqual(result.transformations, [{
    field: 'replyTo',
    action: 'downgrade',
    reason: 'target does not support reply mode',
  }]);
});
