// 钉钉 Stream provider：主动连出 WebSocket，不需要公网回调；回复优先 sessionWebhook，过期后走 OpenAPI。
import { defineProvider, deriveText, RISK, STATUS, WAY } from '../core/index.js';
import { cacheInboundUrl } from '../shared/inbound-media.js';
import { mediaBytes } from '../shared/outbound-media.js';
import { createQuoteSegment, isQuoteSchema, quoteBlockText } from '../shared/quote.js';
import { createDingtalkClient } from './src/client.js';
import { createDingtalkAccounts } from './src/accounts.js';
import { activeMediaMessage, planMediaUpload } from './src/media.js';

const WEBHOOK_SKEW_MS = 30_000;

function nativeMedia(id, accountId) {
  return {
    kind: 'native',
    native: { platform: 'dingtalk', connectionId: `dingtalk|${accountId}`, id: String(id ?? '') },
  };
}

function imageSegment(content, accountId) {
  return {
    type: 'image',
    media: nativeMedia(content?.downloadCode ?? content?.pictureDownloadCode, accountId),
  };
}

function richTextSegments(items, accountId) {
  if (!Array.isArray(items)) return [];
  const segments = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'picture' || item.downloadCode || item.pictureDownloadCode) {
      segments.push(imageSegment(item, accountId));
      continue;
    }
    if (typeof item.text === 'string' && item.text !== '') {
      segments.push({ type: 'text', text: item.text });
    }
  }
  return segments;
}

function payloadSegments(payload, accountId) {
  const content = payload?.content ?? {};

  switch (payload?.msgtype) {
    case 'text':
      return [{ type: 'text', text: String(payload?.text?.content ?? '') }];
    case 'markdown':
      return [{
        type: 'text',
        text: String(payload?.markdown?.text ?? payload?.text?.content ?? ''),
        format: 'markdown',
      }];
    case 'richText':
      return richTextSegments(content?.richText, accountId);
    case 'picture':
      return [imageSegment(content, accountId)];
    case 'audio':
      return [{ type: 'audio', media: nativeMedia(content?.downloadCode, accountId), audioKind: 'voice' }];
    case 'video': {
      const seconds = Number(content?.duration);
      return [{
        type: 'video',
        media: nativeMedia(content?.downloadCode, accountId),
        ...(Number.isFinite(seconds) && seconds >= 0 ? { durationMs: Math.round(seconds * 1000) } : {}),
      }];
    }
    case 'file':
      return [{
        type: 'file',
        media: {
          ...nativeMedia(content?.downloadCode, accountId),
          ...(content?.fileName ? { filename: String(content.fileName) } : {}),
        },
        ...(content?.fileName ? { filename: String(content.fileName) } : {}),
      }];
    default:
      // 部分回调不带 msgtype 但带 text.content；按文本处理，避免丢正文。
      if (typeof payload?.text?.content === 'string' && payload.text.content !== '') {
        return [{ type: 'text', text: payload.text.content }];
      }
      return [{
        type: 'unsupported',
        nativeType: String(content?.unknownMsgType ?? payload?.msgtype ?? 'unknown'),
        summary: '[暂不支持的消息段]',
      }];
  }
}

function repliedText(replied) {
  if (typeof replied?.content?.text === 'string') return replied.content.text;
  if (Array.isArray(replied?.content?.richText)) {
    return replied.content.richText.map((part) => String(part?.text ?? '')).join('');
  }
  if (replied?.content?.fileName) return `[文件 ${replied.content.fileName}]`;
  return '';
}

function quotedFromPayload(payload) {
  // 新格式：text.isReplyMsg + text.repliedMsg；旧格式：quoteMessage。
  const replied = payload?.text?.isReplyMsg ? payload.text.repliedMsg : null;
  if (replied) {
    return {
      msgId: replied.msgId,
      senderId: replied.senderId,
      text: repliedText(replied),
    };
  }
  const legacy = payload?.quoteMessage;
  if (legacy && typeof legacy === 'object') {
    return {
      msgId: legacy.msgId,
      senderId: legacy.senderId,
      text: typeof legacy.text?.content === 'string' ? legacy.text.content : '',
    };
  }
  return null;
}

