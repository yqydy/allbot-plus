// 收件箱与统一发送的领域逻辑，不关心 HTTP 细节。
import { randomUUID } from 'node:crypto';

import {
  AMS_VERSION, deriveText, normalizeAmsOutgoing, prepareAmsDelivery,
  validateExtensions, validateOutboundSegments, validateReplyTo,
} from '../../core/index.js';
import { createQuoteSegment, quoteSchemaFor } from '../../shared/quote.js';
import { projectAmsMessage } from './ams-wire.js';

const MAX_TEXT_LENGTH = 8000;
const FALLBACK_POLICIES = new Set(['reject', 'text', 'drop']);
// 通用接入能力暂不在 Web 渠道列表展示；CLI 与 API 调用方仍可用。
const WEB_HIDDEN_CHANNEL_IDS = new Set(['http', 'openim']);

// 时间线在同一套 AMS 字段上追加现有页面使用的兼容字段。
function toAmsMessage(row, conversation) {
  return {
    ...projectAmsMessage({
      ...row,
      messageId: row.id,
      connectionId: conversation.connectionId,
      conversation: {
        conversationId: conversation.id,
        kind: conversation.kind,
        nativeId: conversation.nativeId,
        threadId: conversation.threadId,
      },
      sender: {
        senderId: row.senderId,
        ...(row.senderId && !row.commandId ? { nativeId: row.senderId } : {}),
        name: row.senderName,
      },
    }),
    ...(row.quoted ? { quoted: row.quoted } : {}),
    editedAt: null,
    messageType: conversation.kind,
    sessionId: conversation.nativeId,
    senderId: row.senderId ?? '',
    senderName: row.senderName ?? null,
  };
}

function publicQuoteText(quoted) {
  const segments = quoted.segments ?? [];
  return segments.length > 0
    ? deriveText(segments.filter((segment) => segment?.type !== 'custom' || segment.visibility !== 'private'))
    : quoted.text;
}

function fail(code, status = 400) {
  return { ok: false, code, status };
}


