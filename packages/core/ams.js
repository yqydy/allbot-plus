// AMS v1 归一化与校验：只做纯函数，不依赖 store / provider / HTTP。
// 规格：docs/ams-v1-protocol.md

import { randomUUID } from 'node:crypto';

export const AMS_VERSION = '1.0';

export const SEGMENT_TYPES = Object.freeze([
  'text',
  'mention',
  'mention_all',
  'image',
  'video',
  'audio',
  'file',
  'sticker',
  'location',
  'link',
  'card',
  'custom',
  'unsupported',
]);

export const OUTBOUND_SEGMENT_TYPES = Object.freeze(
  SEGMENT_TYPES.filter((type) => type !== 'unsupported'),
);

export const DIRECTIONS = Object.freeze(['inbound', 'outbound', 'system', 'unknown']);
export const FALLBACK_POLICIES = Object.freeze(['reject', 'text', 'drop']);
export const MEDIA_KINDS = Object.freeze(['url', 'native', 'uploadId', 'data']);
export const CONVERSATION_KINDS = Object.freeze(['dm', 'group']);
const SENDER_TYPES = Object.freeze(['user', 'bot', 'system', 'unknown']);
export const VISIBILITIES = Object.freeze(['public', 'private']);
export const REPLY_MODES = Object.freeze(['quote', 'thread', 'passive']);
const TEXT_LENGTH_UNITS = Object.freeze(['codepoints', 'utf16', 'bytes']);
const TEXT_FORMATS = Object.freeze(['plain', 'markdown']);
const MENTION_KINDS = Object.freeze(['user', 'role', 'channel']);

const MAX_BASE64_LENGTH = 349526;
const EXTENSION_KEY = /^(?:[a-z][a-z0-9-]*|x-[a-z0-9-]+)\.[a-z0-9][a-z0-9._-]*$/;
const CUSTOM_SCHEMA = /^[a-z][a-z0-9-]*\.[a-zA-Z0-9._-]+\.v?[0-9]+$/;

export class AmsValidationError extends Error {
  constructor(code, message, path = null) {
    super(message);
    this.name = 'AmsValidationError';
    this.code = code;
    this.path = path;
  }
}

function fail(code, message, path = null) {
  throw new AmsValidationError(code, message, path);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function requireTimestamp(value, code, path) {
  if (!isTimestamp(value)) fail(code, `时间格式非法：${value}`, path);
  return value;
}

function requireHttpUrl(value, code, path) {
  if (!isNonEmptyString(value)) fail(code, 'URL 必填', path);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(code, `URL 非法：${value}`, path);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(code, `只允许 http(s) URL：${value}`, path);
  }
  return value;
}

export function deriveText(segments) {
  if (!Array.isArray(segments)) return '';
  return segments.map((segment) => {
    if (!isObject(segment)) return '';
    switch (segment.type) {
      case 'text':
        return typeof segment.text === 'string' ? segment.text : '';
      case 'mention': {
        const label = segment.name ?? segment.userId ?? segment.nativeId ?? '';
        return `${segment.kind === 'channel' ? '#' : '@'}${label}`;
      }
      case 'mention_all':
        return segment.scope === 'here' ? '@在线成员' : '@所有人';
      case 'image':
        return '[图片]';
      case 'video':
        return '[视频]';
      case 'audio':
        return segment.audioKind === 'music' ? '[音乐]' : '[语音]';
      case 'file':
        return `[文件: ${segment.filename ?? segment.media?.filename ?? ''}]`;
      case 'sticker':
        return segment.alt || '[表情]';
      case 'location':
        return `[位置: ${segment.title ?? `${segment.latitude},${segment.longitude}`}]`;
      case 'link':
        return segment.title ?? segment.url ?? '';
      case 'card':
      case 'custom':
        return segment.fallbackText ?? '';
      case 'unsupported':
        return segment.summary ?? '[暂不支持的消息段]';
      default:
        return '';
    }
  }).join('');
}

