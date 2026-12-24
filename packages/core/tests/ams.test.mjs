import test from 'node:test';
import assert from 'node:assert/strict';

import * as core from '../index.js';

import {
  AMS_VERSION,
  deriveText,
  normalizeInboundSegments,
  validateOutboundSegments,
  validateMediaRef,
  validateExtensions,
  normalizeAmsMessage,
  normalizeAmsOutgoing,
  validateAmsCapability,
  prepareAmsDelivery,
} from '../ams.js';

const media = {
  kind: 'url',
  url: 'https://example.com/a.png',
  mime: 'image/png',
  size: 1024,
  width: 10,
  height: 10,
};

function conversation(overrides = {}) {
  return {
    conversationId: 'conv_1',
    kind: 'dm',
    nativeId: 'peer-1',
    threadId: null,
    ...overrides,
  };
}

function draft(overrides = {}) {
  return {
    nativeId: 'native-1',
    sender: { id: 'u-1', name: '张三' },
    segments: [{ type: 'text', text: '你好' }],
    timestamp: '2026-11-13T10:00:00.000Z',
    ...overrides,
  };
}

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
    return true;
  });
}

test('AMS_VERSION 固定为 1.0', () => {
  assert.equal(AMS_VERSION, '1.0');
});

test('normalizeInbound 接受 AMS 段并推导 text/media', () => {
  const message = core.normalizeInbound(
    { id: 'http', platform: '任意系统', way: 'webhook' },
    'local',
    {
      messageId: 'native-1',
      sessionId: 'peer-1',
      messageType: 'dm',
      sender: { id: 'u-1' },
      segmentsFormat: 'ams',
      segments: [
        { type: 'text', text: '看图' },
        {
          type: 'image',
          media: {
            kind: 'native',
            native: { platform: 'onebot', connectionId: 'onebot|qq', id: 'abc_1' },
          },
        },
      ],
      direction: 'inbound',
    },
    { now: () => Date.parse('2026-11-13T10:00:00.000Z') },
  );
  assert.equal(message.messageStr, '看图[图片]');
  assert.equal(message.segments[1].type, 'image');
  assert.equal(message.media.length, 1);
  assert.equal(message.direction, 'inbound');
  assert.equal(message.isSelf, false);
});

test('normalizeInbound 把未知 AMS 段转成 unsupported', () => {
  const message = core.normalizeInbound(
    { id: 'http', platform: '任意系统', way: 'webhook' },
    'local',
    {
      messageId: 'native-2',
      sessionId: 'peer-1',
      messageType: 'dm',
      sender: { id: 'u-1' },
      segmentsFormat: 'ams',
      segments: [{ type: 'market_face', data: {} }],
    },
  );
  assert.equal(message.segments[0].type, 'unsupported');
  assert.equal(message.messageStr, '[暂不支持的消息段]');
});

test('defineProvider 保留 provider 的 segments 能力声明', () => {
  const provider = core.defineProvider({
    id: 'demo',
    label: '演示',
    platform: '演示',
    way: 'official',
    login: { kind: 'credentials' },
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: [], outbound: [] },
      segments: { receive: ['text', 'image'], send: ['text'] },
      maxTextLength: { value: 2000, unit: 'utf16' },
    },
    accounts: { listAccountIds: () => ['a'], resolveAccount: () => ({}) },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
  });
  assert.deepEqual(provider.capabilities.segments, {
    receive: ['text', 'image'],
    send: ['text'],
  });
  assert.equal(provider.capabilities.maxTextLength.unit, 'utf16');
});

