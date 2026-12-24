// Binding display helpers: one robot (pipeline) may be referenced by several
// channel rules, and one knowledge base may be referenced by several rules.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeBinding,
  knowledgeBaseBindingsFor,
  knowledgeBaseAgentBindingsFor,
  pipelineKnowledgeBaseIds,
  pipelineBindingsFor,
} from '../ui/app/javascript/dashboard/routes/console/components/binding-helpers.js';

const CHANNELS = [
  { id: 'wechat_ipad', label: '微信 iPad', accounts: [{ id: 'wx-account-1', label: '客服A' }] },
  { id: 'feishu', label: '飞书', accounts: [] },
];

const RULES = [
  {
    id: 'r1',
    channelId: 'wechat_ipad',
    accountId: null,
    mode: 'auto',
    pipelineId: 'shukeyun',
    kbIds: ['kb-1'],
  },
  {
    id: 'r2',
    channelId: 'wechat_ipad',
    accountId: 'wx-account-1',
    mode: 'suggest',
    pipelineId: 'shukeyun',
  },
  {
    id: 'r3',
    channelId: 'feishu',
    accountId: null,
    mode: 'off',
    pipelineId: 'shukeyun',
    kbIds: ['kb-1', 'kb-2'],
  },
  {
    id: 'r4',
    channelId: 'unknown-channel',
    accountId: 'missing-account',
    mode: 'auto',
    pipelineId: 'other',
    botId: 'old-bot',
    kbIds: ['kb-2'],
  },
];

test('pipelineBindingsFor lists every channel and account bound to one robot', () => {
  const rows = pipelineBindingsFor(RULES, 'shukeyun', CHANNELS);
  assert.deepEqual(
    rows.map((row) => row.text),
    ['微信 iPad · 全部账号', '微信 iPad · 客服A', '飞书 · 全部账号'],
  );
  assert.deepEqual(
    rows.map((row) => row.channelId),
    ['wechat_ipad', 'wechat_ipad', 'feishu'],
  );
  assert.equal(rows[1].accountLabel, '客服A');
  assert.equal(rows[2].mode, 'off');
  assert.equal(rows.length, 3, 'one robot can be bound to several channels');
});

test('knowledgeBaseBindingsFor lists every channel rule that references one KB', () => {
  const kb1 = knowledgeBaseBindingsFor(RULES, 'kb-1', CHANNELS);
  assert.deepEqual(
    kb1.map((row) => row.text),
    ['微信 iPad · 全部账号', '飞书 · 全部账号'],
  );
  const kb2 = knowledgeBaseBindingsFor(RULES, 'kb-2', CHANNELS);
  assert.deepEqual(
    kb2.map((row) => row.text),
    ['飞书 · 全部账号', 'unknown-channel · missing-account'],
  );
});

test('unknown channels/accounts fall back to their ids; empty inputs are safe', () => {
  assert.equal(describeBinding(RULES[3], new Map()).text, 'unknown-channel · missing-account');
  assert.deepEqual(pipelineBindingsFor(null, 'shukeyun', null), []);
  assert.deepEqual(knowledgeBaseBindingsFor([], 'kb-1', CHANNELS), []);
});

test('knowledgeBaseAgentBindingsFor lists every robot whose runner config owns the KB', () => {
  const runner = 'plugin:langbot-team/LocalAgent/default';
  const robot = (uuid, name, knowledgeBases) => ({
    uuid,
    name,
    config: {
      ai: {
        runner: { id: runner },
        runner_config: { [runner]: { 'knowledge-bases': knowledgeBases } },
      },
    },
  });
  const pipelines = [
    robot('agent-a', '机器人A', ['kb-1', 'kb-2']),
    robot('agent-b', '机器人B', ['kb-2']),
    robot('agent-c', '没有知识库', []),
  ];
  assert.deepEqual(pipelineKnowledgeBaseIds(pipelines[0]), ['kb-1', 'kb-2']);
  assert.deepEqual(pipelineKnowledgeBaseIds(pipelines[2]), []);
  assert.deepEqual(
    knowledgeBaseAgentBindingsFor(pipelines, 'kb-2').map(item => item.name),
    ['机器人A', '机器人B'],
  );
  assert.deepEqual(
    knowledgeBaseAgentBindingsFor(pipelines, 'kb-1').map(item => item.uuid),
    ['agent-a'],
  );
  assert.deepEqual(knowledgeBaseAgentBindingsFor(pipelines, 'missing'), []);
  assert.deepEqual(knowledgeBaseAgentBindingsFor(null, 'kb-1'), []);
});
