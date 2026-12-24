// QQ 官方机器人 provider：支持 WebSocket 网关与官方 Webhook 两种入站，出站走 OpenAPI。
// 群/C2C 必须被动回复（msg_id + msg_seq）；频道消息可在窗口外按主动消息尝试。
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { defineProvider, deriveText, RISK, STATUS, WAY } from '../core/index.js';
import { cacheInboundUrl } from '../shared/inbound-media.js';
import { isQuoteSchema, quoteSegmentsText } from '../shared/quote.js';
import { createQqbotClient, sceneOf } from './src/client.js';
import { validationSignature, verifySignature } from './src/crypto.js';

const MAX_BODY_BYTES = 1024 * 1024;

const DELETE_EVENT_SCENES = Object.freeze({
  MESSAGE_DELETE: 'guild_channel',
  PUBLIC_MESSAGE_DELETE: 'guild_channel',
  DIRECT_MESSAGE_DELETE: 'guild_dm',
});

const EVENT_SCENES = Object.freeze({
  C2C_MESSAGE_CREATE: 'c2c',
  GROUP_AT_MESSAGE_CREATE: 'group',
  // 全量群消息需要额外权限；事件体与 @ 消息一致。
  GROUP_MESSAGE_CREATE: 'group',
  AT_MESSAGE_CREATE: 'guild_channel',
  MESSAGE_CREATE: 'guild_channel',
  DIRECT_MESSAGE_CREATE: 'guild_dm',
});

const PASSIVE_LIMITS = Object.freeze({
  c2c: { windowMs: 60 * 60 * 1000, maxReplies: 4 },
  group: { windowMs: 5 * 60 * 1000, maxReplies: 5 },
  guild_channel: { windowMs: 5 * 60 * 1000, maxReplies: 5 },
  guild_dm: { windowMs: 5 * 60 * 1000, maxReplies: 5 },
});

const CONTENT_TOKEN = /(<@!?[^>]+>|@everyone|<qqbot-at-everyone\s*\/>|<#[^>]+>|<emoji:[^>]+>)/g;

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== '';
}

