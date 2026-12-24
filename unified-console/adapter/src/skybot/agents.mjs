// Creating a robot in the unified console means creating one independent
// agent: a SkyBot pipeline backed by the LocalAgent runner. The new pipeline
// is seeded from the workspace's default assistant (shukeyun助手) config so it
// starts with the same model binding / runner / knowledge bases, then evolves
// independently. Its system prompt is always the fixed console default, never
// a copy of the template robot's (possibly edited) prompt.

import { DEFAULT_AGENT_SYSTEM_PROMPT } from './agent-prompts.mjs';

const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;
const TEMPLATE_PREFERRED_NAME = 'shukeyun助手';

export class AgentCreateError extends Error {
  constructor(code, message, extra = {}) {
    super(message ?? code);
    this.name = 'AgentCreateError';
    this.code = code;
    this.status = Number.isInteger(extra.status) ? extra.status : 502;
  }
}

function listOfPipelines(result) {
  if (Array.isArray(result?.data?.pipelines)) return result.data.pipelines;
  if (Array.isArray(result?.data)) return result.data;
  return [];
}

/**
 * Create a new independent agent pipeline.
 *
 * @param {{skybot: object, name?: string, description?: string, log?: object}} options
 * @returns {Promise<{uuid: string, name: string, description: string, template_uuid: string|null, copied_config: boolean, runner_id: string|null, model_primary: string|null}>}
 */
export async function createAgent({ skybot, name, description = '', log } = {}) {
  if (!skybot || typeof skybot.call !== 'function') {
    throw new AgentCreateError('SKYBOT_UNAVAILABLE', 'SkyBot 客户端不可用');
  }
  const agentName = typeof name === 'string' ? name.trim() : '';
  if (!agentName) {
    throw new AgentCreateError('INVALID_NAME', '请填写机器人名称', { status: 400 });
  }
  if (agentName.length > MAX_NAME_LENGTH) {
    throw new AgentCreateError('INVALID_NAME', `机器人名称不能超过 ${MAX_NAME_LENGTH} 个字符`, { status: 400 });
  }
  const desc = typeof description === 'string'
    ? description.trim().slice(0, MAX_DESCRIPTION_LENGTH)
    : '';

  const listed = await skybot.call('GET', '/api/v1/pipelines', { timeoutMs: 15_000 });
  if (!listed?.ok) {
    throw new AgentCreateError(
      'AGENT_TEMPLATE_READ_FAILED',
      `读取默认机器人配置失败：${listed?.msg ?? listed?.code ?? '未知错误'}`,
      { status: listed?.status === 503 ? 503 : 502 },
    );
  }
  const pipelines = listOfPipelines(listed);
  const template = pipelines.find((item) => item?.is_default === true)
    ?? pipelines.find((item) => item?.name === TEMPLATE_PREFERRED_NAME)
    ?? null;
  if (!template?.uuid) {
    throw new AgentCreateError(
      'AGENT_TEMPLATE_MISSING',
      '未找到默认机器人 shukeyun助手，请先在「智能体」页生成示例智能体后再新建机器人',
      { status: 400 },
    );
  }

  const detail = await skybot.call('GET', `/api/v1/pipelines/${encodeURIComponent(template.uuid)}`, {
    timeoutMs: 15_000,
  });
  if (!detail?.ok) {
    throw new AgentCreateError(
      'AGENT_TEMPLATE_UNAVAILABLE',
      `无法读取默认机器人配置：${detail?.code ?? ''} ${detail?.msg ?? ''}`.trim(),
      { status: detail?.status === 503 ? 503 : 502 },
    );
  }
  const config = detail.data?.pipeline?.config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new AgentCreateError('AGENT_TEMPLATE_UNAVAILABLE', '默认机器人缺少可复制的配置');
  }
  const templateConfig = structuredClone(config);
  const runnerId = templateConfig?.ai?.runner?.id;
  const templateRunner = typeof runnerId === 'string'
    ? templateConfig?.ai?.runner_config?.[runnerId]
    : null;
  if (templateRunner && typeof templateRunner === 'object' && !Array.isArray(templateRunner)) {
    templateRunner.prompt = [
      { role: 'system', content: DEFAULT_AGENT_SYSTEM_PROMPT },
    ];
  }

  const body = { name: agentName };
  if (desc) body.description = desc;
  body.config = templateConfig;

  const created = await skybot.call('POST', '/api/v1/pipelines', {
    body,
    timeoutMs: 60_000,
  });
  if (!created?.ok) {
    throw new AgentCreateError(
      'AGENT_CREATE_FAILED',
      `创建机器人失败：${created?.code ?? ''} ${created?.msg ?? ''}`.trim(),
      { status: created?.status === 503 ? 503 : 502 },
    );
  }
  const uuid = created.data?.uuid;
  if (typeof uuid !== 'string' || !uuid) {
    throw new AgentCreateError('AGENT_CREATE_FAILED', '创建机器人未返回 uuid');
  }

  const modelPrimary = templateRunner?.model?.primary;
  return {
    uuid,
    name: agentName,
    description: desc,
    template_uuid: template.uuid,
    copied_config: true,
    runner_id: typeof runnerId === 'string' ? runnerId : null,
    model_primary: typeof modelPrimary === 'string' ? modelPrimary : null,
  };
}

export default createAgent;