export function validateMediaRef(media, { segmentType = null, filename = null, direction = 'outbound' } = {}) {
  const inbound = direction === 'inbound';
  if (!isObject(media)) fail('INVALID_MEDIA', 'media 必须是对象', 'media');

  const kind = media.kind;
  if (!MEDIA_KINDS.includes(kind)) {
    fail('INVALID_MEDIA', `media.kind 非法：${kind}`, 'media.kind');
  }

  const sources = ['url', 'native', 'uploadId', 'data'].filter(
    (key) => media[key] !== undefined && media[key] !== null,
  );
  if (sources.length !== 1 || sources[0] !== kind) {
    fail('INVALID_MEDIA', `media.kind=${kind} 必须且只能提供 ${kind} 来源`, 'media.kind');
  }

  if (kind === 'url') requireHttpUrl(media.url, 'INVALID_MEDIA', 'media.url');
  if (kind === 'uploadId' && !isNonEmptyString(media.uploadId)) {
    fail('INVALID_MEDIA', 'media.uploadId 必填', 'media.uploadId');
  }
  if (kind === 'data') {
    if (!isNonEmptyString(media.data)) fail('INVALID_MEDIA', 'media.data 必填', 'media.data');
    if (media.data.length > MAX_BASE64_LENGTH) {
      fail('INVALID_MEDIA', 'media.data 超过 256 KiB 上限', 'media.data');
    }
  }
  if (kind === 'native') {
    const native = media.native;
    if (!isObject(native)) fail('INVALID_MEDIA', 'media.native 必须是对象', 'media.native');
    for (const key of ['platform', 'connectionId', 'id']) {
      if (!isNonEmptyString(native[key])) {
        fail('INVALID_MEDIA', `media.native.${key} 必填`, `media.native.${key}`);
      }
    }
    if (native.expiresAt !== undefined) {
      requireTimestamp(native.expiresAt, 'INVALID_MEDIA', 'media.native.expiresAt');
    }
  }

  if (inbound) {
    // 入站常拿不到完整元数据（OneBot/企微/钉钉），允许缺失；出站必须补齐。
    if (media.mime !== undefined && media.mime !== null && !isNonEmptyString(media.mime)) {
      fail('INVALID_MEDIA', 'media.mime 必须是非空字符串', 'media.mime');
    }
    if (media.size !== undefined && media.size !== null
      && (!Number.isInteger(media.size) || media.size < 0)) {
      fail('INVALID_MEDIA', 'media.size 必须是非负整数', 'media.size');
    }
  } else {
    if (!isNonEmptyString(media.mime)) fail('INVALID_MEDIA', 'media.mime 必填', 'media.mime');
    if (!Number.isInteger(media.size) || media.size < 0) {
      fail('INVALID_MEDIA', 'media.size 必须是非负整数', 'media.size');
    }
  }

  if (segmentType === 'image' || segmentType === 'video') {
    for (const key of ['width', 'height']) {
      if (inbound && (media[key] === undefined || media[key] === null)) continue;
      if (!Number.isInteger(media[key]) || media[key] < 1) {
        fail('INVALID_MEDIA', `${segmentType} 的 media.${key} 必填`, `media.${key}`);
      }
    }
  }
  if (segmentType === 'audio' || segmentType === 'video') {
    if (!(inbound && (media.durationMs === undefined || media.durationMs === null))) {
      if (!Number.isInteger(media.durationMs) || media.durationMs < 0) {
        fail('INVALID_MEDIA', `${segmentType} 的 media.durationMs 必填`, 'media.durationMs');
      }
    }
  }
  if (segmentType === 'file') {
    const name = media.filename ?? filename;
    if (!(inbound && (name === undefined || name === null)) && !isNonEmptyString(name)) {
      fail('INVALID_MEDIA', 'file 的 media.filename 必填', 'media.filename');
    }
  }

  if (media.expiresAt !== undefined) {
    requireTimestamp(media.expiresAt, 'INVALID_MEDIA', 'media.expiresAt');
  }
  if (media.thumbnail !== undefined) {
    validateMediaRef(media.thumbnail, { segmentType: null, direction });
  }

  return { ok: true };
}

export function validateExtensions(extensions) {
  if (extensions === undefined || extensions === null) return {};
  if (!isObject(extensions)) fail('INVALID_EXTENSION', 'extensions 必须是对象', 'extensions');

  const result = {};
  for (const [key, entry] of Object.entries(extensions)) {
    const path = `extensions.${key}`;
    if (!EXTENSION_KEY.test(key)) {
      fail('INVALID_EXTENSION', `扩展键必须带命名空间：${key}`, path);
    }
    if (!isObject(entry)) fail('INVALID_EXTENSION', '扩展条目必须是对象', path);
    if (!isNonEmptyString(entry.description) || entry.description.trim().length < 2) {
      fail('INVALID_EXTENSION', '扩展条目必须写清 description', `${path}.description`);
    }
    if (!Object.prototype.hasOwnProperty.call(entry, 'value')) {
      fail('INVALID_EXTENSION', '扩展条目必须提供 value', `${path}.value`);
    }
    if (entry.visibility !== undefined && !VISIBILITIES.includes(entry.visibility)) {
      fail('INVALID_EXTENSION', `visibility 非法：${entry.visibility}`, `${path}.visibility`);
    }
    if (entry.schema !== undefined && !isNonEmptyString(entry.schema)) {
      fail('INVALID_EXTENSION', 'schema 必须是非空字符串', `${path}.schema`);
    }
    if (entry.docUrl !== undefined) {
      requireHttpUrl(entry.docUrl, 'INVALID_EXTENSION', `${path}.docUrl`);
    }
    if (entry.fallbackText !== undefined && typeof entry.fallbackText !== 'string') {
      fail('INVALID_EXTENSION', 'fallbackText 必须是字符串', `${path}.fallbackText`);
    }
    let serialized;
    try {
      serialized = JSON.stringify(entry);
      if (JSON.stringify(entry.value) === undefined) serialized = undefined;
    } catch {
      fail('INVALID_EXTENSION', '扩展条目必须能够序列化为 JSON', path);
    }
    if (serialized === undefined || Buffer.byteLength(serialized) > 32 * 1024) {
      fail('INVALID_EXTENSION', '扩展必须包含 JSON 值，且条目不得超过 32 KiB', path);
    }
    result[key] = { ...entry };
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) {
    fail('INVALID_EXTENSION', 'extensions 不得超过 128 KiB', 'extensions');
  }
  return result;
}

