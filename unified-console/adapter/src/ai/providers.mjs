// AI providers for the AI takeover engine.
//
// `createProviders({config, skybot, log}).generate({rule, prompt, history,
// conversationId})` resolves to `{text, provider, raw?}`. Two providers remain:
//
// - `mock`     deterministic local text for tests/demos (never calls an LLM)
// - `pipeline` SkyBot pipeline run + monitoring execution polling
//
// A rule with a bound pipelineId ALWAYS answers through that pipeline, even if
// the stored provider still says `openai`. A rule without a pipelineId may only
// use the local mock provider; `openai` direct calls are intentionally gone —
// the console LLM config belongs to shukeyun-assistant's own model binding.
//
// Errors are thrown as AiProviderError with a stable `code`; the engine turns
// them into audit rows instead of letting them escape the event loop.

import { createHash } from 'node:crypto';

const OPENAI_TIMEOUT_MS = 30_000;
const PIPELINE_RUN_TIMEOUT_MS = 120_000;
const PIPELINE_TIMEOUT_MS = 120_000;
const PIPELINE_POLL_MS = 1_000;

export class AiProviderError extends Error {
  constructor(code, message, extra = {}) {
    super(message ?? code);
    this.name = 'AiProviderError';
    this.code = code;
    this.status = extra.status ?? null;
    this.upstreamCode = extra.upstreamCode ?? null;
    this.upstreamMessage = extra.upstreamMessage ?? null;
    this.raw = extra.raw;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function warn(log, message) {
  try {
    if (typeof log?.warn === 'function') log.warn(message);
    else if (typeof log?.log === 'function') log.log(`[ai] ${message}`);
  } catch {
    // Logging must never break generation.
  }
}

function truncate(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function lastUserText(history, prompt) {
  if (typeof prompt === 'string' && prompt.trim() !== '') {
    // The engine passes the current message as prompt; history ends before it.
    return prompt.trim();
  }
  if (Array.isArray(history)) {
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const item = history[index];
      const role = item?.role === 'assistant' ? 'assistant' : 'user';
      const text = typeof item?.text === 'string' ? item.text.trim() : '';
      if (role === 'user' && text) return text;
    }
  }
  return '';
}

/**
 * Pull text out of an arbitrary pipeline/monitoring payload.
 * Tolerant by design: the kit has changed its execution shape more than once.
 */
export function extractPipelineText(payload) {
  if (payload === null || payload === undefined) return '';
  if (typeof payload === 'string') return payload.trim();
  if (Array.isArray(payload)) {
    const texts = payload.map((item) => extractPipelineText(item)).filter(Boolean);
    return texts.join('\n').trim();
  }
  if (!isPlainObject(payload)) return '';

  // Unwrap the kit `{code,msg,data}` / adapter `{ok,data}` envelope first.
  if (
    Object.hasOwn(payload, 'data')
    && (Object.hasOwn(payload, 'ok') || Object.hasOwn(payload, 'code') || Object.hasOwn(payload, 'msg'))
  ) {
    const inner = extractPipelineText(payload.data);
    if (inner) return inner;
  }

  const data = payload.data !== undefined ? payload.data : payload;
  if (Array.isArray(data)) return extractPipelineText(data);
  if (isPlainObject(data)) {
    // Execution lists: newest record wins; prefer completed ones with output.
    if (Array.isArray(data.items)) {
      const items = [...data.items];
      items.sort((left, right) => {
        const leftAt = Date.parse(left?.updatedAt ?? left?.createdAt ?? left?.occurredAt ?? '') || 0;
        const rightAt = Date.parse(right?.updatedAt ?? right?.createdAt ?? right?.occurredAt ?? '') || 0;
        return rightAt - leftAt;
      });
      for (const item of items) {
        const text = extractExecutionText(item);
        if (text) return text;
      }
      return '';
    }
    if (Array.isArray(data.executions)) return extractPipelineText(data.executions);
    return extractExecutionText(data);
  }
  return '';
}

function extractExecutionText(execution) {
  if (execution === null || execution === undefined) return '';
  if (typeof execution === 'string') return execution.trim();
  if (Array.isArray(execution)) {
    const texts = execution.map((item) => extractExecutionText(item)).filter(Boolean);
    return texts.join('\n').trim();
  }
  if (!isPlainObject(execution)) return '';

  // Assistant replies first; `messages` may mix user/assistant turns.
  if (Array.isArray(execution.messages) && execution.messages.length > 0) {
    const assistant = execution.messages.filter(
      (item) => item?.role === 'assistant' || item?.sender === 'assistant' || item?.type === 'assistant',
    );
    // Never fall back to user/tool rows: a user-only execution has no reply,
    // and echoing the user's own text back to them would be worse than waiting.
    const text = collectText(assistant);
    if (text) return text;
  }

  for (const key of [
    'result', 'output', 'reply', 'replies', 'answer', 'response',
    'outputs', 'llm_output', 'content', 'text',
  ]) {
    if (execution[key] === undefined || execution[key] === null) continue;
    const text = collectText(execution[key]);
    if (text) return text;
  }

  // Some execution rows nest the payload one level deeper.
  if (execution.data !== undefined && execution.data !== execution) {
    return extractExecutionText(execution.data);
  }
  return '';
}

function collectText(value, depth = 0) {
  if (value === null || value === undefined || depth > 8) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return '';
  if (Array.isArray(value)) {
    return value
      .map((item) => collectText(item, depth + 1))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (!isPlainObject(value)) return '';

  for (const key of ['text', 'content', 'result', 'output', 'reply', 'answer', 'message', 'msg', 'data']) {
    if (value[key] === undefined || value[key] === null) continue;
    const text = collectText(value[key], depth + 1);
    if (text) return text;
  }
  return '';
}

/**
 * Call the SkyBot client in a shape-tolerant way.
 * Lead's contract: `skybot.call(method, path, {query, body, timeoutMs})` →
 * `{ok, code, msg, data}` and never throws business errors.
 */
async function callSkybot(skybot, method, path, options = {}) {
  if (!skybot) {
    return { ok: false, code: 'SKYBOT_UNREACHABLE', msg: 'SkyBot 客户端未初始化' };
  }
  try {
    if (typeof skybot.call === 'function') {
      const result = await skybot.call(method, path, options);
      return normalizeSkybotResult(result);
    }
    const fn = method === 'GET' ? skybot.get : skybot.post;
    if (typeof fn !== 'function') {
      return { ok: false, code: 'SKYBOT_UNREACHABLE', msg: 'SkyBot 客户端缺少 call/get/post' };
    }
    const result = await fn.call(skybot, path, options);
    return normalizeSkybotResult(result);
  } catch (error) {
    return {
      ok: false,
      code: error?.code ?? 'SKYBOT_UNREACHABLE',
      msg: error?.message ?? String(error),
      status: error?.status ?? null,
    };
  }
}

function normalizeSkybotResult(result) {
  if (result === null || result === undefined) return { ok: false, code: 'SKYBOT_EMPTY', msg: '上游无响应' };
  if (typeof result !== 'object') return { ok: true, code: 0, data: result };
  const code = result.code;
  const codeOk = code === undefined || code === null || code === 0 || code === '0';
  if (result.ok === false || !codeOk) {
    return {
      ok: false,
      code: result.code ?? 'SKYBOT_ERROR',
      msg: result.msg ?? result.message ?? 'SkyBot 返回错误',
      data: result.data,
      status: result.status ?? null,
    };
  }
  if (Object.hasOwn(result, 'data') || result.ok === true) {
    return { ...result, ok: true, code: code ?? 0 };
  }
  // A bare HTTP body with no envelope is treated as data.
  return { ok: true, code: 0, data: result };
}

/**
 * Stable SkyBot session key for one AllBot conversation.
 *
 * The SkyBot WebSocket adapter only recognises canonical UUID v4 session ids
 * when routing replies (is_valid_session_id in websocket_manager.py). Derive a
 * deterministic v4-shaped UUID from the AllBot conversation id so replies are
 * delivered back to our in-memory session and transcript history stays stable.
 */
function pipelineSessionId(conversationId) {
  const raw = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!raw) return null;
  const hex = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

async function generatePipeline({ rule, prompt, history, conversationId, skybot, log }) {
  const pipelineId = rule?.pipelineId;
  if (!pipelineId) throw new AiProviderError('AI_PROVIDER_FAILED', '规则未绑定 SkyBot 处理器（pipelineId 为空）');

  const lastUser = lastUserText(history, prompt);
  let message = prompt?.trim() || lastUser;
  if (!message) throw new AiProviderError('AI_PROVIDER_FAILED', '没有可发送给处理器的文本');

  const runPath = `/api/v1/pipelines/${encodeURIComponent(pipelineId)}/run`;
  const sessionId = pipelineSessionId(conversationId);
  const runBody = sessionId ? { message, session_id: sessionId } : { message };
  const run = await callSkybot(skybot, 'POST', runPath, {
    body: runBody,
    timeoutMs: PIPELINE_RUN_TIMEOUT_MS,
  });
  if (!run.ok) {
    throw new AiProviderError(
      run.code === 'UPSTREAM_TIMEOUT' ? 'AI_PIPELINE_TIMEOUT' : 'AI_PIPELINE_FAILED',
      `处理器执行失败：${run.code} ${run.msg ?? ''}`.trim(),
      { upstreamCode: run.code, upstreamMessage: run.msg },
    );
  }

  const runData = isPlainObject(run.data) ? run.data : {};
  const immediate = extractPipelineText(runData);
  if (immediate && runData.status !== 'failed') {
    return { text: immediate, raw: runData };
  }
  if (runData.status === 'failed') {
    throw new AiProviderError('AI_PIPELINE_FAILED', `处理器执行失败：${runData.error ?? '未知错误'}`, {
      raw: runData,
    });
  }

  // `message_id` is the monitoring execution id returned by the kit. Prefer it
  // over query_id so we can identify this exact execution instead of matching
  // (or worse, returning) an older execution from the same pipeline.
  const executionId = runData.message_id
    ?? runData.executionId
    ?? runData.taskId
    ?? runData.queryId
    ?? runData.query_id
    ?? null;
  const deadline = Date.now() + PIPELINE_TIMEOUT_MS;
  let lastPayload = null;
  while (Date.now() < deadline) {
    await sleep(PIPELINE_POLL_MS);
    const poll = await callSkybot(
      skybot,
      'GET',
      '/api/v1/monitoring/executions',
      {
        query: { source: 'pipeline', pipelineId, limit: 20 },
        timeoutMs: OPENAI_TIMEOUT_MS,
      },
    );
    lastPayload = poll;
    if (!poll.ok) {
      warn(log, `处理器执行轮询失败：${poll.code} ${poll.msg ?? ''}`);
      continue;
    }
    const items = poll.data?.items;
    if (!executionId || !Array.isArray(items)) continue;
    const exact = items.find(
      (item) => item?.id !== undefined && String(item.id) === String(executionId),
    ) ?? items.find(
      (item) => item?.executionId !== undefined && String(item.executionId) === String(executionId),
    );
    if (!exact) continue;
    if (exact.status === 'failed') {
      throw new AiProviderError('AI_PIPELINE_FAILED', `处理器执行失败：${exact.error ?? '未知错误'}`, {
        raw: exact,
      });
    }
    const text = extractExecutionText(exact);
    if (text) return { text, raw: exact };
  }

  throw new AiProviderError(
    'AI_PIPELINE_TIMEOUT',
    `处理器执行超时（${PIPELINE_TIMEOUT_MS}ms）`,
    { raw: lastPayload },
  );
}

/**
 * @param {{config: object, skybot?: object, log?: {warn?: Function, log?: Function}}} deps
 */
export function createProviders({ config, skybot, log } = {}) {
  function resolveProvider(rule) {
    if (rule?.pipelineId) return 'pipeline';
    if (rule?.provider === 'mock') return 'mock';
    throw new AiProviderError(
      'AI_PIPELINE_NOT_BOUND',
      '该渠道未绑定 shukeyun 助手（处理器）。AI 托管只通过绑定的处理器回答，不会直接调用 LLM。',
    );
  }

  async function generate({ rule = {}, prompt = '', history = [], conversationId } = {}) {
    const provider = resolveProvider(rule);

    const lastUser = lastUserText(history, prompt);

    if (provider === 'mock') {
      const name = rule.name || '助手';
      const text = truncate(`【模拟 AI】${name}收到：${lastUser}`, 500);
      return { text, provider: 'mock', raw: {} };
    }
    if (provider === 'pipeline') {
      const result = await generatePipeline({
        rule,
        prompt,
        history,
        conversationId,
        skybot,
        log,
      });
      return { text: result.text, provider: 'pipeline', raw: result.raw };
    }
    throw new AiProviderError('AI_PROVIDER_FAILED', `未知 provider：${provider}`);
  }

  return { generate };
}

export default createProviders;
