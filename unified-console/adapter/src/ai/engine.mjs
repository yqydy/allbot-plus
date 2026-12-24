// AI takeover engine.
//
// Subscribes to the AllBot event stream (through the adapter's AllBotClient),
// matches `message.created` inbound events against binding rules, asks a
// provider for a reply and writes it back through the unified outbound entry
// (chatwoot/outbound.mjs#sendViaAllBot), with the same per-account status gate
// as Chatwoot `/messages`.
//
// The engine never throws from the event loop: provider/send failures become
// `ai_events` audit rows and are reflected in `status().failed`.

import { createHash } from 'node:crypto';

import { createAccountStatusService } from '../channels/status.mjs';
import { sendViaAllBot } from '../chatwoot/outbound.mjs';
import { matchAutoReplyRule } from '../auto-replies.mjs';
import { createDedupe } from './dedupe.mjs';
import { createProviders } from './providers.mjs';
import {
  getMaskedAiSettings,
  getRawAiSettings,
  updateAiSettings,
} from './settings.mjs';

const HUMAN_REPLY_WINDOW_MS = 2 * 60 * 1000;
const HISTORY_TURNS = 6;
const CONVERSATION_FETCH_LIMIT = 20;
const SENT_MEMORY_LIMIT = 500;
const SUBSCRIBE_RETRY_MS = 5_000;

