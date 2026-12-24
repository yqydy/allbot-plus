// Agent system prompt editing: the console edits the LocalAgent runner's
// system message while preserving the rest of the pipeline configuration.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentPromptError,
  getAgentPrompt,
  updateAgentPrompt,
} from '../adapter/src/skybot/agent-prompts.mjs';

const RUNNER_ID = 'plugin:langbot-team/LocalAgent/default';

function pipelineWithPrompt(prompt) {
  return {
    uuid: 'agent-1',
    name: 'shukeyun助手',
    config: {
      ai: {
        runner: { id: RUNNER_ID, 'group-context': 'member' },
        runner_config: {
          [RUNNER_ID]: {
            model: { primary: 'model-1', fallbacks: [], reasoning: {} },
            prompt,
            'knowledge-bases': ['kb-1'],
            'retrieval-top-k': 5,
          },
        },
      },
      output: { format: 'text' },
    },
  };
}

function fakeSkybot({ pipeline = null, failPut = null } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, apiPath, options = {}) {
      calls.push({ method, path: apiPath, options });
      if (method === 'GET' && apiPath === '/api/v1/pipelines/agent-1') {
        return pipeline
          ? { ok: true, code: 0, data: { pipeline } }
          : { ok: false, code: 'NOT_FOUND', msg: 'pipeline not found', status: 404 };
      }
      if (method === 'PUT' && apiPath === '/api/v1/pipelines/agent-1') {
        if (failPut) return failPut;
        return { ok: true, code: 0, data: {} };
      }
      return { ok: false, code: 'UNEXPECTED', msg: `unexpected ${method} ${apiPath}` };
    },
  };
}

test('getAgentPrompt reads the system message from the runner prompt array', async () => {
  const skybot = fakeSkybot({
    pipeline: pipelineWithPrompt([{ role: 'system', content: '你是客服助手' }]),
  });
  const result = await getAgentPrompt({ skybot, uuid: 'agent-1' });
  assert.equal(result.prompt, '你是客服助手');
  assert.equal(result.runner_id, RUNNER_ID);
});

test('getAgentPrompt accepts a single prompt object and has no prompt when missing', async () => {
  const single = fakeSkybot({
    pipeline: pipelineWithPrompt({ role: 'system', content: '单条系统提示词' }),
  });
  assert.equal((await getAgentPrompt({ skybot: single, uuid: 'agent-1' })).prompt, '单条系统提示词');

  const missing = fakeSkybot({ pipeline: pipelineWithPrompt(undefined) });
  assert.equal((await getAgentPrompt({ skybot: missing, uuid: 'agent-1' })).prompt, '');
});

test('updateAgentPrompt saves only the system prompt and preserves the rest of the config', async () => {
  const template = pipelineWithPrompt([
    { role: 'system', content: '旧提示词' },
    { role: 'user', content: '固定示例消息' },
  ]);
  const skybot = fakeSkybot({ pipeline: template });

  const result = await updateAgentPrompt({
    skybot,
    uuid: 'agent-1',
    prompt: '  你是面包店客服，只依据知识库回答。  ',
  });

  assert.equal(result.prompt, '你是面包店客服，只依据知识库回答。');
  const put = skybot.calls.find((c) => c.method === 'PUT');
  assert.ok(put, 'expected PUT /api/v1/pipelines/agent-1');
  const nextAi = put.options.body.config.ai;
  const nextRunner = nextAi.runner_config[RUNNER_ID];
  assert.deepEqual(nextRunner.prompt, [
    { role: 'system', content: '你是面包店客服，只依据知识库回答。' },
    { role: 'user', content: '固定示例消息' },
  ]);
  assert.deepEqual(nextRunner.model, template.config.ai.runner_config[RUNNER_ID].model);
  assert.deepEqual(nextRunner['knowledge-bases'], ['kb-1']);
  assert.equal(nextRunner['retrieval-top-k'], 5);
  assert.equal(put.options.body.config.output, undefined, 'only the ai section is sent');
  assert.deepEqual(nextAi.runner, template.config.ai.runner);
});

test('updateAgentPrompt prepends a system message when the runner had none', async () => {
  const skybot = fakeSkybot({ pipeline: pipelineWithPrompt([]) });
  await updateAgentPrompt({ skybot, uuid: 'agent-1', prompt: '新的系统提示词' });
  const put = skybot.calls.find((c) => c.method === 'PUT');
  assert.deepEqual(put.options.body.config.ai.runner_config[RUNNER_ID].prompt, [
    { role: 'system', content: '新的系统提示词' },
  ]);
});

test('updateAgentPrompt rejects empty or overlong prompts before touching the kit', async () => {
  const skybot = fakeSkybot({ pipeline: pipelineWithPrompt([]) });
  await assert.rejects(
    () => updateAgentPrompt({ skybot, uuid: 'agent-1', prompt: '   ' }),
    (error) => error instanceof AgentPromptError && error.code === 'INVALID_PROMPT',
  );
  await assert.rejects(
    () => updateAgentPrompt({ skybot, uuid: 'agent-1', prompt: 'x'.repeat(20001) }),
    (error) => error instanceof AgentPromptError && error.code === 'INVALID_PROMPT',
  );
  assert.equal(skybot.calls.length, 0);
});

test('updateAgentPrompt surfaces a kit rejection and a missing runner', async () => {
  const rejected = fakeSkybot({
    pipeline: pipelineWithPrompt([]),
    failPut: { ok: false, code: 'INVALID_CONFIG', msg: 'Invalid pipeline configuration', status: 200 },
  });
  await assert.rejects(
    () => updateAgentPrompt({ skybot: rejected, uuid: 'agent-1', prompt: '提示词' }),
    (error) => error instanceof AgentPromptError && error.code === 'AGENT_PROMPT_UPDATE_FAILED',
  );

  const noRunner = fakeSkybot({
    pipeline: { uuid: 'agent-1', config: { ai: { runner: {}, runner_config: {} } } },
  });
  await assert.rejects(
    () => updateAgentPrompt({ skybot: noRunner, uuid: 'agent-1', prompt: '提示词' }),
    (error) => error instanceof AgentPromptError && error.code === 'AGENT_RUNNER_MISSING',
  );
});