function validateCardBlock(block, path, direction) {
  if (!isObject(block)) fail('INVALID_SEGMENT', 'card.block 必须是对象', path);
  switch (block.type) {
    case 'text':
      if (typeof block.text !== 'string') fail('INVALID_SEGMENT', 'card.block.text 必填', `${path}.text`);
      break;
    case 'fields':
      if (!Array.isArray(block.fields)) fail('INVALID_SEGMENT', 'card.block.fields 必须是数组', `${path}.fields`);
      for (const [index, field] of block.fields.entries()) {
        if (!isObject(field) || !isNonEmptyString(field.label) || typeof field.value !== 'string') {
          fail('INVALID_SEGMENT', 'card.block.fields 项必须含 label/value', `${path}.fields[${index}]`);
        }
      }
      break;
    case 'image':
      validateMediaRef(block.media, { segmentType: 'image', direction });
      break;
    case 'divider':
      break;
    case 'link':
      requireHttpUrl(block.url, 'INVALID_SEGMENT', `${path}.url`);
      break;
    default:
      fail('INVALID_SEGMENT', `card.block 类型非法：${block.type}`, `${path}.type`);
  }
}

// 协议允许 audio/video 的 durationMs 写在段上；校验与 provider 都以 media.durationMs 为准。
function normalizeSegmentDuration(segment) {
  if (!isObject(segment) || !['audio', 'video'].includes(segment.type)) return segment;
  if (!Number.isInteger(segment.durationMs) || segment.durationMs < 0) return segment;
  if (!isObject(segment.media) || segment.media.durationMs !== undefined) return segment;
  return { ...segment, media: { ...segment.media, durationMs: segment.durationMs } };
}