function normalizeTimestamp(value) {
  if (!value) return undefined;
  if (typeof value === 'number') {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  return value;
}

function toDeleteEvent(eventType, data) {
  const scene = DELETE_EVENT_SCENES[eventType];
  if (!scene) return null;
  const messageId = data?.id;
  const sessionId = scene === 'guild_dm' ? data?.guild_id : data?.channel_id;
  if (!isNonEmptyString(String(messageId ?? '')) || !isNonEmptyString(String(sessionId ?? ''))) {
    return null;
  }
  const timestamp = normalizeTimestamp(data?.timestamp);
  return {
    eventId: `qqbot:${eventType}:${messageId}`,
    eventType: 'message.deleted',
    conversation: {
      kind: scene === 'guild_dm' ? 'dm' : 'group',
      nativeId: String(sessionId),
      threadId: null,
    },
    messageRef: { nativeId: String(messageId) },
    ...(timestamp ? { occurredAt: timestamp } : {}),
    data: data?.op_user?.id
      ? { operator: { nativeId: String(data.op_user.id) } }
      : {},
  };
}

function normalizeContent(value) {
  return typeof value === 'string' ? value.replace(/^\s+/, '') : '';
}

function parseContent(content) {
  const segments = [];
  if (typeof content !== 'string' || content === '') return segments;

  for (const part of content.split(CONTENT_TOKEN)) {
    if (!part) continue;
    if (part === '@everyone' || part.startsWith('<qqbot-at-everyone')) {
      segments.push({ type: 'mention_all' });
    } else if (part.startsWith('<@')) {
      segments.push({ type: 'mention', nativeId: part.replace(/^<@!?/, '').replace(/>$/, '') });
    } else if (part.startsWith('<#')) {
      segments.push({
        type: 'unsupported',
        nativeType: 'channel_mention',
        summary: '[频道引用]',
        nativeId: part.slice(2, -1),
      });
    } else if (part.startsWith('<emoji:')) {
      segments.push({ type: 'sticker', kind: 'face', id: part.slice(7, -1), alt: '[表情]' });
    } else {
      segments.push({ type: 'text', text: part });
    }
  }
  return segments;
}

function attachmentsToSegments(data) {
  const attachments = Array.isArray(data?.attachments) ? data.attachments : [];
  const segments = [];

  for (const attachment of attachments) {
    const contentType = String(attachment?.content_type ?? '');
    const url = String(attachment?.url ?? attachment?.voice_wav_url ?? '');
    if (!url) continue;

    const media = {
      kind: 'url',
      url,
      ...(contentType.includes('/') ? { mime: contentType } : {}),
      ...(typeof attachment?.size === 'number' ? { size: attachment.size } : {}),
      ...(typeof attachment?.width === 'number' ? { width: attachment.width } : {}),
      ...(typeof attachment?.height === 'number' ? { height: attachment.height } : {}),
      ...(attachment?.filename ? { filename: String(attachment.filename) } : {}),
    };

    if (contentType.startsWith('image/')) segments.push({ type: 'image', media });
    else if (contentType.startsWith('video/')) segments.push({ type: 'video', media });
    else if (contentType === 'voice' || contentType.startsWith('audio/')) {
      segments.push({ type: 'audio', media, audioKind: 'voice' });
    } else {
      segments.push({
        type: 'file',
        media,
        ...(attachment?.filename ? { filename: String(attachment.filename) } : {}),
      });
    }
  }
  return segments;
}

function arkSegment(data) {
  if (!data?.ark_data || typeof data.ark_data !== 'object') return null;
  return {
    type: 'custom',
    platform: 'qqbot',
    schema: 'qqbot.ark.v1',
    description: 'QQ ARK 结构化消息',
    payload: data.ark_data,
    fallbackText: '[QQ 卡片]',
  };
}

// message_type=103 的引用消息把被引用内容放在 msg_elements（可嵌套）。
// 平台不给被引用消息 ID，按 AMS §8.1 用 custom 段承载，不伪造 replyTo。
function quoteSegment(data) {
  const quoted = elementSegments(data);
  if (quoted.length === 0) return null;
  const text = deriveText(quoted);
  return {
    type: 'custom',
    platform: 'qqbot',
    schema: 'qqbot.quote.v1',
    description: 'QQ 官方机器人引用消息：被引用的文本、图片或卡片元素',
    payload: {
      senderName: '',
      text,
      quotedMessageType: Number(data?.message_type ?? 103),
      quoted,
    },
    fallbackText: text || '[引用]',
  };
}

function elementSegments(data) {
  if (!Array.isArray(data?.msg_elements)) return [];
  const segments = [];
  for (const element of data.msg_elements) {
    if (!element || typeof element !== 'object') continue;
    if (typeof element.content === 'string' && element.content !== '') {
      segments.push({ type: 'text', text: element.content });
    }
    segments.push(...attachmentsToSegments(element));
    const ark = arkSegment(element);
    if (ark) segments.push(ark);
    segments.push(...elementSegments(element));
  }
  return segments;
}

const URL_MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);

// 平台给的附件 URL 会过期；入站时尽量落盘为 uploadId，失败则保留原 URL。
async function persistUrlMedia(segments, fetchImpl) {
  return Promise.all(segments.map(async (segment) => {
    const media = segment?.media;
    if (!URL_MEDIA_TYPES.has(segment?.type) || media?.kind !== 'url' || !media.url) return segment;
    const cached = await cacheInboundUrl({
      url: media.url,
      mime: media.mime,
      filename: media.filename ?? segment.filename,
      width: media.width,
      height: media.height,
      fetchImpl,
    });
    return cached ? { ...segment, media: cached } : segment;
  }));
}