function toDraft(payload, accountId) {
  const segments = payloadSegments(payload, accountId);
  const senderId = String(payload?.senderStaffId ?? payload?.senderId ?? '');
  // 昵称优先 senderNick；部分消息类型没有昵称时退回 staffId / senderId，避免页面显示空白。
  const senderName = payload?.senderNick ?? payload?.senderStaffId ?? senderId;

  // 钉钉会把正文里的 @机器人 替换成一个空格，只在 isInAtList / atUsers 留痕。
  // 这里补一个 mention 段，让收件箱能看到这条消息确实 @ 了机器人。
  let mentionedBot = false;
  if (payload?.isInAtList) {
    const botId = payload.chatbotUserId ?? payload.atUsers?.[0]?.dingtalkId;
    if (botId && !segments.some((segment) => (
      segment.type === 'mention' && String(segment.nativeId ?? '') === String(botId)
    ))) {
      segments.unshift({
        type: 'mention',
        kind: 'user',
        nativeId: String(botId),
        name: String(payload.chatbotName ?? '机器人'),
      });
      const firstText = segments.find((segment) => segment.type === 'text');
      if (firstText && typeof firstText.text === 'string') {
        firstText.text = firstText.text.replace(/^\s+/, '');
      }
      mentionedBot = true;
    }
  }

  // 钉钉的引用正文放在 repliedMsg/quoteMessage 里，主文本通常只剩回复内容。
  const quoted = quotedFromPayload(payload);
  const quoteSegment = quoted?.text
    ? createQuoteSegment({
      providerId: 'dingtalk',
      senderName: quoted.senderId === payload?.chatbotUserId ? '机器人' : '',
      text: quoted.text,
    })
    : null;
  if (quoteSegment) {
    const insertAt = segments[0]?.type === 'mention' ? 1 : 0;
    segments.splice(insertAt, 0, quoteSegment);
  }

  const quotedNativeId = quoted?.msgId ? String(quoted.msgId) : '';
  // 有引用正文时用 custom 引用段展示，避免前端同时画 replyTo 和 custom 两个引用块。
  const replyTo = quotedNativeId && !quoteSegment
    ? {
      messageId: quotedNativeId,
      nativeMessageId: quotedNativeId,
      mode: 'quote',
      ...(quoted?.text ? { fallbackText: `> ${quoted.senderId === payload?.chatbotUserId ? '机器人' : '对方'}: ${quoted.text.slice(0, 80)}` } : {}),
    }
    : undefined;

  return {
    messageId: payload?.msgId,
    messageType: payload?.conversationType === '2' ? 'group' : 'dm',
    sessionId: payload?.conversationId,
    sender: {
      id: senderId,
      nativeId: senderId,
      ...(senderName ? { name: String(senderName) } : {}),
    },
    messageStr: (mentionedBot || quoteSegment)
      ? deriveText(segments)
      : (payload?.text?.content ?? deriveText(segments) ?? `[${payload?.msgtype ?? '消息'}]`),
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(payload?.senderId ? {
      extensions: {
        'dingtalk.sender': {
          description: '钉钉发送者 openDingTalkId 与 staffId，供原生引用回复使用',
          value: {
            openDingTalkId: String(payload.senderId),
            staffId: String(payload.senderStaffId ?? ''),
          },
          visibility: 'private',
        },
      },
    } : {}),
    direction: 'inbound',
    isSelf: false,
    threadId: null,
    timestamp: payload?.createAt ? new Date(Number(payload.createAt)).toISOString() : undefined,
    raw: payload,
  };
}

