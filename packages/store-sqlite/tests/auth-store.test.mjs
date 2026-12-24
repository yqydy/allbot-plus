// 认证相关存储：用户、会话、邮件 token、登录失败计数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../index.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function setup() {
  let nowMs = 1_000_000;
  const store = openStore({ now: () => nowMs });
  return {
    store,
    now: () => nowMs,
    advance(ms) { nowMs += ms; },
    cleanup() { store.close(); },
  };
}

function makeUser(store, overrides = {}) {
  const result = store.createUser({
    tenantId: 'acme',
    email: overrides.email ?? 'user@example.com',
    displayName: overrides.displayName ?? 'User',
    passwordHash: 'passwordHash' in overrides ? overrides.passwordHash : 'scrypt$1$2$3$salt$hash',
  });
  assert.equal(result.ok, true);
  return result.user;
}

test('auth store：创建用户会规范化邮箱并置为 pending', () => {
  const ctx = setup();
  try {
    const { user } = ctx.store.createUser({ tenantId: 'acme', email: '  User@Example.COM ', displayName: 'U' });
    assert.equal(user.email, 'user@example.com');
    assert.equal(user.status, 'pending');
    assert.equal(ctx.store.getUserByEmail({ tenantId: 'acme', email: 'USER@example.com' }).id, user.id);
  } finally {
    ctx.cleanup();
  }
});

test('auth store：同一租户重复邮箱返回 EMAIL_TAKEN', () => {
  const ctx = setup();
  try {
    makeUser(ctx.store);
    const result = ctx.store.createUser({ tenantId: 'acme', email: 'USER@example.com' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'EMAIL_TAKEN');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：不同租户可以使用相同邮箱', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.createUser({ tenantId: 'a', email: 'same@example.com' }).ok, true);
    assert.equal(ctx.store.createUser({ tenantId: 'b', email: 'same@example.com' }).ok, true);
    assert.equal(ctx.store.getUserByEmail({ tenantId: 'a', email: 'same@example.com' }).tenantId, 'a');
    assert.equal(ctx.store.getUserByEmail({ tenantId: 'b', email: 'same@example.com' }).tenantId, 'b');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：设置密码与标记邮箱已验证', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store, { passwordHash: null });
    assert.equal(user.passwordHash, null);
    assert.equal(ctx.store.setUserPassword({ tenantId: 'acme', userId: user.id, passwordHash: 'new-hash' }).ok, true);
    assert.equal(ctx.store.markEmailVerified({ tenantId: 'acme', userId: user.id }).ok, true);
    const updated = ctx.store.getUserById({ tenantId: 'acme', userId: user.id });
    assert.equal(updated.passwordHash, 'new-hash');
    assert.equal(updated.status, 'active');
    assert.equal(updated.emailVerifiedAt, ctx.now());
  } finally {
    ctx.cleanup();
  }
});

test('auth store：用户状态只接受合法值', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    assert.equal(ctx.store.setUserStatus({ tenantId: 'acme', userId: user.id, status: 'disabled' }).ok, true);
    assert.equal(ctx.store.getUserById({ tenantId: 'acme', userId: user.id }).status, 'disabled');
    assert.throws(() => ctx.store.setUserStatus({ tenantId: 'acme', userId: user.id, status: 'root' }), /未知用户状态/);
  } finally {
    ctx.cleanup();
  }
});

test('auth store：会话按 token 哈希查询并带上用户', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    const created = ctx.store.createSession({
      tenantId: 'acme',
      userId: user.id,
      tokenHash: 'hash-1',
      csrfHash: 'csrf-1',
      expiresAt: ctx.now() + 60_000,
      ip: '127.0.0.1',
      userAgent: 'test',
    });
    assert.equal(created.ok, true);
    assert.equal(created.session.csrfHash, 'csrf-1');

    const found = ctx.store.getSessionByTokenHash({ tenantId: 'acme', tokenHash: 'hash-1' });
    assert.equal(found.user.id, user.id);
    assert.equal(found.session.id, created.session.id);
    assert.equal(ctx.store.getSessionByTokenHash({ tenantId: 'other', tokenHash: 'hash-1' }), null);
  } finally {
    ctx.cleanup();
  }
});

test('auth store：会话列表排除撤销与过期', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    const base = { tenantId: 'acme', userId: user.id, csrfHash: 'c', expiresAt: ctx.now() + 10_000 };
    const alive = ctx.store.createSession({ ...base, tokenHash: 't-alive' }).session;
    const revoked = ctx.store.createSession({ ...base, tokenHash: 't-revoked' }).session;
    const expired = ctx.store.createSession({ ...base, tokenHash: 't-expired', expiresAt: ctx.now() + 1_000 }).session;

    ctx.store.revokeSession({ tenantId: 'acme', userId: user.id, sessionId: revoked.id });
    ctx.advance(2_000);

    const list = ctx.store.listSessions({ tenantId: 'acme', userId: user.id });
    assert.deepEqual(list.map((item) => item.id), [alive.id]);
    assert.ok(!('csrfHash' in list[0]));
    assert.ok(!list.some((item) => item.id === expired.id));
  } finally {
    ctx.cleanup();
  }
});