test('applyFallbackSegments 按策略拒绝、降级或丢弃', () => {
  const segments = [
    { type: 'text', text: '看图' },
    { type: 'image', media },
  ];

  const rejected = core.applyFallbackSegments(segments, ['text'], 'reject');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'UNSUPPORTED_CAPABILITY');

  const downgraded = core.applyFallbackSegments(segments, ['text'], 'text');
  assert.equal(downgraded.ok, true);
  assert.deepEqual(downgraded.segments, [
    { type: 'text', text: '看图' },
    { type: 'text', text: '[图片]' },
  ]);
  assert.equal(downgraded.transformations.length, 1);
  assert.equal(downgraded.transformations[0].from, 'image');

  const dropped = core.applyFallbackSegments(segments, ['text'], 'drop');
  assert.equal(dropped.ok, true);
  assert.deepEqual(dropped.segments, [{ type: 'text', text: '看图' }]);
  assert.equal(dropped.transformations[0].action, 'drop');

  const allDropped = core.applyFallbackSegments([segments[1]], ['text'], 'drop');
  assert.equal(allDropped.ok, false);
  assert.equal(allDropped.code, 'EMPTY_MESSAGE');
});

test('core 同时导出 legacy 与 AMS 能力', () => {
  assert.equal(typeof core.normalizeInbound, 'function');
  assert.equal(typeof core.createHub, 'function');
  assert.equal(core.AMS_VERSION, '1.0');
  assert.equal(typeof core.normalizeAmsMessage, 'function');
  assert.equal(typeof core.normalizeAmsOutgoing, 'function');
  assert.equal(typeof core.validateAmsCapability, 'function');
});

test('deriveText 按段顺序生成摘要', () => {
  assert.equal(
    deriveText([
      { type: 'mention', name: '王五' },
      { type: 'text', text: ' 看图' },
      { type: 'image', media },
    ]),
    '@王五 看图[图片]',
  );
});

test('mention.kind 支持 user/role/channel，文本生成按 kind 区分', () => {
  assert.equal(deriveText([{ type: 'mention', kind: 'user', name: '张三' }]), '@张三');
  assert.equal(
    deriveText([{ type: 'mention', kind: 'role', nativeId: '80117227', name: '阿斯顿撒' }]),
    '@阿斯顿撒',
  );
  assert.equal(
    deriveText([{ type: 'mention', kind: 'channel', nativeId: '379', name: '文字频道' }]),
    '#文字频道',
  );
  assert.deepEqual(
    normalizeInboundSegments([{ type: 'mention', kind: 'role', nativeId: '1', name: '角色' }]),
    [{ type: 'mention', kind: 'role', nativeId: '1', name: '角色' }],
  );
  expectCode(
    () => normalizeInboundSegments([{ type: 'mention', kind: 'team', name: 'x' }]),
    'INVALID_SEGMENT',
  );
  expectCode(
    () => normalizeInboundSegments([{ type: 'mention_all', scope: 'team' }]),
    'INVALID_SEGMENT',
  );
});

test('deriveText 覆盖全部段类型', () => {
  assert.equal(deriveText([{ type: 'mention_all' }]), '@所有人');
  assert.equal(deriveText([{ type: 'mention_all', scope: 'here' }]), '@在线成员');
  assert.equal(deriveText([{ type: 'video', media }]), '[视频]');
  assert.equal(deriveText([{ type: 'audio', media }]), '[语音]');
  assert.equal(deriveText([{ type: 'audio', media, audioKind: 'music' }]), '[音乐]');
  assert.equal(
    deriveText([{ type: 'file', media: { ...media, filename: 'a.pdf' } }]),
    '[文件: a.pdf]',
  );
  assert.equal(deriveText([{ type: 'sticker', kind: 'face', alt: '[微笑]' }]), '[微笑]');
  assert.equal(
    deriveText([{ type: 'location', latitude: 31.2, longitude: 121.5, title: '公司' }]),
    '[位置: 公司]',
  );
  assert.equal(deriveText([{ type: 'link', url: 'https://example.com' }]), 'https://example.com');
  assert.equal(deriveText([{ type: 'card', fallbackText: '卡片' }]), '卡片');
  assert.equal(deriveText([{ type: 'custom', fallbackText: '平台块' }]), '平台块');
  assert.equal(
    deriveText([{ type: 'unsupported', nativeType: 'x', summary: '[暂不支持]' }]),
    '[暂不支持]',
  );
  assert.equal(deriveText([]), '');
});

