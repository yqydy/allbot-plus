// Console LLM bootstrap: newly-created chat models default to temperature 0.4.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { ensureLlmModel, wirePipelineModel } from '../adapter/src/skybot/models.mjs';
import { DEFAULT_AGENT_SYSTEM_PROMPT } from '../adapter/src/skybot/agent-prompts.mjs';

const roots = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function runtimeWithModelConfig() {
  const root = await mkdtemp(path.join(tmpdir(), 'unified-console-llm-'));
  roots.push(root);
  await writeFile(
    path.join(root, 'console.json'),
    JSON.stringify({
      ai: {
        model: {
          provider: 'openai',
          providerName: 'Test',
          requester: 'openai-chat-completions',
          baseUrl: 'http://127.0.0.1:9/v1',
          model: 'test-model',
          apiKey: 'test-key',
        },
      },
    }),
    'utf8',
  );
  return root;
}

test('ensureLlmModel creates a chat model with temperature 0.4 by default', async () => {
  const runtimeDir = await runtimeWithModelConfig();
  const calls = [];
  const skybot = {
    async call(method, apiPath, options = {}) {
      calls.push({ method, path: apiPath, body: options.body });
      if (method === 'GET' && apiPath === '/api/v1/provider/providers') {
        return { ok: true, data: { providers: [] } };
      }
      if (method === 'POST' && apiPath === '/api/v1/provider/providers') {
        return { ok: true, data: { uuid: 'provider-1' } };
      }
      if (method === 'GET' && apiPath === '/api/v1/provider/models/llm') {
        return { ok: true, data: { models: [] } };
      }
      if (method === 'POST' && apiPath === '/api/v1/provider/models/llm') {
        return { ok: true, data: { uuid: 'model-1' } };
      }
      return { ok: false, status: 404, code: 'NOT_FOUND', msg: 'unexpected' };
    },
  };

  const result = await ensureLlmModel({ skybot, config: { runtimeDir } });
  assert.equal(result.configured, true);
  assert.equal(result.model_uuid, 'model-1');
  const created = calls.find(
    (call) => call.method === 'POST' && call.path === '/api/v1/provider/models/llm',
  );
  assert.deepEqual(created.body.extra_args, { temperature: 0.4 });
});

const RUNNER_ID = 'plugin:langbot-team/LocalAgent/default';

function fakePipelineSkybot(prompt) {
  const calls = [];
  return {
    calls,
    async call(method, apiPath, options = {}) {
      calls.push({ method, path: apiPath, body: options.body });
      if (method === 'GET' && apiPath === '/api/v1/pipelines/p1') {
        return {
          ok: true,
          data: {
            pipeline: {
              uuid: 'p1',
              config: {
                ai: {
                  runner: { id: RUNNER_ID },
                  runner_config: {
                    [RUNNER_ID]: {
                      model: { primary: 'old-model', fallbacks: [] },
                      prompt,
                      'box-enabled': false,
                    },
                  },
                },
                output: {},
              },
            },
          },
        };
      }
      if (method === 'PUT' && apiPath === '/api/v1/pipelines/p1') {
        return { ok: true, data: {} };
      }
      return { ok: false, status: 404, code: 'NOT_FOUND', msg: 'unexpected' };
    },
  };
}

test('wirePipelineModel replaces the kit generic prompt with the console default', async () => {
  const skybot = fakePipelineSkybot([
    { role: 'system', content: 'You are a helpful assistant.' },
  ]);
  await wirePipelineModel({ skybot, pipelineUuid: 'p1', modelUuid: 'model-1' });
  const put = skybot.calls.find((call) => call.method === 'PUT');
  const runner = put.body.config.ai.runner_config[RUNNER_ID];
  assert.deepEqual(runner.prompt, [
    { role: 'system', content: DEFAULT_AGENT_SYSTEM_PROMPT },
  ]);
  assert.equal(runner.model.primary, 'model-1');
});

test('wirePipelineModel keeps a customized system prompt unchanged', async () => {
  const custom = [{ role: 'system', content: '自定义提示词' }];
  const skybot = fakePipelineSkybot(custom);
  await wirePipelineModel({ skybot, pipelineUuid: 'p1', modelUuid: 'model-1' });
  const put = skybot.calls.find((call) => call.method === 'PUT');
  assert.deepEqual(put.body.config.ai.runner_config[RUNNER_ID].prompt, custom);
});