async function toDraft(eventType, data, fetchImpl) {
  const scene = EVENT_SCENES[eventType];
  if (!scene) return null;

  const content = normalizeContent(data?.content);
  const quote = Number(data?.message_type) === 103 && Array.isArray(data?.msg_elements) && data.msg_elements.length > 0
    ? quoteSegment(data)
    : null;
  // 103 的 msg_elements 是被引用内容，不能当正文；content 才是本次回复。
  const segments = quote
    ? [quote, ...(content === '' ? [] : parseContent(content)), ...attachmentsToSegments(data)]
    : (content === ''
      ? [...elementSegments(data), ...attachmentsToSegments(data)]
      : [...parseContent(content), ...attachmentsToSegments(data)]);
  const ark = arkSegment(data);
  if (ark) segments.push(ark);

  // 保持段顺序与文本汇总不变，只替换可落盘的 URL 媒体。
  const persistedSegments = await persistUrlMedia(segments, fetchImpl);

  const senderId = scene === 'c2c'
    ? data?.author?.user_openid
    : scene === 'group'
      ? (data?.author?.member_openid ?? data?.author?.id)
      : data?.author?.id;
  const sessionId = scene === 'c2c'
    ? data?.author?.user_openid
    : scene === 'group'
      ? data?.group_openid
      : scene === 'guild_channel'
        ? data?.channel_id
        : data?.guild_id;
  const name = data?.author?.username;
  const isSelf = data?.author?.bot === true;

  return {
    messageId: data?.id,
    messageType: scene === 'c2c' || scene === 'guild_dm' ? 'dm' : 'group',
    sessionId,
    sender: {
      id: String(senderId ?? ''),
      ...(name ? { name: String(name) } : {}),
    },
    messageStr: quote ? deriveText(persistedSegments) : (content || deriveText(persistedSegments)),
    ...(persistedSegments.length > 0 ? { segments: persistedSegments, segmentsFormat: 'ams' } : {}),
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    // AMS §9.3：键必须带命名空间并写清 description/value。
    extensions: {
      'qqbot.event': {
        description: 'QQ 官方机器人事件类型与消息场景，用于区分单聊、群聊与频道',
        value: { eventType, scene },
      },
    },
    timestamp: normalizeTimestamp(data?.timestamp),
    raw: { event: eventType, data },
  };
}

function textFromSegments(segments, scene) {
  return segments.map((segment) => {
    switch (segment.type) {
      case 'text':
        return segment.text ?? '';
      case 'mention':
        return `<@${segment.nativeId ?? segment.userId ?? ''}>`;
      case 'mention_all':
        return scene === 'group' ? '<qqbot-at-everyone />' : '@everyone';
      case 'link':
        return segment.title ? `${segment.title} ${segment.url}` : (segment.url ?? '');
      case 'sticker':
        return segment.id ? `<emoji:${segment.id}>` : (segment.alt ?? '');
      default:
        return '';
    }
  }).join('');
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done, { once: true });
  });
}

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

