// 企业微信自建应用 provider：被动回调 XML → 解密 → 草稿；出站 message/send 带 agentid。
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { mediaBytes, defaultMediaDir } from '../shared/outbound-media.js';
import { isQuoteSchema, quoteBlockText } from '../shared/quote.js';
import { decryptMessage, signature, verifySignature } from '../shared/wecom-crypto.js';
import { createWecomClient } from './src/client.js';
import { readTag } from './src/xml.js';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_INBOUND_MEDIA_BYTES = 25 * 1024 * 1024;
const NAME_TTL_MS = 10 * 60 * 1000;
const NAME_FAILURE_TTL_MS = 60 * 1000;

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      size += chunk.length;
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
      // 连接已经结束
    }
    server.close(() => resolve());
  });
}

function nativeMedia(id, accountId) {
  return {
    kind: 'native',
    native: { platform: 'wecom', connectionId: `wecom|${accountId}`, id: String(id) },
  };
}

function xmlMedia(inner, accountId) {
  const picUrl = readTag(inner, 'PicUrl');
  const mediaId = readTag(inner, 'MediaId');
  const fileName = readTag(inner, 'FileName');

  if (picUrl) {
    return { kind: 'url', url: String(picUrl), ...(fileName ? { filename: String(fileName) } : {}) };
  }
  if (mediaId) {
    return { ...nativeMedia(mediaId, accountId), ...(fileName ? { filename: String(fileName) } : {}) };
  }
  return null;
}

function xmlSegments(inner, accountId) {
  const msgType = readTag(inner, 'MsgType');

  switch (msgType) {
    case 'text':
      return [{ type: 'text', text: String(readTag(inner, 'Content') ?? '') }];
    case 'image': {
      const media = xmlMedia(inner, accountId);
      return media ? [{ type: 'image', media }] : [];
    }
    case 'voice': {
      const media = xmlMedia(inner, accountId);
      return media ? [{ type: 'audio', media, audioKind: 'voice' }] : [];
    }
    case 'video':
    case 'shortvideo': {
      const media = xmlMedia(inner, accountId);
      const thumbMediaId = readTag(inner, 'ThumbMediaId');
      if (media && thumbMediaId) media.thumbnail = nativeMedia(thumbMediaId, accountId);
      return media ? [{ type: 'video', media }] : [];
    }
    case 'file': {
      const media = xmlMedia(inner, accountId);
      const fileName = readTag(inner, 'FileName');
      return media
        ? [{ type: 'file', media, ...(fileName ? { filename: String(fileName) } : {}) }]
        : [];
    }
    case 'location': {
      const latText = readTag(inner, 'Location_X');
      const lngText = readTag(inner, 'Location_Y');
      const latitude = latText === '' ? Number.NaN : Number(latText);
      const longitude = lngText === '' ? Number.NaN : Number(lngText);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return [{ type: 'unsupported', nativeType: 'location', summary: '[位置消息缺少坐标]' }];
      }
      return [{
        type: 'location',
        latitude,
        longitude,
        ...(readTag(inner, 'Label') ? { title: String(readTag(inner, 'Label')) } : {}),
      }];
    }
    case 'link': {
      const picUrl = readTag(inner, 'PicUrl');
      return [{
        type: 'link',
        url: String(readTag(inner, 'Url') ?? ''),
        ...(readTag(inner, 'Title') ? { title: String(readTag(inner, 'Title')) } : {}),
        ...(readTag(inner, 'Description') ? { description: String(readTag(inner, 'Description')) } : {}),
        ...(picUrl ? { thumbnail: { kind: 'url', url: String(picUrl) } } : {}),
      }];
    }
    case 'event':
      return [{ type: 'unsupported', nativeType: 'event', summary: '[事件消息]' }];
    default:
      return [{
        type: 'unsupported',
        nativeType: String(msgType ?? 'unknown'),
        summary: '[暂不支持的消息段]',
      }];
  }
}