test('auth store：全部撤销会话可保留当前会话', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    const base = { tenantId: 'acme', userId: user.id, csrfHash: 'c', expiresAt: ctx.now() + 10_000 };
    const keep = ctx.store.createSession({ ...base, tokenHash: 't-keep' }).session;
    ctx.store.createSession({ ...base, tokenHash: 't-other-1' });
    ctx.store.createSession({ ...base, tokenHash: 't-other-2' });

    assert.equal(ctx.store.revokeAllSessions({ tenantId: 'acme', userId: user.id, exceptSessionId: keep.id }), 2);
    const list = ctx.store.listSessions({ tenantId: 'acme', userId: user.id });
    assert.deepEqual(list.map((item) => item.id), [keep.id]);
  } finally {
    ctx.cleanup();
  }
});

test('auth store：轮换会话 CSRF 哈希', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    const session = ctx.store.createSession({
      tenantId: 'acme',
      userId: user.id,
      tokenHash: 't-csrf',
      csrfHash: 'old',
      expiresAt: ctx.now() + 10_000,
    }).session;
    assert.equal(ctx.store.setSessionCsrf({ tenantId: 'acme', sessionId: session.id, csrfHash: 'new' }), true);
    assert.equal(ctx.store.getSessionByTokenHash({ tenantId: 'acme', tokenHash: 't-csrf' }).session.csrfHash, 'new');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：邮件 token 只能消费一次', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    ctx.store.createEmailToken({
      tenantId: 'acme',
      userId: user.id,
      purpose: 'verify_email',
      tokenHash: 'verify-1',
      expiresAt: ctx.now() + 60_000,
    });
    const first = ctx.store.consumeEmailToken({ tenantId: 'acme', purpose: 'verify_email', tokenHash: 'verify-1' });
    assert.equal(first.ok, true);
    assert.equal(first.userId, user.id);
    const second = ctx.store.consumeEmailToken({ tenantId: 'acme', purpose: 'verify_email', tokenHash: 'verify-1' });
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'INVALID_TOKEN');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：过期邮件 token 返回 EXPIRED_TOKEN', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    ctx.store.createEmailToken({
      tenantId: 'acme',
      userId: user.id,
      purpose: 'reset_password',
      tokenHash: 'reset-1',
      expiresAt: ctx.now() + 1_000,
    });
    ctx.advance(2_000);
    const result = ctx.store.consumeEmailToken({ tenantId: 'acme', purpose: 'reset_password', tokenHash: 'reset-1' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'EXPIRED_TOKEN');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：邮件 token 用途不匹配时无效', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    ctx.store.createEmailToken({
      tenantId: 'acme',
      userId: user.id,
      purpose: 'verify_email',
      tokenHash: 'mixed-1',
      expiresAt: ctx.now() + 60_000,
    });
    const result = ctx.store.consumeEmailToken({ tenantId: 'acme', purpose: 'reset_password', tokenHash: 'mixed-1' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'INVALID_TOKEN');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：新邮件 token 会作废旧 token', () => {
  const ctx = setup();
  try {
    const user = makeUser(ctx.store);
    ctx.store.createEmailToken({
      tenantId: 'acme',
      userId: user.id,
      purpose: 'verify_email',
      tokenHash: 'old-token',
      expiresAt: ctx.now() + 60_000,
    });
    ctx.advance(1_000);
    ctx.store.createEmailToken({
      tenantId: 'acme',
      userId: user.id,
      purpose: 'verify_email',
      tokenHash: 'new-token',
      expiresAt: ctx.now() + 60_000,
    });
    assert.equal(ctx.store.getLatestEmailToken({ tenantId: 'acme', userId: user.id, purpose: 'verify_email' }).createdAt, ctx.now());
    assert.equal(ctx.store.consumeEmailToken({ tenantId: 'acme', purpose: 'verify_email', tokenHash: 'old-token' }).ok, false);
    assert.equal(ctx.store.consumeEmailToken({ tenantId: 'acme', purpose: 'verify_email', tokenHash: 'new-token' }).ok, true);
  } finally {
    ctx.cleanup();
  }
});

