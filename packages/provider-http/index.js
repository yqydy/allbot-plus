// 通用 HTTP webhook provider：任何系统都能 POST 进来，作为兜底渠道。
// 这是唯一可以无凭据做真进程 E2E 的渠道。
import { createServer } from 'node:http';
import { AMS_VERSION, defineProvider, RISK, STATUS, validateAmsCapability, WAY } from '../core/index.js';
import { mediaBytes } from '../shared/outbound-media.js';

const MAX_BODY_BYTES = 1024 * 1024;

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

function attachmentToSegment(attachment, channelId, platform, accountId) {
  if (!attachment || typeof attachment !== 'object') return null;
  const type = attachment.type ?? attachment.kind;

  if (type === 'link' && typeof attachment.url === 'string') {
    return {
      type: 'link',
      url: attachment.url,
      ...(attachment.title ? { title: String(attachment.title) } : {}),
    };
  }
  if (type === 'location'
    && typeof attachment.latitude === 'number'
    && typeof attachment.longitude === 'number') {
    return {
      type: 'location',
      latitude: attachment.latitude,
      longitude: attachment.longitude,
      ...(attachment.title ? { title: String(attachment.title) } : {}),
    };
  }
  if (!['image', 'video', 'audio', 'file'].includes(type)) return null;

  const url = attachment.url ?? attachment.fileUrl;
  const nativeId = attachment.mediaId ?? attachment.fileId;
  const media = {
    ...(url
      ? { kind: 'url', url: String(url) }
      : {
        kind: 'native',
        native: {
          platform,
          connectionId: `${channelId}|${accountId}`,
          id: String(nativeId ?? attachment.id ?? ''),
        },
      }),
    ...(attachment.mime ?? attachment.contentType
      ? { mime: String(attachment.mime ?? attachment.contentType) }
      : {}),
    ...(typeof (attachment.size ?? attachment.fileSize) === 'number'
      ? { size: attachment.size ?? attachment.fileSize }
      : {}),
    ...(typeof attachment.width === 'number' ? { width: attachment.width } : {}),
    ...(typeof attachment.height === 'number' ? { height: attachment.height } : {}),
    ...(typeof attachment.durationMs === 'number' ? { durationMs: attachment.durationMs } : {}),
    ...(attachment.filename ? { filename: String(attachment.filename) } : {}),
  };

  if (type === 'file') {
    return {
      type: 'file',
      media,
      ...(attachment.filename ? { filename: String(attachment.filename) } : {}),
    };
  }
  if (type === 'image') {
    return { type: 'image', media, ...(attachment.alt ? { alt: String(attachment.alt) } : {}) };
  }
  if (type === 'video') {
    return { type: 'video', media, ...(attachment.caption ? { caption: String(attachment.caption) } : {}) };
  }
  return { type: 'audio', media, ...(attachment.caption ? { caption: String(attachment.caption) } : {}) };
}

