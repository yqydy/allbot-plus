// Static contracts for the editable agent system prompt UI and the longer
// synchronous debug-run timeout (retrieval + rewrite + rerank can take >20s).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = path.join(ROOT, 'ui/app/javascript/dashboard/routes/console');
const AGENTS = readFileSync(path.join(CONSOLE, 'pages/AgentsPage.vue'), 'utf8');
const CREATE_DRAWER = readFileSync(
  path.join(CONSOLE, 'components/skybot/AgentCreateDrawer.vue'),
  'utf8',
);
const PROMPT_DRAWER = path.join(CONSOLE, 'components/skybot/agents/AgentPromptDrawer.vue');
const RUN_PANEL = readFileSync(path.join(CONSOLE, 'components/skybot/PipelineRunPanel.vue'), 'utf8');

test('agents page exposes a per-robot system prompt editor', () => {
  assert.ok(existsSync(PROMPT_DRAWER), 'AgentPromptDrawer.vue must exist');
  const src = readFileSync(PROMPT_DRAWER, 'utf8');
  assert.match(src, /系统提示词/);
  assert.match(src, /<textarea/);
  assert.match(src, /pipelines\/\$\{encodeURIComponent\([^)]*\)\}\/prompt/);
  assert.match(src, /api\.skybot\(\s*'PUT'/);
  assert.match(AGENTS, /AgentPromptDrawer/);
  assert.match(AGENTS, /openPrompt/);
  assert.match(AGENTS, />\s*提示词\s*</);
});

test('debug run waits longer than the default 20s request timeout', () => {
  assert.match(RUN_PANEL, /timeoutMs:\s*120000/);
});

test('new-agent copy says the default system prompt is not copied from shukeyun助手', () => {
  assert.doesNotMatch(AGENTS, /模型绑定与提示词配置/);
  assert.doesNotMatch(CREATE_DRAWER, /模型绑定与提示词配置/);
  assert.match(AGENTS, /默认系统提示词/);
  assert.match(CREATE_DRAWER, /默认系统提示词|默认提示词/);
});