test('normalizeInboundSegments 把未知段转成 unsupported', () => {
  const segments = normalizeInboundSegments([
    { type: 'text', text: '你好' },
    { type: 'market_face', faceId: 1 },
  ]);
  assert.deepEqual(segments[1], {
    type: 'unsupported',
    nativeType: 'market_face',
    summary: '[暂不支持的消息段]',
  });
});

test('AMS 入站用纯文本接收未知文本格式并保留扩展，主动出站仍拒绝', () => {
  const extensions = {
    'x-acme.source-format': { description: '渠道原始正文格式和排版版本', value: { kind: 'html', layoutVersion: 3 } },
  };
  const incoming = { type: 'text', text: '<b>订单</b>', format: 'html', extensions };
  const normalized = { ...incoming, format: 'plain' };
  assert.deepEqual(normalizeInboundSegments([incoming]), [normalized]);
  assert.deepEqual(normalizeInboundSegments([incoming], { direction: 'outbound' }), [normalized]);
  assert.equal(incoming.format, 'html');
  assert.deepEqual(normalizeInboundSegments([{ ...incoming, format: 'markdown' }]), [
    { ...incoming, format: 'markdown' },
  ]);
  expectCode(() => validateOutboundSegments([incoming]), 'INVALID_SEGMENT');
});

test('normalizeInboundSegments 校验已知段的必填字段', () => {
  expectCode(() => normalizeInboundSegments([{ type: 'text' }]), 'INVALID_SEGMENT');
  expectCode(() => normalizeInboundSegments([{ type: 'mention' }]), 'INVALID_SEGMENT');
  expectCode(
    () => normalizeInboundSegments([{ type: 'card', blocks: [] }]),
    'INVALID_SEGMENT',
  );
  expectCode(
    () => normalizeInboundSegments([{ type: 'custom', platform: 'douyin' }]),
    'INVALID_SEGMENT',
  );
});

test('段级 durationMs 归一化到 media，音视频可通过出站校验', () => {
  const [audio] = validateOutboundSegments([{
    type: 'audio',
    audioKind: 'voice',
    durationMs: 1200,
    media: { kind: 'url', url: 'https://example.test/a.mp3', mime: 'audio/mpeg', size: 10 },
  }]);
  assert.equal(audio.media.durationMs, 1200);

  const [video] = validateOutboundSegments([{
    type: 'video',
    durationMs: 3000,
    media: {
      kind: 'url', url: 'https://example.test/a.mp4', mime: 'video/mp4', size: 10, width: 10, height: 10,
    },
  }]);
  assert.equal(video.media.durationMs, 3000);

  const [inbound] = normalizeInboundSegments([{
    type: 'audio',
    durationMs: 5000,
    media: { kind: 'url', url: 'https://example.test/b.mp3', mime: 'audio/mpeg', size: 1 },
  }]);
  assert.equal(inbound.media.durationMs, 5000);
});

test('normalizeInboundSegments 接受带自描述扩展的 custom 段', () => {
  const segments = normalizeInboundSegments([
    {
      type: 'custom',
      platform: 'douyin',
      schema: 'douyin.productCard.v1',
      description: '抖音商品卡片：标题、价格、跳转链接',
      payload: { title: '连衣裙' },
      fallbackText: '商品：连衣裙',
    },
  ]);
  assert.equal(segments[0].type, 'custom');
  assert.equal(segments[0].description, '抖音商品卡片：标题、价格、跳转链接');
});

test('validateOutboundSegments 拒绝 unsupported 段', () => {
  expectCode(
    () => validateOutboundSegments([{ type: 'unsupported', nativeType: 'x', summary: 'x' }]),
    'UNSUPPORTED_SEGMENT',
  );
  expectCode(() => validateOutboundSegments([]), 'INVALID_OUTGOING');
});

test('validateOutboundSegments 接受合法的混合段', () => {
  const segments = validateOutboundSegments([
    { type: 'text', text: '收到' },
    { type: 'image', media },
  ]);
  assert.equal(segments.length, 2);
});

