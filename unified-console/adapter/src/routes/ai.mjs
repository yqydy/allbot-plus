// AI takeover routes.
//
//   GET  /api/console/ai/status
//   GET  /api/console/ai/events?limit=&conversationId=
//   PUT  /api/console/ai/conversations/:conversationId
//   GET  /api/console/ai/conversations/:conversationId
//   POST /api/console/ai/replay/:messageId
//
// The engine is created lazily here when server.mjs does not pass `ai` in ctx.
// A single instance is shared through `globalThis.__consoleAiEngine` so event
// mapping can reuse it.

import { sendError, sendJson } from '../http.mjs';
import { createAiEngine } from '../ai/engine.mjs';

export const name = 'ai';

const MODES = new Set(['off', 'auto', 'suggest']);
const GLOBAL_KEY = '__consoleAiEngine';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function providedEngine(ai) {
  if (!ai) return null;
  if (typeof ai.handleEvent === 'function') return ai;
  if (ai.engine && typeof ai.engine.handleEvent === 'function') return ai.engine;
  return null;
}

/**
 * Resolve the single engine instance for this adapter process.
 * Returns `{engine, created}`.
 */
function resolveEngine(ctx) {
  const provided = providedEngine(ctx.ai);
  if (provided) {
    if (!globalThis[GLOBAL_KEY]) globalThis[GLOBAL_KEY] = provided;
    return { engine: provided, created: false };
  }

  const existing = globalThis[GLOBAL_KEY];
  if (existing && typeof existing.handleEvent === 'function') {
    if (!globalThis.__consoleAiStore || globalThis.__consoleAiStore === ctx.store) {
      return { engine: existing, created: false };
    }
    // A different store means a new adapter instance (tests/dev reloads).
    try {
      existing.stop?.();
    } catch {
      // Ignore; the old subscription is abandoned.
    }
  }

  if (!ctx.store) return { engine: null, created: false };
  const engine = createAiEngine({
    config: ctx.config,
    store: ctx.store,
    allbot: ctx.allbot,
    skybot: ctx.skybot,
    log: ctx.log,
  });
  globalThis[GLOBAL_KEY] = engine;
  globalThis.__consoleAiStore = ctx.store;

  try {
    const started = engine.start();
    if (started && typeof started.catch === 'function') {
      started.catch((error) => ctx.log?.warn?.(`AI 引擎启动失败：${error?.message ?? error}`));
    }
  } catch (error) {
    ctx.log?.warn?.(`AI 引擎启动失败：${error?.message ?? error}`);
  }
  return { engine, created: true };
}

function mapEvent(event) {
  const suggested = event.ok === true && event.error === 'suggested';
  return {
    ...event,
    suggested,
    error: suggested ? null : event.error,
  };
}