function sendJson(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export function createQqbotProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  const servers = new Map();
  const passive = new Map();
  const seqCounters = new Map();
  const loginFlows = new Map();
  const connectionStates = new Map();
  const logger = deps.logger ?? { error() {} };
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, createQqbotClient({
        account: resolveAccount(accountId),
        fetchImpl: deps.fetchImpl,
        WebSocketImpl: deps.WebSocketImpl,
      }));
    }
    return clients.get(accountId);
  }

  function accountOrNull(accountId) {
    try {
      return resolveAccount(accountId);
    } catch {
      return null;
    }
  }

  function describeAccount(accountId) {
    const account = accountOrNull(accountId);
    if (!account) return null;
    return {
      id: account.id,
      label: account.label ?? account.name ?? account.id,
      detail: [
        `AppID ${account.appId || '未配置'}`,
        account.sandbox ? '沙箱' : '生产',
        (account.transport ?? 'websocket') === 'webhook' ? 'Webhook' : 'WebSocket',
      ].join(' · '),
    };
  }

  async function accountStatus(accountId) {
    const account = accountOrNull(accountId);
    if (!account) return { state: 'unknown', detail: '账号不存在' };
    if (!isNonEmptyString(String(account.appId ?? ''))
      || !isNonEmptyString(String(account.appSecret ?? ''))) {
      return { state: 'offline', detail: '未配置 AppID / AppSecret' };
    }

    // 在线只代表凭证与 WebSocket 正常；没有主动消息额度时，QQ 只允许被动回复。
    const passiveNote = account.allowActive === true ? '' : '；仅能被动回复入站会话';
    // 运行中的账号以实际连接状态为准，避免“token 有效但 WebSocket 已断”仍显示在线。
    const connection = connectionStates.get(accountId);
    if (connection) {
      if (connection.state === 'connected') {
        return { state: 'online', detail: `${connection.detail ?? '连接正常'}${passiveNote}` };
      }
      if (connection.state === 'connecting') {
        return { state: 'unknown', detail: connection.detail ?? '连接中' };
      }
      return { state: 'offline', detail: connection.detail ?? '连接已断开' };
    }

    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5500) : undefined;
    const probed = await clientFor(accountId).probe({ signal });
    return probed?.state === 'online'
      ? { ...probed, detail: `${probed.detail ?? '连接正常'}${passiveNote}` }
      : probed;
  }

  function accountConfigPath() {
    return ['qqbot', 'accounts'];
  }

  // 官方接口：DM 用 /v2/users/{openid}/info；群用 /v2/groups/{group_openid}/info（群信息需白名单）。
  async function resolvePeerName(accountId, { kind, nativeId } = {}) {
    const account = accountOrNull(accountId);
    const id = String(nativeId ?? '').trim();
    if (!account || id === '') return null;
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5000) : undefined;
    try {
      const client = clientFor(accountId);
      if (kind === 'dm') {
        const result = await client.getUserInfo({ openid: id, signal });
        if (!result.ok) return null;
        const name = result.data?.username;
        return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
      }
      if (kind === 'group') {
        const result = await client.getGroupInfo({ groupOpenid: id, signal });
        if (!result.ok) return null;
        const name = result.data?.group_name;
        return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function logoutAccount(accountId) {
    clients.delete(accountId);
    connectionStates.delete(accountId);
    const server = servers.get(accountId);
    if (server) {
      servers.delete(accountId);
      await closeServer(server);
    }
    for (const key of [...passive.keys()]) {
      if (key.startsWith(`${accountId}|`)) passive.delete(key);
    }
    for (const key of [...seqCounters.keys()]) {
      if (key.startsWith(`${accountId}|`)) seqCounters.delete(key);
    }
    for (const [flowId, flow] of loginFlows) {
      if (flow.accountId === accountId) loginFlows.delete(flowId);
    }
  }

  const LOGIN_FIELDS = Object.freeze([
    {
      name: 'appId',
      label: 'AppID',
      type: 'text',
      required: true,
      placeholder: 'QQ 开放平台 → 应用详情',
      help: 'QQ 开放平台 → 应用管理 → 应用详情',
    },
    {
      name: 'appSecret',
      label: 'AppSecret',
      type: 'password',
      required: true,
      placeholder: '只写入本机 allbot.config.json',
      help: '应用详情 → AppSecret；通常只显示一次，丢了要重置',
    },
    {
      name: 'botSecret',
      label: 'BotSecret（Webhook 可选）',
      type: 'password',
      required: false,
      placeholder: '留空沿用原值；WebSocket 模式可留空',
    },
  ]);

  function loginFields(account) {
    if (!account) return LOGIN_FIELDS.map((field) => ({ ...field }));
    return LOGIN_FIELDS.map((field) => {
      if (field.name === 'appId' && account.appId) {
        return { ...field, required: false, placeholder: account.appId, help: '留空沿用当前 AppID' };
      }
      if (field.name === 'appSecret') {
        return { ...field, required: false, placeholder: '已保存，留空沿用', help: '留空沿用已保存的 AppSecret；更换应用时才填写' };
      }
      if (field.name === 'botSecret') {
        return { ...field, help: '留空沿用原值；WebSocket 模式可留空' };
      }
      return { ...field };
    });
  }

  function buildLoginAccount(existing, values) {
    const id = existing?.id ?? `qqbot-${values.appId}`;
    const base = existing
      ? { ...existing }
      : {
        id,
        sandbox: true,
        transport: 'websocket',
        allowActive: false,
        intents: 33554432,
        port: 0,
        path: '/qqbot',
      };
    return {
      ...base,
      id,
      appId: values.appId,
      appSecret: values.appSecret,
      botSecret: values.botSecret || existing?.botSecret || '',
    };
  }

  async function validateLoginAccount(account) {
    const client = createQqbotClient({
      account,
      fetchImpl: deps.fetchImpl,
      WebSocketImpl: deps.WebSocketImpl,
    });
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(5500) : undefined;
    await client.getAccessToken({ force: true, signal });
  }

  function loginStart({ accountId = null } = {}) {
    const existing = accountId === null ? null : resolveAccount(accountId);
    const flowId = randomUUID();
    loginFlows.set(flowId, { flowId, accountId: existing?.id ?? null, existing });
    return {
      flowId,
      kind: 'form',
      state: 'pending',
      title: existing ? `重新登录 ${existing.id}` : '绑定 QQ 官方机器人',
      instructions: '打开 QQ 开放平台 → 应用管理 → 创建机器人 → 应用详情，拿 AppID / AppSecret。群聊还要把机器人拉进群并 @它；Webhook 模式再填 BotSecret，WebSocket 模式可留空。',
      helpUrl: 'https://q.qq.com/',
      fields: loginFields(existing),
    };
  }

  function loginPoll(flowId) {
    const flow = loginFlows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'expired', message: '登录流程不存在或已过期，请重新开始' };
    }
    return { flowId, kind: 'form', state: 'pending', fields: loginFields(flow.existing) };
  }

  async function loginSubmit(flowId, values = {}) {
    const flow = loginFlows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'form', state: 'failed', message: '登录流程不存在或已过期，请重新开始' };
    }
    const appId = String(values.appId ?? '').trim() || String(flow.existing?.appId ?? '').trim();
    // 重新登录时留空密钥表示沿用已保存值，避免用户为了重连去开放平台重抄密钥。
    const appSecret = String(values.appSecret ?? '').trim() || String(flow.existing?.appSecret ?? '').trim();
    const botSecret = String(values.botSecret ?? '').trim();
    if (!appId || !appSecret) {
      return { flowId, kind: 'form', state: 'failed', message: '首次绑定必须填写 AppID / AppSecret' };
    }

    const account = buildLoginAccount(flow.existing, { appId, appSecret, botSecret });
    try {
      await validateLoginAccount(account);
    } catch (error) {
      const message = error?.status === 401 || error?.status === 403
        ? 'AppID / AppSecret 无效，或应用已被停用'
        : `无法验证凭据：${error?.message ?? '网络错误'}`;
      return { flowId, kind: 'form', state: 'failed', message };
    }

    loginFlows.delete(flowId);
    return {
      flowId,
      kind: 'form',
      state: 'success',
      result: {
        config: {
          path: ['qqbot', 'accounts'],
          account,
        },
      },
    };
  }

  function loginCancel(flowId) {
    loginFlows.delete(flowId);
  }

  function conversationKey(accountId, peer) {
    return `${accountId}|${peer?.messageType ?? 'dm'}:${peer?.id ?? ''}`;
  }

  function rememberPassive(accountId, eventType, draft) {
    if (draft.direction !== 'inbound'
      || !isNonEmptyString(String(draft.messageId ?? ''))
      || !isNonEmptyString(String(draft.sessionId ?? ''))) return;
    const scene = EVENT_SCENES[eventType];
    const key = conversationKey(accountId, { messageType: draft.messageType, id: draft.sessionId });
    passive.set(key, {
      messageId: String(draft.messageId),
      scene,
      at: now(),
    });
    if (passive.size > 2000) {
      const oldest = passive.keys().next().value;
      passive.delete(oldest);
    }
  }

  async function handleEvent(accountId, eventType, data, emit) {
    const deleteEvent = toDeleteEvent(eventType, data);
    if (deleteEvent) {
      if (typeof emit.event === 'function') emit.event(deleteEvent);
      return true;
    }

    const draft = await toDraft(eventType, data, fetchImpl);
    if (!draft) return false;
    // 先写被动上下文：监听器可能在 emit 内同步调用 hub.send。
    rememberPassive(accountId, eventType, draft);
    emit(draft);
    return true;
  }

  function resolvePassive(accountId, peer, scene, outgoing) {
    const explicit = outgoing?.replyTo?.nativeMessageId ?? outgoing?.replyTo?.messageId;
    if (explicit !== undefined && explicit !== null && explicit !== '') {
      const messageId = String(explicit);
      return { messageId, seq: (seqCounters.get(`${accountId}|${messageId}`) ?? 0) + 1 };
    }

    const context = passive.get(conversationKey(accountId, peer));
    if (!context) return null;
    const limit = PASSIVE_LIMITS[context.scene] ?? PASSIVE_LIMITS[scene];
    if (!limit) return null;
    if (now() - context.at > limit.windowMs) return null;
    const sent = seqCounters.get(`${accountId}|${context.messageId}`) ?? 0;
    if (sent >= limit.maxReplies) return null;
    return { messageId: context.messageId, seq: sent + 1 };
  }

  function commitPassive(accountId, passiveRef) {
    if (!passiveRef) return;
    const key = `${accountId}|${passiveRef.messageId}`;
    seqCounters.set(key, passiveRef.seq);
    if (seqCounters.size > 2000) {
      const oldest = seqCounters.keys().next().value;
      seqCounters.delete(oldest);
    }
  }

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const account = resolveAccount(accountId);
    const client = clientFor(accountId);
    const scene = sceneOf(peer);
    const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
    // AMS §15.2：未声明/未实现的段明确拒绝，不能静默变成空文本。
    const unsupported = segments.find((segment) => (
      !['text', 'mention', 'mention_all', 'image', 'video', 'audio', 'link', 'sticker'].includes(segment.type)
      && !(segment.type === 'custom' && isQuoteSchema(segment.schema))
    ));
    if (unsupported) {
      return {
        ok: false,
        error: `QQ 官方机器人不支持的消息段：${unsupported.type}`,
        retryable: false,
        code: 'UNSUPPORTED_SEGMENT',
      };
    }
    const quoteText = quoteSegmentsText(segments);
    const bodyText = textFromSegments(segments, scene);
    // quote-only 时不能再回退 outgoing.text（它已包含引用块），否则会重复。
    const text = quoteText ? `${quoteText}${bodyText}` : (bodyText || outgoing?.text || '');
    const medias = segments.filter((segment) => ['image', 'video', 'audio'].includes(segment.type));
    if (medias.length > 1) {
      return { ok: false, error: 'QQ 单条消息只支持一个媒体段', retryable: false };
    }

    const passiveRef = resolvePassive(accountId, peer, scene, outgoing);
    if ((scene === 'group' || scene === 'c2c') && !passiveRef && account.allowActive !== true) {
      return {
        ok: false,
        error: 'QQ 群聊/单聊只能被动回复：请先在窗口内收到该会话消息（群 5 分钟、单聊 60 分钟）；如账号有主动消息额度，可设置 allowActive=true',
        retryable: false,
      };
    }

    const body = { content: text, msg_type: 0 };
    if (passiveRef) {
      body.msg_id = passiveRef.messageId;
      // 官方文档：频道场景不需要 msg_seq，群/C2C 才用它和 msg_id 组成幂等键。
      if (scene === 'group' || scene === 'c2c') body.msg_seq = passiveRef.seq;
    }

    if (medias.length === 0) {
      if (text.trim() === '') return { ok: false, error: '空文本', retryable: false };
      const result = await client.sendMessage({ peer, body, signal });
      if (result.ok) commitPassive(accountId, passiveRef);
      return result;
    }

    const [media] = medias;
    if (scene === 'guild_channel' || scene === 'guild_dm') {
      if (media.type !== 'image') {
        return {
          ok: false,
          error: 'QQ 频道仅支持图片 URL 出站（平台限制）',
          retryable: false,
          code: 'PLATFORM_UNSUPPORTED',
        };
      }
      if (media.media?.kind !== 'url') {
        return {
          ok: false,
          error: 'QQ 频道仅支持公网图片 URL；平台不支持上传本地/uploadId 媒体',
          retryable: false,
          code: 'PLATFORM_UNSUPPORTED',
        };
      }
      body.image = media.media.url;
      body.content = text || ' ';
      const result = await client.sendMessage({ peer, body, signal });
      if (result.ok) commitPassive(accountId, passiveRef);
      return result;
    }

    const fileType = media.type === 'image' ? 1 : (media.type === 'video' ? 2 : 3);
    const uploaded = await client.uploadMedia({ peer, media: media.media, fileType, signal });
    if (!uploaded.ok) return uploaded;

    body.msg_type = 7;
    body.content = text || ' ';
    body.media = { file_info: uploaded.fileInfo };
    const result = await client.sendMessage({ peer, body, signal });
    if (result.ok) commitPassive(accountId, passiveRef);
    return result;
  }

  async function handleWebhookRequest({ request, response, account, accountId, emit, expectedPath }) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== expectedPath) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    if (request.headers['x-bot-appid'] && request.headers['x-bot-appid'] !== account.appId) {
      response.writeHead(401).end();
      return;
    }

    const raw = await readBody(request);
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      sendJson(response, 400, { error: 'invalid json' });
      return;
    }

    const secret = account.botSecret || account.appSecret;
    if (payload?.op === 13) {
      const plainToken = payload?.d?.plain_token;
      const eventTs = payload?.d?.event_ts;
      if (!isNonEmptyString(plainToken) || !isNonEmptyString(eventTs)) {
        sendJson(response, 400, { error: 'invalid validation' });
        return;
      }
      if (!secret) {
        sendJson(response, 500, { error: 'missing bot secret' });
        return;
      }
      sendJson(response, 200, {
        plain_token: plainToken,
        signature: validationSignature(secret, eventTs, plainToken),
      });
      return;
    }

    const timestamp = request.headers['x-signature-timestamp'];
    const signature = request.headers['x-signature-ed25519'];
    if (!secret || !timestamp || !signature
      || !verifySignature(secret, String(timestamp), raw, String(signature))) {
      sendJson(response, 401, { error: 'invalid signature' });
      return;
    }

    if (payload?.op === 0 && typeof payload.t === 'string') {
      await handleEvent(accountId, payload.t, payload.d, emit);
    }
    sendJson(response, 200, { op: 12, d: 0 });
  }

  async function startWebhook({ account, accountId, emit, signal }) {
    const expectedPath = account.path ?? '/qqbot';
    const server = createServer((request, response) => {
      handleWebhookRequest({ request, response, account, accountId, emit, expectedPath })
        .catch((error) => {
          logger.error('qqbot webhook 回调处理失败', error);
          if (!response.headersSent) response.writeHead(500).end();
          else response.end();
        });
    });

    connectionStates.set(accountId, {
      state: 'connecting',
      at: now(),
      detail: 'Webhook 监听启动中',
    });
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(account.port ?? 0, () => resolve());
      });
    } catch (error) {
      connectionStates.set(accountId, {
        state: 'disconnected',
        at: now(),
        detail: `Webhook 监听启动失败：${error.message}`,
      });
      throw error;
    }
    servers.set(accountId, server);
    connectionStates.set(accountId, {
      state: 'connected',
      at: now(),
      detail: 'Webhook 监听中',
    });

    if (signal.aborted) {
      await closeServer(server);
      servers.delete(accountId);
      connectionStates.set(accountId, {
        state: 'disconnected',
        at: now(),
        detail: 'Webhook 已停止',
      });
      return;
    }

    await new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        closeServer(server).then(() => {
          servers.delete(accountId);
          connectionStates.set(accountId, {
            state: 'disconnected',
            at: now(),
            detail: 'Webhook 已停止',
          });
          resolve();
        });
      }, { once: true });
    });
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group' || !peer.id) {
      return { users: [], roles: [], special: [] };
    }
    // 频道（guild）使用另一套成员接口，当前不混用；群聊使用 group_openid。
    if (sceneOf(peer) !== 'group') {
      return { users: [], roles: [], special: ['all'] };
    }
    try {
      const client = clientFor(accountId);
      const users = [];
      let cursor = '';
      let truncated = false;
      for (let page = 0; page < 20; page += 1) {
        const result = await client.listGroupMembers({
          groupOpenid: String(peer.id),
          cursor,
          limit: 30,
        });
        // 11253：应用没有成员接口白名单；401/403 同理，只能回退 @全体。
        if (!result.ok) {
          const detail = [result.code, result.message].filter(Boolean).join(' ');
          return {
            users: [],
            roles: [],
            special: ['all'],
            error: 'DIRECTORY_UNAVAILABLE',
            message: `QQ 官方未返回成员列表${detail ? `：${detail}` : ''}`,
          };
        }
        for (const member of result.members) {
          const id = member.member_openid ?? member.memberOpenid;
          if (!id) continue;
          users.push({
            id: String(id),
            name: String(member.username ?? id),
            ...(member.bot ? { bot: true } : {}),
          });
        }
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
        if (page === 19) truncated = true;
      }
      return {
        users,
        roles: [],
        special: ['all'],
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      return {
        users: [],
        roles: [],
        special: ['all'],
        error: 'DIRECTORY_UNAVAILABLE',
        message: error?.message ?? '读取 QQ 群成员失败',
      };
    }
  }

  return [defineProvider({
    id: 'qqbot',
    label: 'QQ 官方机器人',
    platform: 'QQ',
    way: WAY.official,
    access: {
      type: 'websocket',
      capabilities: ['websocket', 'webhook'],
      resolve(context) {
        try {
          const accountId = context?.accountId;
          const account = accounts.find((item) => item.id === accountId);
          return account?.transport === 'webhook' ? 'webhook' : 'websocket';
        } catch {
          return 'websocket';
        }
      },
      note: '默认 WebSocket 网关；account.transport=webhook 时走官方 Webhook 回调',
    },
    status: STATUS.implemented,
    risk: RISK.none,
    source: 'QQ 开放平台',
    login: { kind: 'credentials', hint: 'QQ 开放平台拿 appId / appSecret；Webhook 另需 botSecret' },
    capabilities: {
      chatTypes: ['dm', 'group'],
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
      media: { inbound: ['image', 'video', 'audio', 'file'], outbound: ['image', 'video', 'audio'] },
      segments: {
        receive: [
          'text', 'mention', 'mention_all', 'image', 'video', 'audio',
          'file', 'sticker', 'custom', 'unsupported',
        ],
        send: ['text', 'mention', 'mention_all', 'image', 'video', 'audio', 'link', 'sticker', 'custom'],
      },
      custom: ['qqbot.quote.v1'],
      mentions: { users: true, all: true, requiresGroup: true },
      // 被动回复必须带 msg_id；没有被动上下文时平台拒绝发送。
      reply: { quote: false, thread: false, passive: true },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: describeAccount,
      status: accountStatus,
      configPath: accountConfigPath,
      logout: logoutAccount,
      resolvePeerName,
      login: {
        start: loginStart,
        poll: loginPoll,
        submit: loginSubmit,
        cancel: loginCancel,
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);

        if ((account.transport ?? 'websocket') === 'webhook') {
          await startWebhook({ account, accountId, emit, signal });
          return;
        }

        const client = clientFor(accountId);
        let delay = 1000;

        while (!signal.aborted) {
          connectionStates.set(accountId, {
            state: 'connecting',
            at: now(),
            detail: 'WebSocket 连接中',
          });
          try {
            const token = await client.getAccessToken();
            if (signal.aborted) break;
            const gatewayUrl = await client.getGatewayUrl(token);
            if (signal.aborted) break;

            await client.connect({
              token,
              gatewayUrl,
              signal,
              onEvent: (eventType, data) => {
                // 入站落盘是异步任务，必须挂 catch，避免 unhandled rejection。
                handleEvent(accountId, eventType, data, emit).catch((error) => {
                  logger.error('qqbot 入站事件处理失败', error);
                });
              },
              onState: (state, info) => {
                if (state === 'connected') {
                  connectionStates.set(accountId, {
                    state: 'connected',
                    at: now(),
                    detail: 'WebSocket 已连接',
                  });
                  return;
                }
                const suffix = info?.code ? `（${info.code}）` : '';
                connectionStates.set(accountId, {
                  state: 'disconnected',
                  at: now(),
                  detail: `WebSocket 未连接${suffix}`,
                });
              },
            });
            delay = 1000;
          } catch (error) {
            connectionStates.set(accountId, {
              state: 'disconnected',
              at: now(),
              detail: `WebSocket 连接失败：${error.message}`,
            });
            logger.error('qqbot 网关连接失败', error);
          }

          if (signal.aborted) break;
          if (connectionStates.get(accountId)?.state !== 'disconnected') {
            connectionStates.set(accountId, {
              state: 'disconnected',
              at: now(),
              detail: 'WebSocket 未连接，等待重连',
            });
          }
          await sleep(delay, signal);
          delay = Math.min(delay * 2, 60000);
        }

        connectionStates.set(accountId, {
          state: 'disconnected',
          at: now(),
          detail: 'WebSocket 已停止',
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
        return sendOutgoing(accountId, peer, {
          segments: [{ type: 'text', text: message?.text ?? '' }],
          ...(message?.replyTo ? { replyTo: message.replyTo } : {}),
        }, signal);
      },
    },
  })];
}