test('validateMediaRef 要求恰好一个来源', () => {
  expectCode(
    () => validateMediaRef({ ...media, native: { platform: 'x', connectionId: 'c', id: 'i' } }, { segmentType: 'image' }),
    'INVALID_MEDIA',
  );
  expectCode(() => validateMediaRef({ ...media, url: undefined }, { segmentType: 'image' }), 'INVALID_MEDIA');
});

test('validateMediaRef 拒绝 file:// 与本地路径', () => {
  expectCode(
    () => validateMediaRef({ ...media, url: 'file:///C:/a.png' }, { segmentType: 'image' }),
    'INVALID_MEDIA',
  );
  expectCode(
    () => validateMediaRef({ ...media, url: '/tmp/a.png' }, { segmentType: 'image' }),
    'INVALID_MEDIA',
  );
});

test('validateMediaRef 要求 native 带 connectionId', () => {
  expectCode(
    () => validateMediaRef({ kind: 'native', native: { platform: 'feishu', id: 'img_1' }, mime: 'image/png', size: 1, width: 1, height: 1 }, { segmentType: 'image' }),
    'INVALID_MEDIA',
  );
});

test('validateMediaRef 要求图片宽高与文件名字段', () => {
  expectCode(
    () => validateMediaRef({ kind: 'url', url: 'https://example.com/a.png', mime: 'image/png', size: 1 }, { segmentType: 'image' }),
    'INVALID_MEDIA',
  );
  expectCode(
    () => validateMediaRef({ kind: 'url', url: 'https://example.com/a.pdf', mime: 'application/pdf', size: 1 }, { segmentType: 'file' }),
    'INVALID_MEDIA',
  );
});

test('validateMediaRef 入站视频的 native 缩略图不要求 mime/size', () => {
  const result = validateMediaRef({
    kind: 'native',
    native: { platform: 'wecom', connectionId: 'wecom|a', id: 'v-1' },
    thumbnail: {
      kind: 'native',
      native: { platform: 'wecom', connectionId: 'wecom|a', id: 't-1' },
    },
  }, { segmentType: 'video', direction: 'inbound' });

  assert.equal(result.ok, true);
});

test('validateMediaRef 接受完整图片与文件', () => {
  assert.equal(validateMediaRef(media, { segmentType: 'image' }).ok, true);
  assert.equal(
    validateMediaRef(
      { kind: 'uploadId', uploadId: 'upl_1', mime: 'application/pdf', size: 10, filename: 'a.pdf' },
      { segmentType: 'file' },
    ).ok,
    true,
  );
});

test('validateExtensions 拒绝无命名空间的键', () => {
  expectCode(
    () => validateExtensions({ card: { description: '抖音卡片', value: {} } }),
    'INVALID_EXTENSION',
  );
});

test('validateExtensions 拒绝缺少 description 的条目', () => {
  expectCode(
    () => validateExtensions({ 'douyin.card': { value: { a: 1 } } }),
    'INVALID_EXTENSION',
  );
  expectCode(
    () => validateExtensions({ 'douyin.card': { description: '  ', value: { a: 1 } } }),
    'INVALID_EXTENSION',
  );
});

test('validateExtensions 保留未知但合法的扩展', () => {
  const extensions = validateExtensions({
    'douyin.card': {
      description: '抖音商品卡片：商品 ID、标题、价格',
      value: { productId: '1' },
      visibility: 'public',
    },
  });
  assert.equal(extensions['douyin.card'].value.productId, '1');
});

test('normalizeAmsMessage 生成完整的 AMS 消息', () => {
  const message = normalizeAmsMessage({
    provider: { id: 'http', platform: '任意系统' },
    accountId: 'local',
    draft: draft(),
    conversation: conversation(),
    now: () => Date.parse('2026-11-13T10:00:00.120Z'),
    createId: () => 'msg_test',
  });

  assert.equal(message.protocolVersion, '1.0');
  assert.equal(message.messageId, 'msg_test');
  assert.equal(message.nativeId, 'native-1');
  assert.equal(message.direction, 'inbound');
  assert.equal(message.connectionId, 'http|local');
  assert.deepEqual(message.conversation, conversation());
  assert.equal(message.sender.senderId, 'u-1');
  assert.equal(message.sender.isSelf, false);
  assert.equal(message.text, '你好');
  assert.equal(message.receivedAt, '2026-11-13T10:00:00.120Z');
  assert.equal(message.occurredAt, '2026-11-13T10:00:00.000Z');
});