function validateSegment(segment, path, direction = 'inbound') {
  switch (segment.type) {
    case 'text':
      if (typeof segment.text !== 'string') fail('INVALID_SEGMENT', 'text.text 必填', `${path}.text`);
      if (segment.format !== undefined && !TEXT_FORMATS.includes(segment.format)) {
        fail('INVALID_SEGMENT', 'text.format 不受支持', `${path}.format`);
      }
      break;
    case 'mention':
      if (segment.kind !== undefined && !MENTION_KINDS.includes(segment.kind)) {
        fail('INVALID_SEGMENT', `mention.kind 非法：${segment.kind}`, `${path}.kind`);
      }
      if (!isNonEmptyString(segment.userId)
        && !isNonEmptyString(segment.nativeId)
        && !isNonEmptyString(segment.name)) {
        fail('INVALID_SEGMENT', 'mention 至少要有 userId / nativeId / name', path);
      }
      break;
    case 'mention_all':
      if (segment.scope !== undefined && !['all', 'here'].includes(segment.scope)) {
        fail('INVALID_SEGMENT', `mention_all.scope 非法：${segment.scope}`, `${path}.scope`);
      }
      break;
    case 'image':
      validateMediaRef(segment.media, { segmentType: 'image', direction });
      if (segment.alt !== undefined && typeof segment.alt !== 'string') {
        fail('INVALID_SEGMENT', 'image.alt 必须是字符串', `${path}.alt`);
      }
      break;
    case 'video':
      validateMediaRef(segment.media, { segmentType: 'video', direction });
      break;
    case 'audio':
      validateMediaRef(segment.media, { segmentType: 'audio', direction });
      if (segment.audioKind !== undefined && !['voice', 'music'].includes(segment.audioKind)) {
        fail('INVALID_SEGMENT', `audio.audioKind 非法：${segment.audioKind}`, `${path}.audioKind`);
      }
      break;
    case 'file':
      validateMediaRef(segment.media, { segmentType: 'file', filename: segment.filename, direction });
      break;
    case 'sticker':
      if (!['face', 'sticker', 'emoji'].includes(segment.kind)) {
        fail('INVALID_SEGMENT', `sticker.kind 非法：${segment.kind}`, `${path}.kind`);
      }
      if (segment.media !== undefined) validateMediaRef(segment.media, { segmentType: 'sticker', direction });
      break;
    case 'location':
      if (typeof segment.latitude !== 'number' || segment.latitude < -90 || segment.latitude > 90) {
        fail('INVALID_SEGMENT', 'location.latitude 非法', `${path}.latitude`);
      }
      if (typeof segment.longitude !== 'number' || segment.longitude < -180 || segment.longitude > 180) {
        fail('INVALID_SEGMENT', 'location.longitude 非法', `${path}.longitude`);
      }
      break;
    case 'link':
      requireHttpUrl(segment.url, 'INVALID_SEGMENT', `${path}.url`);
      if (segment.thumbnail !== undefined) validateMediaRef(segment.thumbnail, { segmentType: null, direction });
      break;
    case 'card':
      if (!isNonEmptyString(segment.fallbackText)) {
        fail('INVALID_SEGMENT', 'card.fallbackText 必填', `${path}.fallbackText`);
      }
      if (segment.blocks !== undefined) {
        if (!Array.isArray(segment.blocks) || segment.blocks.length > 20) {
          fail('INVALID_SEGMENT', 'card.blocks 必须是最多 20 项的数组', `${path}.blocks`);
        }
        segment.blocks.forEach((block, index) => validateCardBlock(block, `${path}.blocks[${index}]`, direction));
      }
      if (segment.actions !== undefined) {
        if (!Array.isArray(segment.actions) || segment.actions.length > 10) {
          fail('INVALID_SEGMENT', 'card.actions 必须是最多 10 项的数组', `${path}.actions`);
        }
        for (const [index, action] of segment.actions.entries()) {
          if (!isObject(action) || !isNonEmptyString(action.id) || !isNonEmptyString(action.label)) {
            fail('INVALID_SEGMENT', 'card.action 必须含 id/label', `${path}.actions[${index}]`);
          }
        }
      }
      break;
    case 'custom':
      if (!isNonEmptyString(segment.platform)) fail('INVALID_SEGMENT', 'custom.platform 必填', `${path}.platform`);
      if (!isNonEmptyString(segment.schema) || !CUSTOM_SCHEMA.test(segment.schema)) {
        fail('INVALID_SEGMENT', 'custom.schema 必须形如 platform.name.v1', `${path}.schema`);
      }
      if (!isNonEmptyString(segment.description) || segment.description.trim().length < 2) {
        fail('INVALID_SEGMENT', 'custom.description 必填', `${path}.description`);
      }
      if (!isObject(segment.payload)) fail('INVALID_SEGMENT', 'custom.payload 必须是对象', `${path}.payload`);
      if (!isNonEmptyString(segment.fallbackText)) {
        fail('INVALID_SEGMENT', 'custom.fallbackText 必填', `${path}.fallbackText`);
      }
      if (segment.visibility !== undefined && !VISIBILITIES.includes(segment.visibility)) {
        fail('INVALID_SEGMENT', `custom.visibility 非法：${segment.visibility}`, `${path}.visibility`);
      }
      break;
    case 'unsupported':
      if (!isNonEmptyString(segment.nativeType) || !isNonEmptyString(segment.summary)) {
        fail('INVALID_SEGMENT', 'unsupported 必须含 nativeType/summary', path);
      }
      break;
    default:
      fail('INVALID_SEGMENT', `未知段类型：${segment.type}`, `${path}.type`);
  }

  if (segment.extensions !== undefined) {
    validateExtensions(segment.extensions);
  }
}

// 按目标渠道的出站能力应用降级策略：reject / text / drop。
export function applyFallbackSegments(segments, sendTypes, policy = 'reject') {
  const allowed = new Set(Array.isArray(sendTypes) ? sendTypes : ['text']);
  const result = [];
  const transformations = [];

  segments.forEach((segment, index) => {
    if (allowed.has(segment.type)) {
      result.push(segment);
      return;
    }
    if (policy === 'drop') {
      transformations.push({
        segmentIndex: index,
        from: segment.type,
        to: null,
        action: 'drop',
        reason: 'target capability has no segment type',
      });
      return;
    }
    if (policy === 'text') {
      const text = deriveText([segment]);
      result.push({ type: 'text', text });
      transformations.push({
        segmentIndex: index,
        from: segment.type,
        to: 'text',
        action: 'downgrade',
        reason: 'target capability has no segment type',
        text,
      });
      return;
    }
    return;
  });

  if (policy === 'reject') {
    const unsupported = segments.find((segment) => !allowed.has(segment.type));
    if (unsupported) {
      return { ok: false, code: 'UNSUPPORTED_CAPABILITY', segmentType: unsupported.type };
    }
    return { ok: true, segments: result, transformations };
  }

  if (result.length === 0) {
    return { ok: false, code: 'EMPTY_MESSAGE', segmentType: segments[0]?.type ?? null, transformations };
  }
  return { ok: true, segments: result, transformations };
}

