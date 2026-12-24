// Creating a robot in the unified console creates one independent agent
// (SkyBot pipeline), seeded from the default shukeyun assistant config.
import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentCreateError, createAgent } from '../adapter/src/skybot/agents.mjs';
import { DEFAULT_AGENT_SYSTEM_PROMPT } from '../adapter/src/skybot/agent-prompts.mjs';

function fakeSkybot({ pipelines = [], details = {} } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, pathname, options = {}) {
      calls.push({ method, path: pathname, options });
      if (method === 'GET' && pathname === '/api/v1/pipelines') {
        return { ok: true, code: 0, data: { pipelines } };
      }
      const match = /^\/api\/v1\/pipelines\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && match) {
        return { ok: true, code: 0, data: { pipeline: details[decodeURIComponent(match[1])] } };
      }
      if (method === 'POST' && pathname === '/api/v1/pipelines') {
        return { ok: true, code: 0, data: { uuid: 'new-agent-uuid' } };
      }
      return { ok: false, code: 'UNEXPECTED', msg: `unexpected ${method} ${pathname}` };
    },
  };
}

test('createAgent clones the default pipeline config and applies the fixed default system prompt', async () => {
  const template = {
    uuid: 'template-uuid',
    name: 'shukeyun助手',
    is_default: true,
    config: {
      ai: {
        runner: { id: 'plugin:langbot-team/LocalAgent/default' },
        runner_config: {
          'plugin:langbot-team/LocalAgent/default': {
            model: { primary: 'model-1', fallbacks: [], reasoning: {} },
            prompt: [{ role: 'system', content: 'base prompt' }],
            'box-enabled': false,
          },
        },
      },
      speech: {},
      output: {},
    },
  };
  const skybot = fakeSkybot({
    pipelines: [{ uuid: 'template-uuid', name: 'shukeyun助手', is_default: true }],
    details: { 'template-uuid': template },
  });
  const result = await createAgent({ skybot, name: '客服机器人', description: '售后' });

  assert.equal(result.uuid, 'new-agent-uuid');
  assert.equal(result.template_uuid, 'template-uuid');
  assert.equal(result.copied_config, true);
  assert.equal(result.model_primary, 'model-1');
  const post = skybot.calls.find(
    (call) => call.method === 'POST' && call.path === '/api/v1/pipelines',
  );
  assert.ok(post, 'expected a POST /api/v1/pipelines call');
  const expectedConfig = structuredClone(template.config);
  expectedConfig.ai.runner_config['plugin:langbot-team/LocalAgent/default'].prompt = [
    { role: 'system', content: DEFAULT_AGENT_SYSTEM_PROMPT },
  ];
  assert.deepEqual(post.options.body, {
    name: '客服机器人',
    description: '售后',
    config: expectedConfig,
  });
  assert.notDeepEqual(
    post.options.body.config.ai.runner_config['plugin:langbot-team/LocalAgent/default'].prompt,
    template.config.ai.runner_config['plugin:langbot-team/LocalAgent/default'].prompt,
    '新机器人不得复制 shukeyun助手 的系统提示词',
  );
  assert.notEqual(
    post.options.body.config,
    template.config,
    'the template config must be cloned, not passed by reference',
  );
});

test('createAgent refuses to create when no default shukeyun template exists', async () => {
  const skybot = fakeSkybot({ pipelines: [] });
  await assert.rejects(
    () => createAgent({ skybot, name: '空白机器人' }),
    (error) => error instanceof AgentCreateError && error.code === 'AGENT_TEMPLATE_MISSING',
  );
  assert.equal(
    skybot.calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/pipelines').length,
    0,
  );
});

test('createAgent refuses to clone an unrelated non-default pipeline', async () => {
  const skybot = fakeSkybot({
    pipelines: [{ uuid: 'other-uuid', name: '别的机器人', is_default: false }],
    details: { 'other-uuid': { uuid: 'other-uuid', config: { ai: {} } } },
  });
  await assert.rejects(
    () => createAgent({ skybot, name: '新机器人' }),
    (error) => error instanceof AgentCreateError && error.code === 'AGENT_TEMPLATE_MISSING',
  );
  assert.equal(
    skybot.calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/pipelines').length,
    0,
  );
});

test('createAgent refuses to create when the default template config cannot be read', async () => {
  const skybot = fakeSkybot({
    pipelines: [{ uuid: 'template-uuid', name: 'shukeyun助手', is_default: true }],
    details: {},
  });
  await assert.rejects(
    () => createAgent({ skybot, name: '新机器人' }),
    (error) => error instanceof AgentCreateError && error.code === 'AGENT_TEMPLATE_UNAVAILABLE',
  );
  assert.equal(
    skybot.calls.filter((call) => call.method === 'POST' && call.path === '/api/v1/pipelines').length,
    0,
  );
});

test('createAgent rejects empty names', async () => {
  await assert.rejects(
    () => createAgent({ skybot: fakeSkybot(), name: '   ' }),
    (error) => error instanceof AgentCreateError
      && error.code === 'INVALID_NAME'
      && error.status === 400,
  );
});