// 把 AMS 出站段拆成钉钉单类型消息：文本合并，其余逐条发送。
function planTasks(outgoing) {
  const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
  if (segments.length === 0) {
    const text = String(outgoing?.text ?? '');
    return text ? [{ kind: 'text', text }] : [];
  }

  const tasks = [];
  let buffer = '';
  let atUserIds = [];
  let isAtAll = false;
  const flushText = () => {
    if (buffer !== '') {
      tasks.push({
        kind: 'text',
        text: buffer,
        ...(atUserIds.length > 0 ? { atUserIds: [...atUserIds] } : {}),
        ...(isAtAll ? { isAtAll: true } : {}),
      });
      buffer = '';
    }
    atUserIds = [];
    isAtAll = false;
  };

  for (const segment of segments) {
    switch (segment?.type) {
      case 'text':
        if (segment.format === 'markdown') {
          flushText();
          tasks.push({ kind: 'markdown', title: String(segment.text ?? '').slice(0, 20), text: String(segment.text ?? '') });
        } else {
          buffer += String(segment.text ?? '');
        }
        break;
      case 'mention': {
        const id = segment.nativeId ?? segment.userId;
        if (id !== undefined && id !== null && String(id) !== '') {
          // 钉钉要求正文同时出现 @userId，at.atUserIds 才会触发原生提醒。
          buffer += `@${String(id)} `;
          atUserIds.push(String(id));
        } else {
          buffer += `@${segment.name ?? ''}`;
        }
        break;
      }
      case 'mention_all':
        buffer += '@所有人';
        isAtAll = true;
        break;
      case 'link':
        flushText();
        tasks.push({ kind: 'link', segment });
        break;
      case 'image':
      case 'audio':
      case 'file':
      case 'video':
        flushText();
        tasks.push({ kind: segment.type, segment });
        break;
      case 'card':
        flushText();
        tasks.push({ kind: 'card', segment });
        break;
      case 'custom':
        if (isQuoteSchema(segment.schema)) {
          buffer += quoteBlockText(segment);
          break;
        }
        return {
          error: `钉钉不支持该消息段：${segment?.schema ?? 'custom'}`,
          code: 'UNSUPPORTED_SEGMENT',
          retryable: false,
        };
      default:
        return {
          error: `钉钉不支持该消息段：${segment?.type ?? 'unknown'}`,
          code: 'UNSUPPORTED_SEGMENT',
          retryable: false,
        };
    }
  }
  flushText();
  return tasks;
}

function webhookPayload(task) {
  const at = (task.atUserIds?.length > 0 || task.isAtAll)
    ? {
      ...(task.atUserIds?.length > 0 ? { atUserIds: task.atUserIds } : {}),
      ...(task.isAtAll ? { isAtAll: true } : {}),
    }
    : null;
  switch (task.kind) {
    case 'text':
      return { msgtype: 'text', text: { content: task.text }, ...(at ? { at } : {}) };
    case 'markdown':
      return { msgtype: 'markdown', markdown: { title: task.title, text: task.text }, ...(at ? { at } : {}) };
    case 'image': {
      const media = task.segment?.media;
      if (media?.kind !== 'url') {
        return { error: '钉钉图片需要可公网访问的 URL', code: 'MEDIA_UNRESOLVED', retryable: false };
      }
      return { msgtype: 'image', image: { photoURL: media.url } };
    }
    case 'link': {
      const segment = task.segment;
      return {
        msgtype: 'link',
        link: {
          title: segment.title ?? segment.url,
          text: segment.description ?? '',
          messageUrl: segment.url,
          ...(segment.thumbnail?.kind === 'url' ? { picUrl: segment.thumbnail.url } : {}),
        },
      };
    }
    case 'card': {
      const segment = task.segment;
      const action = segment.actions?.find((item) => item?.url) ?? segment.actions?.[0];
      return {
        msgtype: 'actionCard',
        actionCard: {
          title: segment.title ?? '消息',
          text: segment.fallbackText ?? '',
          ...(action?.url ? { singleTitle: action.label, singleURL: action.url } : {}),
        },
      };
    }
    default:
      return { error: `钉钉不支持该消息段：${task.kind}`, code: 'UNSUPPORTED_CAPABILITY', retryable: false };
  }
}

