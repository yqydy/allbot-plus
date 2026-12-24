// 飞书 provider：官方长连接或事件订阅 v2 回调 → 统一草稿；出站走 im/v1/messages。
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { isQuoteSchema, quoteBlockText } from '../shared/quote.js';
import { createFeishuClient } from './src/client.js';
import { decryptMessage, signature, verifySignature } from './src/crypto.js';
import { createFeishuWsClient } from './src/ws.js';

const MAX_BODY_BYTES = 1024 * 1024;
const LONG_CONNECTION_MODES = new Set(['ws', 'long-connection', 'long_connection']);
const NAME_CACHE_TTL_MS = 10 * 60 * 1000;
const NAME_CACHE_FAIL_TTL_MS = 60 * 1000;
const NAME_CACHE_MAX = 2000;
const NAME_LOOKUP_TIMEOUT_MS = 800;

function headerValue(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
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

function toTimestamp(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? new Date(numeric).toISOString() : undefined;
}

function nativeMedia(id, accountId) {
  return {
    kind: 'native',
    native: { platform: 'feishu', connectionId: `feishu|${accountId}`, id: String(id ?? '') },
  };
}

function mentionOf(mention) {
  return {
    type: 'mention',
    ...(mention?.id?.open_id
      ? { nativeId: String(mention.id.open_id) }
      : (mention?.id?.user_id ? { nativeId: String(mention.id.user_id) } : {})),
    ...(mention?.name ? { name: String(mention.name) } : {}),
  };
}

function textSegments(text, mentions) {
  const raw = String(text ?? '');
  const list = Array.isArray(mentions) ? mentions.filter((item) => item?.key) : [];
  if (list.length === 0) return [{ type: 'text', text: raw }];

  const byKey = new Map(list.map((mention) => [String(mention.key), mentionOf(mention)]));
  const keys = [...byKey.keys()].sort((left, right) => right.length - left.length);
  const segments = [];
  let offset = 0;

  while (offset < raw.length) {
    const matched = keys.find((key) => raw.startsWith(key, offset));
    if (matched) {
      segments.push(byKey.get(matched));
      offset += matched.length;
      continue;
    }

    let next = raw.length;
    for (const key of keys) {
      const found = raw.indexOf(key, offset + 1);
      if (found !== -1 && found < next) next = found;
    }
    const textPart = raw.slice(offset, next);
    if (textPart !== '') segments.push({ type: 'text', text: textPart });
    offset = next;
  }

  return segments.length > 0 ? segments : [{ type: 'text', text: raw }];
}

function postSegments(content, accountId) {
  const lines = content?.zh_cn?.content;
  if (!Array.isArray(lines)) return [];

  const segments = [];
  lines.forEach((line, lineIndex) => {
    if (!Array.isArray(line)) return;
    if (lineIndex > 0) segments.push({ type: 'text', text: '\n' });
    for (const node of line) {
      if (!node || typeof node !== 'object') continue;
      switch (node.tag) {
        case 'text':
          segments.push({ type: 'text', text: String(node.text ?? '') });
          break;
        case 'a':
          segments.push({
            type: 'link',
            url: String(node.href ?? node.url ?? ''),
            ...(node.text ? { title: String(node.text) } : {}),
          });
          break;
        case 'at':
          if (String(node.user_id ?? '') === 'all') {
            segments.push({ type: 'mention_all' });
            break;
          }
          segments.push({
            type: 'mention',
            ...(node.user_id ? { nativeId: String(node.user_id) } : {}),
            ...(node.user_name ? { name: String(node.user_name) } : {}),
          });
          break;
        case 'img':
          segments.push({ type: 'image', media: nativeMedia(node.image_key, accountId) });
          break;
        case 'media':
          segments.push({ type: 'video', media: nativeMedia(node.file_key, accountId) });
          break;
        case 'emotion':
          segments.push({ type: 'sticker', kind: 'emoji', alt: String(node.emoji_type ?? '[表情]') });
          break;
        case 'code_block':
          segments.push({ type: 'text', text: String(node.text ?? '') });
          break;
        case 'md':
          segments.push({ type: 'text', text: String(node.text ?? ''), format: 'markdown' });
          break;
        case 'hr':
          break;
        default:
          segments.push({
            type: 'unsupported',
            nativeType: String(node.tag ?? 'unknown'),
            summary: '[暂不支持的消息段]',
          });
      }
    }
  });
  return segments;
}

function messageSegments(message, content, accountId) {
  switch (message.message_type) {
    case 'text':
      return textSegments(content.text, message.mentions);
    case 'post':
      return postSegments(content, accountId);
    case 'image':
      return [{ type: 'image', media: nativeMedia(content.image_key, accountId) }];
    case 'file':
      return [{
        type: 'file',
        media: {
          ...nativeMedia(content.file_key, accountId),
          ...(content.file_name ? { filename: String(content.file_name) } : {}),
        },
        ...(content.file_name ? { filename: String(content.file_name) } : {}),
      }];
    case 'audio':
      return [{
        type: 'audio',
        media: nativeMedia(content.file_key, accountId),
        audioKind: 'voice',
      }];
    case 'media':
      return [{ type: 'video', media: nativeMedia(content.file_key, accountId) }];
    case 'sticker':
      return [{
        type: 'sticker',
        kind: 'sticker',
        ...(content.file_key ? { id: String(content.file_key) } : {}),
        media: nativeMedia(content.file_key, accountId),
      }];
    case 'interactive':
      return [{
        type: 'custom',
        platform: 'feishu',
        schema: 'feishu.card.v1',
        description: '飞书 interactive 卡片：卡片 JSON 结构见 payload',
        payload: typeof content === 'object' && content ? content : {},
        fallbackText: '[飞书卡片]',
      }];
    default:
      return [{
        type: 'unsupported',
        nativeType: String(message.message_type ?? 'unknown'),
        summary: '[暂不支持的消息段]',
      }];
  }
}

function toDraft(event, accountId, senderName) {
  const message = event?.message ?? {};
  const sender = event?.sender ?? {};

  let content = {};
  try {
    content = JSON.parse(message.content ?? '{}');
  } catch {
    // content 不是 JSON 时保留占位
  }

  const segments = messageSegments(message, content, accountId);
  // 入站阶段内部 messageId 还不存在：messageId 暂填平台 ID，
  // nativeMessageId 是平台引用 ID，出站以它为准。
  const replyTo = message.parent_id
    ? {
      messageId: String(message.parent_id),
      nativeMessageId: String(message.parent_id),
      mode: message.root_id && message.root_id !== message.parent_id ? 'thread' : 'quote',
    }
    : undefined;
  const isSelf = sender.sender_type === 'app' || sender.sender_type === 'bot';

  return {
    messageId: message.message_id,
    messageType: message.chat_type === 'group' ? 'group' : 'dm',
    sessionId: message.chat_id,
    sender: {
      id: String(
        sender.sender_id?.open_id
        ?? sender.sender_id?.user_id
        ?? sender.sender_id?.union_id
        ?? '',
      ),
      ...(senderName ? { name: String(senderName) } : {}),
    },
    // 有 AMS 段时交给 core 用 deriveText 生成文本，@_user_1 占位符才能变成 @王五。
    ...(segments.length > 0
      ? { segments, segmentsFormat: 'ams' }
      : {
        messageStr: message.message_type === 'text'
          ? (content.text ?? '')
          : `[${message.message_type ?? '消息'}]`,
      }),
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: message.thread_id ?? null,
    ...(replyTo ? { replyTo } : {}),
    timestamp: toTimestamp(message.create_time),
    raw: event,
  };
}

async function handleEventPayload({
  payload,
  accountId,
  emit,
  verificationToken,
  resolveSenderName,
}) {
  const header = payload?.header;
  if (verificationToken && header?.token !== verificationToken) {
    return { ok: false, status: 401 };
  }
  if (header?.event_type === 'im.message.recalled_v1') {
    const event = payload.event ?? {};
    const messageId = typeof event.message_id === 'string' ? event.message_id : '';
    if (messageId === '') return { ok: true, ignored: true };
    if (typeof emit.event === 'function') {
      const recallTime = Number(event.recall_time);
      emit.event({
        eventId: `feishu_recall:${messageId}`,
        eventType: 'message.deleted',
        messageRef: { nativeId: messageId },
        ...(Number.isFinite(recallTime)
          ? { occurredAt: new Date(recallTime).toISOString() }
          : {}),
        data: {
          ...(typeof event.recall_type === 'string' && event.recall_type
            ? { recallType: event.recall_type }
            : {}),
        },
      });
    }
    return { ok: true };
  }

  if (header?.event_type !== 'im.message.receive_v1') {
    return { ok: true, ignored: true };
  }

  const event = payload.event;
  // 只收真实用户消息；机器人/应用消息会形成自环。
  if (event?.sender?.sender_type !== 'user') {
    return { ok: true, ignored: true };
  }

  const senderName = await resolveSenderName?.({ accountId, event });
  emit(toDraft(event, accountId, senderName));
  return { ok: true };
}

export function createFeishuProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  const wsClients = new Map();
  const servers = new Map();
  const loginFlows = new Map();
  const nameCache = new Map();
  const peerNameCache = new Map();
  const botOpenIdCache = new Map();
  const logger = deps.logger ?? { error() {} };

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, createFeishuClient({
        account: resolveAccount(accountId),
        apiBase: deps.apiBase,
        fetchImpl: deps.fetchImpl,
      }));
    }
    return clients.get(accountId);
  }

  function wsClientFor(accountId) {
    if (!wsClients.has(accountId)) {
      wsClients.set(accountId, createFeishuWsClient({
        account: resolveAccount(accountId),
        apiBase: deps.apiBase,
        wsEndpointBase: deps.wsEndpointBase,
        fetchImpl: deps.fetchImpl,
        WebSocketImpl: deps.WebSocketImpl,
        logger,
        ...(deps.now ? { now: deps.now } : {}),
      }));
    }
    return wsClients.get(accountId);
  }

  function modeOf(account) {
    const mode = String(account.mode ?? '').toLowerCase();
    if (LONG_CONNECTION_MODES.has(mode)) return 'ws';
    if (mode === 'webhook') return 'webhook';
    if (mode === '' || mode === 'auto') {
      return account.port !== undefined && account.port !== null ? 'webhook' : 'ws';
    }
    throw new Error(`未知的飞书接入模式：${account.mode}`);
  }

  function modeLabel(account) {
    try {
      return modeOf(account) === 'ws' ? '长连接' : 'Webhook';
    } catch {
      return '未知模式';
    }
  }

  function describeAccount(accountId) {
    const account = resolveAccount(accountId);
    const appId = String(account.appId ?? '');
    return {
      id: account.id,
      label: account.label ?? account.name ?? (appId ? `飞书 ${appId.slice(-6)}` : account.id),
      detail: `${appId ? `AppID ${appId}` : '未配置 AppID'} · ${modeLabel(account)}`,
    };
  }

  function accountIdFor(appId) {
    const used = new Set(accounts.map((account) => account.id));
    const tail = String(appId ?? '').replace(/^cli_/, '').replace(/[^a-z0-9]/gi, '').slice(-8) || 'main';
    const base = `feishu-${tail}`;
    if (!used.has(base)) return base;
    let index = 2;
    while (used.has(`${base}-${index}`)) index += 1;
    return `${base}-${index}`;
  }

  function timeoutSignal(ms) {
    if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(ms);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    timer.unref?.();
    return controller.signal;
  }

  function probeSignal() {
    return timeoutSignal(5000);
  }

  function senderIdentity(event) {
    const senderId = event?.sender?.sender_id ?? {};
    if (senderId.open_id) return { id: String(senderId.open_id), type: 'open_id' };
    if (senderId.user_id) return { id: String(senderId.user_id), type: 'user_id' };
    if (senderId.union_id) return { id: String(senderId.union_id), type: 'union_id' };
    return { id: '', type: null };
  }

  async function botOpenIdFor(accountId, signal) {
    const cached = botOpenIdCache.get(accountId);
    if (cached && cached.expiresAt > Date.now()) return cached.id;
    const id = await clientFor(accountId).getBotOpenId({ signal });
    botOpenIdCache.set(accountId, {
      id: id ?? null,
      expiresAt: Date.now() + (id ? NAME_CACHE_TTL_MS : NAME_CACHE_FAIL_TTL_MS),
    });
    return id;
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group' || !peer.id) {
      return { users: [], roles: [], special: [] };
    }
    try {
      const client = clientFor(accountId);
      const signal = timeoutSignal(5000);
      const { items: members, truncated } = await client.listChatMembers({ chatId: peer.id, signal });
      const botOpenId = await botOpenIdFor(accountId, signal);
      return {
        users: (members ?? [])
          .filter((member) => member?.member_id)
          .map((member) => ({
            id: String(member.member_id),
            name: String(member.name || member.member_id),
            ...(member.member_id === botOpenId ? { bot: true } : {}),
          })),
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
        message: error?.message ?? '读取飞书群成员失败',
      };
    }
  }

  async function resolvePeerName(accountId, { kind, nativeId } = {}) {
    if (!nativeId || (kind !== 'dm' && kind !== 'group')) return null;

    const key = `${accountId}|${kind}|${nativeId}`;
    const now = Date.now();
    const cached = peerNameCache.get(key);
    if (cached && cached.expiresAt > now) return cached.name ?? null;

    const client = clientFor(accountId);
    const signal = timeoutSignal(5000);
    let name = null;

    try {
      const chat = await client.getChat({ chatId: nativeId, signal });
      const chatName = typeof chat?.name === 'string' ? chat.name.trim() : '';
      if (chatName) name = chatName;

      if (!name && kind === 'dm') {
        const members = await client.getChatMembers({ chatId: nativeId, signal });
        const botOpenId = await botOpenIdFor(accountId, signal);
        const peers = (members ?? []).filter(
          (member) => member?.member_id && member.member_id !== botOpenId,
        );
        if (!botOpenId && peers.length > 1) {
          // 无法区分机器人成员时宁可不写，避免把机器人昵称当成对方昵称。
          name = null;
        } else {
          const named = peers.find(
            (member) => typeof member.name === 'string' && member.name.trim() !== '',
          );
          if (named) {
            name = named.name.trim();
          } else if (peers[0]?.member_id) {
            name = await client.getUserName({
              userId: peers[0].member_id,
              userIdType: 'open_id',
              signal,
            });
          }
        }
      }
    } catch {
      name = null;
    }

    const trimmed = typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
    peerNameCache.set(key, {
      name: trimmed,
      expiresAt: Date.now() + (trimmed ? NAME_CACHE_TTL_MS : NAME_CACHE_FAIL_TTL_MS),
    });
    if (peerNameCache.size > NAME_CACHE_MAX) {
      const oldest = peerNameCache.keys().next().value;
      if (oldest !== undefined) peerNameCache.delete(oldest);
    }
    return trimmed;
  }

  async function resolveSenderName({ accountId, event }) {
    const direct = event?.sender?.name ?? event?.message?.sender_name;
    if (direct) return String(direct);

    const { id, type } = senderIdentity(event);
    if (!id || !type) return undefined;

    const key = `${accountId}|${id}`;
    const now = Date.now();
    const cached = nameCache.get(key);
    if (cached && cached.expiresAt > now) return cached.name ?? undefined;

    let name = null;
    try {
      name = await clientFor(accountId).getUserName({
        userId: id,
        userIdType: type,
        signal: timeoutSignal(NAME_LOOKUP_TIMEOUT_MS),
      });
    } catch {
      name = null;
    }

    const ttl = name ? NAME_CACHE_TTL_MS : NAME_CACHE_FAIL_TTL_MS;
    nameCache.set(key, { name: name ?? null, expiresAt: now + ttl });
    if (nameCache.size > NAME_CACHE_MAX) {
      const oldest = nameCache.keys().next().value;
      if (oldest !== undefined) nameCache.delete(oldest);
    }
    return name ?? undefined;
  }

  async function statusAccount(accountId) {
    const account = resolveAccount(accountId);
    if (!account.appId || !account.appSecret) {
      return { state: 'offline', detail: '未配置 AppID / AppSecret' };
    }
    const result = await clientFor(accountId).checkCredentials({ signal: probeSignal() });
    if (result.ok) {
      // 长连接模式下 tenant_access_token 有效不代表能收事件：必须有活跃 WS 连接才算 online。
      let wsMode = false;
      try {
        wsMode = modeOf(account) === 'ws';
      } catch {
        wsMode = false;
      }
      if (wsMode) {
        const ws = wsClients.get(accountId)?.getDiagnostics?.()
          ?? { state: 'idle', lastEventAt: null };
        const lastEvent = Number.isFinite(Number(ws.lastEventAt)) && ws.lastEventAt
          ? new Date(Number(ws.lastEventAt)).toISOString()
          : null;
        if (ws.state === 'connected') {
          return {
            state: 'online',
            detail: `tenant_access_token 有效，飞书长连接已连接（${lastEvent ? `最近事件 ${lastEvent}` : '尚未收到事件'}）`.slice(0, 200),
            ws: { ...ws },
          };
        }
        const wsLabel = ws.state === 'connecting'
          ? '长连接连接中'
          : (ws.state === 'reconnecting' ? '长连接重连中' : (ws.state === 'stopped' ? '长连接已停止' : '长连接未启动'));
        const lastErrorText = ws.state === 'reconnecting' && typeof ws.lastError === 'string' && ws.lastError
          ? `，最近错误：${ws.lastError.slice(0, 80)}`
          : '';
        return {
          state: 'offline',
          detail: `tenant_access_token 有效，但${wsLabel}（无法接收事件${lastErrorText}）`.slice(0, 200),
          ws: { ...ws },
        };
      }
      return { state: 'online', detail: `tenant_access_token 有效（${modeLabel(account)}）` };
    }
    if (result.code === 'NO_CREDENTIALS') {
      return { state: 'offline', detail: '未配置 AppID / AppSecret' };
    }
    if (result.network || result.code === 'NETWORK' || result.code === 'TIMEOUT') {
      return { state: 'offline', detail: '无法连接飞书开放平台' };
    }
    if ([10014, 21001, 99991663, 99991668].includes(Number(result.code))
      || result.status === 401 || result.status === 403) {
      return { state: 'expired', detail: 'AppID / AppSecret 无效或已失效' };
    }
    return {
      state: 'unknown',
      detail: result.message ? `飞书返回：${result.message}`.slice(0, 200) : '凭据检测失败',
    };
  }

  function loginFailureMessage(result) {
    if (result.code === 'NO_CREDENTIALS') return 'AppID 与 AppSecret 不能为空';
    if (result.code === 10014) return 'AppID 或 AppSecret 无效';
    if (result.code === 21001) {
      return '租户被飞书平台策略拦截（21001），请使用企业飞书租户的自建应用';
    }
    if (result.network || result.code === 'NETWORK' || result.code === 'TIMEOUT') {
      return '无法连接飞书开放平台，请检查网络后重试';
    }
    return result.message ? `验证失败：${result.message}`.slice(0, 200) : 'AppID / AppSecret 验证失败';
  }

  function loginView(flowId, flow) {
    return {
      flowId,
      kind: 'form',
      state: flow.state,
      ...(flow.message ? { message: flow.message } : {}),
    };
  }

  function startLogin({ accountId = null } = {}) {
    const existing = accountId ? resolveAccount(accountId) : null;
    const canReuse = Boolean(existing?.appId && existing?.appSecret);
    const flowId = randomUUID();
    loginFlows.set(flowId, {
      accountId,
      existing: existing ? { appId: existing.appId, appSecret: existing.appSecret } : null,
      state: 'pending',
      message: undefined,
    });
    return {
      flowId,
      kind: 'form',
      state: 'pending',
      title: existing ? '重新登录飞书应用' : '绑定飞书自建应用',
      instructions: existing
        ? 'AppID / AppSecret 可留空沿用已保存值；只填一个时另一个沿用，验证通过后覆盖当前账号凭据。'
        : '打开飞书开放平台 → 开发者后台 → 创建企业自建应用 → 凭证与基础信息，拿 AppID / AppSecret；开启机器人能力、长连接事件订阅并发布。',
      helpUrl: 'https://open.feishu.cn/',
      fields: [
        {
          name: 'appId',
          label: 'AppID',
          type: 'text',
          required: !canReuse,
          placeholder: canReuse ? existing.appId : 'cli_xxxxxxxxxxxxxxxx',
          help: canReuse
            ? `已保存：${existing.appId}；留空沿用`
            : '开发者后台 → 凭证与基础信息 → AppID',
        },
        {
          name: 'appSecret',
          label: 'AppSecret',
          type: 'password',
          required: !canReuse,
          placeholder: canReuse ? '已保存，留空沿用' : '应用 App Secret',
          help: canReuse
            ? '已保存，留空沿用；不会回显'
            : '凭证与基础信息 → App Secret；只写入本机配置，不会回显',
        },
      ],
    };
  }

  function pollLogin(flowId) {
    const flow = loginFlows.get(flowId);
    if (!flow) return { flowId, kind: 'form', state: 'expired', message: '登录流程已结束' };
    return loginView(flowId, flow);
  }

  async function submitLogin(flowId, values = {}) {
    const flow = loginFlows.get(flowId);
    if (!flow) return { flowId, kind: 'form', state: 'expired', message: '登录流程已结束' };

    const appId = typeof values.appId === 'string' ? values.appId.trim() : '';
    const appSecret = typeof values.appSecret === 'string' ? values.appSecret.trim() : '';

    let existing = flow.existing ?? null;
    if (flow.accountId) {
      try {
        existing = resolveAccount(flow.accountId);
      } catch {
        existing = flow.existing ?? null;
      }
    }
    const canReuse = Boolean(existing?.appId && existing?.appSecret);
    const effectiveAppId = appId || (canReuse ? existing.appId : '');
    const effectiveAppSecret = appSecret || (canReuse ? existing.appSecret : '');
    if (!effectiveAppId || !effectiveAppSecret) {
      flow.state = 'failed';
      flow.message = 'AppID 与 AppSecret 必填';
      return loginView(flowId, flow);
    }

    const account = existing
      ? {
        ...existing,
        id: existing.id ?? flow.accountId,
        appId: effectiveAppId,
        appSecret: effectiveAppSecret,
      }
      : {
        id: accountIdFor(effectiveAppId),
        appId: effectiveAppId,
        appSecret: effectiveAppSecret,
        mode: 'ws',
        port: 8791,
        path: '/feishu',
        encryptKey: '',
        verificationToken: '',
      };

    const result = await createFeishuClient({
      account,
      apiBase: deps.apiBase,
      fetchImpl: deps.fetchImpl,
    }).checkCredentials({ signal: probeSignal() });

    if (!result.ok) {
      flow.state = 'failed';
      flow.message = loginFailureMessage(result);
      return loginView(flowId, flow);
    }

    flow.state = 'success';
    flow.message = '绑定成功';
    return {
      flowId,
      kind: 'form',
      state: 'success',
      message: '绑定成功',
      result: {
        config: {
          path: ['feishu', 'accounts'],
          account,
        },
      },
    };
  }

  function cancelLogin(flowId) {
    loginFlows.delete(flowId);
  }

  async function logoutAccount(accountId) {
    const client = clients.get(accountId);
    client?.reset?.();
    clients.delete(accountId);
    wsClients.get(accountId)?.close?.();
    wsClients.delete(accountId);
    for (const key of nameCache.keys()) {
      if (key.startsWith(`${accountId}|`)) nameCache.delete(key);
    }
    for (const key of peerNameCache.keys()) {
      if (key.startsWith(`${accountId}|`)) peerNameCache.delete(key);
    }
    botOpenIdCache.delete(accountId);
  }

  async function handleRequest({ request, response, account, accountId, emit, expectedPath }) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== expectedPath) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }

    const raw = await readBody(request);
    // 飞书把 timestamp / nonce 放在请求头；旧版或自建网关也可能放 query，两者都兼容。
    const timestamp = headerValue(request.headers, 'x-lark-request-timestamp')
      ?? url.searchParams.get('timestamp')
      ?? '';
    const nonce = headerValue(request.headers, 'x-lark-request-nonce')
      ?? url.searchParams.get('nonce')
      ?? '';

    // 只有配置了 Encrypt Key 才验签。
    if (account.encryptKey) {
      const expected = signature(account.encryptKey, timestamp, nonce, raw);
      const actual = headerValue(request.headers, 'x-lark-signature');
      if (!verifySignature(expected, actual)) {
        response.writeHead(401).end();
        return;
      }
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      response.writeHead(400).end();
      return;
    }

    let payload = body;
    if (body?.encrypt) {
      if (!account.encryptKey) {
        response.writeHead(400).end();
        return;
      }
      try {
        payload = decryptMessage({ encryptKey: account.encryptKey, encrypt: body.encrypt });
      } catch {
        response.writeHead(400).end();
        return;
      }
    }

    if (payload?.type === 'url_verification' || payload?.challenge !== undefined) {
      if (account.verificationToken && payload.token !== account.verificationToken) {
        response.writeHead(401).end();
        return;
      }
      if (payload?.challenge === undefined) {
        response.writeHead(400).end();
        return;
      }
      sendJson(response, 200, { challenge: payload.challenge });
      return;
    }

    const result = await handleEventPayload({
      payload,
      accountId,
      emit,
      verificationToken: account.verificationToken,
      resolveSenderName,
    });
    if (!result.ok) {
      response.writeHead(result.status ?? 400).end();
      return;
    }
    sendJson(response, 200, { code: 0 });
  }

  function feishuText(segments) {
    return segments.map((segment) => {
      switch (segment.type) {
        case 'text':
          return segment.text ?? '';
        case 'mention':
          return segment.nativeId
            ? `<at user_id="${segment.nativeId}">${segment.name ?? ''}</at>`
            : `@${segment.name ?? ''}`;
        case 'mention_all':
          return '<at user_id="all">所有人</at>';
        case 'link':
          return segment.title ? `${segment.title} ${segment.url}` : segment.url;
        default:
          return '';
      }
    }).join('');
  }

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const client = clientFor(accountId);
    const segments = outgoing?.segments ?? [];
    const tasks = [];
    let pending = '';

    const flush = () => {
      if (pending !== '') {
        tasks.push({ msgType: 'text', content: { text: pending } });
        pending = '';
      }
    };

    for (const segment of segments) {
      if (segment.type === 'custom' && isQuoteSchema(segment.schema)) {
        pending += quoteBlockText(segment);
        continue;
      }
      if (['text', 'mention', 'mention_all', 'link'].includes(segment.type)) {
        pending += feishuText([segment]);
        continue;
      }
      flush();
      tasks.push({ segment });
    }
    flush();

    if (tasks.length === 0) {
      const text = outgoing?.text ?? '';
      if (text === '') return { ok: false, error: '空消息', retryable: false };
      tasks.push({ msgType: 'text', content: { text } });
    }

    const replyTo = outgoing?.replyTo;
    // 飞书 uuid 最长 50 字符；多段消息会拆成多条请求，复用同一个 uuid 会被平台去重，
    // 因此只在单条消息时透传 outbox 的幂等键。
    const idempotencyKey = String(outgoing?.idempotencyKey ?? outgoing?.uuid ?? '');
    const uuid = tasks.length === 1 && idempotencyKey !== '' && idempotencyKey.length <= 50
      ? idempotencyKey
      : undefined;
    let last = { ok: true };

    for (const task of tasks) {
      if (task.msgType === 'text') {
        last = await client.sendMessage({
          peer,
          msgType: 'text',
          content: task.content,
          replyTo,
          ...(uuid ? { uuid } : {}),
          signal,
        });
      } else {
        const { segment } = task;
        if (segment.type === 'card') {
          last = await client.sendMessage({
            peer,
            msgType: 'interactive',
            content: {
              config: { wide_screen_mode: true },
              header: {
                title: { tag: 'plain_text', content: segment.title ?? '消息' },
              },
              elements: [{
                tag: 'div',
                text: { tag: 'plain_text', content: segment.fallbackText },
              }],
            },
            replyTo,
            ...(uuid ? { uuid } : {}),
            signal,
          });
        } else if (segment.type === 'custom' && segment.platform === 'feishu') {
          last = await client.sendMessage({
            peer,
            msgType: 'interactive',
            content: segment.payload,
            replyTo,
            ...(uuid ? { uuid } : {}),
            signal,
          });
        } else if (segment.type === 'sticker') {
          // 飞书只允许转发机器人收到过的表情，file_key 来自入站 sticker。
          const fileKey = segment.media?.kind === 'native' ? segment.media.native?.id : null;
          if (!fileKey) {
            return {
              ok: false,
              error: '飞书表情出站需要机器人收到过的 file_key',
              retryable: false,
              code: 'UNSUPPORTED_CAPABILITY',
            };
          }
          last = await client.sendMessage({
            peer,
            msgType: 'sticker',
            content: { file_key: String(fileKey) },
            replyTo,
            ...(uuid ? { uuid } : {}),
            signal,
          });
        } else if (['image', 'video', 'audio', 'file'].includes(segment.type)) {
          // 已知 MIME 时先拒绝不支持的格式，避免无意义上传。
          if (segment.type === 'audio' && segment.media?.mime
            && !/opus|ogg/i.test(segment.media.mime)) {
            return {
              ok: false,
              error: '飞书语音仅支持 OPUS（ogg/opus）',
              retryable: false,
              code: 'UNSUPPORTED_CAPABILITY',
            };
          }
          if (segment.type === 'video' && segment.media?.mime
            && !/^video\/mp4/i.test(segment.media.mime)) {
            return {
              ok: false,
              error: '飞书视频仅支持 MP4',
              retryable: false,
              code: 'UNSUPPORTED_CAPABILITY',
            };
          }

          const kind = segment.type === 'image' ? 'image' : 'file';
          const media = segment.type === 'file' && segment.filename && !segment.media?.filename
            ? { ...segment.media, filename: segment.filename }
            : segment.media;
          const uploaded = await client.uploadMedia({ media, kind, signal });
          if (!uploaded.ok) return uploaded;

          // 飞书语音只接受 OPUS，视频只接受 MP4；其它格式先拒绝，避免平台 230055。
          if (segment.type === 'audio' && uploaded.fileType !== 'opus') {
            return {
              ok: false,
              error: '飞书语音仅支持 OPUS（ogg/opus）',
              retryable: false,
              code: 'UNSUPPORTED_CAPABILITY',
            };
          }
          if (segment.type === 'video' && uploaded.fileType !== 'mp4') {
            return {
              ok: false,
              error: '飞书视频仅支持 MP4',
              retryable: false,
              code: 'UNSUPPORTED_CAPABILITY',
            };
          }

          const msgType = segment.type === 'image'
            ? 'image'
            : (segment.type === 'video' ? 'media' : segment.type);
          const content = segment.type === 'image'
            ? { image_key: uploaded.key }
            : { file_key: uploaded.key };
          last = await client.sendMessage({
            peer,
            msgType,
            content,
            replyTo,
            ...(uuid ? { uuid } : {}),
            signal,
          });
        } else {
          return {
            ok: false,
            error: `飞书出站不支持段类型：${segment.type}`,
            retryable: false,
            code: 'UNSUPPORTED_SEGMENT',
          };
        }
      }
      if (!last.ok) return last;
    }

    return last;
  }

  return [defineProvider({
    id: 'feishu',
    label: '飞书',
    platform: '飞书',
    way: WAY.official,
    access: {
      type: 'websocket',
      capabilities: ['websocket', 'webhook'],
      // 与 inbound.start 共用 modeOf 规则；读取账号配置失败时回落默认长连接。
      resolve(context) {
        try {
          const accountId = context?.accountId;
          const account = accounts.find((item) => item.id === accountId);
          if (!account) return 'websocket';
          return modeOf(account) === 'webhook' ? 'webhook' : 'websocket';
        } catch {
          return 'websocket';
        }
      },
      note: '默认飞书长连接（websocket）；账号 mode=webhook 或 auto+port 时走 Webhook 回调',
    },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '飞书开放平台',
    login: { kind: 'credentials', hint: '飞书开放平台拿 appId / appSecret / Encrypt Key' },
    capabilities: {
      chatTypes: ['dm', 'group'],
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
      media: {
        inbound: ['image', 'video', 'audio', 'file', 'sticker'],
        outbound: ['image', 'video', 'audio', 'file', 'sticker'],
      },
      segments: {
        receive: [
          'text', 'mention', 'mention_all', 'image', 'video', 'audio',
          'file', 'sticker', 'link', 'custom', 'unsupported',
        ],
        send: ['text', 'mention', 'mention_all', 'image', 'video', 'audio', 'file', 'link', 'card', 'sticker', 'custom'],
      },
      custom: ['feishu.card.v1', 'feishu.quote.v1'],
      reply: { quote: true, thread: true, passive: false },
      mentions: { users: true, all: true, requiresGroup: false },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: describeAccount,
      status: statusAccount,
      resolvePeerName,
      configPath: () => ['feishu', 'accounts'],
      logout: logoutAccount,
      login: {
        start: startLogin,
        poll: pollLogin,
        submit: submitLogin,
        cancel: cancelLogin,
      },
    },
    media: {
      // 飞书资源下载需要 message_id + file_key；入站 message.nativeId 就是 message_id。
      async fetch({ accountId, segment, message, signal }) {
        const fileKey = segment?.media?.native?.id;
        const messageId = message?.nativeId;
        if (!fileKey || !messageId) return null;
        const type = segment.type === 'image' ? 'image' : 'file';
        try {
          return await clientFor(accountId).downloadResource({ messageId, fileKey, type, signal });
        } catch (error) {
          // 向上抛可区分的 FeishuMediaError（server 目前会捕获并降级为 MEDIA_UNRESOLVED，需后续协调透传）。
          logger.error('飞书媒体下载失败', {
            code: error?.code,
            reason: error?.reason,
            httpStatus: error?.httpStatus,
            feishuCode: error?.feishuCode,
            retryable: error?.retryable,
          });
          throw error;
        }
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);

        // 长连接：官方 WebSocket 事件订阅，主动连出，不需要公网回调。
        if (modeOf(account) === 'ws') {
          await wsClientFor(accountId).connect({
            signal,
            onEvent: (payload) => {
              // 连接已经用 appId/appSecret 鉴权，事件明文到达，不再校验 verificationToken。
              return handleEventPayload({ payload, accountId, emit, resolveSenderName });
            },
          });
          return;
        }

        const expectedPath = account.path ?? '/feishu';

        const server = createServer((request, response) => {
          handleRequest({ request, response, account, accountId, emit, expectedPath })
            .catch((error) => {
              logger.error('feishu 回调处理失败', error);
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
