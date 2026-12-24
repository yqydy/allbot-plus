// Outbox worker：从 SQLite 领取命令，调用 provider 出站，再写回 submitted/retry_wait/failed/unknown。
// 网络异常（provider 抛错）默认 outcomeKnown=false，进入 unknown，不自动重发。
import { resolveAccessType } from '../contracts/index.js';
import { buildMessageLogEntry } from '../message-log/index.js';
import { deriveText, prepareAmsDelivery, validateExtensions } from './ams.js';

export function createOutboxWorker({
  store,
  providers,
  tenantId = 'default',
  intervalMs = 1000,
  leaseMs = 60000,
  batchSize = 10,
  sendTimeoutMs = 30000,
  now = Date.now,
  logger = { error() {} },
  messageLog = null,
} = {}) {
  if (!store) throw new Error('outbox worker 需要 store');
  if (!providers) throw new Error('outbox worker 需要 providers');

  let timer = null;
  let ticking = false;

  function providerFor(id) {
    if (providers instanceof Map) return providers.get(id) ?? null;
    if (Array.isArray(providers)) return providers.find((provider) => provider.id === id) ?? null;
    return providers[id] ?? null;
  }

  function extractText(payload) {
    if (typeof payload?.text === 'string') return payload.text;
    const segments = Array.isArray(payload?.segments) ? payload.segments : [];
    return segments
      .filter((segment) => segment?.type === 'text')
      .map((segment) => segment.text ?? '')
      .join('');
  }

  function errorCodeOf(error) {
    if (error === null || error === undefined) return null;
    if (typeof error === 'string') return error === '' ? null : error;
    if (typeof error === 'object') {
      if (typeof error.code === 'string' && error.code !== '') return error.code;
      if (typeof error.message === 'string' && error.message !== '') return error.message;
    }
    try {
      const text = String(error);
      return text === '' ? null : text;
    } catch {
      return null;
    }
  }

  function reportLogFailure(message, detail) {
    try {
      if (typeof logger?.warn === 'function') logger.warn(message, detail);
      else if (typeof logger?.error === 'function') logger.error(message, detail);
    } catch {
      // 日志通道自身异常不能影响发送流程
    }
  }

  // 出站日志是增强能力：每次发送尝试结束后同步尽力记录，任何异常都不能改变 outbox 状态或发送结果。
  function recordOutboundAttempt({
    item,
    connection,
    provider,
    conversation,
    segments,
    text,
    status,
    platformMessageId = null,
    errorCode = null,
    at,
  }) {
    if (!connection || !messageLog || typeof messageLog.record !== 'function') return;
    try {
      // 找不到 provider 时按 custom 记录；权限解析失败也只降级，不阻断发送。
      let accessType = 'custom';
      if (provider) {
        try {
          accessType = resolveAccessType(provider, {
            accountId: connection.accountId,
            draft: item.payload,
          });
        } catch (error) {
          accessType = 'custom';
          reportLogFailure('解析出站接入类型失败', error);
        }
      }
      const entry = buildMessageLogEntry({
        provider,
        channelId: provider?.id ?? connection.providerId,
        accountId: connection.accountId,
        accessType,
        viaAdapter: accessType !== 'rpa',
        adapterType: accessType === 'rpa' ? null : accessType,
        direction: 'outbound',
        stage: 'outbound',
        status,
        errorCode,
        metadata: {},
        draft: {
          messageStr: typeof text === 'string' ? text : '',
          segments: Array.isArray(segments) ? segments : [],
          messageId: platformMessageId ?? item.commandId ?? null,
          sessionId: conversation?.nativeId ?? null,
          messageType: conversation?.kind ?? null,
          senderId: 'owner',
        },
        now: at,
      });
      const recorded = messageLog.record(entry);
      if (!recorded || recorded.ok !== true) {
        reportLogFailure('出站日志记录失败', recorded?.error ?? 'OUTBOUND_LOG_FAILED');
      }
    } catch (error) {
      reportLogFailure('出站日志记录失败', error);
    }
  }

  async function tick() {
    if (ticking) return [];
    ticking = true;

    try {
      const results = [];

      // 派发前逐条领取，等待前一条平台调用时不会提前消耗下一条的租约。
      for (let index = 0; index < batchSize; index += 1) {
        const [item] = store.claimOutbox({ tenantId, limit: 1, leaseMs, now: now() });
        if (!item) break;
        const replyTransformations = item.payload?.replyTransformations ?? [];
        // 先从 payload 提取文本/分段，供早期失败路径（如 provider 不可用）也能记录出站日志。
        const legacyText = extractText(item.payload);
        const segments = Array.isArray(item.payload?.segments) && item.payload.segments.length > 0
          ? item.payload.segments
          : (legacyText ? [{ type: 'text', text: legacyText }] : []);
        // 失败与成功共用同一份上下文做尽力出站日志；早期缺 connection 时跳过记录。
        let connection = null;
        let provider = null;
        let conversation = null;
        let logSegments = segments;
        let logText = deriveText(segments);
        const fail = (
          error,
          retryable = false,
          outcomeKnown = true,
          transformations = [],
          retryAfterMs = 0,
          note = null,
          nativeQuote = null,
        ) => {
          const result = store.completeAttempt({
            commandId: item.commandId,
            attemptNo: item.attemptNo,
            ok: false,
            error,
            retryable,
            outcomeKnown,
            retryAfterMs,
            transformations: [...replyTransformations, ...transformations],
            ...(note !== null && note !== undefined ? { note } : {}),
            ...(nativeQuote !== null && nativeQuote !== undefined ? { nativeQuote } : {}),
            now: now(),
          });
          results.push({ commandId: item.commandId, status: result.status });
          recordOutboundAttempt({
            item,
            connection,
            provider,
            conversation,
            segments: logSegments,
            text: logText,
            status: result.status === 'unknown' ? 'unknown' : 'failed',
            errorCode: errorCodeOf(error),
            at: now(),
          });
        };

        connection = store.getConnection({ tenantId, connectionId: item.connectionId });
        if (!connection) {
          fail('CONNECTION_NOT_FOUND');
          continue;
        }

        provider = providerFor(connection.providerId);
        const supportsSend = typeof provider?.outbound?.send === 'function';
        if (!supportsSend && typeof provider?.outbound?.sendText !== 'function') {
          fail('PROVIDER_NOT_FOUND');
          continue;
        }

        conversation = store.getConversationById({ tenantId, conversationId: item.conversationId });
        if (!conversation) {
          fail('CONVERSATION_NOT_FOUND');
          continue;
        }

        if (segments.length === 0) {
          fail('EMPTY_MESSAGE');
          continue;
        }

        const peer = {
          messageType: conversation.kind,
          id: conversation.nativeId,
          ...(conversation.threadId ? { threadId: conversation.threadId } : {}),
        };
        // AMS §15.1：能力检查与降级归 core，不能只依赖页面层。
        // CLI send、机器人入队和重放命令都走这里。
        const fallbackPolicy = ['reject', 'text', 'drop'].includes(item.payload?.fallbackPolicy)
          ? item.payload.fallbackPolicy
          : 'reject';
        let content;
        try {
          content = prepareAmsDelivery({
            segments,
            extensions: validateExtensions(item.payload?.extensions),
            replyTo: item.payload?.replyTo ?? null,
          }, provider, fallbackPolicy, {
            requireReplyNativeId: item.payload?.requireReplyNativeId === true,
            now: now(),
          });
        } catch (error) {
          fail(error.code ?? 'INVALID_OUTGOING');
          continue;
        }
        if (!content.ok) {
          fail(content.code);
          continue;
        }
        logSegments = content.segments;
        logText = deriveText(content.segments);

        const hasExtensions = Object.keys(content.extensions).length > 0;
        if (!supportsSend && (content.replyTo || hasExtensions || content.segments.some(
          (segment) => segment.type !== 'text' || segment.extensions,
        ))) {
          fail(
            content.replyTo ? 'UNSUPPORTED_CAPABILITY' : 'UNSUPPORTED_SEGMENT',
            false, true, content.transformations,
          );
          continue;
        }

        const text = deriveText(content.segments);
        const signal = AbortSignal.timeout ? AbortSignal.timeout(sendTimeoutMs) : undefined;
        try {
          const result = supportsSend
            ? await provider.outbound.send(connection.accountId, peer, {
              protocolVersion: '1.0',
              commandId: item.commandId,
              idempotencyKey: item.idempotencyKey,
              segments: content.segments,
              text,
              ...(hasExtensions ? { extensions: content.extensions } : {}),
              ...(content.replyTo ? { replyTo: content.replyTo } : {}),
            }, signal)
            : await provider.outbound.sendText(connection.accountId, peer, { text }, signal);

          if (result?.ok) {
            const completed = store.completeAttempt({
              commandId: item.commandId,
              attemptNo: item.attemptNo,
              ok: result.confirmed !== false,
              outcomeKnown: result.confirmed !== false,
              platformMessageId: result.platformMessageId ?? null,
              note: result.note ?? null,
              nativeQuote: result.nativeQuote ?? null,
              content: { ...content, text },
              transformations: [...replyTransformations, ...content.transformations],
              now: now(),
            });
            results.push({ commandId: item.commandId, status: completed.status });
            recordOutboundAttempt({
              item,
              connection,
              provider,
              conversation,
              segments: logSegments,
              text: logText,
              status: completed.status === 'unknown'
                ? 'unknown'
                : (completed.status === 'failed' ? 'failed' : 'sent'),
              platformMessageId: result.platformMessageId ?? null,
              at: now(),
            });
            continue;
          }

          fail(
            result?.error ?? '出站失败',
            result?.retryable ?? false,
            result?.outcomeKnown ?? true,
            content.transformations,
            result?.retryAfterMs ?? 0,
            result?.note ?? null,
            result?.nativeQuote ?? null,
          );
        } catch (error) {
          // 请求已经发出但结果未知：交给对账/人工，不自动重发。
          fail(error.message, true, false, content.transformations);
        }
      }

      return results;
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((error) => logger.error('outbox worker 异常', error));
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { tick, start, stop };
}