function warn(log, message) {
  try {
    if (typeof log?.warn === 'function') log.warn(message);
    else if (typeof log?.log === 'function') log.log(`[ai] ${message}`);
  } catch {
    // Logging must never break the engine.
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Non-empty scalar → string key; objects/empty values → null. */
function scalarKey(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || trimmed === '[object Object]' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  return null;
}

/** Accept adapter-core `{event,data}`, raw SSE `{eventType,data}` and bare AMS. */
function normalizeEvent(evt) {
  if (!isPlainObject(evt)) return null;
  const envelope = isPlainObject(evt.data) ? evt.data : null;
  const name = evt.event
    ?? evt.eventType
    ?? evt.type
    ?? envelope?.eventType
    ?? envelope?.event
    ?? null;
  const eventId = evt.eventId ?? evt.id ?? envelope?.eventId ?? envelope?.cursor ?? null;

  let message = null;
  const candidates = [envelope?.data, evt.message, evt.data, evt];
  for (const candidate of candidates) {
    if (!isPlainObject(candidate)) continue;
    // A nested SSE envelope is not a message.
    if (
      isPlainObject(candidate.data)
      && (candidate.eventType !== undefined || candidate.cursor !== undefined)
      && !candidate.direction
    ) continue;
    if (
      candidate.direction !== undefined
      || candidate.messageId !== undefined
      || candidate.sender !== undefined
      || candidate.segments !== undefined
    ) {
      message = candidate;
      break;
    }
  }

  let conversationId = message?.conversation?.conversationId
    ?? message?.conversationId
    ?? message?.conversation?.id
    ?? null;
  let messageId = message?.messageId ?? message?.id ?? null;
  conversationId = conversationId ?? envelope?.conversationId ?? evt.conversationId ?? null;
  messageId = messageId ?? envelope?.messageId ?? evt.messageId ?? null;
  return { event: name, message, conversationId, messageId, eventId, envelope, raw: evt };
}

function isInbound(message) {
  if (!message) return false;
  const direction = message.direction;
  if (direction === 'inbound') return true;
  if (direction === 'outbound' || direction === 'system') return false;
  // `unknown` is intentionally not auto-answered: adapter-core maps unrecognised
  // directions to `unknown`, and answering those risks echoing our own messages.
  if (direction === undefined) {
    const sender = message.sender ?? {};
    return sender.isSelf !== true && sender.type !== 'system';
  }
  return false;
}

function textOf(message) {
  if (!message) return '';
  if (typeof message.text === 'string' && message.text.trim()) return message.text.trim();
  const segments = Array.isArray(message.segments) ? message.segments : [];
  return segments
    .filter((segment) => segment?.type === 'text' && typeof segment.text === 'string')
    .map((segment) => segment.text)
    .join('')
    .trim();
}

const QUOTE_CONTEXT_MAX = 1000;

/** 引用原文：优先 text 字段，其次可读段，最后 fallback 文本。 */
function quoteTextOf(reference) {
  if (!isPlainObject(reference)) return null;
  const direct = scalarKey(reference.text)
    ?? scalarKey(reference.quoteText)
    ?? scalarKey(reference.fallbackText)
    ?? scalarKey(reference.fallback);
  if (direct) return direct;
  const segments = Array.isArray(reference.segments) ? reference.segments : [];
  const parts = [];
  for (const segment of segments) {
    if (!isPlainObject(segment)) continue;
    if (segment.type === 'text' && typeof segment.text === 'string') {
      parts.push(segment.text);
    } else if (segment.type === 'mention') {
      const label = scalarKey(segment.name) ?? scalarKey(segment.userId) ?? scalarKey(segment.nativeId);
      if (label) parts.push(`${segment.kind === 'channel' ? '#' : '@'}${label}`);
    } else if (segment.type === 'mention_all') {
      parts.push(segment.scope === 'here' ? '@在线成员' : '@所有人');
    }
  }
  const joined = parts.join('').trim();
  return joined || null;
}

/**
 * 归一化引用来源（quoted / console_quote / `*.quote.v1` custom 段）：
 * 只取发送者与原文，其余字段（raw/secret/token…）一律不进 prompt 或日志。
 */
function quoteContextFromObject(reference) {
  if (!isPlainObject(reference)) return null;
  const user = scalarKey(reference.senderName)
    ?? scalarKey(reference.sender?.name)
    ?? scalarKey(reference.user)
    ?? scalarKey(reference.quoteUser)
    ?? null;
  const text = quoteTextOf(reference);
  if (!user && !text) return null;
  return {
    user: user ? user.slice(0, 100) : null,
    text: text ? text.slice(0, QUOTE_CONTEXT_MAX) : null,
  };
}

function quoteFromCustomSegments(segments) {
  if (!Array.isArray(segments)) return null;
  for (const segment of segments) {
    if (!isPlainObject(segment) || segment.type !== 'custom') continue;
    const schema = scalarKey(segment.schema);
    if (!schema || !schema.endsWith('.quote.v1')) continue;
    const payload = isPlainObject(segment.payload) ? segment.payload : {};
    const context = quoteContextFromObject({
      quoteUser: payload.quoteUser ?? payload.user ?? payload.senderName,
      quoteText: payload.quoteText ?? payload.text,
      fallbackText: segment.fallbackText,
    });
    if (context) return context;
  }
  return null;
}

/** 直接从消息对象提取引用上下文（消息可能来自 SSE 或会话回读）。 */
function quoteContextOf(source) {
  if (!isPlainObject(source)) return null;
  const attributes = isPlainObject(source.content_attributes)
    ? source.content_attributes
    : (isPlainObject(source.contentAttributes) ? source.contentAttributes : null);
  return quoteContextFromObject(source.quoted)
    ?? quoteContextFromObject(source.console_quote)
    ?? quoteContextFromObject(attributes?.console_quote)
    ?? quoteFromCustomSegments(source.segments);
}

/**
 * 当前消息的引用上下文：SSE 事件通常不带 quoted，用已回读的会话时间线补齐
 * （AllBot 会话接口会按 replyTo 解析 quoted）；始终只产出 `{user, text}`。
 */
function quoteContextForMessage(message, messages) {
  const direct = quoteContextOf(message);
  if (direct) return direct;
  const timeline = Array.isArray(messages) ? messages : [];
  if (timeline.length === 0) return null;
  const idsOf = (item) => [
    scalarKey(item?.messageId),
    scalarKey(item?.id),
    scalarKey(item?.nativeId),
    scalarKey(item?.native_id),
  ].filter(Boolean);
  const currentIds = idsOf(message);
  const self = currentIds.length > 0
    ? timeline.find((item) => idsOf(item).some((id) => currentIds.includes(id)))
    : null;
  const fromSelf = quoteContextOf(self);
  if (fromSelf) return fromSelf;
  const replyTo = isPlainObject(self?.replyTo)
    ? self.replyTo
    : (isPlainObject(message?.replyTo) ? message.replyTo : null);
  if (!replyTo) return null;
  const targetIds = [scalarKey(replyTo.messageId), scalarKey(replyTo.nativeMessageId)].filter(Boolean);
  if (targetIds.length === 0) return null;
  const target = timeline.find((item) => idsOf(item).some((id) => targetIds.includes(id)));
  if (!target) return null;
  return quoteContextFromObject({ ...target, text: textOf(target) || null });
}

/** 引用信息存在时，把它作为上下文拼到当前消息前；没有引用时原样返回。 */
function promptWithQuote(prompt, quote) {
  if (!quote || (!quote.user && !quote.text)) return prompt;
  const lines = ['【引用消息】'];
  if (quote.user) lines.push(`发送者：${quote.user}`);
  if (quote.text) lines.push(`原文：${quote.text}`);
  lines.push('【当前消息】');
  lines.push(prompt);
  return lines.join('\n');
}

function timeOf(message) {
  const parsed = Date.parse(message?.occurredAt ?? message?.receivedAt ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildHistory(messages, currentMessageId, maxTurns = HISTORY_TURNS) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((message) => message
      && message.messageId !== currentMessageId
      && message.direction !== 'system'
      && textOf(message) !== '')
    .sort((left, right) => timeOf(left) - timeOf(right));
  return list.slice(-maxTurns).map((message) => ({
    role: message.direction === 'outbound' ? 'assistant' : 'user',
    text: textOf(message),
  }));
}

/** True when a non-AI outbound message appeared in the last two minutes. */
function findHumanReply(messages, { eventIds, sentIds, sentTexts, now }) {
  const cutoff = now - HUMAN_REPLY_WINDOW_MS;
  const list = Array.isArray(messages) ? [...messages] : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (!message || message.direction !== 'outbound') continue;
    const at = timeOf(message);
    if (at && at < cutoff) continue;
    const id = message.messageId ?? message.id;
    if (id !== undefined && id !== null) {
      if (sentIds.has(String(id)) || eventIds.has(String(id))) continue;
    }
    const text = textOf(message);
    const sentAt = text ? sentTexts.get(text) : undefined;
    if (sentAt !== undefined && now - sentAt <= HUMAN_REPLY_WINDOW_MS) continue;
    return message;
  }
  return null;
}

function providerOf(rule) {
  if (rule?.provider === 'pipeline' || rule?.pipelineId) return 'pipeline';
  return rule?.provider ?? 'mock';
}

/**
 * @param {{config: object, store: object, allbot: object, skybot?: object,
 *   log?: {warn?: Function, log?: Function}}} deps
 */
export function createAiEngine({ config, store, allbot, skybot, log } = {}) {
  if (!store) throw new Error('createAiEngine needs a store');
  const dedupe = createDedupe(store);
  const providers = createProviders({ config, skybot, log });
  let accountStatus = null;
  let accountStatusResolved = false;

  let started = false;
  let stopped = false;
  let watching = false;
  let lastEventAt = null;
  let lastEventId = null;
  let processed = 0;
  let failed = 0;
  let queued = 0;
  let subscription = null;
  let retryTimer = null;

  /** Outbound message ids/texts produced by this engine (not human replies). */
  const sentMessageIds = new Set();
  const sentTexts = new Map();

  function rememberSent(id, text) {
    if (id !== undefined && id !== null) {
      sentMessageIds.add(String(id));
      while (sentMessageIds.size > SENT_MEMORY_LIMIT) {
        const oldest = sentMessageIds.values().next().value;
        sentMessageIds.delete(oldest);
      }
    }
    const trimmed = String(text ?? '').trim();
    if (trimmed) {
      sentTexts.set(trimmed, Date.now());
      while (sentTexts.size > SENT_MEMORY_LIMIT) {
        const oldest = sentTexts.keys().next().value;
        sentTexts.delete(oldest);
      }
    }
  }

  function defaults() {
    return getRawAiSettings(config).defaults;
  }

  function findRule(providerId, accountId) {
    if (!providerId || typeof store.getBinding !== 'function') return null;
    try {
      const exact = store.getBinding(providerId, accountId ?? null);
      if (exact) return exact;
      const rules = store.listBindings();
      return rules.find(
        (rule) => rule.channelId === providerId && (rule.accountId === null || rule.accountId === undefined || rule.accountId === ''),
      ) ?? null;
    } catch (error) {
      warn(log, `读取绑定规则失败：${error?.message ?? error}`);
      return null;
    }
  }

  async function fetchConversation(conversationId, limit = CONVERSATION_FETCH_LIMIT) {
    if (!conversationId) return null;
    try {
      if (typeof allbot?.conversation === 'function') {
        const result = await allbot.conversation(conversationId, { limit });
        return result?.ok === false ? null : result;
      }
      if (typeof allbot?.get === 'function') {
        const result = await allbot.get(
          `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
          { query: { limit } },
        );
        return result?.ok === false ? null : result;
      }
    } catch (error) {
      warn(log, `读取会话 ${conversationId} 失败：${error?.message ?? error}`);
    }
    return null;
  }

  function auditEvent({
    conversationId, messageUuid, nativeId, rule, provider, ok, latencyMs, input, output, error,
  }) {
    try {
      store.addAiEvent({
        at: Date.now(),
        conversationUuid: conversationId ?? null,
        messageUuid: messageUuid ?? null,
        nativeId: nativeId ?? null,
        ruleId: rule?.id ?? null,
        provider: provider ?? providerOf(rule),
        ok: Boolean(ok),
        latencyMs: Number.isFinite(Number(latencyMs)) ? Number(latencyMs) : null,
        input: input ?? null,
        output: output ?? null,
        error: error ?? null,
      });
    } catch (auditError) {
      warn(log, `写入 AI 审计失败：${auditError?.message ?? auditError}`);
    }
  }

  /**
   * 账号状态服务惰性创建：测试桩/旧客户端没有 allbot.get 时视为无状态能力（放行）。
   */
  function accountStatusService() {
    if (accountStatusResolved) return accountStatus;
    accountStatusResolved = true;
    if (typeof allbot?.get !== 'function') return null;
    try {
      accountStatus = createAccountStatusService({ allbot, log });
    } catch (error) {
      warn(log, `AI 发送门禁不可用，按无法判定状态放行：${error?.message ?? error}`);
      accountStatus = null;
    }
    return accountStatus;
  }

  /**
   * 与 Chatwoot `/messages` 同一套渠道账号门禁语义：
   * - offline / expired → 抛 ACCOUNT_OFFLINE（不调用发送，由现有失败路径记账）；
   * - 无状态能力 / unknown / 读取失败 → 放行，由 AllBot 发送入口做最终裁决。
   */
  async function checkSendGate({ channelId, accountId }) {
    const service = accountStatusService();
    if (!service || !channelId || !accountId) return;
    let account;
    try {
      account = await service.getOne(channelId, accountId, { refresh: true });
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== ''
        ? error.code
        : 'ACCOUNT_STATUS_UNKNOWN';
      warn(
        log,
        `AI 发送门禁读取账号状态失败（${channelId}/${accountId}，${code}），按未知状态放行：`
        + `${error?.message ?? error}`,
      );
      return;
    }
    if (account?.state === 'offline' || account?.state === 'expired') {
      warn(
        log,
        `AI 发送门禁拦截（ACCOUNT_OFFLINE）：账号 ${channelId}/${accountId} 状态为 ${account.state}，`
        + 'AI 回复未发送，请先重新登录',
      );
      const error = new Error(
        `账号已离线/已过期，AI 回复未发送（${channelId}/${accountId}：${account.state}）`,
      );
      error.code = 'ACCOUNT_OFFLINE';
      error.channelId = channelId;
      error.accountId = accountId;
      error.state = account.state;
      throw error;
    }
  }

  async function sendReply(conversationId, text, { messageUuid = '', channelId = null, accountId = null } = {}) {
    await checkSendGate({ channelId, accountId });
    // 同一入站消息重放/重试得到同一幂等键；新入站消息有新 messageUuid → 新键。
    const sourceId = scalarKey(messageUuid)
      ?? createHash('sha256').update(`${conversationId}:${text}`, 'utf8').digest('hex').slice(0, 32);
    const idempotencyKey = `ai:${conversationId}:${sourceId}`;
    const sent = await sendViaAllBot({
      body: { content: text },
      uuid: conversationId,
      store,
      allbot,
      log,
      idempotencyKey,
    });
    const result = sent.result ?? {};
    rememberSent(result.messageId ?? sent.identityUuid, text);
    return result;
  }

  /**
   * Handle one AllBot event. Returns a plain result object; never throws.
   * @param {object} evt
   * @param {{replay?: boolean}} [options]
   */
  async function handleEvent(evt, options = {}) {
    queued += 1;
    lastEventAt = new Date().toISOString();
    const parsed = normalizeEvent(evt);
    if (parsed?.eventId !== undefined && parsed.eventId !== null) lastEventId = parsed.eventId;

    let conversationId = parsed?.conversationId ?? null;
    let messageUuid = parsed?.messageId ?? null;
    let nativeId = null;
    let rule = null;

    try {
      if (!parsed) return { ok: false, skipped: 'invalid-event' };
      if (parsed.event !== 'message.created') return { ok: true, skipped: 'event', event: parsed.event };
      const message = parsed.message;
      if (!message) return { ok: true, skipped: 'no-message' };

      conversationId = conversationId ?? message.conversation?.conversationId ?? null;
      if (!conversationId) return { ok: true, skipped: 'no-conversation' };
      if (!isInbound(message)) return { ok: true, skipped: 'direction' };

      // 平台消息 ID 是重投时的稳定键；AMS messageId 只是本项目内的 uuid。
      nativeId = scalarKey(message.nativeId)
        ?? scalarKey(message.native_id)
        ?? scalarKey(message.raw?.nativeId)
        ?? null;
      messageUuid = scalarKey(parsed.messageId)
        ?? scalarKey(message.messageId)
        ?? scalarKey(message.id)
        ?? '';
      if (!messageUuid) return { ok: true, skipped: 'no-message-id' };

      const identity = { nativeId, messageUuid };
      if (options.replay) {
        const previous = dedupe.find(identity);
        if (previous?.ok) return { ok: true, skipped: 'already-handled', ruleId: previous.ruleId ?? null };
      } else if (dedupe.seen(identity)) {
        return { ok: true, skipped: 'duplicate' };
      }

      const conversation = await fetchConversation(conversationId);
      const connection = conversation?.connection ?? null;
      const providerId = message.connection?.providerId
        ?? message.providerId
        ?? message.source?.channelId
        ?? connection?.providerId
        ?? null;
      const accountId = message.connection?.accountId
        ?? message.accountId
        ?? connection?.accountId
        ?? null;

      // 关键词自动回复优先：命中触发词即发送固定回复，不调用模型；
      // 未命中时继续走原有「渠道 → 智能体」规则。
      if (typeof store.listAutoReplyRules === 'function') {
        const incomingText = textOf(message);
        const autoReply = matchAutoReplyRule(store.listAutoReplyRules(), {
          text: incomingText,
          channelId: providerId,
          accountId,
        });
        if (autoReply) {
          const keywordRule = autoReply.rule;
          const startedAt = Date.now();
          dedupe.mark(identity);
          try {
            const sendResult = await sendReply(conversationId, keywordRule.replyText, {
              messageUuid,
              channelId: providerId,
              accountId,
            });
            processed += 1;
            auditEvent({
              conversationId,
              messageUuid,
              nativeId,
              rule: keywordRule,
              provider: 'keyword',
              ok: true,
              latencyMs: Date.now() - startedAt,
              input: incomingText,
              output: keywordRule.replyText,
              error: null,
            });
            return {
              ok: true,
              sent: true,
              text: keywordRule.replyText,
              ruleId: keywordRule.id,
              provider: 'keyword',
              keyword: autoReply.keyword,
              sendResult,
            };
          } catch (error) {
            failed += 1;
            processed += 1;
            const code = error?.code ?? 'AUTO_REPLY_SEND_FAILED';
            const messageText = error?.message ?? String(error);
            auditEvent({
              conversationId,
              messageUuid,
              nativeId,
              rule: keywordRule,
              provider: 'keyword',
              ok: false,
              latencyMs: Date.now() - startedAt,
              input: incomingText,
              output: keywordRule.replyText,
              error: `${code}: ${messageText}`,
            });
            return {
              ok: false,
              sent: false,
              ruleId: keywordRule.id,
              provider: 'keyword',
              code,
              error: messageText,
            };
          }
        }
      }

      rule = findRule(providerId, accountId);
      if (!rule) return { ok: true, skipped: 'no-rule', providerId, accountId };

      const settings = defaults();
      const baseMode = rule.mode ?? settings.mode ?? 'off';
      if (baseMode === 'off') return { ok: true, skipped: 'mode-off', ruleId: rule.id };

      const override = typeof store.getOverride === 'function'
        ? store.getOverride(conversationId)
        : null;
      const mode = override?.mode ?? baseMode;
      if (mode === 'off') return { ok: true, skipped: 'override-off', ruleId: rule.id };

      const minIntervalMs = rule.minIntervalMs ?? settings.minIntervalMs ?? 1500;
      if (!options.replay && !dedupe.canRun(conversationId, minIntervalMs)) {
        return { ok: true, skipped: 'min-interval', ruleId: rule.id };
      }

      if (!options.replay && rule.skipIfHumanReplied !== false) {
        const human = findHumanReply(conversation?.messages ?? [], {
          eventIds: dedupe.eventMessageIds(),
          sentIds: sentMessageIds,
          sentTexts,
          now: Date.now(),
        });
        if (human) {
          return {
            ok: true,
            skipped: 'human-replied',
            ruleId: rule.id,
            humanMessageId: human.messageId ?? null,
          };
        }
      }

      const basePrompt = textOf(message);
      if (!basePrompt) return { ok: true, skipped: 'empty-text', ruleId: rule.id };
      const quoteContext = quoteContextForMessage(message, conversation?.messages ?? []);
      const prompt = promptWithQuote(basePrompt, quoteContext);
      const history = buildHistory(conversation?.messages ?? [], messageUuid);

      // Mark before generating so concurrent duplicate deliveries cannot double-answer.
      dedupe.mark(identity);
      const startedAt = Date.now();
      let generated;
      try {
        generated = await providers.generate({
          rule,
          prompt,
          history,
          conversationId,
        });
      } catch (error) {
        failed += 1;
        processed += 1;
        const code = error?.code ?? 'AI_PROVIDER_FAILED';
        const messageText = error?.message ?? String(error);
        auditEvent({
          conversationId,
          messageUuid,
          nativeId,
          rule,
          provider: providerOf(rule),
          ok: false,
          latencyMs: Date.now() - startedAt,
          input: prompt,
          output: null,
          error: `${code}: ${messageText}`,
        });
        return { ok: false, skipped: 'provider-failed', ruleId: rule.id, code, error: messageText };
      }

      const latencyMs = Date.now() - startedAt;
      const provider = generated.provider ?? providerOf(rule);

      if (mode === 'suggest') {
        processed += 1;
        // `suggested` has no dedicated column; `ok=1,error='suggested'` keeps the
        // audit trail honest without a foundation schema change. The route maps
        // it back to `{suggested:true,error:null}` for the UI.
        auditEvent({
          conversationId,
          messageUuid,
          nativeId,
          rule,
          provider,
          ok: true,
          latencyMs,
          input: prompt,
          output: generated.text,
          error: 'suggested',
        });
        return { ok: true, suggested: true, text: generated.text, ruleId: rule.id, provider };
      }

      try {
        const sendResult = await sendReply(conversationId, generated.text, {
          messageUuid,
          channelId: providerId,
          accountId,
        });
        processed += 1;
        auditEvent({
          conversationId,
          messageUuid,
          nativeId,
          rule,
          provider,
          ok: true,
          latencyMs,
          input: prompt,
          output: generated.text,
          error: null,
        });
        return {
          ok: true,
          sent: true,
          text: generated.text,
          ruleId: rule.id,
          provider,
          sendResult,
        };
      } catch (error) {
        failed += 1;
        processed += 1;
        const code = error?.code ?? 'AI_SEND_FAILED';
        const messageText = error?.message ?? String(error);
        auditEvent({
          conversationId,
          messageUuid,
          nativeId,
          rule,
          provider,
          ok: false,
          latencyMs,
          input: prompt,
          output: generated.text,
          error: `${code}: ${messageText}`,
        });
        return { ok: false, sent: false, ruleId: rule.id, provider, code, error: messageText };
      }
    } catch (error) {
      failed += 1;
      const code = error?.code ?? 'AI_ENGINE_FAILED';
      const messageText = error?.message ?? String(error);
      auditEvent({
        conversationId,
        messageUuid,
        nativeId,
        rule,
        provider: providerOf(rule),
        ok: false,
        latencyMs: null,
        input: null,
        output: null,
        error: `${code}: ${messageText}`,
      });
      return { ok: false, code, error: messageText };
    } finally {
      queued = Math.max(0, queued - 1);
    }
  }

  function subscribe() {
    if (stopped || !started) return;
    try {
      const handle = allbot?.subscribe?.((evt) => {
        lastEventAt = new Date().toISOString();
        if (evt?.eventId !== undefined && evt.eventId !== null) lastEventId = evt.eventId;
        // Keep the event loop clean even when the handler misbehaves.
        Promise.resolve()
          .then(() => handleEvent(evt))
          .catch((error) => warn(log, `处理事件失败：${error?.message ?? error}`));
      });
      subscription = handle ?? null;
      watching = true;
    } catch (error) {
      watching = false;
      warn(log, `订阅 AllBot 事件失败，${SUBSCRIBE_RETRY_MS / 1000}s 后重试：${error?.message ?? error}`);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        subscribe();
      }, SUBSCRIBE_RETRY_MS);
      retryTimer.unref?.();
    }
  }

  function start() {
    if (started) return status();
    started = true;
    stopped = false;
    subscribe();
    return status();
  }

  function stop() {
    stopped = true;
    started = false;
    watching = false;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    try {
      subscription?.stop?.();
    } catch {
      // The AllBot client owns the socket; nothing else to do.
    }
    subscription = null;
    return status();
  }

  function status() {
    return {
      watching,
      lastEventAt,
      processed,
      failed,
      queued,
      cursor: lastEventId,
    };
  }

  const settings = {
    get: () => getMaskedAiSettings(config),
    set: (patch) => updateAiSettings(config, patch),
    raw: () => getRawAiSettings(config),
  };

  return {
    start,
    stop,
    status,
    handleEvent,
    settings,
    // Exposed for diagnostics/tests; not part of the HTTP contract.
    _dedupe: dedupe,
    _providers: providers,
  };
}

export default createAiEngine;
