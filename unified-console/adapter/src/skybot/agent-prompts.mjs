// Agent system prompt editing for the unified console.
//
// A robot is a SkyBot pipeline executed by the LocalAgent runner. Its system
// prompt lives in the runner config as a message array:
//   config.ai.runner_config[runnerId].prompt = [{ role: 'system', content }]
// These helpers read/replace only the system message and preserve every other
// pipeline field when writing the config back through the kit.

export const MAX_AGENT_PROMPT_LENGTH = 20000;

// Fixed default for newly created agents (and the console default template).
// It is intentionally independent from shukeyun助手's editable prompt.
export const DEFAULT_AGENT_SYSTEM_PROMPT =
  '你是一名摸着良心不会痛公司客服，请严格依据用户提供的参考资料回答客户问题，不得编造资料以外的信息；资料不足时直接说明暂时无法确认，并建议联系人工客服。用自然、简洁、口语化的中文回复，像客服跟客户说话；不要大段照抄原文，不要保留原文的章节编号或内部字段名；准确保留产品名、数字和期限；不要输出引用编号或“根据参考内容”等内部用语。';

const LEGACY_DEFAULT_SYSTEM_PROMPT = 'You are a helpful assistant.';

const PIPELINE_READ_TIMEOUT_MS = 15_000;
const PIPELINE_UPDATE_TIMEOUT_MS = 30_000;

export class AgentPromptError extends Error {
  constructor(code, message, extra = {}) {
    super(message ?? code);
    this.name = 'AgentPromptError';
    this.code = code;
    this.status = Number.isInteger(extra.status) ? extra.status : 400;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMessages(prompt) {
  if (Array.isArray(prompt)) return prompt.filter(isPlainObject);
  if (isPlainObject(prompt)) return [prompt];
  return [];
}

function resolveRunner(pipeline) {
  const config = isPlainObject(pipeline?.config) ? pipeline.config : null;
  const ai = isPlainObject(config?.ai) ? config.ai : null;
  const runnerId = typeof ai?.runner?.id === 'string' ? ai.runner.id.trim() : '';
  if (!runnerId) {
    throw new AgentPromptError('AGENT_RUNNER_MISSING', '该机器人尚未绑定 Runner，无法编辑系统提示词', {
      status: 400,
    });
  }
  const runnerConfig = ai?.runner_config?.[runnerId];
  if (!isPlainObject(runnerConfig)) {
    throw new AgentPromptError('AGENT_PROMPT_UNAVAILABLE', '该机器人缺少可编辑的 Runner 配置', {
      status: 400,
    });
  }
  return { ai, runnerId, runnerConfig, messages: normalizeMessages(runnerConfig.prompt) };
}

function readPromptText(messages) {
  return messages
    .filter((message) => message.role === 'system')
    .map((message) => (typeof message.content === 'string' ? message.content : ''))
    .join('\n\n')
    .trim();
}

function replaceSystemMessage(messages, text) {
  const next = [];
  let placed = false;
  for (const message of messages) {
    if (message.role === 'system') {
      if (!placed) {
        next.push({ ...message, role: 'system', content: text });
        placed = true;
      }
      continue;
    }
    next.push({ ...message });
  }
  if (!placed) next.unshift({ role: 'system', content: text });
  return next;
}

// Seed/bootstrap path: replace the kit's bare generic prompt (or an empty
// prompt) with the console default, but never overwrite a customized prompt.
export function applyDefaultSystemPromptIfGeneric(prompt) {
  const messages = normalizeMessages(prompt);
  const systemText = readPromptText(messages);
  if (systemText && systemText !== LEGACY_DEFAULT_SYSTEM_PROMPT) return prompt;
  return replaceSystemMessage(messages, DEFAULT_AGENT_SYSTEM_PROMPT);
}

function pipelineFromResult(result) {
  if (isPlainObject(result?.data?.pipeline)) return result.data.pipeline;
  return isPlainObject(result?.data) ? result.data : null;
}

async function fetchPipeline(skybot, uuid) {
  if (!skybot || typeof skybot.call !== 'function') {
    throw new AgentPromptError('SKYBOT_UNAVAILABLE', 'SkyBot 客户端不可用', { status: 503 });
  }
  const result = await skybot.call('GET', `/api/v1/pipelines/${encodeURIComponent(uuid)}`, {
    timeoutMs: PIPELINE_READ_TIMEOUT_MS,
  });
  if (!result?.ok) {
    throw new AgentPromptError(
      'AGENT_PROMPT_READ_FAILED',
      `读取机器人配置失败：${result?.msg ?? result?.code ?? '未知错误'}`,
      { status: result?.status === 503 ? 503 : 502 },
    );
  }
  const pipeline = pipelineFromResult(result);
  if (!pipeline) {
    throw new AgentPromptError('AGENT_PROMPT_READ_FAILED', '机器人详情缺少可写的配置', {
      status: 502,
    });
  }
  return pipeline;
}

function normalizeUuid(uuid) {
  const value = typeof uuid === 'string' ? uuid.trim() : '';
  if (!value) {
    throw new AgentPromptError('INVALID_AGENT', '缺少机器人 uuid', { status: 400 });
  }
  return value;
}

export async function getAgentPrompt({ skybot, uuid } = {}) {
  const id = normalizeUuid(uuid);
  const pipeline = await fetchPipeline(skybot, id);
  const { runnerId, messages } = resolveRunner(pipeline);
  return { uuid: id, runner_id: runnerId, prompt: readPromptText(messages) };
}

export async function updateAgentPrompt({ skybot, uuid, prompt } = {}) {
  const id = normalizeUuid(uuid);
  if (typeof prompt !== 'string') {
    throw new AgentPromptError('INVALID_PROMPT', '系统提示词必须是文本', { status: 400 });
  }
  const text = prompt.trim();
  if (!text) {
    throw new AgentPromptError('INVALID_PROMPT', '系统提示词不能为空', { status: 400 });
  }
  if (text.length > MAX_AGENT_PROMPT_LENGTH) {
    throw new AgentPromptError(
      'INVALID_PROMPT',
      `系统提示词不能超过 ${MAX_AGENT_PROMPT_LENGTH} 个字符`,
      { status: 400 },
    );
  }

  const pipeline = await fetchPipeline(skybot, id);
  const { ai, runnerId, runnerConfig, messages } = resolveRunner(pipeline);
  const nextAi = {
    ...ai,
    runner_config: {
      ...(isPlainObject(ai.runner_config) ? ai.runner_config : {}),
      [runnerId]: {
        ...runnerConfig,
        prompt: replaceSystemMessage(messages, text),
      },
    },
  };

  const result = await skybot.call('PUT', `/api/v1/pipelines/${encodeURIComponent(id)}`, {
    body: { config: { ai: nextAi } },
    timeoutMs: PIPELINE_UPDATE_TIMEOUT_MS,
  });
  if (!result?.ok) {
    const status = result?.status === 503 ? 503 : result?.status === 400 ? 400 : 502;
    throw new AgentPromptError(
      'AGENT_PROMPT_UPDATE_FAILED',
      `保存系统提示词失败：${result?.msg ?? result?.code ?? '未知错误'}`,
      { status },
    );
  }
  return { uuid: id, runner_id: runnerId, prompt: text };
}