function toDraft(body, channelId, platform, accountId, configured) {
  const conversation = body.conversation && typeof body.conversation === 'object' ? body.conversation : null;
  const sessionRaw = conversation
    ? conversation.nativeId
    : body.conversationId ?? body.sessionId ?? body.conversation ?? body.chatId;
  const senderRaw = body.sender;
  const senderId = typeof senderRaw === 'object'
    ? (senderRaw?.nativeId ?? senderRaw?.id)
    : (senderRaw ?? body.from ?? body.fromId ?? '');
  const senderName = typeof senderRaw === 'object' ? senderRaw?.name : body.senderName;
  const inferredType = typeof sessionRaw === 'string' && sessionRaw.startsWith('group:') ? 'group' : 'dm';

  let segments;
  if (Array.isArray(body.segments) && body.segments.length > 0) {
    segments = body.segments;
  } else {
    segments = [];
    const text = body.text ?? body.content ?? body.message ?? body.messageStr ?? '';
    if (typeof text === 'string' && text !== '') segments.push({ type: 'text', text });
    const attachments = body.attachments ?? body.media;
    if (Array.isArray(attachments)) {
      for (const attachment of attachments) {
        const segment = attachmentToSegment(attachment, channelId, platform, accountId);
        if (segment) segments.push(segment);
      }
    }
  }

  return {
    messageId: conversation && configured
      ? (typeof body.nativeId === 'string' ? body.nativeId : undefined)
      : (conversation ? body.nativeId : body.messageId ?? body.id),
    ...(configured && typeof body.eventId === 'string' && body.eventId.trim() ? { eventId: body.eventId } : {}),
    ...(configured && typeof body.commandId === 'string' && body.commandId.trim() ? { commandId: body.commandId } : {}),
    messageType: conversation ? conversation.kind : body.messageType ?? body.type ?? inferredType,
    sessionId: conversation ? sessionRaw : sessionRaw ?? body.from ?? senderId,
    sender: {
      id: String(senderId ?? ''),
      ...(senderName ? { name: String(senderName) } : {}),
    },
    messageStr: body.text ?? body.content ?? body.message ?? body.messageStr ?? '',
    ...(configured || segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction: body.direction ?? ((body.isSelf ?? senderRaw?.isSelf) ? 'outbound' : 'inbound'),
    isSelf: Boolean(body.isSelf ?? senderRaw?.isSelf),
    threadId: conversation ? conversation.threadId ?? null : body.threadId ?? null,
    ...(body.replyTo ? { replyTo: body.replyTo } : {}),
    ...(body.extensions !== undefined ? { extensions: body.extensions } : {}),
    timestamp: body.occurredAt ?? body.timestamp,
    raw: body,
  };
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

const HTTP_SEGMENTS = {
  receive: ['text', 'image', 'video', 'audio', 'file', 'location', 'link', 'custom', 'unsupported'],
  send: ['text', 'image', 'video', 'audio', 'file', 'location', 'link', 'custom'],
};

function createHttpProvider({ id, label, platform, accounts, capabilities }, deps, configured = false) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const servers = new Map();

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  async function listDirectory(accountId, peer) {
    const account = resolveAccount(accountId);
    const directoryUrl = typeof account.directoryUrl === 'string' ? account.directoryUrl.trim() : '';
    if (!directoryUrl) return { users: [], roles: [], special: [] };
    try {
      const url = new URL(directoryUrl);
      url.searchParams.set('conversationId', String(peer?.id ?? ''));
      url.searchParams.set('messageType', peer?.messageType ?? 'dm');
      if (peer?.threadId) url.searchParams.set('threadId', String(peer.threadId));
      const headers = {};
      if (account.token) headers.authorization = `Bearer ${account.token}`;
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(5000)
        : undefined;
      const response = await fetchImpl(url.toString(), { headers, ...(signal ? { signal } : {}) });
      if (!response.ok) return { users: [], roles: [], special: [] };
      const data = await response.json();
      return {
        users: (Array.isArray(data?.users) ? data.users : [])
          .filter((user) => user && user.id !== undefined && user.id !== null)
          .map((user) => ({
            id: String(user.id),
            name: String(user.name ?? user.id),
            ...(user.avatar ? { avatar: String(user.avatar) } : {}),
            ...(user.bot ? { bot: true } : {}),
          })),
        roles: (Array.isArray(data?.roles) ? data.roles : [])
          .filter((role) => role && role.id !== undefined && role.id !== null)
          .map((role) => ({ id: String(role.id), name: String(role.name ?? role.id) })),
        special: (Array.isArray(data?.special) ? data.special : [])
          .filter((item) => item === 'all' || item === 'here'),
      };
    } catch {
      return { users: [], roles: [], special: [] };
    }
  }

  async function postReply(accountId, peer, outgoing, signal) {
    const account = resolveAccount(accountId);
    if (!account.replyUrl) {
      return { ok: false, error: '未配置 replyUrl', retryable: false };
    }

    const segments = [];
    for (const segment of outgoing?.segments ?? []) {
      if (segment.media?.kind !== 'uploadId') {
        segments.push(segment);
        continue;
      }
      const resolved = await mediaBytes(segment.media, { fetchImpl, signal });
      if (!resolved.ok) {
        return { ok: false, error: resolved.error, retryable: false, code: resolved.code };
      }
      if (resolved.bytes.length > 256 * 1024) {
        return { ok: false, error: 'HTTP 渠道附件需小于 256 KB', retryable: false, code: 'MEDIA_UNRESOLVED' };
      }
      segments.push({
        ...segment,
        media: {
          kind: 'data',
          data: resolved.bytes.toString('base64'),
          mime: resolved.mime,
          size: resolved.bytes.length,
          ...(resolved.filename ? { filename: resolved.filename } : {}),
        },
      });
    }

    const body = {
      ...(configured ? {
        protocolVersion: outgoing.protocolVersion ?? AMS_VERSION,
        channelId: id,
        ...(outgoing.commandId ? { commandId: outgoing.commandId } : {}),
        ...(outgoing.idempotencyKey ? { idempotencyKey: outgoing.idempotencyKey } : {}),
      } : {}),
      conversationId: peer?.id,
      messageType: peer?.messageType ?? 'dm',
      ...(peer?.threadId ? { threadId: peer.threadId } : {}),
      text: outgoing?.text ?? '',
      ...(Array.isArray(outgoing?.segments) ? { segments } : {}),
      ...(outgoing?.replyTo ? { replyTo: outgoing.replyTo } : {}),
      ...(outgoing?.extensions ? { extensions: outgoing.extensions } : {}),
    };

    try {
      const response = await fetchImpl(account.replyUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
          ...(configured && response.status >= 500 ? { outcomeKnown: false } : {}),
        };
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        // 对端可以不返回 JSON
      }
      return {
        ok: true,
        ...(typeof data?.messageId === 'string' && data.messageId.trim() !== ''
          ? { platformMessageId: data.messageId }
          : (Number.isSafeInteger(data?.messageId) ? { platformMessageId: String(data.messageId) } : {})),
      };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, ...(configured ? { outcomeKnown: false } : {}) };
    }
  }

  return defineProvider({
    id,
    label,
    platform: configured ? platform : '任意系统',
    ...(configured ? { amsPlatform: platform } : {}),
    way: WAY.webhook,
    access: { type: 'webhook', capabilities: ['webhook'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '自研（通用兜底）',
    login: { kind: 'external', hint: '由对端系统向本机端口 POST JSON' },
    capabilities,
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      ...(configured ? { preserveAccountIds: true } : {}),
      resolveAccount,
    },
    inbound: {
      async start(accountId, emit, signal) {
        // 可能早于启动就被 stop：已 abort 就不监听端口
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        const expectedPath = account.path ?? '/inbound';

        const server = createServer(async (request, response) => {
          try {
            const url = new URL(request.url ?? '/', 'http://localhost');
            if (url.pathname !== expectedPath) {
              response.writeHead(404).end();
              return;
            }
            if (request.method !== 'POST') {
              response.writeHead(405).end();
              return;
            }
            if (account.token) {
              const provided = request.headers['x-allbot-token']
                ?? (configured ? null : url.searchParams.get('token'));
              if (provided !== account.token) {
                response.writeHead(401).end();
                return;
              }
            }

            const raw = await readBody(request);
            let body;
            try {
              body = JSON.parse(raw);
            } catch {
              response.writeHead(400).end();
              return;
            }
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
              response.writeHead(400).end();
              return;
            }

            if (body.eventType !== undefined) {
              if (typeof body.eventType !== 'string' || body.eventType === ''
                || (body.protocolVersion !== undefined && body.protocolVersion !== AMS_VERSION)
                || typeof emit.event !== 'function') {
                response.writeHead(400, { 'content-type': 'application/json' })
                  .end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST' }));
                return;
              }
              const result = emit.event({
                eventId: body.eventId ?? body.id,
                eventType: body.eventType,
                ...(body.conversation ? { conversation: body.conversation } : {}),
                ...(body.messageRef ? { messageRef: body.messageRef } : {}),
                ...(body.occurredAt ? { occurredAt: body.occurredAt } : {}),
                data: body.data ?? {},
              });
              if (configured && result?.ok === false && result.problem !== 'duplicate') {
                response.writeHead(result.problem === 'STORE_ERROR' ? 503 : 422, { 'content-type': 'application/json' })
                  .end(JSON.stringify({ ok: false, code: result.problem }));
                return;
              }
              response.writeHead(200, { 'content-type': 'application/json' });
              response.end(JSON.stringify({ ok: true }));
              return;
            }

            if (configured && (
              (body.protocolVersion !== undefined && body.protocolVersion !== AMS_VERSION)
              || (typeof body.conversation === 'object' && body.conversation !== null
                && (typeof body.nativeId !== 'string'
                  || typeof body.conversation.nativeId !== 'string'
                  || !capabilities.chatTypes.includes(body.conversation.kind)))
            )) {
              response.writeHead(400, { 'content-type': 'application/json' })
                .end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST' }));
              return;
            }
            const result = emit(toDraft(body, id, platform, accountId, configured));
            if (configured && result?.ok === false && result.problem !== 'duplicate') {
              response.writeHead(result.problem === 'STORE_ERROR' ? 503 : 422, { 'content-type': 'application/json' })
                .end(JSON.stringify({ ok: false, code: result.problem }));
              return;
            }
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ ok: true }));
          } catch {
            if (!response.headersSent) response.writeHead(500).end();
            else response.end();
          }
        });

        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(account.port ?? 0, configured ? account.host ?? '127.0.0.1' : undefined, () => resolve());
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
      send: postReply,
      async sendText(accountId, peer, message, signal) {
        return postReply(accountId, peer, { text: message?.text ?? '' }, signal);
      },
    },
  });
}

