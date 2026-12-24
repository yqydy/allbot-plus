// Knowledge base <-> robot bindings.
//
// The source of truth is the robot's SkyBot pipeline config:
// `config.ai.runner_config[runnerId]['knowledge-bases']`. One knowledge base can
// be listed by several robots and one robot can list several knowledge bases.
// LocalAgent (through LangRAG) performs the retrieval, so the AI takeover
// adapter no longer retrieves channel-level kbIds itself.

const LIST_TIMEOUT_MS = 15_000;
const UPDATE_TIMEOUT_MS = 30_000;

export class KnowledgeBindingError extends Error {
  constructor(code, message, extra = {}) {
    super(message ?? code);
    this.name = 'KnowledgeBindingError';
    this.code = code;
    this.status = Number.isInteger(extra.status) ? extra.status : 502;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function runnerIdOf(pipeline) {
  const id = pipeline?.config?.ai?.runner?.id;
  return typeof id === 'string' ? id.trim() : '';
}

/** Read the knowledge-base ids configured on one robot (pipeline). */
export function pipelineKnowledgeBaseIds(pipeline) {
  const runnerId = runnerIdOf(pipeline);
  const ai = pipeline?.config?.ai;
  if (!runnerId || !isPlainObject(ai?.runner_config)) return [];
  const entry = ai.runner_config[runnerId];
  const ids = isPlainObject(entry) ? entry['knowledge-bases'] : null;
  if (!Array.isArray(ids)) return [];
  return ids.filter(id => typeof id === 'string' && id);
}

function normalizeKbId(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new KnowledgeBindingError('INVALID_KB_ID', '知识库 uuid 不能为空', { status: 400 });
  }
  return value.trim();
}

function normalizeAgentIds(value) {
  if (!Array.isArray(value)) {
    throw new KnowledgeBindingError('INVALID_AGENT_LIST', 'agent_uuids 必须是机器人 uuid 数组', {
      status: 400,
    });
  }
  const result = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new KnowledgeBindingError('INVALID_AGENT_LIST', 'agent_uuids 只能包含非空字符串', {
        status: 400,
      });
    }
    result.add(item.trim());
  }
  return [...result];
}

async function readKnowledgeBases(skybot) {
  const response = await skybot.call('GET', '/api/v1/knowledge/bases', {
    timeoutMs: LIST_TIMEOUT_MS,
  });
  if (!response?.ok) {
    throw new KnowledgeBindingError(
      'KB_LIST_FAILED',
      `读取知识库列表失败：${response?.code ?? ''} ${response?.msg ?? ''}`.trim(),
      { status: response?.status === 503 ? 503 : 502 },
    );
  }
  if (Array.isArray(response.data)) return response.data;
  if (Array.isArray(response.data?.bases)) return response.data.bases;
  if (Array.isArray(response.data?.items)) return response.data.items;
  return [];
}

async function readPipelines(skybot) {
  const response = await skybot.call('GET', '/api/v1/pipelines', {
    timeoutMs: LIST_TIMEOUT_MS,
  });
  if (!response?.ok) {
    throw new KnowledgeBindingError(
      'AGENT_LIST_FAILED',
      `读取机器人列表失败：${response?.code ?? ''} ${response?.msg ?? ''}`.trim(),
      { status: response?.status === 503 ? 503 : 502 },
    );
  }
  if (Array.isArray(response.data)) return response.data;
  if (Array.isArray(response.data?.pipelines)) return response.data.pipelines;
  return [];
}

async function ensureKnowledgeBaseExists(skybot, kbId) {
  const bases = await readKnowledgeBases(skybot);
  if (!bases.some(base => String(base?.uuid ?? base?.id ?? '') === kbId)) {
    throw new KnowledgeBindingError('KB_NOT_FOUND', `知识库不存在：${kbId}`, { status: 404 });
  }
}

/**
 * List every robot and whether it currently carries this knowledge base.
 */
