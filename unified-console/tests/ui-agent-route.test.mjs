// Static contracts for the "robot = independent agent" console UI.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = path.join(
  ROOT,
  'ui/app/javascript/dashboard/routes/console',
);
const AGENT_DRAWER = path.join(CONSOLE, 'components/skybot/AgentCreateDrawer.vue');
const AGENTS = readFileSync(path.join(CONSOLE, 'pages/AgentsPage.vue'), 'utf8');
const RULE = readFileSync(path.join(CONSOLE, 'components/ai/RuleDrawer.vue'), 'utf8');
const AI_PAGE = readFileSync(path.join(CONSOLE, 'pages/AiPage.vue'), 'utf8');
const KNOWLEDGE = readFileSync(path.join(CONSOLE, 'pages/KnowledgePage.vue'), 'utf8');
const BIND = readFileSync(path.join(CONSOLE, 'components/skybot/BindChannelDrawer.vue'), 'utf8');
const BIND_AGENTS = path.join(CONSOLE, 'components/skybot/BindAgentsDrawer.vue');

test('the new-robot drawer creates an independent agent without adapter/config fields', () => {
  assert.ok(existsSync(AGENT_DRAWER), 'AgentCreateDrawer.vue must exist');
  const src = readFileSync(AGENT_DRAWER, 'utf8');
  assert.match(src, /api\.skybot\(\s*'POST',\s*'\/agents'/);
  assert.match(src, /名称/);
  assert.match(src, /说明/);
  assert.doesNotMatch(src, /适配器|adapter_config|configText|模板填充/);
});

test('agents page exposes only independent agents (pipelines) and one new-robot drawer', () => {
  assert.match(AGENTS, /AgentCreateDrawer/);
  assert.doesNotMatch(AGENTS, /BotCreateDrawer|PipelineCreateDrawer/);
  assert.doesNotMatch(AGENTS, /机器人（Bots）|处理器（Pipelines）/);
  assert.doesNotMatch(AGENTS, /api\.skybot\('GET', '\/bots'\)/);
  assert.match(AGENTS, /新建机器人/);
  assert.match(AGENTS, /绑定到渠道/);
});

test('AI takeover rules fix provider to pipeline and require a selected robot', () => {
  assert.doesNotMatch(RULE, /PROVIDER_OPTIONS|ai-rule-provider/);
  assert.doesNotMatch(RULE, /value: 'openai'|value: 'mock'/);
  assert.match(RULE, /provider:\s*'pipeline'/);
  assert.match(RULE, /请选择机器人/);
});

test('AI 托管页只保留关键词自动回复规则与调用审计', () => {
  assert.doesNotMatch(AI_PAGE, /key:\s*'provider'/);
  assert.doesNotMatch(AI_PAGE, /Provider/);
  assert.doesNotMatch(AI_PAGE, /fetchSkybotList\('\/bots'\)/);
  assert.match(AI_PAGE, /AutoReplyDrawer/);
  assert.match(AI_PAGE, /自动回复规则/);
  assert.match(AI_PAGE, /调用审计/);
  assert.doesNotMatch(AI_PAGE, /智能体自动回复规则（原有）/);
  assert.doesNotMatch(AI_PAGE, /ConversationOverridePanel/);
  assert.doesNotMatch(AI_PAGE, /RuleDrawer/);
});

test('knowledge-base-only binding never forces an auto mode on a new rule', () => {
  assert.match(BIND, /if \(!isKb\.value\)\s*body\.mode = form\.mode/);
  assert.match(BIND, /<fieldset[^>]*v-if="!isKb"/);
  assert.match(BIND, /watch\(\s*existingRule/);
});

test('the agent list shows concrete channel/account bindings and knowledge bases', () => {
  assert.match(AGENTS, /pipelineBindingsFor|pipelineBindings\(/);
  assert.match(AGENTS, /pipelineBindings\(row\)/);
  assert.match(AGENTS, /binding\.text/);
  assert.match(AGENTS, /api\.get\('\/api\/console\/channels'\)/);
  assert.match(AGENTS, /cell-knowledge/);
  assert.match(AGENTS, /pipelineKnowledgeBaseIds|pipelineKbs\(/);
});

test('knowledge bases bind to one or more robots instead of channels', () => {
  assert.ok(existsSync(BIND_AGENTS), 'BindAgentsDrawer.vue must exist');
  const src = readFileSync(BIND_AGENTS, 'utf8');
  assert.match(src, /\/knowledge\/bases\/\$\{encodeURIComponent\([^)]+\)\}\/agents/);
  assert.match(src, /agent_uuids/);
  assert.match(src, /type="checkbox"/);
  assert.match(KNOWLEDGE, /BindAgentsDrawer/);
  assert.doesNotMatch(KNOWLEDGE, /BindChannelDrawer/);
  assert.match(KNOWLEDGE, /绑定到智能体/);
  assert.match(KNOWLEDGE, /knowledgeBaseAgentBindingsFor/);
  assert.match(KNOWLEDGE, /baseAgents\(row\)/);
  assert.doesNotMatch(KNOWLEDGE, /绑定到渠道/);
  assert.doesNotMatch(KNOWLEDGE, /api\.get\('\/api\/console\/channels'\)/);
});

test('AI takeover no longer offers channel-level knowledge base binding', () => {
  assert.doesNotMatch(RULE, /知识库（可多选）|kbIds\.includes|selectedKbChips/);
  assert.match(RULE, /kbIds: \[\]/);
  assert.doesNotMatch(AI_PAGE, /cell-kb|key:\s*'kb'/);
});