export function createHttpProviders({ accounts = [], channels = [] } = {}, deps = {}) {
  if (!Array.isArray(channels)) throw new Error('http.channels 必须是数组');
  const legacy = accounts.length > 0 ? [createHttpProvider({
    id: 'http',
    label: '通用 HTTP webhook',
    platform: 'http',
    accounts,
    capabilities: {
      chatTypes: ['dm', 'group'],
      segments: HTTP_SEGMENTS,
      // 通用 webhook 原样转发 replyTo，由对端系统决定是否使用。
      reply: { quote: true, thread: true, passive: true },
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
    },
  }, deps)] : [];
  const registered = new Set();
  const configured = channels.map(({ id, label = id, platform = id, accounts: channelAccounts, capabilities = {} }) => {
    if (typeof id !== 'string' || !/^x-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || registered.has(id)) {
      throw new Error('http.channels 的 id 必须以 x- 开头且唯一');
    }
    registered.add(id);
    if (!Array.isArray(channelAccounts) || channelAccounts.length === 0) {
      throw new Error(`http.channels.${id}.accounts 必须是非空数组`);
    }
    const accountIds = new Set();
    for (const account of channelAccounts) {
      if (typeof account?.id !== 'string' || !account.id.trim() || accountIds.has(account.id)
        || typeof account.token !== 'string' || !account.token.trim()) {
        throw new Error(`http.channels.${id} 的账号必须有唯一 id 和 token`);
      }
      accountIds.add(account.id);
    }
    const declared = {
      chatTypes: ['dm', 'group'],
      segments: HTTP_SEGMENTS,
      reply: { quote: true, thread: true, passive: true },
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
      ...capabilities,
    };
    const checked = validateAmsCapability(declared);
    if (!checked.ok) throw new Error(`http.channels.${id} 的能力无效：${checked.problems.join('、')}`);
    return createHttpProvider({ id, label, platform, accounts: channelAccounts, capabilities: declared }, deps, true);
  });
  return [...legacy, ...configured];
}
