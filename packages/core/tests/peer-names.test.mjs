import test from 'node:test';
import assert from 'node:assert/strict';

import { backfillConversationNames } from '../peer-names.js';

function fakeStore(rows) {
  const saved = [];
  return {
    saved,
    listConversationsMissingPeerName: () => rows,
    setConversationPeerName: ({ conversationId, peerName }) => saved.push({ conversationId, peerName }),
  };
}

test('补全会话名：解析成功写回，未实现的渠道跳过', async () => {
  const store = fakeStore([
    { id: 'c1', kind: 'dm', nativeId: 'peer-1', providerId: 'feishu', accountId: 'a1' },
    { id: 'c2', kind: 'dm', nativeId: 'peer-2', providerId: 'weibo', accountId: 'a2' },
  ]);
  const providers = new Map([
    ['feishu', { accounts: { resolvePeerName: async (accountId, peer) => `名字:${peer.nativeId}` } }],
    ['weibo', { accounts: {} }],
  ]);

  const result = await backfillConversationNames({ store, providers, tenantId: 'default' });

  assert.deepEqual(result, { total: 2, resolved: 1, unsupported: 1, failed: 0 });
  assert.deepEqual(store.saved, [{ conversationId: 'c1', peerName: '名字:peer-1' }]);
});

test('补全会话名：空结果与抛错都只计数，不阻断其他渠道', async () => {
  const store = fakeStore([
    { id: 'c1', kind: 'dm', nativeId: 'p1', providerId: 'a', accountId: 'x' },
    { id: 'c2', kind: 'dm', nativeId: 'p2', providerId: 'b', accountId: 'y' },
    { id: 'c3', kind: 'group', nativeId: 'g1', providerId: 'c', accountId: 'z' },
  ]);
  const providers = new Map([
    ['a', { accounts: { resolvePeerName: async () => null } }],
    ['b', { accounts: { resolvePeerName: async () => { throw new Error('boom'); } } }],
    ['c', { accounts: { resolvePeerName: async () => '群名' } }],
  ]);
  const errors = [];

  const result = await backfillConversationNames({
    store,
    providers,
    logger: { error: (...args) => errors.push(args) },
  });

  assert.deepEqual(result, { total: 3, resolved: 1, unsupported: 0, failed: 2 });
  assert.deepEqual(store.saved, [{ conversationId: 'c3', peerName: '群名' }]);
  assert.equal(errors.length, 1);
});
