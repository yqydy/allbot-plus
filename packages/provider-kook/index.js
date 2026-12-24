// KOOK provider：官方 Bot Token + HTTP API v3 出站 + WebSocket 网关入站，无需公网回调。
import { defineProvider, deriveText, RISK, STATUS, WAY } from '../core/index.js';
import { cacheInboundUrl } from '../shared/inbound-media.js';
import { mediaBytes } from '../shared/outbound-media.js';
import { createKookAccounts } from './src/accounts.js';
import { createKookClient } from './src/client.js';

const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const MAX_TEXT_LENGTH = 8000;
const DEBUG = process.env.KOOK_DEBUG === '1';

function debugLog(...args) {
  if (DEBUG) console.log('[kook]', ...args);
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

function toTimestamp(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  return new Date(numeric).toISOString();
}

function httpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function attachmentOf(extra) {
  const attachments = extra?.attachments;
  if (Array.isArray(attachments)) return attachments[0] ?? null;
  if (attachments && typeof attachments === 'object') return attachments;
  return null;
}

function unsupported(type, summary) {
  return { type: 'unsupported', nativeType: String(type ?? 'unknown'), summary };
}

function mediaOf(url, extra = {}) {
  const safe = httpUrl(url);
  if (!safe) return null;
  const durationMs = Number.isInteger(extra.durationMs)
    ? extra.durationMs
    : (Number.isInteger(extra.duration) ? extra.duration : undefined);
  const filename = typeof extra.filename === 'string' && extra.filename !== ''
    ? extra.filename
    : (typeof extra.name === 'string' && extra.name !== '' ? extra.name : undefined);
  const mime = typeof extra.file_type === 'string' && extra.file_type.includes('/')
    ? extra.file_type.split(';')[0].trim()
    : undefined;
  return {
    kind: 'url',
    url: safe,
    ...(filename ? { filename } : {}),
    ...(mime ? { mime } : {}),
    ...(Number.isInteger(extra.width) ? { width: extra.width } : {}),
    ...(Number.isInteger(extra.height) ? { height: extra.height } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

// KOOK KMarkdown 的 @ 语法：用户 (met)id(met)、角色 (rol)id(rol)、频道 (chn)id(chn)。
// 用户 @ 映射为 AMS mention；角色/频道没有对应段，转成可读文本。
// 官方 KMarkdown 不声明图片语法，但实际客户端会发送 ![alt](url)、[img]url[/img]、
// <img src="url"> 等内联图片；这些 URL 归一化为 image 段，文本与 @ 保持原顺序。
function kmarkdownSegments(content, extra) {
  const info = extra?.kmarkdown ?? {};
  const users = new Map((info.mention_part ?? []).map((part) => [String(part.id ?? part.user_id), part]));
  const roles = new Map((info.mention_role_part ?? []).map((part) => [String(part.role_id ?? part.id), part]));
  const channels = new Map(
    (info.mention_channel_part ?? info.channel_part ?? []).map((part) => [String(part.channel_id ?? part.id), part]),
  );
  const text = String(content ?? '');
  const pattern = /\((met|rol|chn)\)([^()]+)\(\1\)|!\[([^\]]*)\]\(\s*(https?:\/\/[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|\[img(?:=[^\]]*)?\]\s*(https?:\/\/[^\[]+?)\s*\[\/img\]|<img\b[^>]*?\bsrc\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>/gi;
  const segments = [];
  const pushText = (value) => {
    if (value) segments.push({ type: 'text', text: value, format: 'markdown' });
  };

  let last = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    pushText(text.slice(last, match.index));
    if (!match[1]) {
      const url = match[4] ?? match[5] ?? match[6];
      const media = mediaOf(url);
      if (media) {
        const alt = match[3];
        segments.push({ type: 'image', media, ...(alt ? { alt } : {}) });
      } else {
        // URL 非法时保留原始写法，不丢文本。
        pushText(match[0]);
      }
      last = pattern.lastIndex;
      continue;
    }
    const kind = match[1].toLowerCase();
    const id = match[2];
    if (kind === 'met' && (id === 'all' || id === 'here')) {
      segments.push(id === 'here' ? { type: 'mention_all', scope: 'here' } : { type: 'mention_all' });
    } else if (kind === 'met') {
      const user = users.get(id);
      const name = user?.username || user?.full_name || user?.nickname || user?.name;
      segments.push({
        type: 'mention',
        kind: 'user',
        nativeId: id,
        ...(name ? { name: String(name) } : {}),
      });
    } else if (kind === 'rol') {
      const role = roles.get(id);
      segments.push({
        type: 'mention',
        kind: 'role',
        nativeId: id,
        ...(role?.name ? { name: String(role.name) } : {}),
      });
    } else {
      const channel = channels.get(id);
      segments.push({
        type: 'mention',
        kind: 'channel',
        nativeId: id,
        ...(channel?.name ? { name: String(channel.name) } : {}),
      });
    }
    last = pattern.lastIndex;
  }
  pushText(text.slice(last));
  return segments.length > 0 ? segments : [{ type: 'text', text: '', format: 'markdown' }];
}

function parseJsonPayload(value) {
  let current = value;
  for (let depth = 0; depth < 2; depth += 1) {
    if (typeof current === 'string') {
      const trimmed = current.trim();
      if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
      try {
        current = JSON.parse(trimmed);
      } catch {
        return null;
      }
    } else if (current && typeof current === 'object') {
      return current;
    } else {
      return null;
    }
  }
  return current && typeof current === 'object' ? current : null;
}

function filenameFromUrl(url) {
  try {
    const parsed = new URL(String(url));
    const base = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    const decoded = decodeURIComponent(base);
    return decoded || undefined;
  } catch {
    return undefined;
  }
}

// 卡片消息的 content 是 CardMessage JSON 字符串（官方文档 doc/cardmessage）。
// 只解析已知的卡片/模块/元素结构；未知结构继续向下寻找可识别的文本与图片。
function cardSegmentOf(d, payload) {
  const segments = [];
  const pushText = (value, format) => {
    if (typeof value !== 'string' || value === '') return;
    segments.push(format === 'markdown'
      ? { type: 'text', text: value, format: 'markdown' }
      : { type: 'text', text: value });
  };
  const pushKmarkdown = (value) => {
    if (typeof value !== 'string' || value === '') return;
    for (const segment of kmarkdownSegments(value, d?.extra)) {
      if (segment?.type === 'text' && segment.text === '') continue;
      segments.push(segment);
    }
  };
  const pushImage = (node) => {
    const candidates = [node?.src, node?.url, node?.imageUrl, node?.image_url, node?.fallbackUrl];
    for (const candidate of candidates) {
      const media = mediaOf(candidate);
      if (!media) continue;
      const alt = typeof node?.alt === 'string' && node.alt !== '' ? node.alt : undefined;
      segments.push({ type: 'image', media, ...(alt ? { alt } : {}) });
      return true;
    }
    return false;
  };

  function walkText(node) {
    if (typeof node === 'string') {
      pushText(node);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walkText(item);
      return;
    }
    if (node.type === 'kmarkdown') {
      pushKmarkdown(node.content);
      return;
    }
    if (node.type === 'paragraph') {
      walk(node.fields ?? []);
      return;
    }
    if (typeof node.content === 'string') pushText(node.content);
  }

  function walk(node) {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const type = typeof node.type === 'string' ? node.type.toLowerCase() : '';
    switch (type) {
      case 'card':
        walk(node.modules ?? []);
        return;
      case 'header':
        walkText(node.text);
        return;
      case 'section':
        walkText(node.text);
        if (node.accessory) walk(node.accessory);
        return;
      case 'context':
      case 'image-group':
      case 'container':
      case 'paragraph':
        walk(node.elements ?? node.fields ?? []);
        return;
      case 'image':
        pushImage(node);
        return;
      case 'plain-text':
      case 'kmarkdown':
        walkText(node);
        return;
      case 'file': {
        const media = mediaOf(node.src);
        if (!media) return;
        const filename = (typeof node.title === 'string' && node.title !== '' ? node.title : undefined)
          ?? filenameFromUrl(media.url)
          ?? 'file';
        segments.push({ type: 'file', media: { ...media, filename }, filename });
        return;
      }
      case 'video': {
        const media = mediaOf(node.src);
        if (media) segments.push({ type: 'video', media });
        return;
      }
      case 'audio': {
        const media = mediaOf(node.src);
        if (media) segments.push({ type: 'audio', media });
        return;
      }
      case 'action-group':
      case 'button':
      case 'divider':
      case 'countdown':
      case 'invite':
        return;
      default:
        // 未知模块/元素：继续向下寻找可识别内容；完全不认识的才会在调用处降级。
        if (Array.isArray(node.modules)) walk(node.modules);
        if (Array.isArray(node.elements)) walk(node.elements);
        if (Array.isArray(node.fields)) walk(node.fields);
        if (node.accessory) walk(node.accessory);
        if (node.text && typeof node.text === 'object') walk(node.text);
    }
  }

  walk(payload);
  return segments;
}

function cardPayloadOf(d) {
  for (const candidate of [d?.content, d?.extra?.card, d?.extra?.content]) {
    const parsed = parseJsonPayload(candidate);
    if (parsed) return parsed;
  }
  return null;
}

function segmentOf(d) {
  const attachment = attachmentOf(d?.extra);
  const content = d?.content;

  switch (d?.type) {
    case 1:
      return { type: 'text', text: String(content ?? '') };
    case 9:
      return kmarkdownSegments(content, d?.extra);
    case 2: {
      const media = mediaOf(attachment?.url ?? content, attachment ?? {});
      return media
        ? { type: 'image', media }
        : unsupported(d.type, '[图片 URL 无效]');
    }
    case 3: {
      const media = mediaOf(attachment?.url ?? content, attachment ?? {});
      return media
        ? { type: 'video', media }
        : unsupported(d.type, '[视频 URL 无效]');
    }
    case 4: {
      const url = httpUrl(attachment?.url ?? content);
      if (!url) return unsupported(d.type, '[文件 URL 无效]');
      const filename = attachment?.name ? String(attachment.name) : undefined;
      return {
        type: 'file',
        media: { kind: 'url', url, ...(filename ? { filename } : {}) },
        ...(filename ? { filename } : {}),
      };
    }
    case 8: {
      const media = mediaOf(attachment?.url ?? content, attachment ?? {});
      return media
        ? { type: 'audio', media, audioKind: 'voice' }
        : unsupported(d.type, '[音频 URL 无效]');
    }
    case 10: {
      const payload = cardPayloadOf(d);
      const segments = payload ? cardSegmentOf(d, payload) : [];
      if (segments.length > 0) return segments;
      // 有些卡片事件把图片放在 extra.attachments 中，作为兜底再识别一次。
      if (attachment) {
        const attachmentKind = String(attachment.type ?? '').toLowerCase();
        const attachmentMime = String(attachment.file_type ?? attachment.content_type ?? '');
        if (attachmentKind === 'image' || attachmentMime.startsWith('image/')) {
          const media = mediaOf(attachment.url, attachment);
          if (media) {
            return {
              type: 'image',
              media,
              ...(typeof attachment.name === 'string' && attachment.name !== '' ? { alt: attachment.name } : {}),
            };
          }
        }
      }
      return unsupported(d.type, '[卡片消息]');
    }
    case 12:
      return unsupported(d.type, '[道具消息]');
    default:
      return unsupported(d?.type, '[暂不支持的消息类型]');
  }
}

const INBOUND_URL_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);
const INBOUND_MEDIA_TIMEOUT_MS = 5_000;
const INBOUND_MEDIA_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AllBot/0.1';

// KOOK 的 img.kookapp.cn 对浏览器 Referer（本地控制台）返回 403，直接透传外链会显示裂图；
// 入站先把 URL 媒体下载到 AllBot 上传存储（uploadId），页面通过同源代理稳定预览。
// 下载失败时保留原 URL，不丢消息。
function createInboundMediaFetch(fetchImpl) {
  const state = { host: '', reason: '' };
  const mediaFetch = async (url, init = {}) => {
    try {
      state.host = new URL(String(url)).host;
    } catch {
      state.host = '';
    }
    // 明确不带 Referer / Origin：带本地控制台 Referer 请求 KOOK CDN 会被 403 热链保护。
    const headers = {
      'user-agent': INBOUND_MEDIA_USER_AGENT,
      accept: 'image/*,video/*,audio/*,application/octet-stream,*/*;q=0.8',
    };
    try {
      const response = await fetchImpl(url, { ...init, headers });
      if (!response?.ok) {
        state.reason = `HTTP ${response?.status ?? 'unknown'}`;
      } else {
        const length = Number(response.headers?.get?.('content-length'));
        if (Number.isFinite(length) && length > 8 * 1024 * 1024) {
          state.reason = `内容过大（${length} 字节）`;
        }
      }
      return response;
    } catch (error) {
      state.reason = error?.message ?? '网络错误';
      throw error;
    }
  };
  return { fetch: mediaFetch, state };
}

function logInboundMediaFailure(logger, type, state) {
  const reason = state?.reason || '平台 URL 无法下载或保存';
  const where = state?.host ? ` ${state.host}` : '';
  const message = `kook 入站${type}媒体缓存失败${where}：${reason}；保留原 URL`;
  try {
    if (typeof logger?.warn === 'function') logger.warn(message);
    else if (typeof logger?.error === 'function') logger.error(message);
  } catch {
    // 日志失败不影响消息投递
  }
}

async function persistInboundMedia(segments, fetchImpl, logger) {
  // 同一事件里重复出现同一 URL 只下载一次。
  const cacheByUrl = new Map();
  return Promise.all(segments.map(async (segment) => {
    if (!INBOUND_URL_MEDIA_TYPES.has(segment?.type)) return segment;
    const media = segment.media;
    if (media?.kind !== 'url' || !media.url) return segment;
    let pending = cacheByUrl.get(media.url);
    if (!pending) {
      const { fetch, state } = createInboundMediaFetch(fetchImpl);
      pending = cacheInboundUrl({
        url: media.url,
        mime: media.mime,
        filename: media.filename ?? segment.filename ?? filenameFromUrl(media.url),
        width: media.width,
        height: media.height,
        fetchImpl: fetch,
        timeoutMs: INBOUND_MEDIA_TIMEOUT_MS,
      }).then((cached) => ({ cached, state }));
      cacheByUrl.set(media.url, pending);
    }
    const { cached, state } = await pending;
    if (cached) return { ...segment, media: cached };
    logInboundMediaFailure(logger, segment.type, state);
    return segment;
  }));
}

function toDraft(d, botId) {
  if (!d || typeof d !== 'object') return null;
  // 系统消息不是聊天内容；其他机器人消息跳过，避免两个机器人互回。
  if (d.type === 255) {
    debugLog('skip system', d.msg_id);
    return null;
  }
  const isSelf = String(d.author_id ?? '') === String(botId ?? '');
  if (!isSelf && d.extra?.author?.bot === true) {
    debugLog('skip bot', d.author_id, d.msg_id);
    return null;
  }

  const isPerson = d.channel_type === 'PERSON';
  const parsed = segmentOf(d);
  const segments = Array.isArray(parsed) ? parsed : [parsed];
  const name = d.extra?.author?.nickname || d.extra?.author?.username || '';

  return {
    messageId: d.msg_id,
    messageType: isPerson ? 'dm' : 'group',
    // 私聊：对方发来时会话是 author_id；自己发出时会话是 target_id（接收方）。
    sessionId: isPerson
      ? String((isSelf ? d.target_id : d.author_id) ?? '')
      : String(d.target_id ?? ''),
    sender: {
      id: String(d.author_id ?? ''),
      ...(name ? { name: String(name) } : {}),
    },
    messageStr: deriveText(segments),
    segments,
    segmentsFormat: 'ams',
    // AMS §17.3：自身消息按 outbound 入库并展示；core 不会对它自动回复。
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    timestamp: toTimestamp(d.msg_timestamp),
    raw: d,
  };
}

function splitText(text) {
  const points = Array.from(String(text ?? ''));
  if (points.length <= MAX_TEXT_LENGTH) return [points.join('')];
  const chunks = [];
  for (let index = 0; index < points.length; index += MAX_TEXT_LENGTH) {
    chunks.push(points.slice(index, index + MAX_TEXT_LENGTH).join(''));
  }
  return chunks;
}

function mentionMarkdown(segment) {
  if (segment?.type === 'mention_all') {
    return segment.scope === 'here' ? '(met)here(met)' : '(met)all(met)';
  }
  if (segment?.type !== 'mention') return null;
  const kind = ['user', 'role', 'channel'].includes(segment.kind) ? segment.kind : 'user';
  const id = segment.nativeId ?? (kind === 'user' ? segment.userId : undefined);
  if (kind === 'channel') {
    if (id) return `(chn)${id}(chn)`;
    return segment.name ? `#${segment.name}` : null;
  }
  if (kind === 'role') {
    if (id) return `(rol)${id}(rol)`;
    return segment.name ? `@${segment.name}` : null;
  }
  if (id) return `(met)${id}(met)`;
  return segment.name ? `@${segment.name}` : null;
}

export function createKookProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  const inboundQueues = new Map();
  const guildByChannel = new Map();
  const logger = deps.logger ?? { error() {} };
  const reconnectBaseMs = deps.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = deps.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const random = deps.random ?? Math.random;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function buildClient(account) {
    return createKookClient({
      account,
      fetchImpl,
      WebSocketImpl: deps.WebSocketImpl,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.heartbeatMs !== undefined ? { heartbeatMs: deps.heartbeatMs } : {}),
      ...(deps.helloTimeoutMs !== undefined ? { helloTimeoutMs: deps.helloTimeoutMs } : {}),
      ...(deps.pongTimeoutMs !== undefined ? { pongTimeoutMs: deps.pongTimeoutMs } : {}),
    });
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, buildClient(resolveAccount(accountId)));
    }
    return clients.get(accountId);
  }

  const accountApi = createKookAccounts({
    accounts,
    clientFor,
    createClient: buildClient,
    forgetClient: (accountId) => clients.delete(accountId),
    now: deps.now ?? Date.now,
    probeTimeoutMs: deps.probeTimeoutMs,
  });

  function queueInbound(accountId, botId, body, emit) {
    if (body?.extra?.guild_id && body?.target_id) {
      guildByChannel.set(String(body.target_id), String(body.extra.guild_id));
    }
    let draft;
    try {
      draft = toDraft(body, botId);
    } catch (error) {
      logger.error('kook 入站消息解析失败', error);
      return;
    }
    if (!draft) return;
    debugLog(
      'draft',
      draft.messageId,
      draft.messageType,
      draft.sessionId,
      draft.direction,
      draft.segments.map((segment) => segment.type).join(','),
    );
    const previous = inboundQueues.get(accountId) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        const segments = await persistInboundMedia(draft.segments, fetchImpl, logger);
        await emit({ ...draft, segments });
      })
      .catch((error) => logger.error('kook 入站消息处理失败', error));
    inboundQueues.set(accountId, next);
  }

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const targetId = peer?.id;
    if (!targetId) return { ok: false, error: '缺少会话 ID', retryable: false, code: 'MISSING_CHAT_ID' };
    const messageType = peer?.messageType === 'group' ? 'group' : 'dm';
    const quote = outgoing?.replyTo?.nativeMessageId ?? outgoing?.replyTo?.messageId;
    const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
    const client = clientFor(accountId);

    let pending = '';
    let pendingMarkdown = false;
    let pendingMention = false;
    let sentAny = false;
    let last = { ok: true };

    const flush = async () => {
      if (pending === '') return true;
      const text = pending;
      const useMarkdown = pendingMarkdown;
      pending = '';
      pendingMarkdown = false;
      pendingMention = false;
      for (const chunk of splitText(text)) {
        last = await client.sendMessage({
          messageType,
          targetId,
          content: chunk,
          type: useMarkdown ? 9 : 1,
          ...(!sentAny && quote ? { quote } : {}),
          signal,
        });
        sentAny = true;
        if (!last.ok) return false;
      }
      return true;
    };

    for (const segment of segments) {
      if (segment?.type === 'mention' || segment?.type === 'mention_all') {
        const snippet = mentionMarkdown(segment);
        if (!snippet) {
          return {
            ok: false,
            error: 'KOOK 提及缺少平台 ID 或名称',
            code: 'UNSUPPORTED_SEGMENT',
            retryable: false,
          };
        }
        // mention 必须走 KMarkdown；已有纯文本先单独发出，避免改变其格式。
        if (pending !== '' && !pendingMarkdown) {
          if (!(await flush())) return last;
        }
        pendingMarkdown = true;
        pendingMention = true;
        pending += snippet;
        continue;
      }
      if (segment?.type === 'text') {
        const markdown = segment.format === 'markdown';
        // 纯文本与 KMarkdown 的格式不同，不能合并成一条改变格式；格式切换时先发出去。
        // 但 mention 后面的正文要保持同一条 KMarkdown，保证 @ 与正文连在一起。
        if (pending !== '' && pendingMarkdown !== markdown && !pendingMention) {
          if (!(await flush())) return last;
        }
        if (pending === '') {
          pendingMarkdown = markdown;
          pendingMention = false;
        }
        pending += String(segment.text ?? '');
        continue;
      }
      if (segment?.type === 'image') {
        if (!(await flush())) return last;
        const resolved = await mediaBytes(segment.media, { fetchImpl, ...(signal ? { signal } : {}) });
        if (!resolved.ok) return resolved;
        const uploaded = await client.uploadAsset({
          bytes: resolved.bytes,
          filename: resolved.filename ?? segment.media?.filename ?? segment.filename ?? 'image.png',
          mime: resolved.mime ?? segment.media?.mime ?? 'application/octet-stream',
          signal,
        });
        if (!uploaded.ok) return uploaded;
        last = await client.sendMessage({
          messageType,
          targetId,
          content: uploaded.url,
          type: 2,
          ...(!sentAny && quote ? { quote } : {}),
          signal,
        });
        sentAny = true;
        if (!last.ok) return last;
        continue;
      }
      return {
        ok: false,
        error: `KOOK 暂不支持该消息段出站：${segment?.type ?? 'unknown'}`,
        code: 'UNSUPPORTED_SEGMENT',
        retryable: false,
      };
    }

    if (!(await flush())) return last;
    return last;
  }

  const MAX_GUILD_MEMBER_PAGES = 10;

  async function fetchGuildMembers(client, guildId) {
    const users = [];
    let truncated = false;
    for (let page = 1; page <= MAX_GUILD_MEMBER_PAGES; page += 1) {
      const result = await client.listGuildMembers({ guildId, page, pageSize: 100 });
      const items = Array.isArray(result?.items) ? result.items : [];
      users.push(...items);
      const total = Number(result?.meta?.page_total ?? 0);
      if (items.length < 100 || (total > 0 && page >= total)) {
        return { users, truncated: false };
      }
      if (page === MAX_GUILD_MEMBER_PAGES) truncated = true;
    }
    return { users, truncated };
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group') {
      return { users: [], roles: [], special: [] };
    }
    const channelId = String(peer.id ?? '');
    if (!channelId) {
      return { users: [], roles: [], special: ['all', 'here'] };
    }

    const client = clientFor(accountId);
    try {
      let guildId = guildByChannel.get(channelId);
      if (!guildId) {
        const view = await client.getChannelView({ targetId: channelId });
        if (view?.guild_id) {
          guildId = String(view.guild_id);
          guildByChannel.set(channelId, guildId);
        }
      }
      if (!guildId) {
        return { users: [], roles: [], special: ['all', 'here'] };
      }

      const [{ users: members, truncated }, roles] = await Promise.all([
        fetchGuildMembers(client, guildId),
        client.listGuildRoles({ guildId }),
      ]);
      return {
        users: members.map((user) => ({
          id: String(user.id),
          name: String(user.nickname || user.username || user.id),
          ...(user.avatar ? { avatar: String(user.avatar) } : {}),
          ...(user.bot ? { bot: true } : {}),
        })),
        roles: (roles?.items ?? [])
          .filter((role) => Number(role.role_id) !== 0)
          .map((role) => ({ id: String(role.role_id), name: String(role.name) })),
        special: ['all', 'here'],
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      logger.error('kook 读取成员/角色失败', error);
      return {
        users: [],
        roles: [],
        special: ['all', 'here'],
        error: 'DIRECTORY_UNAVAILABLE',
        message: error?.message ?? '读取 KOOK 成员失败',
      };
    }
  }

  return [defineProvider({
    id: 'kook',
    label: 'KOOK',
    platform: 'KOOK',
    way: WAY.official,
    access: { type: 'websocket', capabilities: ['websocket'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: 'KOOK 开放平台 HTTP API v3 + WebSocket 网关（developer.kookapp.cn）',
    login: { kind: 'credentials', hint: 'KOOK 开发者中心 → 应用 → 机器人 → Bot Token' },
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: { inbound: ['image', 'video', 'audio', 'file'], outbound: ['image'] },
      segments: {
        receive: ['text', 'mention', 'mention_all', 'image', 'video', 'audio', 'file', 'unsupported'],
        send: ['text', 'mention', 'mention_all', 'image'],
      },
      mentions: { users: true, all: true, here: true, requiresGroup: false },
      reply: { quote: true, thread: false, passive: false },
      maxTextLength: { value: MAX_TEXT_LENGTH, unit: 'codepoints' },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: accountApi.describe,
      status: accountApi.status,
      configPath: accountApi.configPath,
      logout: accountApi.logout,
      login: accountApi.login,
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        if (typeof account.token !== 'string' || account.token.trim() === '') {
          throw new Error('KOOK 账号缺少 Bot Token');
        }

        const client = clientFor(accountId);
        let attempt = 0;

        while (!signal.aborted) {
          let botId = client.getBotId();
          if (!botId) {
            try {
              const me = await client.loadMe({ signal });
              botId = me?.id;
              if (!botId) throw new Error('KOOK /user/me 未返回 id');
              debugLog('loadMe', botId);
            } catch (error) {
              if (signal.aborted) return;
              if (error?.authFailed) {
                throw new Error(`KOOK 鉴权失败：${error.message}；检查 Bot Token`);
              }
              logger.error('kook 获取机器人信息失败', error);
              attempt += 1;
              await sleep(Math.min(reconnectBaseMs * 2 ** (attempt - 1) + random() * 500, reconnectMaxMs), signal);
              continue;
            }
          }

          let outcome;
          try {
            const resume = Boolean(client.sessionId?.() && client.lastSn?.() > 0);
            outcome = await client.connect({
              signal,
              resume,
              onEvent: (body) => queueInbound(accountId, botId, body, emit),
            });
          } catch (error) {
            if (signal.aborted) return;
            if (error?.authFailed) {
              throw new Error(`KOOK 鉴权失败：${error.message}；检查 Bot Token`);
            }
            logger.error('kook 连接失败', error);
            outcome = { opened: false };
          }
          if (signal.aborted) return;
          debugLog('connect outcome', outcome?.opened, outcome?.authenticated, outcome?.error?.message ?? '');

          if (outcome?.authFailed) {
            throw new Error(`KOOK 鉴权失败：${outcome.error?.message ?? '检查 Bot Token'}`);
          }
          if (outcome?.authenticated) attempt = 0;

          attempt += 1;
          const delay = Math.min(
            reconnectBaseMs * 2 ** (attempt - 1) + random() * 500,
            reconnectMaxMs,
          );
          await sleep(delay, signal);
        }
      },
    },
    outbound: {
      send: sendOutgoing,
      async sendText(accountId, peer, message, signal) {
        return sendOutgoing(accountId, peer, {
          segments: [{ type: 'text', text: String(message?.text ?? '') }],
          text: String(message?.text ?? ''),
        }, signal);
      },
    },
  })];
}