test('auth store：countAuthUsers 只统计已设置密码的用户', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 0);
    ctx.store.claimDefaultUser({ tenantId: 'default', email: 'owner@example.com', passwordHash: 'h1' });
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 1);

    ctx.store.createUser({ tenantId: 'default', email: 'other@example.com', passwordHash: 'h2' });
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 2);

    ctx.store.createUser({ tenantId: 'default', email: 'nopass@example.com' });
    assert.equal(ctx.store.countAuthUsers({ tenantId: 'default' }), 2);
  } finally {
    ctx.cleanup();
  }
});

test('auth store：入站建连接不会重置已认领账号的邮箱与昵称', () => {
  const ctx = setup();
  try {
    ctx.store.claimDefaultUser({
      tenantId: 'default',
      email: 'owner@example.com',
      displayName: 'Owner',
      passwordHash: 'h1',
    });

    ctx.store.recordInbound({
      tenantId: 'default',
      userId: 'default',
      providerId: 'http',
      accountId: 'local',
      conversation: { kind: 'dm', nativeId: 'peer-1' },
      message: { nativeId: 'm1', text: '你好' },
    });

    const user = ctx.store.getUserById({ tenantId: 'default', userId: 'default' });
    assert.equal(user.email, 'owner@example.com');
    assert.equal(user.displayName, 'Owner');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：首个账号可接管 default 用户', () => {
  const ctx = setup();
  try {
    const result = ctx.store.claimDefaultUser({
      tenantId: 'default',
      email: 'Owner@Example.com',
      displayName: 'Owner',
      passwordHash: 'hash-1',
    });
    assert.equal(result.ok, true);
    assert.equal(result.user.id, 'default');
    assert.equal(result.user.email, 'owner@example.com');
    assert.equal(result.user.status, 'active');
    assert.equal(result.user.emailVerifiedAt, null);
    assert.equal(result.user.passwordHash, 'hash-1');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：default 已被接管后不能重复接管', () => {
  const ctx = setup();
  try {
    assert.equal(ctx.store.claimDefaultUser({ tenantId: 'default', email: 'a@example.com', passwordHash: 'h1' }).ok, true);
    const second = ctx.store.claimDefaultUser({ tenantId: 'default', email: 'b@example.com', passwordHash: 'h2' });
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'ALREADY_CLAIMED');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：接管使用的邮箱已被其他用户占用时返回 EMAIL_TAKEN', () => {
  const ctx = setup();
  try {
    ctx.store.createUser({ tenantId: 'default', email: 'taken@example.com', passwordHash: 'h' });
    const result = ctx.store.claimDefaultUser({
      tenantId: 'default',
      email: 'taken@example.com',
      passwordHash: 'h2',
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'EMAIL_TAKEN');
  } finally {
    ctx.cleanup();
  }
});

test('auth store：重启后接管信息不被种子覆盖', () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'claim-test-'));
  const path = join(dir, 'claim.db');
  try {
    const first = openStore({ path });
    first.claimDefaultUser({
      tenantId: 'default',
      email: 'owner@example.com',
      displayName: 'Owner',
      passwordHash: 'hash-1',
    });
    first.close();

    const second = openStore({ path });
    try {
      const user = second.getUserById({ tenantId: 'default', userId: 'default' });
      assert.equal(user.email, 'owner@example.com');
      assert.equal(user.displayName, 'Owner');
      assert.equal(user.passwordHash, 'hash-1');
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auth store：登录失败计数按窗口统计并可清零', () => {
  const ctx = setup();
  try {
    const start = ctx.now();
    ctx.store.recordLoginAttempt({ tenantId: 'acme', email: 'User@Example.com', ip: '1.1.1.1', success: false });
    ctx.advance(1_000);
    ctx.store.recordLoginAttempt({ tenantId: 'acme', email: 'user@example.com', ip: '1.1.1.1', success: false });
    ctx.advance(1_000);
    ctx.store.recordLoginAttempt({ tenantId: 'acme', email: 'user@example.com', ip: '2.2.2.2', success: true });

    let counts = ctx.store.countRecentFailures({ tenantId: 'acme', email: 'user@example.com', ip: '1.1.1.1', since: start });
    assert.equal(counts.byEmail.count, 2);
    assert.equal(counts.byIp.count, 2);
    assert.equal(counts.byEmail.oldestAt, start);

    ctx.advance(60_000);
    counts = ctx.store.countRecentFailures({ tenantId: 'acme', email: 'user@example.com', ip: '1.1.1.1', since: ctx.now() });
    assert.equal(counts.byEmail.count, 0);

    ctx.store.clearLoginFailures({ tenantId: 'acme', email: 'user@example.com' });
    counts = ctx.store.countRecentFailures({ tenantId: 'acme', email: 'user@example.com', ip: '1.1.1.1', since: start });
    assert.equal(counts.byEmail.count, 0);
  } finally {
    ctx.cleanup();
  }
});
