// store 层租户隔离能力：单用户产品不启用多租户，但底层字段与查询仍保留隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../store-sqlite/index.js';

test('隔离：相同邮箱可在两个租户分别创建（store 能力）', () => {
  const store = openStore();
  try {
    const a = store.createUser({ tenantId: 'tenant-a', email: 'same@example.com', passwordHash: 'ha' });
    const b = store.createUser({ tenantId: 'tenant-b', email: 'same@example.com', passwordHash: 'hb' });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.notEqual(a.user.id, b.user.id);
    assert.equal(store.getUserByEmail({ tenantId: 'tenant-a', email: 'same@example.com' }).id, a.user.id);
    assert.equal(store.getUserByEmail({ tenantId: 'tenant-b', email: 'same@example.com' }).id, b.user.id);
  } finally {
    store.close();
  }
});

test('隔离：会话列表按租户过滤，跨租户撤销无效', () => {
  const store = openStore();
  try {
    const aUser = store.createUser({ tenantId: 'tenant-a', email: 'a@example.com', passwordHash: 'h' }).user;
    const bUser = store.createUser({ tenantId: 'tenant-b', email: 'b@example.com', passwordHash: 'h' }).user;
    const expiresAt = Date.now() + 60_000;
    const aSession = store.createSession({
      tenantId: 'tenant-a',
      userId: aUser.id,
      tokenHash: 'token-a',
      csrfHash: 'csrf-a',
      expiresAt,
    }).session;
    const bSession = store.createSession({
      tenantId: 'tenant-b',
      userId: bUser.id,
      tokenHash: 'token-b',
      csrfHash: 'csrf-b',
      expiresAt,
    }).session;

    assert.deepEqual(
      store.listSessions({ tenantId: 'tenant-a', userId: aUser.id }).map((item) => item.id),
      [aSession.id],
    );
    assert.equal(store.revokeSession({
      tenantId: 'tenant-a',
      userId: aUser.id,
      sessionId: bSession.id,
    }), false);
    assert.equal(store.listSessions({ tenantId: 'tenant-b', userId: bUser.id }).length, 1);
  } finally {
    store.close();
  }
});

test('隔离：相同原生会话与消息 ID 在不同租户各自入库', () => {
  const store = openStore();
  try {
    const aUser = store.createUser({ tenantId: 'tenant-a', email: 'a@example.com' }).user;
    const bUser = store.createUser({ tenantId: 'tenant-b', email: 'b@example.com' }).user;

    const record = (tenantId, userId) => store.recordInbound({
      tenantId,
      userId,
      providerId: 'http',
      accountId: 'acct-1',
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      message: { nativeId: 'native-1', text: 'hello' },
    });

    assert.equal(record('tenant-a', aUser.id).ok, true);
    assert.equal(record('tenant-b', bUser.id).ok, true);

    const aConversations = store.listConversations({ tenantId: 'tenant-a' });
    const bConversations = store.listConversations({ tenantId: 'tenant-b' });
    assert.equal(aConversations.length, 1);
    assert.equal(bConversations.length, 1);
    assert.notEqual(aConversations[0].id, bConversations[0].id);
    assert.equal(store.listMessages({ tenantId: 'tenant-a', conversationId: aConversations[0].id }).length, 1);
    assert.equal(store.listMessages({ tenantId: 'tenant-b', conversationId: bConversations[0].id }).length, 1);
  } finally {
    store.close();
  }
});