// 入队预检与每次实际派发使用同一规则，避免在能力变化后原样发送已失去支持的内容。
// replyTo 同样按目标能力处理：支持则保留，reject 拒绝，text 前缀 fallbackText，drop 省略并留痕。
export function prepareAmsDelivery(
  { segments, extensions, replyTo = null },
  provider,
  policy = 'reject',
  { requireReplyNativeId = false, now = Date.now() } = {},
) {
  if (!FALLBACK_POLICIES.includes(policy)) return { ok: false, code: 'INVALID_OUTGOING' };
  const capabilities = provider.capabilities;
  const sendTypes = capabilities?.segments?.send ?? ['text'];
  const sendExtensions = new Set(capabilities?.extensions?.send ?? []);
  const replyModes = capabilities?.reply ?? {};
  const transformations = [];
  const delivered = [];
  let deliveredReplyTo;
  let replyText = null;

  if (replyTo !== undefined && replyTo !== null) {
    if (replyTo.mode === 'passive' && replyTo.expiresAt && Date.parse(replyTo.expiresAt) <= now) {
      return { ok: false, code: 'REPLY_CONTEXT_EXPIRED' };
    }
    if (replyModes[replyTo.mode] === true && (!requireReplyNativeId || replyTo.nativeMessageId)) {
      deliveredReplyTo = replyTo;
    } else {
      const canDowngrade = policy === 'text' && sendTypes.includes('text')
        && isNonEmptyString(replyTo.fallbackText);
      if (policy === 'reject' || (policy === 'text' && !canDowngrade)) {
        return { ok: false, code: 'UNSUPPORTED_CAPABILITY' };
      }
      transformations.push({
        field: 'replyTo',
        action: canDowngrade ? 'downgrade' : 'drop',
        reason: 'target does not support reply mode',
      });
      if (canDowngrade) replyText = { type: 'text', text: replyTo.fallbackText };
    }
  }

  function prepareExtensions(entries, path) {
    const kept = {};
    const texts = [];
    const validated = validateExtensions(entries);
    for (const key of Object.keys(validated).sort()) {
      const entry = validated[key];
      const privateValue = entry.visibility === 'private';
      if (!privateValue && sendExtensions.has(key)) {
        kept[key] = entry;
        continue;
      }
      const canDowngrade = !privateValue && policy === 'text' && sendTypes.includes('text')
        && isNonEmptyString(entry.fallbackText);
      if (policy === 'reject' || (!privateValue && policy === 'text' && !canDowngrade)) {
        return { ok: false, code: privateValue ? 'FORBIDDEN' : 'UNSUPPORTED_CAPABILITY' };
      }
      transformations.push({
        ...(privateValue ? {} : { field: `${path}.${key}` }),
        action: canDowngrade ? 'downgrade' : 'drop',
        reason: privateValue ? 'extension is private' : 'target does not support extension',
      });
      if (canDowngrade) texts.push({ type: 'text', text: entry.fallbackText });
    }
    return { ok: true, kept, texts };
  }

  for (const [index, segment] of segments.entries()) {
    if (!OUTBOUND_SEGMENT_TYPES.includes(segment?.type)) return { ok: false, code: 'UNSUPPORTED_SEGMENT' };
    const isCustom = segment.type === 'custom';
    if (isCustom && segment.visibility === 'private') {
      if (policy === 'reject') return { ok: false, code: 'FORBIDDEN' };
      transformations.push({ segmentIndex: index, from: 'custom', action: 'drop', reason: 'segment is private' });
      continue;
    }
    const matchesCustom = !isCustom
      || (segment.platform === (provider.amsPlatform ?? provider.id ?? provider.platform)
        && capabilities?.custom?.includes(segment.schema));
    const fallback = applyFallbackSegments([segment], matchesCustom ? sendTypes : [], policy);
    if (!fallback.ok && fallback.code !== 'EMPTY_MESSAGE') {
      return { ok: false, code: 'UNSUPPORTED_SEGMENT' };
    }
    transformations.push(...fallback.transformations.map((entry) => ({ ...entry, segmentIndex: index })));
    const result = fallback.segments?.[0];
    if (!result) continue;
    if (!sendTypes.includes(result.type)) return { ok: false, code: 'UNSUPPORTED_SEGMENT' };

    const extra = prepareExtensions(segment.extensions, `segments[${index}].extensions`);
    if (!extra.ok) return extra;
    const { extensions: _originalExtensions, ...content } = result;
    delivered.push({
      ...content,
      ...(Object.keys(extra.kept).length ? { extensions: extra.kept } : {}),
    }, ...extra.texts);
  }

  const extra = prepareExtensions(extensions, 'extensions');
  if (!extra.ok) return extra;
  delivered.push(...extra.texts);
  if (delivered.length === 0) return { ok: false, code: 'EMPTY_MESSAGE' };
  // AMS §8.1：平台无原生回复能力时，fallbackText 作为 text 段前缀，而不是悄悄丢掉引用关系。
  if (replyText) delivered.unshift(replyText);
  return {
    ok: true,
    segments: delivered,
    extensions: extra.kept,
    ...(deliveredReplyTo ? { replyTo: deliveredReplyTo } : {}),
    transformations,
  };
}

