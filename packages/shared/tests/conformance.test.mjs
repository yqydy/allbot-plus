import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { assemble } from '../../cli/index.js';
import { checkChannels } from '../conformance.js';

const EXAMPLE_CONFIG_PATH = new URL('../../../allbot.config.example.json', import.meta.url);

function channels() {
  const config = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
  return assemble(config).hub.channels();
}

function baseChannel(id) {
  return channels().find((channel) => channel.id === id);
}

test('conformance：全量 21 渠道 0 问题', () => {
  const all = channels();

  assert.equal(all.length, 21);
  assert.deepEqual(checkChannels(all), []);
  assert.equal(all.filter((channel) => channel.status === 'implemented').length, 21);
  assert.equal(all.filter((channel) => channel.status === 'planned').length, 0);
  assert.equal(all.filter((channel) => channel.status === 'unavailable').length, 0);
});

test('conformance：缺 source 被捕获', () => {
  const problems = checkChannels([{ ...baseChannel('http'), source: '' }]);

  assert.ok(problems.some((problem) => problem.field === 'source'));
});

test('conformance：未实现渠道缺 note 被捕获', () => {
  // 登记表已清空，用一个合成的 planned 渠道验证同一条规则
  const problems = checkChannels([{
    ...baseChannel('http'),
    id: 'demo_planned',
    status: 'planned',
    note: '',
  }]);

  assert.ok(problems.some((problem) => problem.field === 'note'));
});

test('conformance：非法 way / risk / login / capabilities 被捕获', () => {
  const problems = checkChannels([{
    ...baseChannel('http'),
    way: 'carrier-pigeon',
    risk: 'unknown',
    login: { kind: 'magic' },
    capabilities: { chatTypes: [], media: { inbound: 'x', outbound: null } },
  }]);
  const fields = new Set(problems.map((problem) => problem.field));

  for (const field of ['way', 'risk', 'login', 'capabilities']) {
    assert.ok(fields.has(field), `缺少 ${field} 问题`);
  }
});

test('conformance：重复 id 被捕获', () => {
  const base = baseChannel('http');
  const problems = checkChannels([base, { ...base }]);

  assert.ok(problems.some((problem) => problem.message.includes('重复')));
});

test('conformance：id 含冒号会破坏三元组会话键，被捕获', () => {
  const problems = checkChannels([{ ...baseChannel('http'), id: 'bad:id' }]);

  assert.ok(problems.some((problem) => problem.field === 'id' && problem.message.includes('冒号')));
});