export function createInboxService({
  store,
  providers = [],
  hub = null,
  tenantId = 'default',
} = {}) {
  if (!store) throw new Error('createInboxService 需要 store');
  let providerMap = new Map(providers.map((provider) => [provider.id, provider]));

  // 账号接入后会热替换 provider；这里保持同一服务实例，只换映射。
  function setProviders(nextProviders = []) {
    providerMap = new Map(nextProviders.map((provider) => [provider.id, provider]));
  }

  function implementedProvider(channelId) {
    const provider = providerMap.get(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND');
    if (provider.status !== 'implemented') return fail('CHANNEL_NOT_IMPLEMENTED');
    return { ok: true, provider };
  }

  // 引用目标解析：内部 ID → 平台 ID → 已发送消息的平台回执 ID。
  function prepareQuote({ conversationId, provider, replyTo, legacyQuote, standard }) {
    if (!replyTo) return { ok: true, replyTo: null, quoteSegment: null, transformations: [] };
    const exact = standard ? store.getMessageById({ tenantId, messageId: replyTo.messageId }) : null;
    if (standard && exact?.conversationId !== conversationId) return fail('INVALID_INPUT');
    const quoted = store.findQuotedMessage({ tenantId, conversationId, identifier: exact?.id ?? replyTo.messageId });
    if (!quoted) return fail('INVALID_INPUT');
    const nativeMessageId = quoted.platformMessageId ?? quoted.nativeId;
    if (replyTo.nativeMessageId && replyTo.nativeMessageId !== nativeMessageId) return fail('INVALID_INPUT');
    const { nativeMessageId: _providedId, ...requested } = replyTo;
    const quoteText = publicQuoteText(quoted);
    // 钉钉原生引用需要被引用消息发送者的 openDingTalkId；入站扩展里存了它。
    // 旧消息没有扩展时，用同会话同发送者后续消息里存过的 openDingTalkId 回填。
    const senderOpenDingTalkId = quoted.extensions?.['dingtalk.sender']?.value?.openDingTalkId
      ?? store.findSenderOpenDingTalkId?.({
        tenantId,
        conversationId,
        senderId: quoted.senderId,
      });
    const resolved = {
      ...requested,
      messageId: quoted.id,
      ...(nativeMessageId ? { nativeMessageId } : {}),
      // 内部补充被引用消息的发送者/原文/时间，供需要构造平台引用的 provider 使用。
      ...(quoted.senderId ? { senderId: quoted.senderId } : {}),
      ...(quoted.senderName ? { senderName: quoted.senderName } : {}),
      ...(quoted.receivedAt ? { quotedAt: new Date(quoted.receivedAt).toISOString() } : {}),
      ...(quoteText ? { quotedText: quoteText } : {}),
      ...(typeof senderOpenDingTalkId === 'string' && senderOpenDingTalkId !== ''
        ? { senderOpenDingTalkId }
        : {}),
      // 引用机器人自己发出的消息时，provider 用会话里记住的 bot openId 补引用发送者。
      ...(quoted.direction === 'outbound' ? { senderIsSelf: true } : {}),
      ...(!requested.fallbackText && quoteText
        ? { fallbackText: `> ${quoted.senderName ?? '对方'}: ${quoteText.slice(0, 80)}` }
        : {}),
    };
    if (!legacyQuote || provider.capabilities?.reply?.[resolved.mode] === true) {
      return { ok: true, replyTo: resolved, quoteSegment: null, transformations: [] };
    }
    // 原有的无版本、无显式策略 Web 请求继续使用已声明的结构化引用。
    const schema = quoteSchemaFor(provider.id);
    if (!(provider.capabilities?.custom ?? []).includes(schema)) return fail('UNSUPPORTED_CAPABILITY', 422);
    if (!quoteText) return fail('UNSUPPORTED_CAPABILITY', 422);
    return {
      ok: true,
      replyTo: null,
      quoteSegment: createQuoteSegment({
        providerId: provider.id,
        senderName: quoted.senderName,
        text: quoteText,
      }),
      transformations: [{ field: 'replyTo', action: 'downgrade', to: 'custom', schema }],
    };
  }

  function channels() {
    const registered = typeof hub?.channels === 'function'
      ? hub.channels()
      : Array.from(providerMap.values(), (provider) => ({
        id: provider.id,
        label: provider.label,
        platform: provider.platform,
        way: provider.way,
        status: provider.status,
        risk: provider.risk,
        login: provider.login,
        capabilities: provider.capabilities,
        note: provider.note,
      }));

    return registered
      .filter((channel) => !WEB_HIDDEN_CHANNEL_IDS.has(channel.id))
      .map((channel) => {
        const provider = providerMap.get(channel.id);
        const accounts = typeof provider?.accounts?.listAccountIds === 'function'
          ? provider.accounts.listAccountIds()
          : [];
        return {
          ...channel,
          accounts,
          outboundAvailable: channel.status === 'implemented'
            && (typeof provider?.outbound?.send === 'function'
              || typeof provider?.outbound?.sendText === 'function')
            && accounts.length > 0,
        };
      });
  }

  function inbox({ userId, limit = 50 } = {}) {
    const summaries = store.listConversationSummaries({ tenantId, userId, limit });
    // 只显示「当前配置里仍然存在」的账号下的会话：
    // 账号解绑或换 id 后，旧连接的会话不应继续出现在收件箱里（它们也发不出去）。
    if (providerMap.size === 0) return summaries;
    const live = new Set();
    for (const provider of providerMap.values()) {
      if (provider.status !== 'implemented') continue;
      const accountIds = typeof provider.accounts?.listAccountIds === 'function'
        ? provider.accounts.listAccountIds()
        : [];
      for (const accountId of accountIds) live.add(`${provider.id}|${accountId}`);
    }
    return summaries
      .filter((summary) => live.has(`${summary.providerId}|${summary.accountId}`))
      // AMS §16.4 的固定字段名是 conversationId；保留 id 给现有页面。
      .map((summary) => ({ ...summary, conversationId: summary.id }));
  }

  function conversation({ userId, conversationId, limit = 50 } = {}) {
    const found = store.getConversationById({ tenantId, conversationId });
    if (!found) return fail('CONVERSATION_NOT_FOUND', 404);
    const connection = store.getConnection({ tenantId, connectionId: found.connectionId });
    if (!connection || connection.userId !== userId) return fail('CONVERSATION_NOT_FOUND', 404);
    const messages = store.listMessages({ tenantId, conversationId, limit });
    // 引用目标可能不在本次加载范围内（甚至是我们自己发出的消息），由服务端补一份预览。
    for (const message of messages) {
      const replyTo = message.replyTo;
      if (!replyTo) continue;
      const identifiers = [replyTo.messageId, replyTo.nativeMessageId].filter(Boolean);
      for (const identifier of identifiers) {
        const quoted = store.findQuotedMessage({ tenantId, conversationId, identifier });
        if (!quoted) continue;
        message.quoted = {
          messageId: quoted.id,
          nativeId: quoted.nativeId,
          direction: quoted.direction,
          senderName: quoted.senderName ?? null,
          text: quoted.text ?? '',
          segments: quoted.segments,
          ...(quoted.deletedAt ? { deletedAt: quoted.deletedAt } : {}),
        };
        break;
      }
    }
    return {
      ok: true,
      conversation: found,
      connection,
      messages: messages.map((row) => toAmsMessage(row, found)),
    };
  }

  function send({ user, body = {} } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('INVALID_INPUT');
    const standard = body.protocolVersion !== undefined;
    if (standard && body.protocolVersion !== AMS_VERSION) {
      return { ...fail('INVALID_INPUT'), supportedVersions: [AMS_VERSION] };
    }
    if (standard) {
      if (Object.hasOwn(body, 'text') || body.replyTo === null || body.extensions === null) return fail('INVALID_INPUT');
      try {
        normalizeAmsOutgoing(body);
      } catch (error) {
        if (error.code === 'UNSUPPORTED_SEGMENT') return fail(error.code, 422);
        return fail(error.code === 'INVALID_EXTENSION' ? error.code : 'INVALID_INPUT');
      }
    }
    const expiresAt = body.expiresAt === undefined ? null : Date.parse(body.expiresAt);
    if (body.expiresAt !== undefined && (typeof body.expiresAt !== 'string' || !Number.isFinite(expiresAt))) {
      return fail('INVALID_INPUT');
    }
    const hasText = typeof body.text === 'string' && body.text.trim() !== '';
    const hasSegments = Array.isArray(body.segments) && body.segments.length > 0;
    if (hasText && hasSegments) return fail('INVALID_INPUT');
    if (!hasText && !hasSegments) return fail('TEXT_REQUIRED');

    let segments;
    let text;
    if (hasSegments) {
      try {
        segments = validateOutboundSegments(body.segments);
      } catch (error) {
        return fail(error.code === 'UNSUPPORTED_SEGMENT' ? 'UNSUPPORTED_SEGMENT' : 'INVALID_INPUT',
          error.code === 'UNSUPPORTED_SEGMENT' ? 422 : 400);
      }
      text = deriveText(segments);
    } else {
      text = body.text.trim();
      segments = [{ type: 'text', text }];
    }
    const fallbackPolicy = body.fallbackPolicy ?? 'reject';
    if (!FALLBACK_POLICIES.has(fallbackPolicy)) return fail('INVALID_INPUT');
    let extensions;
    try {
      extensions = validateExtensions(body.extensions);
    } catch (error) {
      return fail(error.code ?? 'INVALID_INPUT');
    }

    let replyTo = body.replyTo ?? null;
    if (replyTo !== null) {
      try {
        replyTo = validateReplyTo(replyTo);
      } catch {
        return fail('INVALID_INPUT');
      }
    }

    let connection;
    let conversation;
    let providerId;

    const target = body.target;
    if (target !== undefined && (
      typeof target?.connectionId !== 'string' || !target.connectionId
      || typeof target?.conversationId !== 'string' || !target.conversationId
      || (body.conversationId !== undefined && body.conversationId !== target.conversationId)
    )) return fail('INVALID_INPUT');
    const conversationId = target?.conversationId ?? body.conversationId;
    if (typeof conversationId === 'string' && conversationId !== '') {
      const found = store.getConversationById({ tenantId, conversationId });
      if (!found) return fail('CONVERSATION_NOT_FOUND', 404);
      const existing = store.getConnection({ tenantId, connectionId: found.connectionId });
      if (!existing || existing.userId !== user.id) return fail('CONVERSATION_NOT_FOUND', 404);
      if (target && target.connectionId !== existing.id) return fail('CONVERSATION_NOT_FOUND', 404);

      providerId = existing.providerId;

      connection = existing;
      conversation = found;
    } else {
      const { channel, accountId, peerId } = body;
      const kind = body.kind === 'group' ? 'group' : 'dm';
      if (typeof channel !== 'string' || channel === ''
        || typeof accountId !== 'string' || accountId === ''
        || typeof peerId !== 'string' || peerId === ''
        || peerId.length > 256) {
        return fail('INVALID_INPUT');
      }

      const provider = implementedProvider(channel);
      if (!provider.ok) return provider;
      if (typeof provider.provider.outbound?.send !== 'function'
        && typeof provider.provider.outbound?.sendText !== 'function') {
        return fail('OUTBOUND_UNAVAILABLE');
      }
      if (!provider.provider.accounts.listAccountIds().includes(accountId)) return fail('ACCOUNT_NOT_FOUND');
      providerId = provider.provider.id;

      const existing = store.getConnectionByAccount({ tenantId, providerId: channel, accountId });
      if (existing && existing.userId !== user.id) return fail('ACCOUNT_ALREADY_BOUND', 409);
      connection = existing ?? store.ensureConnection({
        tenantId,
        userId: user.id,
        providerId: channel,
        accountId,
      });
      conversation = store.ensureConversation({
        tenantId,
        connectionId: connection.id,
        kind,
        nativeId: peerId,
      });
    }

    const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim() !== ''
      ? body.idempotencyKey
      : `web:${randomUUID()}`;
    const legacyQuote = !standard && body.fallbackPolicy === undefined;
    const intent = {
      tenantId,
      botAppId: `web:${user.id}`,
      idempotencyKey,
      expiresAt,
      action: 'message.send',
      target: { connectionId: connection.id, conversationId: conversation.id },
      intentPayload: {
        segments,
        fallbackPolicy,
        ...(replyTo ? { replyTo, legacyQuote } : {}),
        ...(Object.keys(extensions).length ? { extensions } : {}),
      },
    };
    const toSendResult = (result) => {
      if (!result.ok) return fail(result.problem === 'IDEMPOTENCY_CONFLICT' ? 'IDEMPOTENCY_CONFLICT' : 'INVALID_INPUT', 409);
      return {
        ok: true,
        commandId: result.commandId,
        ...(result.messageId ? { messageId: result.messageId } : {}),
        conversationId: conversation.id,
        status: result.status,
        replay: result.replay === true,
        ...(result.transformations?.length ? { transformations: result.transformations } : {}),
      };
    };
    const replay = store.findCommandReplay(intent);
    if (replay) return toSendResult(replay);

    const foundProvider = implementedProvider(providerId);
    if (!foundProvider.ok) return foundProvider;
    const provider = foundProvider.provider;
    if (typeof provider.outbound?.send !== 'function' && typeof provider.outbound?.sendText !== 'function') {
      return fail('OUTBOUND_UNAVAILABLE');
    }
    const quote = prepareQuote({ conversationId: conversation.id, provider, replyTo, legacyQuote, standard });
    if (!quote.ok) return fail(quote.code, quote.status);
    replyTo = quote.replyTo;
    if (quote.quoteSegment) {
      segments = [quote.quoteSegment, ...segments];
      text = deriveText(segments);
    }

    const fallback = prepareAmsDelivery({ segments, extensions, replyTo }, provider, fallbackPolicy, {
      requireReplyNativeId: true,
    });
    if (!fallback.ok) {
      if (fallback.code === 'FORBIDDEN') return fail(fallback.code, 403);
      return fail(fallback.code === 'EMPTY_MESSAGE' ? 'INVALID_INPUT' : fallback.code, 422);
    }
    text = deriveText(fallback.segments);
    if (text.length > MAX_TEXT_LENGTH) return fail('TEXT_TOO_LONG');

    const transformations = [...quote.transformations, ...fallback.transformations];
    const result = store.enqueueCommand({
      ...intent,
      transformations,
      payload: {
        segments,
        fallbackPolicy,
        ...(replyTo ? { replyTo } : {}),
        ...(Object.keys(extensions).length ? { extensions } : {}),
        ...(replyTo ? { requireReplyNativeId: true } : {}),
        ...(quote.transformations.length ? { replyTransformations: quote.transformations } : {}),
      },
      outboundMessage: {
        text,
        segments: fallback.segments,
        replyTo: fallback.replyTo ?? null,
        extensions: fallback.extensions,
        senderId: user.id,
        senderName: user.displayName ?? user.email,
      },
    });

    return toSendResult(result);
  }

  return { channels, inbox, conversation, setProviders, send };
}