test('normalizeAmsMessage 缺 nativeId 直接拒收', () => {
  expectCode(
    () => normalizeAmsMessage({
      provider: { id: 'http' },
      accountId: 'local',
      draft: { sender: { id: 'u-1' }, segments: [{ type: 'text', text: 'hi' }] },
      conversation: conversation(),
    }),
    'MISSING_NATIVE_ID',
  );
});

test('normalizeAmsMessage 只有 messageStr 时合成文本段', () => {
  const message = normalizeAmsMessage({
    provider: { id: 'http' },
    accountId: 'local',
    draft: { nativeId: 'n1', sender: { id: 'u-1' }, messageStr: '只有文字' },
    conversation: conversation(),
    createId: () => 'msg_test',
  });
  assert.deepEqual(message.segments, [{ type: 'text', text: '只有文字' }]);
  assert.equal(message.text, '只有文字');
});

test('normalizeAmsMessage 根据 isSelf 推导方向', () => {
  const message = normalizeAmsMessage({
    provider: { id: 'http' },
    accountId: 'local',
    draft: draft({ isSelf: true }),
    conversation: conversation(),
    createId: () => 'msg_test',
  });
  assert.equal(message.direction, 'outbound');
});

test('normalizeAmsMessage 校验会话与方向', () => {
  expectCode(
    () => normalizeAmsMessage({
      provider: { id: 'http' },
      accountId: 'local',
      draft: draft(),
      conversation: { conversationId: 'conv_1', kind: 'dm', nativeId: 'peer-1' },
    }),
    'INVALID_CONVERSATION',
  );
  expectCode(
    () => normalizeAmsMessage({
      provider: { id: 'http' },
      accountId: 'local',
      draft: draft({ direction: 'sideways' }),
      conversation: conversation(),
    }),
    'INVALID_DIRECTION',
  );
});

test('normalizeAmsMessage 校验时间与回复对象', () => {
  expectCode(
    () => normalizeAmsMessage({
      provider: { id: 'http' },
      accountId: 'local',
      draft: draft({ timestamp: '不是时间' }),
      conversation: conversation(),
    }),
    'INVALID_TIMESTAMP',
  );
  expectCode(
    () => normalizeAmsMessage({
      provider: { id: 'http' },
      accountId: 'local',
      draft: draft({ replyTo: { messageId: 'm1', mode: 'sideways' } }),
      conversation: conversation(),
    }),
    'INVALID_REPLY',
  );
});

test('normalizeAmsMessage 校验扩展', () => {
  expectCode(
    () => normalizeAmsMessage({
      provider: { id: 'http' },
      accountId: 'local',
      draft: draft({ extensions: { card: { description: '缺少命名空间', value: {} } } }),
      conversation: conversation(),
    }),
    'INVALID_EXTENSION',
  );
});

test('normalizeAmsOutgoing 生成规范出站命令', () => {
  const outgoing = normalizeAmsOutgoing({
    idempotencyKey: 'web:u1:1',
    target: { connectionId: 'conn_1', conversationId: 'conv_1' },
    segments: [{ type: 'text', text: '收到' }],
    fallbackPolicy: 'reject',
  });
  assert.equal(outgoing.protocolVersion, '1.0');
  assert.equal(outgoing.fallbackPolicy, 'reject');
  assert.equal(outgoing.segments.length, 1);
});

test('normalizeAmsOutgoing 校验必填与降级策略', () => {
  expectCode(
    () => normalizeAmsOutgoing({
      target: { connectionId: 'c', conversationId: 'v' },
      segments: [{ type: 'text', text: 'x' }],
      fallbackPolicy: 'reject',
    }),
    'INVALID_OUTGOING',
  );
  expectCode(
    () => normalizeAmsOutgoing({
      idempotencyKey: 'k',
      target: { connectionId: 'c', conversationId: 'v' },
      segments: [{ type: 'text', text: 'x' }],
      fallbackPolicy: 'sometimes',
    }),
    'INVALID_OUTGOING',
  );
  expectCode(
    () => normalizeAmsOutgoing({
      idempotencyKey: 'k',
      target: { connectionId: 'c' },
      segments: [{ type: 'text', text: 'x' }],
      fallbackPolicy: 'reject',
    }),
    'INVALID_OUTGOING',
  );
});

