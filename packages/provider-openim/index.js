// OpenIM provider：OpenIM Server 回调入站 + REST send_msg 出站。
// OpenIM 是 AGPL-3.0/商业双许可，只进程外调用，不复制其代码。
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { cacheInboundUrl } from '../shared/inbound-media.js';
import { isQuoteSchema, quoteSegmentsText } from '../shared/quote.js';

const MAX_BODY_BYTES = 1024 * 1024;
const CALLBACKS = new Set([
  'callbackAfterSendSingleMsgCommand',
  'callbackAfterSendGroupMsgCommand',
]);

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        request.destroy();
        return;
      }
      raw += chunk;
    });
    request.on('end', () => resolve(raw));
    request.on('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch {
      // 连接可能已经结束
    }
    server.close(() => resolve());
  });
}

function pathPrefix(value) {
  const raw = String(value ?? '/openim').trim() || '/openim';
  const normalized = raw.startsWith('/') ? raw : `/${raw}`;
  return normalized.replace(/\/+$/, '') || '/openim';
}

function parseJsonish(value, fallback = {}) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

// 回调里的 content 是明文 JSON；pull_msg_by_seq 返回的 MsgData.content 是 base64。
function normalizeContent(raw) {
  if (typeof raw !== 'string') return raw;
  const text = raw.trim();
  if (text === '' || text.startsWith('{') || text.startsWith('[')) return raw;
  if (text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{') || decoded.startsWith('[')) return decoded;
    } catch {
      // 不是 base64 时按原字符串处理
    }
  }
  return raw;
}

function asNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function isoFromMs(value) {
  const number = asNumber(value);
  return number !== null && number > 0 ? new Date(number).toISOString() : undefined;
}

function connectionId(account) {
  return `openim|${account.id}`;
}

function mediaFromUrl(url, account, fields = {}) {
  if (!url) return null;
  return {
    kind: 'url',
    url: String(url),
    ...(fields.mime ? { mime: String(fields.mime) } : {}),
    ...(fields.size !== null && fields.size !== undefined ? { size: fields.size } : {}),
    ...(fields.width !== null && fields.width !== undefined ? { width: fields.width } : {}),
    ...(fields.height !== null && fields.height !== undefined ? { height: fields.height } : {}),
    ...(fields.durationMs !== null && fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
    ...(fields.filename ? { filename: String(fields.filename) } : {}),
    ...(fields.thumbnail ? { thumbnail: fields.thumbnail } : {}),
  };
}

function pictureMedia(picture, account) {
  if (!picture || typeof picture !== 'object') return null;
  const url = picture.url;
  if (url) {
    return mediaFromUrl(url, account, {
      mime: picture.type,
      size: asNumber(picture.size),
      width: asNumber(picture.width),
      height: asNumber(picture.height),
    });
  }
  if (!picture.uuid) return null;
  return {
    kind: 'native',
    native: {
      platform: 'openim',
      connectionId: connectionId(account),
      id: String(picture.uuid),
    },
    ...(picture.type ? { mime: String(picture.type) } : {}),
    ...(asNumber(picture.size) !== null ? { size: asNumber(picture.size) } : {}),
    ...(asNumber(picture.width) !== null ? { width: asNumber(picture.width) } : {}),
    ...(asNumber(picture.height) !== null ? { height: asNumber(picture.height) } : {}),
  };
}

function imageSegment(content, account) {
  const picture = content.sourcePicture ?? content.bigPicture ?? content.snapshotPicture;
  const media = pictureMedia(picture, account);
  if (!media) return null;
  const snapshot = content.snapshotPicture;
  if (snapshot?.url && snapshot !== picture) {
    media.thumbnail = mediaFromUrl(snapshot.url, account, {
      mime: snapshot.type,
      size: asNumber(snapshot.size),
      width: asNumber(snapshot.width),
      height: asNumber(snapshot.height),
    });
  }
  return { type: 'image', media };
}

function segmentsFromContent(contentType, rawContent, account, fallbackAtUserList = null) {
  const type = Number(contentType);
  const content = parseJsonish(normalizeContent(rawContent), {});
  let replyTo;

  switch (type) {
    case 101:
      return { segments: [{ type: 'text', text: String(content.content ?? '') }], replyTo };
    case 102: {
      const segment = imageSegment(content, account);
      return { segments: segment ? [segment] : [], replyTo };
    }
    case 103: {
      const url = content.sourceUrl;
      const media = mediaFromUrl(url, account, {
        mime: content.soundType,
        size: asNumber(content.dataSize),
        durationMs: asNumber(content.duration) !== null ? asNumber(content.duration) * 1000 : null,
      });
      return {
        segments: media ? [{ type: 'audio', media, audioKind: 'voice' }] : [],
        replyTo,
      };
    }
    case 104: {
      const url = content.videoUrl;
      const snapshotUrl = content.snapshotUrl;
      const media = mediaFromUrl(url, account, {
        mime: content.videoType,
        size: asNumber(content.videoSize),
        width: asNumber(content.snapshotWidth),
        height: asNumber(content.snapshotHeight),
        durationMs: asNumber(content.duration) !== null ? asNumber(content.duration) * 1000 : null,
        thumbnail: snapshotUrl
          ? mediaFromUrl(snapshotUrl, account, {
            width: asNumber(content.snapshotWidth),
            height: asNumber(content.snapshotHeight),
          })
          : null,
      });
      return { segments: media ? [{ type: 'video', media }] : [], replyTo };
    }
    case 105: {
      const url = content.sourceUrl;
      const media = mediaFromUrl(url, account, {
        mime: content.fileType,
        size: asNumber(content.fileSize),
        filename: content.fileName,
      });
      return {
        segments: media
          ? [{ type: 'file', media, ...(content.fileName ? { filename: String(content.fileName) } : {}) }]
          : [],
        replyTo,
      };
    }
    case 106: {
      const segments = [];
      if (typeof content.text === 'string' && content.text !== '') {
        segments.push({ type: 'text', text: content.text });
      }
      const atUserList = Array.isArray(content.atUserList)
        ? content.atUserList
        : (Array.isArray(content.at_users)
          ? content.at_users
          : (Array.isArray(fallbackAtUserList) ? fallbackAtUserList : []));
      for (const userId of atUserList) {
        if (String(userId) === 'AtAllTag') segments.push({ type: 'mention_all' });
        else segments.push({ type: 'mention', nativeId: String(userId) });
      }
      return { segments, replyTo };
    }
    case 107:
      return {
        segments: [{
          type: 'custom',
          platform: 'openim',
          schema: 'openim.merge.v1',
          description: 'OpenIM 合并转发消息：包含标题、摘要与完整消息列表',
          payload: content,
          fallbackText: content.title ? String(content.title) : '[合并转发]',
        }],
        replyTo,
      };
    case 108:
      return {
        segments: [{
          type: 'custom',
          platform: 'openim',
          schema: 'openim.contactCard.v1',
          description: 'OpenIM 名片消息：包含用户 ID、昵称与头像',
          payload: content,
          fallbackText: content.nickname ? String(content.nickname) : '[名片]',
        }],
        replyTo,
      };
    case 109: {
      const latitude = asNumber(content.latitude);
      const longitude = asNumber(content.longitude);
      if (latitude === null || longitude === null) return { segments: [], replyTo };
      return {
        segments: [{
          type: 'location',
          latitude,
          longitude,
          ...(content.description ? { address: String(content.description) } : {}),
        }],
        replyTo,
      };
    }
    case 110: {
      const extension = parseJsonish(content.extension, {});
      const schemaCandidate = typeof extension.schema === 'string' ? extension.schema : '';
      const schema = /^[a-z][a-z0-9-]*\.[a-zA-Z0-9._-]+\.v?[0-9]+$/.test(schemaCandidate)
        ? schemaCandidate
        : 'openim.custom.v1';
      const description = content.description ? String(content.description) : 'OpenIM 自定义消息';
      return {
        segments: [{
          type: 'custom',
          platform: 'openim',
          schema,
          description,
          payload: parseJsonish(content.data, { raw: String(content.data ?? '') }),
          fallbackText: description,
        }],
        replyTo,
      };
    }
    case 114: {
      const quote = parseJsonish(content.quoteMessage, {});
      const nativeMessageId = quote.serverMsgID ?? quote.clientMsgID;
      if (nativeMessageId !== undefined) {
        // content.text 是本条回复正文，不是被引用原文；不能写进 replyTo.fallbackText。
        replyTo = {
          messageId: String(nativeMessageId),
          nativeMessageId: String(nativeMessageId),
          mode: 'quote',
        };
      }
      return {
        segments: content.text ? [{ type: 'text', text: String(content.text) }] : [],
        replyTo,
      };
    }
    case 115: {
      const index = content.index ?? content.id;
      return {
        segments: [{
          type: 'sticker',
          kind: 'face',
          ...(index !== undefined ? { id: String(index) } : {}),
          alt: '[表情]',
        }],
        replyTo,
      };
    }
    case 117:
      return {
        segments: content.text ? [{ type: 'text', text: String(content.text) }] : [],
        replyTo,
      };
    default:
      return {
        segments: [{
          type: 'unsupported',
          nativeType: `openim.contentType.${type}`,
          summary: `[OpenIM 消息类型 ${type}]`,
        }],
        replyTo,
      };
  }
}

const CACHEABLE_SEGMENT_TYPES = new Set(['image', 'video', 'audio', 'file']);

// 入站临时 URL 在接收时落盘为 uploadId，避免平台链接过期后收件箱无法预览。
// 下载失败时保留原 url 媒体，绝不因此丢弃消息。
async function cacheSegmentMedia(segments, fetchImpl) {
  if (!Array.isArray(segments)) return segments;
  for (const segment of segments) {
    if (!CACHEABLE_SEGMENT_TYPES.has(segment?.type)) continue;
    const media = segment.media;
    if (!media || media.kind !== 'url' || !media.url) continue;
    const cached = await cacheInboundUrl({
      url: media.url,
      mime: media.mime,
      filename: media.filename ?? segment.filename,
      width: media.width,
      height: media.height,
      fetchImpl,
    });
    if (cached) {
      segment.media = {
        ...cached,
        ...(media.durationMs !== undefined ? { durationMs: media.durationMs } : {}),
        ...(media.thumbnail ? { thumbnail: media.thumbnail } : {}),
      };
    }
  }
  return segments;
}

function extensionsFromPayload(payload) {
  if (typeof payload.ex !== 'string' || payload.ex === '') return undefined;
  return {
    'openim.ex': {
      description: 'OpenIM 消息扩展字段 ex：由发送方自定义的 JSON 字符串',
      value: parseJsonish(payload.ex, { raw: payload.ex }),
    },
  };
}

async function toDraft(payload, account, fetchImpl = globalThis.fetch) {
  const sessionType = Number(payload.sessionType);
  const isGroup = sessionType === 3 || Boolean(payload.groupID);
  const sendID = String(payload.sendID ?? '');
  const recvID = String(payload.recvID ?? '');
  const selfId = String(account.userId ?? '');
  const isSelf = selfId !== '' && sendID === selfId;
  const peerId = isGroup ? String(payload.groupID ?? '') : (isSelf ? recvID : sendID);
  const messageType = isGroup ? 'group' : 'dm';
  const messageId = payload.serverMsgID ?? payload.clientMsgID;
  const { segments, replyTo } = segmentsFromContent(
    payload.contentType,
    payload.content,
    account,
    payload.atUserList ?? payload.at_user_list,
  );
  const direction = isSelf ? 'outbound' : (Number(payload.msgFrom) === 200 ? 'system' : 'inbound');
  const extensions = extensionsFromPayload(payload);

  await cacheSegmentMedia(segments, fetchImpl);

  return {
    messageId,
    messageType,
    sessionId: peerId,
    sender: {
      id: sendID,
      ...(payload.senderNickname ?? payload.senderNickName
        ? { name: String(payload.senderNickname ?? payload.senderNickName) }
        : {}),
    },
    messageStr: '',
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction,
    isSelf,
    threadId: null,
    ...(replyTo ? { replyTo } : {}),
    ...(extensions ? { extensions } : {}),
    timestamp: isoFromMs(payload.sendTime ?? payload.createTime),
    raw: payload,
  };
}

function textOfSegments(segments) {
  return segments.map((segment) => {
    if (segment.type === 'text') return segment.text;
    if (segment.type === 'mention') return `@${segment.name ?? segment.nativeId ?? segment.userId}`;
    if (segment.type === 'mention_all') return '@所有人';
    return '';
  }).join('');
}

function requireUrlMedia(segment) {
  const media = segment.media;
  if (!media || media.kind !== 'url' || !media.url) return null;
  return media;
}

function buildOutbound(outgoing, account) {
  const segments = Array.isArray(outgoing?.segments) && outgoing.segments.length > 0
    ? outgoing.segments
    : [{ type: 'text', text: outgoing?.text ?? '' }];
  // 引用段先转成文本引用块，避免 contentType 110 把 payload 当自定义消息发出去。
  const baseSegments = segments.filter((segment) => !(segment.type === 'custom' && isQuoteSchema(segment.schema)));
  const quoteText = quoteSegmentsText(segments);
  // outgoing.text 是 hub 用全部段推导的摘要，已经包含引用块；有引用段时必须从剩余段重新推导，避免重复。
  const text = quoteText
    ? quoteText + textOfSegments(baseSegments)
    : (outgoing?.text ?? textOfSegments(baseSegments));
  const mentions = baseSegments.filter((segment) => segment.type === 'mention' || segment.type === 'mention_all');
  const contentSegments = baseSegments.filter((segment) => !['text', 'mention', 'mention_all'].includes(segment.type));

  if (contentSegments.length > 1) {
    return { ok: false, code: 'UNSUPPORTED_SEGMENT', error: 'OpenIM 一条消息只能承载一个内容段' };
  }
  if (outgoing?.replyTo && contentSegments.length > 0) {
    return { ok: false, code: 'UNSUPPORTED_CAPABILITY', error: 'OpenIM 引用消息暂只支持文本正文' };
  }

  if (outgoing?.replyTo) {
    const nativeId = outgoing.replyTo.nativeMessageId ?? outgoing.replyTo.messageId;
    if (!nativeId) return { ok: false, code: 'REPLY_CONTEXT_EXPIRED', error: '缺少被引用消息 ID' };
    return {
      ok: true,
      contentType: 114,
      content: {
        text: text,
        quoteMessage: { serverMsgID: String(nativeId) },
      },
    };
  }

  if (contentSegments.length === 1) {
    const segment = contentSegments[0];
    if (segment.type === 'text') {
      return { ok: true, contentType: 101, content: { content: segment.text ?? '' } };
    }
    if (segment.type === 'image') {
      const media = requireUrlMedia(segment);
      if (!media) return { ok: false, code: 'MEDIA_UNRESOLVED', error: 'OpenIM 图片出站需要 url 媒体' };
      const picture = {
        uuid: media.native?.id ?? '',
        type: media.mime ?? '',
        size: media.size ?? 0,
        width: media.width ?? 0,
        height: media.height ?? 0,
        url: media.url,
      };
      return {
        ok: true,
        contentType: 102,
        content: { sourcePicture: picture, bigPicture: picture, snapshotPicture: picture },
      };
    }
    if (segment.type === 'audio') {
      const media = requireUrlMedia(segment);
      if (!media) return { ok: false, code: 'MEDIA_UNRESOLVED', error: 'OpenIM 语音出站需要 url 媒体' };
      return {
        ok: true,
        contentType: 103,
        content: {
          sourceUrl: media.url,
          duration: Math.max(1, Math.round((media.durationMs ?? 1000) / 1000)),
          dataSize: media.size ?? 0,
          soundType: media.mime ?? '',
        },
      };
    }
    if (segment.type === 'video') {
      const media = requireUrlMedia(segment);
      if (!media) return { ok: false, code: 'MEDIA_UNRESOLVED', error: 'OpenIM 视频出站需要 url 媒体' };
      const snapshotUrl = media.thumbnail?.url ?? media.url;
      return {
        ok: true,
        contentType: 104,
        content: {
          videoUrl: media.url,
          videoType: media.mime ?? '',
          videoSize: media.size ?? 0,
          duration: Math.max(1, Math.round((media.durationMs ?? 1000) / 1000)),
          snapshotUrl,
          snapshotWidth: media.width ?? 0,
          snapshotHeight: media.height ?? 0,
        },
      };
    }
    if (segment.type === 'file') {
      const media = requireUrlMedia(segment);
      if (!media) return { ok: false, code: 'MEDIA_UNRESOLVED', error: 'OpenIM 文件出站需要 url 媒体' };
      return {
        ok: true,
        contentType: 105,
        content: {
          sourceUrl: media.url,
          fileName: segment.filename ?? media.filename ?? 'file',
          fileSize: media.size ?? 0,
          fileType: media.mime ?? '',
        },
      };
    }
    if (segment.type === 'location') {
      return {
        ok: true,
        contentType: 109,
        content: {
          latitude: segment.latitude,
          longitude: segment.longitude,
          ...(segment.address ?? segment.title ? { description: segment.address ?? segment.title } : {}),
        },
      };
    }
    if (segment.type === 'custom') {
      return {
        ok: true,
        contentType: 110,
        content: {
          data: JSON.stringify(segment.payload ?? {}),
          description: segment.description,
          extension: JSON.stringify({ schema: segment.schema, platform: segment.platform }),
        },
      };
    }
    return {
      ok: false,
      code: 'UNSUPPORTED_SEGMENT',
      error: `OpenIM 不支持出站段：${segment.type}`,
    };
  }

  if (mentions.length > 0) {
    return {
      ok: true,
      contentType: 106,
      content: {
        text: text,
        atUserList: mentions.map((segment) => (
          segment.type === 'mention_all' ? 'AtAllTag' : String(segment.nativeId ?? segment.userId)
        )),
      },
    };
  }

  return {
    ok: true,
    contentType: 101,
    content: { content: text },
  };
}

export function createOpenimProviders(config = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const apiUrl = String(config.apiUrl ?? '').replace(/\/+$/, '');
  const webhook = config.webhook ?? {};
  const accounts = Array.isArray(config.accounts) ? config.accounts : [];
  const inboundServers = new Map();
  const emitters = new Map();
  const seqCursors = new Map();
  const pullLocks = new Map();

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知 OpenIM 账号：${accountId}`);
    return account;
  }

  async function callApi(account, path, body, signal) {
    if (!apiUrl) return { ok: false, error: '未配置 apiUrl', retryable: false };
    try {
      const response = await fetchImpl(`${apiUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          operationID: randomUUID(),
          token: String(account.token ?? ''),
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: `HTTP ${response.status}`, retryable: false };
      }
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
        };
      }
      const data = await response.json();
      if (Number(data?.errCode) !== 0) {
        return {
          ok: false,
          error: data?.errMsg ?? `errCode ${data?.errCode}`,
          retryable: false,
          platformCode: data?.errCode,
        };
      }
      return { ok: true, data: data.data ?? {} };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, outcomeKnown: false };
    }
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group' || !peer.id) {
      return { users: [], roles: [], special: [] };
    }
    const account = resolveAccount(accountId);
    const users = new Map();
    let truncated = false;
    for (let page = 1; page <= 10; page += 1) {
      const result = await callApi(account, '/group/get_group_member_list', {
        groupID: String(peer.id),
        pagination: { pageNumber: page, showNumber: 100 },
      });
      if (!result.ok) {
        return {
          users: [],
          roles: [],
          special: ['all'],
          error: 'DIRECTORY_UNAVAILABLE',
          message: result.error ?? 'OpenIM 未返回成员列表',
        };
      }
      const members = Array.isArray(result.data?.members) ? result.data.members : [];
      for (const member of members) {
        const id = String(member.userID);
        if (!users.has(id)) {
          users.set(id, { id, name: String(member.nickname || member.userID) });
        }
      }
      if (members.length < 100) {
        return { users: [...users.values()], roles: [], special: ['all'] };
      }
      if (page === 10) truncated = true;
    }
    return {
      users: [...users.values()],
      roles: [],
      special: ['all'],
      ...(truncated ? { truncated: true } : {}),
    };
  }

  function conversationIdFor(account, payload) {
    const isGroup = Number(payload.sessionType) === 3 || Boolean(payload.groupID);
    if (isGroup) return payload.groupID ? `sg_${payload.groupID}` : null;
    const sendID = String(payload.sendID ?? '');
    const recvID = String(payload.recvID ?? '');
    const selfId = String(account.userId ?? '');
    const peer = sendID === selfId ? recvID : sendID;
    if (!peer || !selfId) return null;
    return `si_${[selfId, peer].sort().join('_')}`;
  }

  function rememberSeq(account, payload) {
    const seq = asNumber(payload.seq);
    const conversationID = conversationIdFor(account, payload);
    if (seq === null || !conversationID) return;
    let cursors = seqCursors.get(account.id);
    if (!cursors) {
      cursors = new Map();
      seqCursors.set(account.id, cursors);
    }
    if (seq > (cursors.get(conversationID) ?? 0)) cursors.set(conversationID, seq);
  }

  async function pullOnce(account, emit, signal) {
    if (!apiUrl) return { ok: false, error: '未配置 apiUrl' };
    if (pullLocks.has(account.id)) return pullLocks.get(account.id);

    const task = (async () => {
      const newest = await callApi(account, '/msg/newest_seq', {
        userID: String(account.userId ?? ''),
      }, signal);
      if (!newest.ok) return newest;
      const maxSeqs = newest.data?.maxSeqs ?? newest.data;
      if (!maxSeqs || typeof maxSeqs !== 'object' || Array.isArray(maxSeqs)) {
        return { ok: true, pulled: 0 };
      }

      let cursors = seqCursors.get(account.id);
      if (!cursors) {
        cursors = new Map();
        seqCursors.set(account.id, cursors);
      }
      const lookback = Math.max(0, Number(config.seqInitialLookback ?? 0) || 0);
      let pulled = 0;

      for (const [conversationID, rawMax] of Object.entries(maxSeqs)) {
        const maxSeq = asNumber(rawMax);
        if (maxSeq === null || maxSeq <= 0) continue;
        let last = cursors.get(conversationID);
        if (last === undefined) {
          last = lookback > 0 ? Math.max(0, maxSeq - lookback) : maxSeq;
          cursors.set(conversationID, last);
        }
        if (maxSeq <= last) continue;

        const limit = Math.min(100, Math.max(1, maxSeq - last));
        const result = await callApi(account, '/msg/pull_msg_by_seq', {
          userID: String(account.userId ?? ''),
          seqRanges: [{ conversationID, begin: last + 1, end: maxSeq, num: limit }],
          order: 1,
        }, signal);
        if (!result.ok) return result;

        const msgs = result.data?.msgs ?? result.data;
        const entry = msgs?.[conversationID];
        const list = Array.isArray(msgs)
          ? msgs
          : (Array.isArray(entry)
            ? entry
            : (Array.isArray(entry?.msgs) ? entry.msgs : (Array.isArray(entry?.Msgs) ? entry.Msgs : [])));
        let next = last;
        for (const msg of list) {
          const seq = asNumber(msg?.seq);
          if (seq !== null && seq > next) next = seq;
          const draft = await toDraft(msg, account, fetchImpl);
          if (draft) {
            emit(draft);
            pulled += 1;
          }
        }
        cursors.set(conversationID, next > last ? next : maxSeq);
      }
      return { ok: true, pulled };
    })();

    pullLocks.set(account.id, task);
    try {
      return await task;
    } finally {
      pullLocks.delete(account.id);
    }
  }

  async function probe(account) {
    if (!apiUrl) return { state: 'unknown', detail: '未配置 apiUrl' };
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(4000)
      : undefined;
    try {
      const response = await fetchImpl(`${apiUrl}/user/get_users_info`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          operationID: randomUUID(),
          token: String(account.token ?? ''),
        },
        body: JSON.stringify({ userIDs: [String(account.userId ?? '')] }),
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        return { state: 'expired', detail: `HTTP ${response.status}` };
      }
      if (!response.ok) return { state: 'offline', detail: `HTTP ${response.status}` };
      const data = await response.json();
      if (Number(data?.errCode) === 0) {
        return { state: 'online', detail: `OpenIM ${account.userId}` };
      }
      return { state: 'offline', detail: data?.errMsg ?? `errCode ${data?.errCode}` };
    } catch (error) {
      return {
        state: 'offline',
        detail: error?.name === 'TimeoutError' ? '连接 OpenIM 超时' : (error?.message ?? '无法连接 OpenIM'),
      };
    }
  }

  async function send(accountId, peer, outgoing, signal) {
    const account = resolveAccount(accountId);
    if (!apiUrl) return { ok: false, error: '未配置 apiUrl', retryable: false };
    const built = buildOutbound(outgoing, account);
    if (!built.ok) {
      return { ok: false, error: built.error, code: built.code, retryable: false };
    }
    const isGroup = peer?.messageType === 'group';
    const body = {
      sendID: String(account.userId ?? ''),
      ...(isGroup ? { groupID: String(peer?.id ?? '') } : { recvID: String(peer?.id ?? '') }),
      senderNickname: String(account.nickname ?? account.userId ?? ''),
      senderPlatformID: 10,
      sessionType: isGroup ? 3 : 1,
      contentType: built.contentType,
      content: built.content,
      sendTime: Date.now(),
    };

    try {
      const response = await fetchImpl(`${apiUrl}/msg/send_msg`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          operationID: randomUUID(),
          token: String(account.token ?? ''),
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: `HTTP ${response.status}`, retryable: false };
      }
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}`, retryable: response.status === 429 || response.status >= 500 };
      }
      const data = await response.json();
      if (Number(data?.errCode) === 0) {
        const id = data.data?.serverMsgID ?? data.data?.clientMsgID;
        return { ok: true, ...(id !== undefined ? { platformMessageId: String(id) } : {}) };
      }
      return {
        ok: false,
        error: data?.errMsg ?? `errCode ${data?.errCode}`,
        retryable: false,
        platformCode: data?.errCode,
      };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, outcomeKnown: false };
    }
  }

  async function startInbound(account, accountId, emit, signal) {
    const prefix = pathPrefix(webhook.path);
    const token = String(webhook.token ?? '');
    emitters.set(accountId, emit);
    const server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith(`${prefix}/`)) {
          response.writeHead(404).end();
          return;
        }
        if (request.method !== 'POST') {
          response.writeHead(405).end();
          return;
        }
        if (token) {
          const provided = request.headers['x-allbot-token'] ?? request.headers.authorization;
          if (provided !== token && provided !== `Bearer ${token}`) {
            response.writeHead(401).end();
            return;
          }
        }
        const command = url.pathname.slice(prefix.length + 1);
        if (!CALLBACKS.has(command)) {
          response.writeHead(404).end();
          return;
        }
        const raw = await readBody(request);
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          response.writeHead(400).end();
          return;
        }
        rememberSeq(account, payload);
        const draft = await toDraft(payload, account, fetchImpl);
        if (draft) emit(draft);
        response.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ actionCode: 0, errCode: 0, errMsg: '', errDlt: '', nextCode: 0 }));
      } catch {
        if (!response.headersSent) response.writeHead(500).end();
        else response.end();
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(webhook.port ?? 0, webhook.host ?? '127.0.0.1', () => resolve());
    });
    inboundServers.set(accountId, server);

    const pollMs = Math.max(0, Number(config.seqPollMs ?? 0) || 0);
    let timer = null;
    if (pollMs > 0) {
      timer = setInterval(() => { pullOnce(account, emit).catch(() => {}); }, pollMs);
      timer.unref?.();
      pullOnce(account, emit).catch(() => {});
    }

    if (signal.aborted) {
      if (timer) clearInterval(timer);
      emitters.delete(accountId);
      await closeServer(server);
      inboundServers.delete(accountId);
      return;
    }
    await new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        if (timer) clearInterval(timer);
        emitters.delete(accountId);
        closeServer(server).then(() => {
          inboundServers.delete(accountId);
          resolve();
        });
      }, { once: true });
    });
  }

  return [defineProvider({
    id: 'openim',
    label: 'OpenIM Server',
    platform: 'OpenIM',
    way: WAY.protocol,
    access: { type: 'webhook', capabilities: ['webhook'] },
    status: STATUS.implemented,
    risk: RISK.low,
    source: 'OpenIM Server API + webhook（AGPL-3.0，仅进程外调用）',
    login: { kind: 'external', hint: '在 OpenIM Server 创建用户并在账号中填 userId/token' },
    note: 'webhook 入站 + REST 出站（平台 API 使用管理员 token）；支持 /msg/newest_seq + /msg/pull_msg_by_seq 回补漏消息；撤回/已读尚未映射到 AMS 事件；出站媒体只支持 url；多段消息与卡片/链接/贴纸会返回 UNSUPPORTED_SEGMENT。',
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: {
        inbound: ['image', 'video', 'audio', 'file'],
        outbound: ['image', 'video', 'audio', 'file'],
      },
      segments: {
        receive: [
          'text', 'mention', 'mention_all', 'image', 'video', 'audio',
          'file', 'location', 'custom', 'unsupported',
        ],
        send: [
          'text', 'mention', 'mention_all', 'image', 'video', 'audio',
          'file', 'location', 'custom',
        ],
      },
      custom: ['openim.quote.v1'],
      reply: { quote: true, thread: false, passive: false },
      mentions: { users: true, all: true, requiresGroup: false },
      edit: false,
      delete: false,
      read: false,
      reliability: {
        eventReplay: true,
        nativeIdempotency: false,
        deliveryReceipt: false,
        readReceipt: false,
      },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: (accountId) => {
        const account = resolveAccount(accountId);
        return { id: account.id, label: account.id, detail: String(account.userId ?? '') };
      },
      status: (accountId) => probe(resolveAccount(accountId)),
      configPath: () => ['openim', 'accounts'],
      async logout() {},
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        await startInbound(resolveAccount(accountId), accountId, emit, signal);
      },
      address(accountId) {
        const server = inboundServers.get(accountId);
        const address = server?.address();
        return typeof address === 'object' && address ? { port: address.port } : null;
      },
      async pullNow(accountId) {
        const account = resolveAccount(accountId);
        const emit = emitters.get(accountId);
        if (!emit) return { ok: false, error: '渠道未启动' };
        return pullOnce(account, emit);
      },
    },
    outbound: {
      send,
      async sendText(accountId, peer, message, signal) {
        return send(accountId, peer, { text: message?.text ?? '' }, signal);
      },
    },
  })];
}