function toDraft(inner, accountId) {
  const msgType = readTag(inner, 'MsgType');
  const content = readTag(inner, 'Content');
  const msgId = readTag(inner, 'MsgId');
  const fromUser = readTag(inner, 'FromUserName');
  const createTime = readTag(inner, 'CreateTime');
  const segments = xmlSegments(inner, accountId);

  return {
    messageId: msgId,
    messageType: 'dm',
    sessionId: fromUser,
    sender: { id: String(fromUser ?? '') },
    messageStr: msgType === 'text' ? content : `[${msgType || '消息'}]`,
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction: msgType === 'event' ? 'system' : 'inbound',
    isSelf: false,
    threadId: null,
    timestamp: createTime ? new Date(Number(createTime) * 1000).toISOString() : undefined,
    raw: { msgType, content, msgId, fromUser, createTime },
  };
}

export function createWecomProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  const servers = new Map();
  const logger = deps.logger ?? { error() {} };

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, createWecomClient({
        account: resolveAccount(accountId),
        fetchImpl: deps.fetchImpl,
      }));
    }
    return clients.get(accountId);
  }

  const nameCache = new Map();
  const peerNameCache = new Map();

  async function lookupPeerName(accountId, nativeId, { timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(250, deadline - Date.now());
    try {
      const member = await clientFor(accountId).getUserName({
        userId: nativeId,
        signal: timeoutSignal(remaining()),
      });
      if (member.ok && member.name) return member.name;

      const external = await clientFor(accountId).getExternalContactName({
        externalUserId: nativeId,
        signal: timeoutSignal(remaining()),
      });
      if (external.ok && external.name) return external.name;
    } catch {
      // 查询失败不阻塞消息或启动流程
    }
    return null;
  }

  function saveInboundMedia({ bytes, mime, filename } = {}) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
    if (bytes.length > MAX_INBOUND_MEDIA_BYTES) return null;

    const mediaMime = String(mime || 'application/octet-stream').split(';')[0].trim()
      || 'application/octet-stream';
    const safeName = String(filename || 'file').replace(/[\\/\u0000-\u001f]/g, '_').trim().slice(0, 120)
      || 'file';
    const uploadId = `upl_${randomUUID()}`;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const dir = defaultMediaDir();
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, `${uploadId}.bin`), bytes);
      writeFileSync(resolve(dir, `${uploadId}.json`), JSON.stringify({
        uploadId,
        filename: safeName,
        mime: mediaMime,
        size: bytes.length,
        sha256,
        createdAt: new Date().toISOString(),
      }));
      return { kind: 'uploadId', uploadId, mime: mediaMime, size: bytes.length, filename: safeName, sha256 };
    } catch {
      return null;
    }
  }

  async function downloadInboundMedia(media, client, fallbackFilename) {
    if (!media || typeof media !== 'object') return null;
    if (media.kind === 'native') {
      const result = await client.downloadMedia({
        mediaId: media.native?.id,
        signal: timeoutSignal(2500),
      });
      if (!result.ok) return null;
      return saveInboundMedia({
        bytes: result.bytes,
        mime: result.mime ?? media.mime,
        filename: result.filename ?? media.filename ?? fallbackFilename,
      });
    }
    if (media.kind === 'url') {
      const result = await mediaBytes(media, { fetchImpl: deps.fetchImpl, signal: timeoutSignal(2500) });
      if (!result.ok) return null;
      let filename = result.filename ?? media.filename;
      if (!filename) {
        try {
          filename = decodeURIComponent(new URL(media.url).pathname.split('/').pop() || '');
        } catch {
          filename = undefined;
        }
      }
      return saveInboundMedia({
        bytes: result.bytes,
        mime: result.mime ?? media.mime,
        filename: filename ?? fallbackFilename,
      });
    }
    return null;
  }

  async function hydrateSegment(segment, client) {
    const original = segment.media;
    if (!original) return;
    const fallbackFilename = segment.type === 'image'
      ? 'image.jpg'
      : segment.type === 'video'
        ? 'video.mp4'
        : segment.type === 'audio'
          ? 'voice.amr'
          : segment.filename ?? 'file';
    const [downloaded, thumbnail] = await Promise.all([
      downloadInboundMedia(original, client, fallbackFilename),
      original.thumbnail
        ? downloadInboundMedia(original.thumbnail, client, 'thumbnail.jpg')
        : Promise.resolve(null),
    ]);
    let nextMedia = downloaded ?? original;
    if (thumbnail) nextMedia = { ...nextMedia, thumbnail };
    segment.media = nextMedia;
  }

  async function hydrateInboundMedia(draft, accountId) {
    const client = clientFor(accountId);
    const jobs = [];
    for (const segment of draft.segments ?? []) {
      if (!['image', 'video', 'audio', 'file'].includes(segment.type)) continue;
      jobs.push(hydrateSegment(segment, client));
    }
    await Promise.allSettled(jobs);
  }

  async function resolveNickname(accountId, userId) {
    if (!userId) return null;
    const key = `${accountId}|${userId}`;
    const cached = nameCache.get(key);
    if (cached && Date.now() < cached.until) return cached.name;
    const name = await lookupPeerName(accountId, userId, { timeoutMs: 800 });
    nameCache.set(key, {
      name,
      until: Date.now() + (name ? NAME_TTL_MS : NAME_FAILURE_TTL_MS),
    });
    return name;
  }

  async function resolvePeerName(accountId, { kind, nativeId } = {}) {
    if (kind === 'group') return null;
    if (!nativeId) return null;
    const key = `${accountId}|${kind ?? 'dm'}|${nativeId}`;
    const cached = peerNameCache.get(key);
    if (cached && Date.now() < cached.until) return cached.name;
    const name = await lookupPeerName(accountId, nativeId, { timeoutMs: 5000 });
    peerNameCache.set(key, {
      name,
      until: Date.now() + (name ? NAME_TTL_MS : NAME_FAILURE_TTL_MS),
    });
    return name;
  }

  async function handleRequest({ request, response, account, accountId, emit, expectedPath }) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== expectedPath) {
      response.writeHead(404).end();
      return;
    }

    if (!account.token || !account.encodingAesKey) {
      response.writeHead(500).end();
      return;
    }

    const timestamp = url.searchParams.get('timestamp') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const msgSignature = url.searchParams.get('msg_signature') ?? '';

    if (request.method === 'GET') {
      const echostr = url.searchParams.get('echostr') ?? '';
      const expected = signature(account.token, timestamp, nonce, echostr);
      if (!echostr || !verifySignature(expected, msgSignature)) {
        response.writeHead(401).end();
        return;
      }
      try {
        const plain = decryptMessage({
          encodingAesKey: account.encodingAesKey,
          corpId: account.corpId,
          encrypt: echostr,
        });
        response.writeHead(200, { 'content-type': 'text/plain' }).end(plain);
      } catch {
        response.writeHead(400).end();
      }
      return;
    }

    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }

    const body = await readBody(request);
    const encrypt = readTag(body, 'Encrypt');
    const expected = signature(account.token, timestamp, nonce, encrypt);
    if (!encrypt || !verifySignature(expected, msgSignature)) {
      response.writeHead(401).end();
      return;
    }

    // 同一个 Token/AESKey 可能被多个应用复用；只处理本应用的 AgentID。
    const requestAgentId = readTag(body, 'AgentID');
    if (account.agentId && requestAgentId && String(requestAgentId) !== String(account.agentId)) {
      response.writeHead(403).end();
      return;
    }

    let inner;
    try {
      inner = decryptMessage({
        encodingAesKey: account.encodingAesKey,
        corpId: account.corpId,
        encrypt,
      });
    } catch {
      response.writeHead(400).end();
      return;
    }

    // 内层 AgentID 经过加密与签名，是真正可信的应用标识。
    const innerAgentId = readTag(inner, 'AgentID');
    if (account.agentId && innerAgentId && String(innerAgentId) !== String(account.agentId)) {
      response.writeHead(403).end();
      return;
    }

    // 只收用户消息；事件回调（关注、菜单等）直接忽略。
    if (readTag(inner, 'MsgType') !== 'event') {
      const draft = toDraft(inner, accountId);
      const [senderName] = await Promise.all([
        resolveNickname(accountId, draft.sender.id),
        hydrateInboundMedia(draft, accountId),
      ]);
      if (senderName) draft.sender.name = senderName;
      emit(draft);
    }

    response.writeHead(200, { 'content-type': 'text/plain' }).end('success');
  }

  function truncateUtf8(value, maxBytes) {
    let result = '';
    let bytes = 0;
    for (const char of String(value ?? '')) {
      const size = Buffer.byteLength(char, 'utf8');
      if (bytes + size > maxBytes) break;
      result += char;
      bytes += size;
    }
    return result;
  }

  function segmentText(segments) {
    return segments.map((segment) => {
      switch (segment.type) {
        case 'text': return segment.text ?? '';
        case 'mention': return `@${segment.name ?? segment.userId ?? ''}`;
        case 'link': return segment.title ? `${segment.title} ${segment.url}` : segment.url;
        default: return segment.fallbackText ?? '';
      }
    }).join('');
  }

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const client = clientFor(accountId);
    const segments = outgoing?.segments ?? [];
    let last = { ok: true };
    let sentAny = false;
    let pending = '';

    function withPartial(result) {
      return sentAny ? { ...result, retryable: false, outcomeKnown: false } : result;
    }

    async function flush() {
      if (pending === '') return true;
      const text = pending;
      pending = '';
      last = await client.sendText({ peer, message: { text }, signal });
      if (last.ok) sentAny = true;
      return last.ok;
    }

    for (const segment of segments) {
      if (segment.type === 'custom' && isQuoteSchema(segment.schema)) {
        pending += quoteBlockText(segment);
        continue;
      }

      if (['text', 'mention', 'mention_all'].includes(segment.type)) {
        pending += segmentText([segment]);
        continue;
      }

      if (segment.type === 'link') {
        if (!(await flush())) return withPartial(last);
        const url = segment.url;
        const picUrl = segment.thumbnail?.kind === 'url' ? segment.thumbnail.url : '';
        last = await client.sendMessage({
          peer,
          msgtype: 'news',
          payload: {
            articles: [{
              title: truncateUtf8(segment.title || url, 128),
              ...(segment.description
                ? { description: truncateUtf8(segment.description, 512) }
                : {}),
              url,
              ...(picUrl ? { picurl: picUrl } : {}),
            }],
          },
          signal,
        });
        if (!last.ok) return withPartial(last);
        sentAny = true;
        continue;
      }

      if (segment.type === 'card') {
        const actionUrl = segment.actions?.find((action) => action.url)?.url ?? '';
        const url = /^https?:\/\//i.test(actionUrl) ? actionUrl : '';
        if (!url) {
          pending += `${segment.title ?? '消息'}\n${segment.fallbackText}`;
          continue;
        }
        if (!(await flush())) return withPartial(last);
        last = await client.sendMessage({
          peer,
          msgtype: 'textcard',
          payload: {
            title: truncateUtf8(segment.title ?? '消息', 128),
            description: truncateUtf8(segment.fallbackText, 512),
            url,
          },
          signal,
        });
        if (!last.ok) return withPartial(last);
        sentAny = true;
        continue;
      }

      if (['image', 'video', 'audio', 'file'].includes(segment.type)) {
        if (!(await flush())) return withPartial(last);
        const type = segment.type === 'audio' ? 'voice' : segment.type;
        const uploaded = await client.uploadMedia({
          media: segment.media,
          type,
          filename: segment.filename,
          signal,
        });
        if (!uploaded.ok) return withPartial(uploaded);
        const sentType = uploaded.usedType ?? type;
        const payload = sentType === 'video'
          ? {
            media_id: uploaded.mediaId,
            ...(segment.caption ? { title: truncateUtf8(segment.caption, 128) } : {}),
            description: '',
          }
          : { media_id: uploaded.mediaId };
        last = await client.sendMessage({ peer, msgtype: sentType, payload, signal });
        if (!last.ok) return withPartial(last);
        sentAny = true;
        continue;
      }

      // AMS §15.2：企业微信没有实现的段必须明确返回错误，不能悄悄并进文本。
      return {
        ok: false,
        error: `企业微信不支持的消息段：${segment.type}`,
        retryable: false,
        code: 'UNSUPPORTED_SEGMENT',
      };
    }

    if (!(await flush())) return withPartial(last);
    if (!sentAny) return { ok: false, error: '没有可发送的消息段', retryable: false };
    return last;
  }

  const loginFlows = new Map();
  const LOGIN_FLOW_TTL_MS = 5 * 60 * 1000;

  function cleanupLoginFlows() {
    const current = Date.now();
    for (const [id, flow] of loginFlows) {
      if (current - flow.createdAt > LOGIN_FLOW_TTL_MS) loginFlows.delete(id);
    }
  }

  function newAccountId() {
    const used = new Set(accounts.map((account) => account.id));
    if (!used.has('wecom-main')) return 'wecom-main';
    let index = 2;
    while (used.has(`wecom-${index}`)) index += 1;
    return `wecom-${index}`;
  }

  function normalizeText(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function sanitizeDetail(value) {
    return String(value ?? '')
      .replace(/corpsecret=[^&\s]+/gi, 'corpsecret=***')
      .replace(/access_token=[^&\s]+/gi, 'access_token=***')
      .slice(0, 200);
  }

  function timeoutSignal(ms = 6000) {
    return typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
  }

  function accountFromValues(values, existingId = null, existingAccount = null) {
    const existing = existingAccount ?? (existingId
      ? accounts.find((account) => account.id === existingId) ?? null
      : null);
    const pick = (key) => normalizeText(values[key]) || (existing?.[key] ?? '');
    const account = {
      ...(existing ? { ...existing } : {}),
      id: existingId ?? newAccountId(),
      corpId: pick('corpId'),
      corpSecret: pick('corpSecret'),
      agentId: pick('agentId'),
      token: pick('token'),
      encodingAesKey: pick('encodingAesKey'),
    };
    const port = normalizeText(values.port);
    if (port !== '') account.port = Number(port);
    const path = normalizeText(values.path);
    if (path !== '') account.path = path.startsWith('/') ? path : `/${path}`;
    return account;
  }

  function validateAccount(account) {
    const labels = {
      corpId: '企业ID（CorpID）',
      corpSecret: '应用 Secret',
      agentId: '应用 AgentId',
      token: '回调 Token',
      encodingAesKey: 'EncodingAESKey',
    };
    for (const [key, label] of Object.entries(labels)) {
      if (!account[key]) return `缺少 ${label}`;
    }
    if (account.token.length > 32) return '回调 Token 不能超过 32 位';
    if (account.encodingAesKey.length !== 43) return 'EncodingAESKey 必须是 43 位';
    if (account.port !== undefined && (!Number.isInteger(account.port) || account.port < 0 || account.port > 65535)) {
      return '回调端口必须是 0-65535 的整数';
    }
    return null;
  }

  function describeAccount(accountId) {
    let account;
    try {
      account = resolveAccount(accountId);
    } catch {
      return { id: accountId, label: accountId };
    }
    return {
      id: account.id,
      label: account.label ?? account.id,
      detail: `CorpID ${account.corpId}${account.agentId ? ` · AgentId ${account.agentId}` : ''}`,
    };
  }

  async function statusAccount(accountId) {
    let account;
    try {
      account = resolveAccount(accountId);
    } catch {
      return { state: 'offline', detail: '账号不存在' };
    }
    if (!account.corpId || !account.corpSecret) {
      return { state: 'offline', detail: '缺少 corpId / corpSecret' };
    }
    try {
      await clientFor(accountId).getAccessToken({ force: true, signal: timeoutSignal() });
      return { state: 'online' };
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        return { state: 'unknown', detail: 'gettoken 超时' };
      }
      if (error?.errcode !== undefined || error?.httpStatus === 401 || error?.httpStatus === 403) {
        return { state: 'expired', detail: sanitizeDetail(error.message) };
      }
      return { state: 'offline', detail: sanitizeDetail(error.message) };
    }
  }

  async function logoutAccount(accountId) {
    const client = clients.get(accountId);
    client?.resetToken?.();
    clients.delete(accountId);
  }

  const SENSITIVE_LOGIN_FIELDS = new Set(['corpId', 'corpSecret', 'agentId', 'token', 'encodingAesKey']);
  const baseLoginFields = Object.freeze([
    { name: 'corpId', label: '企业ID（CorpID）', type: 'text', required: true, placeholder: 'ww...', help: '我的企业 → 企业信息 → 企业ID' },
    { name: 'corpSecret', label: '应用 Secret', type: 'password', required: true, help: '应用管理 → 自建应用 → Secret' },
    { name: 'agentId', label: '应用 AgentId', type: 'text', required: true, placeholder: '1000002', help: '应用管理 → 自建应用 → AgentId' },
    { name: 'token', label: '回调 Token', type: 'text', required: true, help: '应用 → 接收消息 → 设置API接收 → Token' },
    { name: 'encodingAesKey', label: 'EncodingAESKey', type: 'password', required: true, help: '接收消息设置里的 EncodingAESKey，43 位英文或数字' },
    { name: 'port', label: '本机回调端口', type: 'text', required: false, placeholder: '8792', help: '多账号请使用不同端口' },
    { name: 'path', label: '本机回调路径', type: 'text', required: false, placeholder: '/wecom' },
  ]);

  function loginFieldsFor(existing) {
    return baseLoginFields.map((field) => {
      if (!existing || !SENSITIVE_LOGIN_FIELDS.has(field.name)) return { ...field };
      const help = field.name === 'encodingAesKey'
        ? '留空沿用已保存值；如填写需为 43 位英文或数字'
        : field.name === 'token'
          ? '留空沿用已保存值；如填写不超过 32 位'
          : '留空沿用已保存值';
      return {
        ...field,
        required: false,
        placeholder: '已保存，留空沿用',
        help,
      };
    });
  }

  const loginFlow = {
    async start({ accountId = null } = {}) {
      cleanupLoginFlows();
      const existing = accountId
        ? accounts.find((account) => account.id === accountId) ?? null
        : null;
      const flowId = randomUUID();
      loginFlows.set(flowId, {
        accountId,
        existing: existing ? { ...existing } : null,
        createdAt: Date.now(),
        state: 'pending',
      });
      return {
        flowId,
        kind: 'form',
        state: 'pending',
        title: accountId ? `重新登录 ${accountId}` : '绑定企业微信应用',
        instructions: '打开 work.weixin.qq.com → 我的企业 → 企业信息拿 CorpID；应用管理 → 自建应用拿 AgentId / Secret；应用 → 接收消息 → 设置API接收拿 Token / EncodingAESKey，并把回调地址配成公网 HTTPS。',
        helpUrl: 'https://work.weixin.qq.com/',
        fields: loginFieldsFor(existing),
      };
    },

    async poll(flowId) {
      const flow = loginFlows.get(flowId);
      if (!flow) return { flowId, kind: 'form', state: 'failed', message: '登录流程不存在或已过期' };
      return {
        flowId,
        kind: 'form',
        state: flow.state,
        ...(flow.result ? { result: flow.result } : {}),
        ...(flow.message ? { message: flow.message } : {}),
      };
    },

    async submit(flowId, values = {}) {
      const flow = loginFlows.get(flowId);
      if (!flow) return { flowId, kind: 'form', state: 'failed', message: '登录流程不存在或已过期' };
      cleanupLoginFlows();
      if (!loginFlows.has(flowId)) {
        return { flowId, kind: 'form', state: 'failed', message: '登录流程已过期' };
      }

      const account = accountFromValues(values, flow.accountId, flow.existing);
      const problem = validateAccount(account);
      if (problem) {
        flow.state = 'failed';
        flow.message = problem;
        return { flowId, kind: 'form', state: 'failed', message: problem };
      }

      const verifier = createWecomClient({ account, fetchImpl: deps.fetchImpl });
      try {
        await verifier.getAccessToken({ force: true, signal: timeoutSignal() });
      } catch (error) {
        const message = `企业微信凭据校验失败：${sanitizeDetail(error.message)}`;
        flow.state = 'failed';
        flow.message = message;
        return { flowId, kind: 'form', state: 'failed', message };
      }

      clients.get(account.id)?.resetToken?.();
      clients.delete(account.id);
      const result = {
        config: {
          path: ['wecom', 'accounts'],
          account,
        },
      };
      flow.state = 'success';
      flow.result = result;
      flow.message = '绑定成功';
      return { flowId, kind: 'form', state: 'success', message: '绑定成功', result };
    },

    async cancel(flowId) {
      loginFlows.delete(flowId);
    },
  };

  return [defineProvider({
    id: 'wecom',
    label: '企业微信应用',
    platform: '企业微信',
    way: WAY.official,
    access: { type: 'webhook', capabilities: ['webhook'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '企业微信开放平台',
    login: { kind: 'credentials', hint: '企业微信开放平台拿 corpId / corpSecret / agentId' },
    capabilities: {
      chatTypes: ['dm'],
      media: {
        inbound: ['image', 'audio', 'video', 'file'],
        outbound: ['image', 'audio', 'video', 'file'],
      },
      maxTextLength: 2048,
      segments: {
        receive: ['text', 'image', 'video', 'audio', 'file', 'location', 'link', 'unsupported'],
        send: ['text', 'mention', 'image', 'video', 'audio', 'file', 'link', 'card', 'custom'],
      },
      custom: ['wecom.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
    },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      resolvePeerName,
      describe: describeAccount,
      status: statusAccount,
      configPath: () => ['wecom', 'accounts'],
      logout: logoutAccount,
      login: loginFlow,
    },
    media: {
      // 入站下载失败时保留 native 引用；页面按需取回字节。
      async fetch({ accountId, segment, signal }) {
        const mediaId = segment?.media?.native?.id;
        if (!mediaId) return null;
        const result = await clientFor(accountId).downloadMedia({ mediaId, signal });
        return result.ok ? { bytes: result.bytes, mime: result.mime } : null;
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        const expectedPath = account.path ?? '/wecom';

        const server = createServer((request, response) => {
          handleRequest({ request, response, account, accountId, emit, expectedPath })
            .catch((error) => {
              logger.error('wecom 回调处理失败', error);
              if (!response.headersSent) response.writeHead(500).end();
              else response.end();
            });
        });

        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(account.port ?? 0, () => resolve());
        });
        servers.set(accountId, server);

        if (signal.aborted) {
          await closeServer(server);
          servers.delete(accountId);
          return;
        }

        await new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            closeServer(server).then(() => {
              servers.delete(accountId);
              resolve();
            });
          }, { once: true });
        });
      },

      address(accountId) {
        const server = servers.get(accountId);
        const address = server?.address();
        return typeof address === 'object' && address ? { port: address.port } : null;
      },
    },
    outbound: {
      send: sendOutgoing,
      async sendText(accountId, peer, message, signal) {
        return clientFor(accountId).sendText({ peer, message, signal });
      },
    },
  })];
}