test('normalizeAmsOutgoing 拒绝 unsupported 段', () => {
  expectCode(
    () => normalizeAmsOutgoing({
      idempotencyKey: 'k',
      target: { connectionId: 'c', conversationId: 'v' },
      segments: [{ type: 'unsupported', nativeType: 'x', summary: 'x' }],
      fallbackPolicy: 'reject',
    }),
    'UNSUPPORTED_SEGMENT',
  );
});

test('validateAmsCapability 接受合法声明', () => {
  const result = validateAmsCapability({
    chatTypes: ['dm', 'group'],
    segments: { receive: ['text', 'image', 'unsupported'], send: ['text', 'image'] },
    maxTextLength: { value: 2000, unit: 'utf16' },
    media: { image: { maxBytes: 10485760, mime: ['image/png', 'image/jpeg'] } },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
});

test('validateAmsCapability 报告缺失单位与非法段', () => {
  const result = validateAmsCapability({
    chatTypes: ['dm'],
    segments: { receive: ['text'], send: ['text', 'unsupported'] },
    maxTextLength: { value: 2000 },
  });
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('maxTextLength.unit')));
  assert.ok(result.problems.some((p) => p.includes('unsupported')));
});

test('prepareAmsDelivery：replyTo 按目标能力保留、拒绝、前缀降级或省略', () => {
  const provider = { id: 'demo', capabilities: { segments: { send: ['text'] }, reply: { quote: true } } };
  const segments = [{ type: 'text', text: '收到' }];
  const replyTo = {
    messageId: 'm1', nativeMessageId: 'n1', mode: 'quote', fallbackText: '> 原文',
  };

  const kept = prepareAmsDelivery({ segments, replyTo }, provider, 'reject');
  assert.equal(kept.ok, true);
  assert.deepEqual(kept.replyTo, replyTo);
  assert.deepEqual(kept.transformations, []);

  const rejected = prepareAmsDelivery({ segments, replyTo: { ...replyTo, mode: 'thread' } }, provider, 'reject');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'UNSUPPORTED_CAPABILITY');

  const prefixed = prepareAmsDelivery({ segments, replyTo: { ...replyTo, mode: 'thread' } }, provider, 'text');
  assert.equal(prefixed.ok, true);
  assert.deepEqual(prefixed.segments[0], { type: 'text', text: '> 原文' });
  assert.equal(prefixed.replyTo, undefined);
  assert.equal(prefixed.transformations[0].field, 'replyTo');
  assert.equal(prefixed.transformations[0].action, 'downgrade');

  const dropped = prepareAmsDelivery({
    segments,
    replyTo: { messageId: 'm1', mode: 'thread' },
  }, provider, 'drop');
  assert.equal(dropped.ok, true);
  assert.equal(dropped.replyTo, undefined);
  assert.equal(dropped.transformations[0].action, 'drop');

  const rejectedText = prepareAmsDelivery({
    segments,
    replyTo: { messageId: 'm1', mode: 'thread' },
  }, provider, 'text');
  assert.equal(rejectedText.ok, false);
  assert.equal(rejectedText.code, 'UNSUPPORTED_CAPABILITY');
});

test('validateAmsCapability：reply 模式必须是布尔值', () => {
  const ok = validateAmsCapability({
    chatTypes: ['dm'],
    segments: { receive: ['text'], send: ['text'] },
    reply: { quote: true, thread: false },
  });
  assert.equal(ok.ok, true);

  const bad = validateAmsCapability({
    chatTypes: ['dm'],
    segments: { receive: ['text'], send: ['text'] },
    reply: { quote: 'yes' },
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((problem) => problem.includes('reply.quote')));
});