function activeMessage(task) {
  switch (task.kind) {
    case 'text':
      return { msgKey: 'sampleText', msgParam: { content: task.text } };
    case 'markdown':
      return { msgKey: 'sampleMarkdown', msgParam: { title: task.title, text: task.text } };
    case 'image': {
      const media = task.segment?.media;
      if (media?.kind !== 'url') {
        return { error: '钉钉图片需要可公网访问的 URL', code: 'MEDIA_UNRESOLVED', retryable: false };
      }
      return { msgKey: 'sampleImageMsg', msgParam: { photoURL: media.url } };
    }
    case 'link': {
      const segment = task.segment;
      return {
        msgKey: 'sampleLink',
        msgParam: {
          title: segment.title ?? segment.url,
          text: segment.description ?? '',
          messageUrl: segment.url,
          ...(segment.thumbnail?.kind === 'url' ? { picUrl: segment.thumbnail.url } : {}),
        },
      };
    }
    case 'card': {
      const segment = task.segment;
      const action = segment.actions?.find((item) => item?.url);
      if (action?.url) {
        return {
          msgKey: 'sampleActionCard',
          msgParam: {
            title: segment.title ?? '消息',
            text: segment.fallbackText ?? '',
            singleTitle: action.label,
            singleURL: action.url,
          },
        };
      }
      return {
        msgKey: 'sampleMarkdown',
        msgParam: { title: segment.title ?? '消息', text: segment.fallbackText ?? '' },
      };
    }
    default:
      return { error: `钉钉不支持该消息段：${task.kind}`, code: 'UNSUPPORTED_CAPABILITY', retryable: false };
  }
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

export function createDingtalkProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  // conversationId → 最近一次入站消息里的回复凭据；不写进消息，也不持久化。
  const conversations = new Map();
  // Stream 连接状态：账号页的“在线”不能只看 access_token，否则断流也显示绿色。
  const streamStates = new Map();

  function setStreamState(accountId, state, detail) {
    streamStates.set(accountId, { state, detail, at: now() });
  }
  // 按顺序处理入站消息；媒体下载是异步的，串行化避免同一账号的消息乱序。
  const inboundQueues = new Map();
  const logger = deps.logger ?? { error() {} };
  const now = deps.now ?? Date.now;
  const reconnectBaseMs = deps.reconnectBaseMs ?? 1000;
  const reconnectMaxMs = deps.reconnectMaxMs ?? 60000;

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function clientOptions(account) {
    return {
      account,
      fetchImpl: deps.fetchImpl,
      WebSocketImpl: deps.WebSocketImpl,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {}),
    };
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, createDingtalkClient(clientOptions(resolveAccount(accountId))));
    }
    return clients.get(accountId);
  }

  const accountApi = createDingtalkAccounts({
    accounts,
    clientFor,
    createClient: (account) => createDingtalkClient(clientOptions(account)),
    forgetClient: (accountId) => clients.delete(accountId),
    conversations,
    getStreamState: (accountId) => streamStates.get(accountId),
    now,
    probeTimeoutMs: deps.probeTimeoutMs,
  });

  function conversationKey(accountId, conversationId) {
    return `${accountId}|${conversationId}`;
  }

  // 入站媒体：downloadCode 换临时 URL 后立刻落盘；失败时保留 native 引用，消息本身不丢。
  async function resolveMediaSegments(segments, { client, robotCode, signal }) {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    return Promise.all(segments.map(async (segment) => {
      if (!['image', 'audio', 'video', 'file'].includes(segment.type)) return segment;
      const native = segment.media?.native;
      if (!native?.id || !robotCode) return segment;

      const downloaded = await client.downloadMedia({
        downloadCode: native.id,
        robotCode,
        signal,
      });
      if (!downloaded.ok) return segment;

      const cached = await cacheInboundUrl({
        url: downloaded.url,
        mime: segment.media?.mime,
        filename: segment.media?.filename ?? segment.filename,
        width: segment.media?.width,
        height: segment.media?.height,
        fetchImpl,
      });
      if (cached) return { ...segment, media: cached };

      const media = { ...segment.media };
      delete media.native;
      return { ...segment, media: { ...media, kind: 'url', url: downloaded.url } };
    }));
  }

  async function buildDraft(payload, accountId, signal) {
    const draft = toDraft(payload, accountId);
    if (!Array.isArray(draft.segments) || draft.segments.length === 0) return draft;

    const account = resolveAccount(accountId);
    const robotCode = payload?.robotCode ?? account.robotCode;
    const segments = await resolveMediaSegments(draft.segments, {
      client: clientFor(accountId),
      robotCode,
      signal,
    });
    return { ...draft, segments, segmentsFormat: 'ams' };
  }

  function rememberPayload(accountId, payload) {
    if (!payload?.conversationId) return;
    const key = conversationKey(accountId, payload.conversationId);
    const previous = conversations.get(key) ?? {};
    const account = resolveAccount(accountId);
    const robotCode = payload.robotCode ?? previous.robotCode ?? account.robotCode;

    // 首次从入站消息学到 robotCode 时写回配置：否则重启后主动发送会一直缺 robotCode。
    if (typeof robotCode === 'string' && robotCode !== '' && account.robotCode !== robotCode) {
      account.robotCode = robotCode;
      Promise.resolve(deps.updateAccount?.({
        channelId: 'dingtalk',
        accountId,
        patch: { robotCode },
      })).catch((error) => logger.error('持久化 dingtalk robotCode 失败', error));
    }

    conversations.set(key, {
      ...previous,
      ...(typeof payload.sessionWebhook === 'string'
        ? {
          sessionWebhook: payload.sessionWebhook,
          expiresAt: Number(payload.sessionWebhookExpiredTime) || 0,
        }
        : {}),
      robotCode,
      botOpenId: payload.chatbotUserId ?? previous.botOpenId,
      staffId: payload.senderStaffId ?? previous.staffId,
      // 回调自带的会话名/发送者昵称，供运行态 resolvePeerName 使用；不写进消息。
      title: payload.conversationTitle ?? previous.title,
      peerName: payload.senderNick ?? previous.peerName,
    });
  }

  function validWebhook(accountId, peer) {
    if (typeof peer?.sessionWebhook === 'string' && peer.sessionWebhook) return peer.sessionWebhook;
    const state = conversations.get(conversationKey(accountId, peer?.id));
    if (!state?.sessionWebhook) return null;
    if (state.expiresAt && state.expiresAt - WEBHOOK_SKEW_MS <= now()) return null;
    return state.sessionWebhook;
  }

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const tasks = planTasks(outgoing);
    if (!Array.isArray(tasks)) return { ok: false, ...tasks };
    if (tasks.length === 0) return { ok: false, error: '空消息', retryable: false };

    const client = clientFor(accountId);
    const account = resolveAccount(accountId);
    const state = conversations.get(conversationKey(accountId, peer?.id));
    const conversationId = peer?.id;

    // 钉钉机器人发送接口不接受原生引用（referenceOpenMessageId 会被忽略），
    // 因此始终把引用内容并进正文，保证被引用消息可见。
    const quoteText = outgoing?.replyTo?.mode === 'quote'
      ? (typeof outgoing.replyTo.fallbackText === 'string' ? outgoing.replyTo.fallbackText : '')
      : '';
    if (quoteText) {
      const firstTextTask = tasks.find((task) => task.kind === 'text');
      if (firstTextTask) firstTextTask.text = `${quoteText}${firstTextTask.text}`;
      else tasks.unshift({ kind: 'text', text: quoteText });
    }

    const sendMediaActive = async (task) => {
      if (!['image', 'audio', 'file', 'video'].includes(task.kind)) {
        return {
          ok: false,
          error: `钉钉不支持该媒体类型出站：${task.kind}`,
          code: 'UNSUPPORTED_CAPABILITY',
          retryable: false,
        };
      }

      const segment = task.segment;
      const media = segment?.media ?? {};
      if (task.kind === 'video' && !media.thumbnail) {
        return {
          ok: false,
          error: '钉钉视频出站需要封面图（media.thumbnail）',
          retryable: false,
          code: 'MEDIA_UNRESOLVED',
        };
      }
      const bytes = await mediaBytes(media, {
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        signal,
      });
      if (!bytes.ok) return bytes;

      const plan = planMediaUpload(task.kind, {
        filename: bytes.filename ?? media.filename ?? segment.filename,
        mime: bytes.mime ?? media.mime,
        size: bytes.bytes?.length ?? media.size,
      });
      if (!plan.ok) return plan;

      const uploaded = await client.uploadMedia({
        bytes: bytes.bytes,
        filename: plan.filename,
        mime: bytes.mime ?? media.mime,
        type: plan.type,
        signal,
      });
      if (!uploaded.ok) return uploaded;

      let picMediaId = null;
      if (task.kind === 'video') {
        const cover = media.thumbnail;
        const coverBytes = await mediaBytes(cover, {
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          signal,
        });
        if (!coverBytes.ok) return coverBytes;
        const coverPlan = planMediaUpload('image', {
          filename: coverBytes.filename ?? cover.filename ?? 'cover.jpg',
          mime: coverBytes.mime ?? cover.mime ?? 'image/jpeg',
          size: coverBytes.bytes?.length ?? cover.size,
        });
        if (!coverPlan.ok) return coverPlan;
        const coverUploaded = await client.uploadMedia({
          bytes: coverBytes.bytes,
          filename: coverPlan.filename,
          mime: coverBytes.mime ?? cover.mime ?? 'image/jpeg',
          type: coverPlan.type,
          signal,
        });
        if (!coverUploaded.ok) return coverUploaded;
        picMediaId = coverUploaded.mediaId;
      }

      const message = activeMediaMessage(task.kind, {
        mediaId: uploaded.mediaId,
        picMediaId,
        ext: plan.ext,
        filename: plan.filename,
        durationMs: segment.durationMs ?? media.durationMs,
      });
      if (message.error) return { ok: false, ...message };

      return client.sendRobotMessage({
        messageType: peer?.messageType,
        conversationId,
        staffId: state?.staffId,
        robotCode: state?.robotCode ?? account.robotCode,
        msgKey: message.msgKey,
        msgParam: message.msgParam,
        signal,
      });
    };

    const sendActive = async (task) => {
      if (['image', 'audio', 'file', 'video'].includes(task.kind)) {
        return sendMediaActive(task);
      }
      const message = activeMessage(task);
      if (message.error) return { ok: false, ...message };
      return client.sendRobotMessage({
        messageType: peer?.messageType,
        conversationId,
        staffId: state?.staffId,
        robotCode: state?.robotCode ?? account.robotCode,
        msgKey: message.msgKey,
        msgParam: message.msgParam,
        signal,
      });
    };

    // sessionWebhook 只发文本/链接/卡片和公网 URL 图片；其余媒体必须上传后走 OpenAPI。
    const canUseWebhook = (task) => (
      ['text', 'markdown', 'link', 'card'].includes(task.kind)
      || (task.kind === 'image' && task.segment?.media?.kind === 'url')
    );

    let last = { ok: true };
    for (const task of tasks) {
      const webhook = validWebhook(accountId, peer);
      const hasAt = (task.atUserIds?.length ?? 0) > 0 || task.isAtAll === true;
      // 钉钉主动发送 API 不支持 @；只有 sessionWebhook 回复窗口内能带 at。
      if (hasAt && (!webhook || !canUseWebhook(task))) {
        return {
          ok: false,
          error: '钉钉主动发送不支持 @，请在收到消息后的回复窗口内发送',
          code: 'MENTION_REQUIRES_WEBHOOK',
          retryable: false,
        };
      }
      let result;

      if (webhook && canUseWebhook(task)) {
        const payload = webhookPayload(task);
        if (payload.error) return { ok: false, ...payload };
        result = await client.sendToWebhook({ url: webhook, payload, signal });
        if (!result.ok && result.code === 'SESSION_EXPIRED') {
          // 运行态里的 webhook 已失效：@ 任务无法改走主动发送。
          conversations.delete(conversationKey(accountId, conversationId));
          if (hasAt) {
            return {
              ok: false,
              error: '钉钉回复窗口已过期，无法带 @ 主动发送',
              code: 'MENTION_REQUIRES_WEBHOOK',
              retryable: false,
            };
          }
          result = await sendActive(task);
        }
      } else {
        result = await sendActive(task);
      }

      if (!result?.ok) {
        logger.error('dingtalk 出站失败', result?.error ?? result);
        return result ?? { ok: false, error: '出站失败', retryable: false };
      }
      last = result;
    }
    return last;
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group' || !peer.id) {
      return { users: [], roles: [], special: [] };
    }
    try {
      const client = clientFor(accountId);
      const users = [];
      let nextToken;
      let truncated = false;
      for (let page = 0; page < 20; page += 1) {
        const data = await client.listGroupMembers({
          openConversationId: String(peer.id),
          maxResults: 100,
          nextToken,
        });
        const members = data?.members ?? data?.result?.member_list ?? [];
        for (const member of members) {
          const id = member.memberId ?? member.userId ?? member.userid ?? member.member_id;
          if (!id) continue;
          users.push({
            id: String(id),
            name: String(member.memberName ?? member.nick ?? member.name ?? id),
            ...(member.memberType === 4 || member.bot ? { bot: true } : {}),
          });
        }
        nextToken = data?.nextToken ?? data?.result?.next_token;
        if (!nextToken) break;
        if (page === 19) truncated = true;
      }
      return {
        users,
        roles: [],
        special: ['all'],
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (error) {
      // 应用没有 qyapi_chat_manage 权限时只能回退 @全体，但要把原因带回页面。
      return {
        users: [],
        roles: [],
        special: ['all'],
        error: 'DIRECTORY_UNAVAILABLE',
        message: error?.message ?? '读取钉钉群成员失败',
      };
    }
  }

  return [defineProvider({
    id: 'dingtalk',
    label: '钉钉',
    platform: '钉钉',
    way: WAY.official,
    access: { type: 'websocket', capabilities: ['websocket'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '钉钉开放平台（Stream）',
    login: { kind: 'credentials', hint: '钉钉开放平台拿 clientId / clientSecret' },
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: {
        inbound: ['image', 'audio', 'video', 'file'],
        outbound: ['image', 'audio', 'video', 'file'],
      },
      segments: {
        receive: ['text', 'image', 'video', 'audio', 'file', 'unsupported'],
        send: ['text', 'mention', 'mention_all', 'image', 'video', 'audio', 'file', 'link', 'card', 'custom'],
      },
      custom: ['dingtalk.quote.v1'],
      // 钉钉只有 sessionWebhook 回复窗口支持 at.atUserIds；主动发送 API 不支持 @，
      // 出站会在无 webhook 时返回 MENTION_REQUIRES_WEBHOOK，而不是静默发成文本。
      mentions: { users: true, all: true, requiresGroup: true },
      // 钉钉机器人发送接口不接受原生引用；出站统一用文本引用块，保证引用内容可见。
      reply: { quote: false, thread: false, passive: false },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: accountApi.describe,
      status: accountApi.status,
      resolvePeerName: accountApi.resolvePeerName,
      configPath: accountApi.configPath,
      logout: accountApi.logout,
      login: accountApi.login,
    },
    media: {
      // 钉钉 downloadCode 换临时 URL 需要账号配置里的 robotCode。
      async fetch({ accountId, segment, signal }) {
        const downloadCode = segment?.media?.native?.id;
        if (!downloadCode) return null;
        const account = resolveAccount(accountId);
        const robotCode = account.robotCode;
        if (!robotCode) return null;
        const result = await clientFor(accountId).downloadMedia({ downloadCode, robotCode, signal });
        return result.ok && result.url ? { url: result.url } : null;
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const client = clientFor(accountId);
        let attempt = 0;

        while (!signal.aborted) {
          setStreamState(accountId, 'connecting', '正在连接钉钉 Stream');
          try {
            // ticket 单次有效且 90 秒过期，每次重连都必须重新申请。
            const { endpoint, ticket } = await client.openConnection({ signal });
            if (signal.aborted) return;

            const { opened } = await client.connect({
              endpoint,
              ticket,
              signal,
              onOpen: () => {
                setStreamState(accountId, 'online', 'Stream 已连接；群聊仅接收 @机器人 消息');
                logger.info?.('dingtalk Stream 已连接', accountId);
              },
              onMessage: (payload) => {
                setStreamState(accountId, 'online', 'Stream 已连接；群聊仅接收 @机器人 消息');
                logger.info?.('dingtalk 入站', payload?.msgId ?? '', payload?.conversationType ?? '', payload?.isInAtList === true ? '@' : '');
                rememberPayload(accountId, payload);
                const previous = inboundQueues.get(accountId) ?? Promise.resolve();
                const next = previous
                  .then(() => buildDraft(payload, accountId, signal))
                  .then((draft) => emit(draft))
                  .catch((error) => logger.error('dingtalk 入站消息处理失败', error));
                inboundQueues.set(accountId, next);
              },
            });
            if (opened) attempt = 0;
            setStreamState(
              accountId,
              'disconnected',
              opened ? 'Stream 连接已断开，等待重连' : 'Stream 未建立，等待重连',
            );
            logger.warn?.('dingtalk Stream 断开，准备重连', accountId, opened ? 'opened' : 'not-opened');
          } catch (error) {
            if (signal.aborted) return;
            setStreamState(accountId, 'disconnected', `Stream 连接失败：${String(error?.message ?? '未知错误').slice(0, 160)}`);
            if (error?.fatal) {
              // 凭据或订阅配置错误：继续重连只会刷日志；抛给 Hub 统一记录并结束该渠道。
              throw new Error(`钉钉凭据或订阅配置错误：${error.message}`);
            }
            logger.error('dingtalk Stream 连接失败', error);
          }

          if (signal.aborted) return;
          attempt += 1;
          const delay = Math.min(
            reconnectBaseMs * 2 ** (attempt - 1) + Math.random() * 1000,
            reconnectMaxMs,
          );
          await sleep(delay, signal);
        }
      },
    },
    outbound: {
      send: sendOutgoing,
      async sendText(accountId, peer, message, signal) {
        const text = message?.text ?? '';
        if (!text) return { ok: false, error: '空文本', retryable: false };
        return sendOutgoing(accountId, peer, { segments: [{ type: 'text', text }], text }, signal);
      },
    },
  })];
}