export function mediaFromSegments(segments) {
  if (!Array.isArray(segments)) return [];
  const media = [];
  for (const segment of segments) {
    if (!isObject(segment)) continue;
    if (['image', 'video', 'audio', 'file', 'sticker'].includes(segment.type) && segment.media) {
      media.push(segment.media);
    }
  }
  return media;
}

export function normalizeInboundSegments(segments, { direction = 'inbound' } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    fail('MISSING_SEGMENTS', 'segments 不能为空', 'segments');
  }

  return segments.map((segment, index) => {
    const path = `segments[${index}]`;
    if (!isObject(segment)) fail('INVALID_SEGMENT', '段必须是对象', path);

    if (!SEGMENT_TYPES.includes(segment.type)) {
      return {
        type: 'unsupported',
        nativeType: isNonEmptyString(segment.type) ? segment.type : 'unknown',
        summary: '[暂不支持的消息段]',
        ...(segment.extensions !== undefined ? { extensions: validateExtensions(segment.extensions) } : {}),
      };
    }

    // 入站草稿可携带平台自定义格式，统一输出按纯文本显示原正文。
    const normalized = segment.type === 'text' && segment.format !== undefined && !TEXT_FORMATS.includes(segment.format)
      ? { ...segment, format: 'plain' }
      : normalizeSegmentDuration(segment);
    validateSegment(normalized, path, direction);
    return normalized;
  });
}

export function validateOutboundSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    fail('INVALID_OUTGOING', 'segments 不能为空', 'segments');
  }

  return segments.map((segment, index) => {
    const path = `segments[${index}]`;
    if (!isObject(segment)) fail('INVALID_SEGMENT', '段必须是对象', path);
    if (!OUTBOUND_SEGMENT_TYPES.includes(segment.type)) {
      fail('UNSUPPORTED_SEGMENT', `出站不支持段类型：${segment.type}`, `${path}.type`);
    }
    const normalized = normalizeSegmentDuration(segment);
    validateSegment(normalized, path, 'outbound');
    return normalized;
  });
}

// Hub 的入站路径与 normalizeAmsMessage 共用同一套 replyTo / timestamp 校验，
// 避免协议层校验只在未被调用的函数里生效。
export function validateReplyTo(replyTo) {
  if (!isObject(replyTo)) fail('INVALID_REPLY', 'replyTo 必须是对象', 'replyTo');
  if (!isNonEmptyString(replyTo.messageId)) fail('INVALID_REPLY', 'replyTo.messageId 必填', 'replyTo.messageId');
  if (!REPLY_MODES.includes(replyTo.mode)) {
    fail('INVALID_REPLY', `replyTo.mode 非法：${replyTo.mode}`, 'replyTo.mode');
  }
  if (replyTo.nativeMessageId !== undefined && !isNonEmptyString(replyTo.nativeMessageId)) {
    fail('INVALID_REPLY', 'replyTo.nativeMessageId 必须是非空字符串', 'replyTo.nativeMessageId');
  }
  if (replyTo.fallbackText !== undefined && typeof replyTo.fallbackText !== 'string') {
    fail('INVALID_REPLY', 'replyTo.fallbackText 必须是字符串', 'replyTo.fallbackText');
  }
  if (replyTo.expiresAt !== undefined) {
    requireTimestamp(replyTo.expiresAt, 'INVALID_REPLY', 'replyTo.expiresAt');
  }
  return { ...replyTo };
}

