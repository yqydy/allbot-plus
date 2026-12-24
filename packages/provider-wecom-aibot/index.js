// 企业微信智能机器人 provider：官方 WebSocket 长连接，无需公网回调。
import { createDecipheriv } from 'node:crypto';

import { defineProvider, deriveText, RISK, STATUS, WAY } from '../core/index.js';
import { mediaBytes } from '../shared/outbound-media.js';
import { saveInboundBytes } from '../shared/inbound-media.js';
import { createQuoteSegment, isQuoteSchema, quoteBlockText } from '../shared/quote.js';

function escapeMarkdown(value) {
  return String(value).replace(/([\\`*_{}\[\]()#!>|~])/g, '\\$&');
}
import { createWecomAibotAccounts } from './src/accounts.js';
import { createWecomAibotClient } from './src/client.js';

const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;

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
  return new Date(numeric < 1e12 ? numeric * 1000 : numeric).toISOString();
}

function unsupported(type, summary) {
  return { type: 'unsupported', nativeType: String(type ?? 'unknown'), summary };
}

function sniffImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return null;
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) {
    return 'image/png';
  }
  if (bytes.subarray(0, 6).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

// 企业微信智能机器人媒体是 AES-256-CBC：key 为 base64 的 32 字节，IV 取 key 前 16 字节，
// PKCS#7 填充按 32 字节块，和官方 SDK 的 decryptFile 一致。
function decryptAibotMedia(buffer, aesKey) {
  const key = Buffer.from(String(aesKey), 'base64');
  if (key.length !== 32) throw new Error('aeskey 长度非法');
  const decipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(buffer), decipher.final()]);
  const pad = decrypted[decrypted.length - 1];
  if (pad < 1 || pad > 32 || pad > decrypted.length) throw new Error('padding 非法');
  for (let index = decrypted.length - pad; index < decrypted.length; index += 1) {
    if (decrypted[index] !== pad) throw new Error('padding 不一致');
  }
  return decrypted.subarray(0, decrypted.length - pad);
}

async function mediaFromContent(kind, content, { fetchImpl, filename } = {}) {
  const url = content?.url;
  if (!url) return null;
  let encrypted;
  try {
    const response = await fetchImpl(url, {
      ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? { signal: AbortSignal.timeout(10_000) }
        : {}),
    });
    if (!response?.ok) return null;
    encrypted = Buffer.from(await response.arrayBuffer());
  } catch {
    return null;
  }
  let bytes = encrypted;
  if (content?.aeskey) {
    try {
      bytes = decryptAibotMedia(encrypted, content.aeskey);
    } catch {
      return null;
    }
  }
  const mime = kind === 'image'
    ? (sniffImageMime(bytes) ?? 'image/jpeg')
    : (kind === 'video' ? 'video/mp4' : 'application/octet-stream');
  return saveInboundBytes({
    bytes,
    mime,
    filename,
    maxBytes: 20 * 1024 * 1024,
  });
}

async function segmentsOf(body, mediaDeps) {
  switch (body?.msgtype) {
    case 'text':
      return [{ type: 'text', text: String(body.text?.content ?? '') }];
    case 'voice':
      return [{ type: 'text', text: String(body.voice?.content ?? '') }];
    case 'mixed': {
      const items = Array.isArray(body.mixed?.msg_item) ? body.mixed.msg_item : [];
      const segments = [];
      for (const item of items) {
        if (item?.msgtype === 'text') {
          segments.push({ type: 'text', text: String(item.text?.content ?? '') });
          continue;
        }
        const media = await mediaFromContent('image', item?.image, mediaDeps);
        segments.push(media
          ? { type: 'image', media }
          : unsupported('image', '[图文混排图片下载失败]'));
      }
      return segments;
    }
    case 'image': {
      const media = await mediaFromContent('image', body.image, mediaDeps);
      return media ? [{ type: 'image', media }] : [unsupported('image', '[图片下载或解密失败]')];
    }
    case 'file': {
      const filename = body.file?.filename ?? body.file?.name ?? 'file';
      const media = await mediaFromContent('file', body.file, { ...mediaDeps, filename });
      return media
        ? [{ type: 'file', media, filename: String(filename) }]
        : [unsupported('file', '[文件下载或解密失败]')];
    }
    case 'video': {
      const media = await mediaFromContent('video', body.video, mediaDeps);
      return media ? [{ type: 'video', media }] : [unsupported('video', '[视频下载或解密失败]')];
    }
    default:
      return [unsupported(body?.msgtype, '[暂不支持的消息段]')];
  }
}

// 官方回调的 body.quote 带被引用内容，但没有消息 ID 和发送者，只能作为引用摘要保留。
function quoteTextOf(quote) {
  switch (quote?.msgtype) {
    case 'text':
      return String(quote.text?.content ?? '');
    case 'voice':
      return String(quote.voice?.content ?? '');
    case 'mixed':
      return (Array.isArray(quote.mixed?.msg_item) ? quote.mixed.msg_item : [])
        .map((item) => (item?.msgtype === 'text' ? String(item.text?.content ?? '') : '[图片]'))
        .join(' ');
    case 'image':
      return '[图片]';
    case 'file':
      return quote.file?.filename ? `[文件 ${quote.file.filename}]` : '[文件]';
    case 'video':
      return '[视频]';
    default:
      return quote?.msgtype ? `[${quote.msgtype}]` : '';
  }
}

async function toDraft(body, mediaDeps) {
  const quoteText = body?.quote ? quoteTextOf(body.quote) : '';
  const segments = [
    ...(quoteText
      ? [createQuoteSegment({ providerId: 'wecom_aibot', senderName: '', text: quoteText })]
      : []),
    ...(await segmentsOf(body, mediaDeps)),
  ];
  const isGroup = body?.chattype === 'group';
  const senderId = String(body?.from?.userid ?? '');

  return {
    messageId: body?.msgid,
    messageType: isGroup ? 'group' : 'dm',
    sessionId: isGroup ? String(body?.chatid ?? '') : senderId,
    sender: { id: senderId, nativeId: senderId },
    messageStr: deriveText(segments) ?? `[${body?.msgtype ?? '消息'}]`,
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction: 'inbound',
    isSelf: false,
    threadId: null,
    timestamp: toTimestamp(body?.create_time),
    raw: body,
  };
}

export function createWecomAibotProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  const inboundQueues = new Map();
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
    return createWecomAibotClient({
      account,
      WebSocketImpl: deps.WebSocketImpl,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.heartbeatMs !== undefined ? { heartbeatMs: deps.heartbeatMs } : {}),
      ...(deps.ackTimeoutMs !== undefined ? { ackTimeoutMs: deps.ackTimeoutMs } : {}),
    });
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, buildClient(resolveAccount(accountId)));
    }
    return clients.get(accountId);
  }

  const accountApi = createWecomAibotAccounts({
    accounts,
    clientFor,
    createClient: buildClient,
    forgetClient: (accountId) => clients.delete(accountId),
    now: deps.now ?? Date.now,
    probeTimeoutMs: deps.probeTimeoutMs,
  });

  function queueInbound(accountId, body, emit) {
    const previous = inboundQueues.get(accountId) ?? Promise.resolve();
    const next = previous
      .then(async () => emit(await toDraft(body, { fetchImpl })))
      .catch((error) => logger.error('wecom_aibot 入站消息处理失败', error));
    inboundQueues.set(accountId, next);
  }

  function sendText(accountId, peer, text, signal) {
    if (!text) return { ok: false, error: '空文本', retryable: false };
    if (!peer?.id) return { ok: false, error: '缺少会话 ID', retryable: false, code: 'MISSING_CHAT_ID' };
    return clientFor(accountId).sendMarkdown({ chatid: peer.id, content: text, signal });
  }

  const MEDIA_TYPE = { image: 'image', video: 'video', audio: 'voice', file: 'file' };

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const chatid = peer?.id;
    if (!chatid) return { ok: false, error: '缺少会话 ID', retryable: false, code: 'MISSING_CHAT_ID' };
    const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
    const client = clientFor(accountId);
    let pending = '';
    let last = { ok: true };

    const flush = async () => {
      if (pending === '') return true;
      const text = pending;
      pending = '';
      last = await client.sendMarkdown({ chatid, content: text, signal });
      return last.ok;
    };

    for (const segment of segments) {
      if (segment?.type === 'text') {
        pending += String(segment.text ?? '');
        continue;
      }
      if (segment?.type === 'custom' && isQuoteSchema(segment.schema)) {
        // markdown 客户端会把第三方引用原文里的链接/图片语法当活内容渲染，发前转义。
        pending += escapeMarkdown(quoteBlockText(segment));
        continue;
      }
      if (segment?.type === 'link') {
        pending += segment.title ? `${segment.title} ${segment.url}` : String(segment.url ?? '');
        continue;
      }
      if (['image', 'video', 'audio', 'file'].includes(segment?.type)) {
        if (!(await flush())) return last;
        const resolved = await mediaBytes(segment.media, {
          fetchImpl,
          ...(signal ? { signal } : {}),
        });
        if (!resolved.ok) return resolved;
        const type = MEDIA_TYPE[segment.type];
        const uploaded = await client.uploadMedia({
          bytes: resolved.bytes,
          type,
          filename: resolved.filename ?? segment.filename ?? segment.media?.filename ?? type,
          signal,
        });
        if (!uploaded.ok) return uploaded;
        last = await client.sendMedia({
          chatid,
          msgtype: type,
          mediaId: uploaded.mediaId,
          ...(segment.caption ? { title: segment.caption, description: segment.caption } : {}),
        });
        if (!last.ok) return last;
        continue;
      }
      return {
        ok: false,
        error: `企业微信智能机器人暂不支持该消息段出站：${segment?.type ?? 'unknown'}`,
        code: 'UNSUPPORTED_SEGMENT',
        retryable: false,
      };
    }
    if (!(await flush())) return last;
    return last;
  }

  return [defineProvider({
    id: 'wecom_aibot',
    label: '企业微信智能机器人',
    platform: '企业微信',
    way: WAY.official,
    access: { type: 'websocket', capabilities: ['websocket'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '企业微信智能机器人官方 WebSocket（WecomTeam/aibot-node-sdk 协议）',
    login: { kind: 'credentials', hint: '企业微信管理后台 → 智能机器人 → Bot ID / Secret' },
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: { inbound: ['image', 'video', 'file'], outbound: ['image', 'video', 'audio', 'file'] },
      segments: {
        receive: ['text', 'image', 'video', 'file', 'unsupported'],
        send: ['text', 'image', 'video', 'audio', 'file', 'link', 'custom'],
      },
      custom: ['wecom-aibot.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
    },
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
        if (!account.botId || !account.secret) {
          throw new Error('企业微信智能机器人缺少 botId 或 secret');
        }

        const client = clientFor(accountId);
        let attempt = 0;

        while (!signal.aborted) {
          let outcome;
          try {
            outcome = await client.connect({
              signal,
              onMessage: (body) => queueInbound(accountId, body, emit),
            });
          } catch (error) {
            if (signal.aborted) return;
            logger.error('wecom_aibot 连接失败', error);
            outcome = { opened: false };
          }
          if (signal.aborted) return;

          if (outcome?.authFailed || outcome?.fatal) {
            const detail = outcome.error?.message ?? '检查 botId / secret';
            throw new Error(outcome.authFailed
              ? `企业微信智能机器人鉴权失败：${detail}`
              : `企业微信智能机器人停止重连：${detail}`);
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
        return sendText(accountId, peer, String(message?.text ?? ''), signal);
      },
    },
  })];
}