async function fetchConversation(allbot, conversationId, limit = 50) {
  if (!allbot || !conversationId) return null;
  if (typeof allbot.conversation === 'function') {
    const result = await allbot.conversation(conversationId, { limit });
    return result?.ok === false ? null : result;
  }
  if (typeof allbot.get === 'function') {
    const result = await allbot.get(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages`,
      { query: { limit } },
    );
    return result?.ok === false ? null : result;
  }
  return null;
}

export function register({ route, config, store, allbot, skybot, ai, log }) {
  const ctx = { config, store, allbot, skybot, ai, log };
  const { engine } = resolveEngine(ctx);

  route('GET', '/api/console/ai/status', async (req, res) => {
    if (!engine) {
      return sendJson(res, 200, {
        ok: true,
        watching: false,
        lastEventAt: null,
        processed: 0,
        failed: 0,
        queued: 0,
        cursor: null,
        error: 'AI_ENGINE_NOT_READY',
      });
    }
    return sendJson(res, 200, { ok: true, ...engine.status() });
  });

  route('GET', '/api/console/ai/events', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    const rawLimit = Number(req.query?.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.trunc(rawLimit))) : 50;
    const rawPage = Number(req.query?.page ?? 1);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.trunc(rawPage) : 1;
    const conversationId = req.query?.conversationId ? String(req.query.conversationId) : undefined;
    const offset = (page - 1) * limit;
    const total = typeof store.countAiEvents === 'function'
      ? store.countAiEvents({ conversationId })
      : store.listAiEvents({ limit: 500, conversationId }).length;
    const events = store.listAiEvents({ limit, offset, conversationId }).map(mapEvent);
    return sendJson(res, 200, {
      ok: true,
      events,
      page,
      perPage: limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  });

  route('PUT', '/api/console/ai/conversations/:conversationId', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    const conversationId = req.params?.conversationId;
    if (!conversationId) return sendError(res, 400, 'INVALID_INPUT', '缺少会话 id');
    const body = isPlainObject(req.body) ? req.body : {};
    if (!MODES.has(body.mode)) {
      return sendError(res, 400, 'INVALID_MODE', 'mode 可选 off|auto|suggest');
    }
    try {
      const override = store.setOverride(conversationId, body.mode);
      if (body.clearContext === true) {
        store.setSetting(`ai.context.${conversationId}`, null);
      }
      return sendJson(res, 200, { ok: true, override });
    } catch (error) {
      return sendError(res, 400, error?.code ?? 'INVALID_MODE', error?.message ?? '写入会话覆盖失败');
    }
  });

  route('GET', '/api/console/ai/conversations/:conversationId', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    const conversationId = req.params?.conversationId;
    if (!conversationId) return sendError(res, 400, 'INVALID_INPUT', '缺少会话 id');
    const override = store.getOverride(conversationId);
    const events = store.listAiEvents({ limit: 50, conversationId });
    const lastReply = events.find((event) => event.ok && event.error !== 'suggested') ?? null;
    return sendJson(res, 200, {
      ok: true,
      override,
      lastAiReplyAt: lastReply?.at ?? null,
      contextTurns: events.length,
    });
  });

  route('POST', '/api/console/ai/replay/:messageId', async (req, res) => {
    if (!store) return sendError(res, 503, 'STORE_UNAVAILABLE', '存储未就绪');
    if (!engine) return sendError(res, 503, 'AI_ENGINE_NOT_READY', 'AI 引擎未就绪');
    const messageId = req.params?.messageId;
    if (!messageId) return sendError(res, 400, 'INVALID_INPUT', '缺少消息 id');

    const conversationFilter = req.query?.conversationId ? String(req.query.conversationId) : undefined;
    const history = store.listAiEvents({ limit: 500, conversationId: conversationFilter });
    const previous = history.find((event) => String(event.messageId) === String(messageId)) ?? null;
    if (!previous) {
      return sendError(res, 404, 'MESSAGE_NOT_FOUND', '未找到该消息的 AI 审计记录，无法重放');
    }
    if (previous.ok) {
      return sendJson(res, 200, {
        ok: true,
        replay: false,
        alreadyHandled: true,
        event: mapEvent(previous),
      });
    }

    const conversationId = previous.conversationId;
    if (!conversationId) {
      return sendError(res, 409, 'CONVERSATION_UNKNOWN', '审计记录缺少会话 id，无法重放');
    }
    let conversation = null;
    try {
      conversation = await fetchConversation(allbot, conversationId, 50);
    } catch (error) {
      return sendError(res, 502, 'ALLBOT_UNREACHABLE', `读取会话失败：${error?.message ?? error}`);
    }
    const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
    const message = messages.find((item) => String(item?.messageId) === String(messageId)) ?? null;
    if (!message) {
      return sendError(res, 404, 'MESSAGE_NOT_FOUND', '会话中已找不到该消息，无法重放');
    }

    const envelope = {
      eventType: 'message.created',
      conversationId,
      messageId: String(messageId),
      data: {
        ...message,
        conversationId,
        ...(conversation?.connection && !message.connection ? { connection: conversation.connection } : {}),
      },
    };
    const result = await engine.handleEvent(
      { event: 'message.created', eventId: `replay:${messageId}`, data: envelope },
      { replay: true },
    );
    return sendJson(res, 200, { ok: true, replay: true, result });
  });
}

export default register;
