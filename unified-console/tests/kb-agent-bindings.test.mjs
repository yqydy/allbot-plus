// Knowledge base <-> robot (SkyBot pipeline) bindings live in the pipeline's
// runner config (`knowledge-bases`), so one KB can be used by several robots.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  KnowledgeBindingError,
  listKnowledgeBaseAgents,
  pipelineKnowledgeBaseIds,
  setKnowledgeBaseAgents,
} from '../adapter/src/skybot/knowledge-bindings.mjs';

const RUNNER = 'plugin:langbot-team/LocalAgent/default';

function agent(uuid, name, knowledgeBases, { runner = RUNNER } = {}) {
  return {
    uuid,
    name,
    config: {
      ai: {
        runner: { id: runner },
        runner_config: runner
          ? { [runner]: { 'knowledge-bases': [...knowledgeBases], prompt: [{ role: 'system', content: name }] } }
          : {},
      },
    },
  };
}

function createFakeSkybot() {
  const pipelines = [
    agent('agent-a', '机器人A', ['kb-1', 'kb-2']),
    agent('agent-b', '机器人B', []),
    agent('agent-c', '机器人C', ['kb-1']),
    agent('agent-no-runner', '没有 Runner', [], { runner: '' }),
  ];
  const kbIds = ['kb-1', 'kb-2'];
  const calls = [];
  const putBodies = new Map();
  return {
    pipelines,
    kbIds,
    calls,
    putBodies,
    async call(method, pathname, options = {}) {
      calls.push({ method, path: pathname, options });
      if (method === 'GET' && pathname === '/api/v1/knowledge/bases') {
        return { ok: true, code: 0, data: kbIds.map(id => ({ uuid: id, name: id })) };
      }
      if (method === 'GET' && pathname === '/api/v1/pipelines') {
        return { ok: true, code: 0, data: { pipelines: structuredClone(pipelines) } };
      }
      const match = /^\/api\/v1\/pipelines\/([^/]+)$/.exec(pathname);
      if (method === 'PUT' && match) {
        const uuid = decodeURIComponent(match[1]);
        const index = pipelines.findIndex(item => item.uuid === uuid);
        if (index < 0) return { ok: false, code: 'NOT_FOUND', msg: 'pipeline not found' };
        putBodies.set(uuid, structuredClone(options.body));
        pipelines[index] = { ...pipelines[index], ...structuredClone(options.body) };
        return { ok: true, code: 0, data: {} };
      }
      return { ok: false, code: 'UNEXPECTED', msg: `unexpected ${method} ${pathname}` };
    },
  };
}

test('listKnowledgeBaseAgents marks every robot whose runner config contains the KB', async () => {
  const skybot = createFakeSkybot();
  const result = await listKnowledgeBaseAgents({ skybot, kbId: 'kb-1' });
  assert.deepEqual(
    result.agents.map(agent => [agent.uuid, agent.bound, agent.bindable]),
    [
      ['agent-a', true, true],
      ['agent-b', false, true],
      ['agent-c', true, true],
      ['agent-no-runner', false, false],
    ],
  );
  assert.equal(pipelineKnowledgeBaseIds(skybot.pipelines[0]).includes('kb-1'), true);
});

test('setKnowledgeBaseAgents binds one KB to several robots and unbinds the rest', async () => {
  const skybot = createFakeSkybot();
  const result = await setKnowledgeBaseAgents({
    skybot,
    kbId: 'kb-1',
    agentUuids: ['agent-b', 'agent-b', 'agent-c'],
  });
  assert.equal(result.kb_id, 'kb-1');
  assert.deepEqual(new Set(result.updated), new Set(['agent-a', 'agent-b']));

  const getKbs = uuid =>
    skybot.pipelines.find(item => item.uuid === uuid).config.ai.runner_config[RUNNER]['knowledge-bases'];
  assert.deepEqual(getKbs('agent-a'), ['kb-2'], 'agent-a kept its other KB and lost kb-1');
  assert.deepEqual(getKbs('agent-b'), ['kb-1'], 'agent-b gained kb-1');
  assert.deepEqual(getKbs('agent-c'), ['kb-1'], 'agent-c is unchanged');
  const keptPrompt =
    skybot.pipelines[0].config.ai.runner_config[RUNNER].prompt[0].content;
  assert.equal(keptPrompt, '机器人A', 'unrelated runner config must be preserved');

  assert.equal(
    skybot.putBodies.get('agent-a').config.ai.runner_config[RUNNER].prompt[0].content,
    '机器人A',
  );
});

test('setKnowledgeBaseAgents rejects unknown agents and invalid lists before writing', async () => {
  const skybot = createFakeSkybot();
  await assert.rejects(
    () => setKnowledgeBaseAgents({ skybot, kbId: 'kb-1', agentUuids: ['missing-agent'] }),
    error => error instanceof KnowledgeBindingError && error.code === 'AGENT_NOT_FOUND',
  );
  await assert.rejects(
    () => setKnowledgeBaseAgents({ skybot, kbId: 'kb-1', agentUuids: 'agent-a' }),
    error => error instanceof KnowledgeBindingError && error.code === 'INVALID_AGENT_LIST',
  );
  assert.equal(skybot.putBodies.size, 0);
});

test('setKnowledgeBaseAgents rejects an unknown KB and robots without a Runner', async () => {
  const skybot = createFakeSkybot();
  await assert.rejects(
    () => setKnowledgeBaseAgents({ skybot, kbId: 'missing-kb', agentUuids: ['agent-a'] }),
    error => error instanceof KnowledgeBindingError && error.code === 'KB_NOT_FOUND',
  );
  await assert.rejects(
    () => setKnowledgeBaseAgents({ skybot, kbId: 'kb-1', agentUuids: ['agent-no-runner'] }),
    error => error instanceof KnowledgeBindingError && error.code === 'AGENT_RUNNER_MISSING',
  );
  assert.equal(skybot.putBodies.size, 0);
});
