// 用仓库的 Schema 和 Core 规则生成架构图的数据，浏览器可以离线打开成品。
import { readFileSync, writeFileSync } from 'node:fs';
import { createHub, normalizeInboundSegments, prepareAmsDelivery, validateExtensions } from '../packages/core/index.js';
import { createHttpProviders } from '../packages/provider-http/index.js';

const schemaText = readFileSync(new URL('../docs/ams-v1/schema.json', import.meta.url), 'utf8');
const schema = JSON.parse(schemaText);
const output = new URL('../docs/ams-v1-webgl-architecture.html', import.meta.url);

const segmentLabels = {
  text: ['正文', '纯文本或 Markdown 正文。'],
  mention: ['互动', '@某个用户。'],
  mention_all: ['互动', '@所有人。'],
  image: ['媒体', '图片内容。'],
  video: ['媒体', '视频内容。'],
  audio: ['媒体', '语音消息或音乐。'],
  file: ['媒体', '文档、压缩包等文件附件。'],
  sticker: ['媒体', '平台表情、贴纸或 Emoji。'],
  location: ['结构化', '带经纬度的地理位置。'],
  link: ['结构化', '可点击的网页链接。'],
  card: ['结构化', '由文字、图片、链接等标准内容组成的卡片。'],
  custom: ['平台专属 · 扩展入口', '平台特有的正文内容，例如专属订单卡片。'],
  unsupported: ['兜底 · 仅入站', '未知入站内容的占位，保留原始类型和摘要。'],
};
const segmentTypes = schema.$defs.inboundSegment.oneOf.map(({ $ref }) => {
  const definition = schema.$defs[$ref.split('/').at(-1)];
  const type = definition.allOf.find((part) => part.properties?.type)?.properties.type.const;
  if (!segmentLabels[type]) throw new Error('未知消息段类型：' + type);
  const [label, meaning] = segmentLabels[type];
  return { type, label, meaning };
});

const key = 'x-acme.order-id';
const extension = {
  description: '订单系统为当前会话提供的订单编号',
  value: 'ACME-42',
  visibility: 'public',
  fallbackText: '订单编号 ACME-42',
};
const cardSchema = 'x-acme-orders.card.v1';
const configured = {
  id: 'x-acme-orders',
  label: '订单系统',
  accounts: [{ id: 'shop', port: 8789, token: 'REPLACE_WITH_YOUR_TOKEN', replyUrl: 'http://127.0.0.1:8790/reply' }],
  capabilities: {
    chatTypes: ['dm'],
    segments: { receive: ['text', 'custom'], send: ['text', 'custom'] },
    custom: [cardSchema],
    extensions: { send: [key] },
  },
};
const config = { http: { channels: [configured] } };
const [provider] = createHttpProviders(config.http);
const hub = createHub();
hub.register(provider);
const channel = hub.channels()[0];
const absent = await hub.send('x-unregistered', 'shop', { id: 'customer-7' }, { text: '消息' });
if (absent.ok) throw new Error('未登记渠道意外通过发送入口');

const textSegment = { type: 'text', text: '订单已发货。' };
const card = {
  type: 'custom', platform: provider.platform, schema: cardSchema,
  description: '订单系统展示订单状态用的卡片', payload: { orderId: 'ACME-42' }, fallbackText: '订单已发货。',
};
const scenarios = [
  ['supported', '目标声明支持该扩展', { [key]: extension }],
  ['unsupported', '目标未声明该扩展', { [key]: extension }, { ...provider.capabilities, extensions: { send: [] } }],
  ['private', '扩展标为私有', { [key]: { ...extension, visibility: 'private' } }],
  ['missing', '扩展缺少描述', { [key]: { value: extension.value } }],
  ['custom-match', '自定义段 Schema 匹配', {}, provider.capabilities, card],
  ['custom', '自定义段 Schema 不匹配', {}, provider.capabilities, { ...card, schema: 'x-acme-orders.card.v2' }],
].map(([id, label, extensions, capabilities = provider.capabilities, segment = textSegment]) => ({
  id, label, input: segment.type === 'custom' ? { segments: [segment] } : { extensions },
  outcomes: Object.fromEntries(['reject', 'text', 'drop'].map((policy) => {
    try {
      const result = prepareAmsDelivery({ segments: [segment], extensions }, { ...provider, capabilities }, policy);
      const { ok, segments, extensions: delivered, transformations, code } = result;
      if (!ok) return [policy, { code }];
      return [policy, {
        segments,
        ...(Object.keys(delivered).length ? { extensions: delivered } : {}),
        ...(transformations.length ? { transformations } : {}),
      }];
    } catch (error) {
      return [policy, { code: error.code, path: error.path }];
    }
  })),
}));
validateExtensions({ [key]: extension });

const data = {
  segmentTypes, scenarios, config,
  outboundTypeCount: schema.$defs.outboundSegment.oneOf.length,
  references: {
    protocol: {
      title: '协议正文',
      filename: 'ams-v1-protocol.md',
      text: readFileSync(new URL('../docs/ams-v1-protocol.md', import.meta.url), 'utf8'),
    },
    schema: { title: 'JSON Schema', filename: 'schema.json', text: schemaText },
    http: {
      title: 'HTTP 接入说明',
      filename: 'http.md',
      text: readFileSync(new URL('../docs/channel-setup/http.md', import.meta.url), 'utf8'),
    },
  },
  version: schema.$defs.message.properties.protocolVersion.const,
  registeredChannel: { id: channel.id, way: channel.way, accountId: provider.accounts.listAccountIds()[0] },
  unknownChannel: { ok: absent.ok, error: absent.error },
  unknownSegment: normalizeInboundSegments([{ type: 'future-order-widget', extensions: { [key]: extension } }])[0],
};
const escapeHtml = { '<': '\\u003c', '>': '\\u003e', '&': '\\u0026' };
const source = readFileSync(output, 'utf8');
const serialized = JSON.stringify(data).replace(/[<>&]/g, (char) => escapeHtml[char]);
const embeddedData = /(<script id="ams-data" type="application\/json">)[\s\S]*?(<\/script>)/;
if (!embeddedData.test(source)) throw new Error('架构图缺少数据占位');
const built = source.replace(embeddedData, (_whole, start, end) => `${start}\n${serialized}\n${end}`);
if (process.argv.includes('--check')) {
  if (built !== source) throw new Error('架构图数据需要重新生成');
} else if (built !== source) {
  writeFileSync(output, built);
}
console.log(`AMS ${data.version} · ${segmentTypes.length} 类消息段 · ${scenarios.length} 个策略示例`);