export function normalizeAmsMessage({
  provider,
  accountId,
  draft,
  conversation,
  now = Date.now,
  createId = () => `msg_${randomUUID()}`,
} = {}) {
  if (!isObject(provider) || !isNonEmptyString(provider.id)) {
    fail('INVALID_PROVIDER', 'provider.id 必填');
  }
  if (!isNonEmptyString(accountId)) fail('INVALID_ACCOUNT', 'accountId 必填');
  if (!isObject(draft)) fail('INVALID_MESSAGE', 'draft 必须是对象');

  const nativeId = draft.nativeId ?? draft.messageId ?? draft.id;
  if (!isNonEmptyString(String(nativeId ?? ''))) {
    fail('MISSING_NATIVE_ID', 'nativeId 必填，拿不到就拒收');
  }

  const conv = draft.conversation ?? conversation;
  if (
    !isObject(conv)
    || !isNonEmptyString(conv.conversationId)
    || !isNonEmptyString(conv.nativeId)
    || !CONVERSATION_KINDS.includes(conv.kind)
  ) {
    fail('INVALID_CONVERSATION', 'conversation 必须含 conversationId/kind/nativeId');
  }
  if (conv.threadId === undefined) {
    fail('INVALID_CONVERSATION', 'conversation.threadId 必填（无则 null）');
  }
  const threadId = conv.threadId;
  if (threadId !== null && typeof threadId !== 'string') {
    fail('INVALID_CONVERSATION', 'conversation.threadId 必须是字符串或 null');
  }

  const direction = draft.direction ?? (draft.isSelf ? 'outbound' : 'inbound');
  if (!DIRECTIONS.includes(direction)) {
    fail('INVALID_DIRECTION', `direction 非法：${direction}`);
  }

  const senderDraft = draft.sender ?? { id: draft.senderId };
  if (!isObject(senderDraft)) fail('INVALID_SENDER', 'sender 必须是对象');
  const senderId = senderDraft.senderId ?? senderDraft.id;
  if (!isNonEmptyString(String(senderId ?? ''))) {
    fail('INVALID_SENDER', 'sender.senderId 必填');
  }
  const senderType = senderDraft.type ?? 'user';
  if (!SENDER_TYPES.includes(senderType)) {
    fail('INVALID_SENDER', `sender.type 非法：${senderType}`);
  }

  let segments;
  if (Array.isArray(draft.segments) && draft.segments.length > 0) {
    segments = normalizeInboundSegments(draft.segments, { direction });
  } else {
    const text = draft.messageStr ?? draft.text;
    if (!isNonEmptyString(text)) fail('MISSING_SEGMENTS', 'segments 与 messageStr 至少提供一个');
    segments = [{ type: 'text', text: String(text) }];
  }

  const extensions = validateExtensions(draft.extensions);
  const replyTo = draft.replyTo === undefined || draft.replyTo === null
    ? null
    : validateReplyTo(draft.replyTo);
  const occurredAt = draft.timestamp === undefined || draft.timestamp === null
    ? undefined
    : requireTimestamp(draft.timestamp, 'INVALID_TIMESTAMP', 'timestamp');

  const messageId = isNonEmptyString(draft.amsMessageId) ? draft.amsMessageId : createId();
  const isSelf = Boolean(draft.isSelf ?? senderDraft.isSelf ?? false);
  const receivedAt = new Date(now()).toISOString();

  return {
    protocolVersion: AMS_VERSION,
    messageId,
    nativeId: String(nativeId),
    direction,
    connectionId: `${provider.id}|${accountId}`,
    conversation: {
      conversationId: String(conv.conversationId),
      kind: conv.kind,
      nativeId: String(conv.nativeId),
      threadId,
      ...(isNonEmptyString(conv.title) ? { title: conv.title } : {}),
    },
    sender: {
      senderId: String(senderId),
      ...(isNonEmptyString(senderDraft.nativeId) ? { nativeId: String(senderDraft.nativeId) } : {}),
      ...(isNonEmptyString(senderDraft.name) ? { name: String(senderDraft.name) } : {}),
      isSelf,
      type: senderType,
    },
    segments,
    text: deriveText(segments),
    replyTo,
    ...(occurredAt === undefined ? {} : { occurredAt }),
    receivedAt,
    editedAt: null,
    extensions,
    rawRef: draft.rawRef ?? null,
  };
}