export async function listKnowledgeBaseAgents({ skybot, kbId } = {}) {
  const target = normalizeKbId(kbId);
  if (!skybot || typeof skybot.call !== 'function') {
    throw new KnowledgeBindingError('SKYBOT_UNAVAILABLE', 'SkyBot 客户端不可用', { status: 503 });
  }
  await ensureKnowledgeBaseExists(skybot, target);
  const pipelines = await readPipelines(skybot);
  return {
    kb_id: target,
    agents: pipelines
      .filter(pipeline => pipeline?.uuid)
      .map(pipeline => ({
        uuid: String(pipeline.uuid),
        name: pipeline.name || String(pipeline.uuid),
        bound: pipelineKnowledgeBaseIds(pipeline).includes(target),
        bindable: Boolean(runnerIdOf(pipeline)),
      })),
  };
}

/**
 * Replace the set of robots that carry this knowledge base. Robots not in
 * `agentUuids` are unbound from this KB; their other knowledge bases stay.
 */
export async function setKnowledgeBaseAgents({ skybot, kbId, agentUuids } = {}) {
  const target = normalizeKbId(kbId);
  const selected = normalizeAgentIds(agentUuids);
  if (!skybot || typeof skybot.call !== 'function') {
    throw new KnowledgeBindingError('SKYBOT_UNAVAILABLE', 'SkyBot 客户端不可用', { status: 503 });
  }
  await ensureKnowledgeBaseExists(skybot, target);
  const pipelines = await readPipelines(skybot);
  const byUuid = new Map(
    pipelines.filter(pipeline => pipeline?.uuid).map(pipeline => [String(pipeline.uuid), pipeline]),
  );
  for (const uuid of selected) {
    if (!byUuid.has(uuid)) {
      throw new KnowledgeBindingError('AGENT_NOT_FOUND', `机器人不存在：${uuid}`, { status: 404 });
    }
  }
  // Validate every selected robot before writing anything, so an invalid
  // selection cannot leave a half-applied binding behind.
  for (const uuid of selected) {
    const pipeline = byUuid.get(uuid);
    if (!runnerIdOf(pipeline)) {
      throw new KnowledgeBindingError(
        'AGENT_RUNNER_MISSING',
        `机器人「${pipeline.name || uuid}」尚未选择 Runner，无法绑定知识库`,
        { status: 400 },
      );
    }
    if (!isPlainObject(pipeline.config?.ai?.runner_config?.[runnerIdOf(pipeline)])) {
      throw new KnowledgeBindingError(
        'AGENT_CONFIG_MISSING',
        `机器人「${pipeline.name || uuid}」缺少 Runner 配置，无法绑定知识库`,
        { status: 400 },
      );
    }
  }

  const selectedSet = new Set(selected);
  const updated = [];
  for (const pipeline of byUuid.values()) {
    const uuid = String(pipeline.uuid);
    const runnerId = runnerIdOf(pipeline);
    const current = pipelineKnowledgeBaseIds(pipeline);
    const shouldBind = selectedSet.has(uuid);
    if (shouldBind === current.includes(target)) continue;
    if (!runnerId) continue;
    const config = structuredClone(pipeline.config);
    const ai = isPlainObject(config.ai) ? config.ai : {};
    if (!isPlainObject(ai.runner_config)) ai.runner_config = {};
    if (!isPlainObject(ai.runner_config[runnerId])) ai.runner_config[runnerId] = {};
    ai.runner_config[runnerId]['knowledge-bases'] = shouldBind
      ? [...current, target]
      : current.filter(id => id !== target);
    config.ai = ai;
    const saved = await skybot.call('PUT', `/api/v1/pipelines/${encodeURIComponent(uuid)}`, {
      body: { config },
      timeoutMs: UPDATE_TIMEOUT_MS,
    });
    if (!saved?.ok) {
      throw new KnowledgeBindingError(
        'KB_BINDING_SAVE_FAILED',
        `保存机器人「${pipeline.name || uuid}」的知识库绑定失败：${saved?.code ?? ''} ${saved?.msg ?? ''}`.trim(),
        { status: saved?.status === 503 ? 503 : 502 },
      );
    }
    updated.push(uuid);
  }
  return { kb_id: target, agent_uuids: selected, updated };
}

export default { listKnowledgeBaseAgents, setKnowledgeBaseAgents, pipelineKnowledgeBaseIds };
