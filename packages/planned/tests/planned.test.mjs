import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createPlannedProviders } from '../index.js';

const MATRIX_PATH = new URL('../../../docs/channel-matrix.md', import.meta.url);
const providers = createPlannedProviders();

test('planned：登记表当前为空', () => {
  // milky / wechat_auto / douyin_im 已按用户要求移除；将来新增条目时改这里的数量。
  assert.equal(providers.length, 0);
  assert.equal(new Set(providers.map((provider) => provider.id)).size, 0);
});

test('planned：每条未实现渠道都有 note / source / login / capabilities', () => {
  for (const provider of providers) {
    assert.equal(typeof provider.note, 'string', `${provider.id} 缺 note`);
    assert.ok(provider.note.trim(), `${provider.id} 的 note 为空`);
    assert.ok(provider.source.trim(), `${provider.id} 缺 source`);
    assert.ok(['qr', 'credentials', 'external'].includes(provider.login.kind), `${provider.id} login 非法`);
    assert.ok(provider.capabilities.chatTypes.length > 0, `${provider.id} 缺 chatTypes`);
    assert.equal(provider.inbound, undefined, `${provider.id} 不应有 inbound`);
    assert.equal(provider.outbound, undefined, `${provider.id} 不应有 outbound`);
  }
});

test('planned：所有 id 都出现在渠道矩阵文档里', () => {
  const matrix = readFileSync(MATRIX_PATH, 'utf8');

  for (const provider of providers) {
    assert.ok(matrix.includes(`\`${provider.id}\``), `${provider.id} 未出现在 docs/channel-matrix.md`);
  }
});

test('planned：way / risk 取值合法', () => {
  const ways = new Set(['official', 'protocol', 'cli', 'automation', 'webhook']);
  const risks = new Set(['none', 'low', 'medium', 'high']);

  for (const provider of providers) {
    assert.ok(ways.has(provider.way), `${provider.id} 的 way 非法：${provider.way}`);
    assert.ok(risks.has(provider.risk), `${provider.id} 的 risk 非法：${provider.risk}`);
  }
});