export function normalizeAmsOutgoing(input = {}) {
  if (!isObject(input)) fail('INVALID_OUTGOING', 'outgoing 必须是对象');

  const protocolVersion = input.protocolVersion ?? AMS_VERSION;
  if (protocolVersion !== AMS_VERSION) {
    fail('INVALID_OUTGOING', `protocolVersion 必须是 ${AMS_VERSION}`);
  }
  if (!isNonEmptyString(input.idempotencyKey)) {
    fail('INVALID_OUTGOING', 'idempotencyKey 必填', 'idempotencyKey');
  }
  if (
    !isObject(input.target)
    || !isNonEmptyString(input.target.connectionId)
    || !isNonEmptyString(input.target.conversationId)
  ) {
    fail('INVALID_OUTGOING', 'target 必须含 connectionId/conversationId', 'target');
  }
  if (!FALLBACK_POLICIES.includes(input.fallbackPolicy)) {
    fail('INVALID_OUTGOING', `fallbackPolicy 非法：${input.fallbackPolicy}`, 'fallbackPolicy');
  }

  const segments = validateOutboundSegments(input.segments);
  const replyTo = input.replyTo === undefined || input.replyTo === null
    ? undefined
    : validateReplyTo(input.replyTo);
  const extensions = input.extensions === undefined || input.extensions === null
    ? undefined
    : validateExtensions(input.extensions);
  const expiresAt = input.expiresAt === undefined || input.expiresAt === null
    ? undefined
    : requireTimestamp(input.expiresAt, 'INVALID_OUTGOING', 'expiresAt');
  for (const value of [expiresAt, replyTo?.expiresAt]) {
    if (value !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      fail('INVALID_OUTGOING', '时间必须使用 RFC3339 格式');
    }
  }

  return {
    protocolVersion: AMS_VERSION,
    idempotencyKey: input.idempotencyKey,
    target: {
      connectionId: input.target.connectionId,
      conversationId: input.target.conversationId,
    },
    segments,
    ...(replyTo === undefined ? {} : { replyTo }),
    fallbackPolicy: input.fallbackPolicy,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(extensions === undefined ? {} : { extensions }),
  };
}

export function validateAmsCapability(capability) {
  const problems = [];
  if (!isObject(capability)) return { ok: false, problems: ['capability 必须是对象'] };

  const chatTypes = capability.chatTypes;
  if (!Array.isArray(chatTypes) || chatTypes.length === 0) {
    problems.push('chatTypes 不能为空');
  } else {
    for (const type of chatTypes) {
      if (!CONVERSATION_KINDS.includes(type)) problems.push(`chatTypes 非法：${type}`);
    }
  }

  const segments = capability.segments;
  if (!isObject(segments)) {
    problems.push('segments 必填');
  } else {
    for (const key of ['receive', 'send']) {
      const list = segments[key];
      if (!Array.isArray(list)) {
        problems.push(`segments.${key} 必须是数组`);
        continue;
      }
      for (const type of list) {
        if (!SEGMENT_TYPES.includes(type)) problems.push(`segments.${key} 含未知段：${type}`);
        if (key === 'send' && type === 'unsupported') {
          problems.push('segments.send 不允许 unsupported');
        }
      }
    }
  }

  if (capability.reply !== undefined) {
    if (!isObject(capability.reply)) {
      problems.push('reply 必须是对象');
    } else {
      for (const mode of ['quote', 'thread', 'passive']) {
        if (capability.reply[mode] !== undefined && typeof capability.reply[mode] !== 'boolean') {
          problems.push(`reply.${mode} 必须是布尔值`);
        }
      }
    }
  }

  if (capability.maxTextLength !== undefined) {
    const limit = capability.maxTextLength;
    if (!isObject(limit) || !Number.isInteger(limit.value) || limit.value < 1) {
      problems.push('maxTextLength.value 必须是正整数');
    }
    if (!isObject(limit) || !TEXT_LENGTH_UNITS.includes(limit.unit)) {
      problems.push('maxTextLength.unit 必须是 codepoints/utf16/bytes');
    }
  }

  if (capability.custom !== undefined
    && (!Array.isArray(capability.custom) || capability.custom.some((value) => !CUSTOM_SCHEMA.test(value)))) {
    problems.push('custom 必须是完整 schema 名称数组');
  }
  if (capability.extensions !== undefined) {
    const send = capability.extensions?.send;
    if (!isObject(capability.extensions)
      || !Array.isArray(send) || send.some((key) => !EXTENSION_KEY.test(key))) {
      problems.push('extensions.send 必须是带命名空间的键名数组');
    }
  }

  if (capability.media !== undefined) {
    if (!isObject(capability.media)) {
      problems.push('media 必须是对象');
    } else {
      for (const [kind, spec] of Object.entries(capability.media)) {
        if (!isObject(spec) || !Number.isInteger(spec.maxBytes) || spec.maxBytes < 1) {
          problems.push(`media.${kind}.maxBytes 必须是正整数`);
        }
        if (!isObject(spec) || !Array.isArray(spec.mime) || spec.mime.length === 0) {
          problems.push(`media.${kind}.mime 必须是非空数组`);
        }
      }
    }
  }

  return { ok: problems.length === 0, problems };
}
