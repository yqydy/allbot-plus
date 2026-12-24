// 迁移测试：验证版本阶梯、数据保留与幂等性。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openStore, SCHEMA_VERSION } from '../index.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// 只保留迁移需要触碰的表：users 加列，其余表用于验证数据保留。
const V1_FIXTURE = `
CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, email)
);
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  provider_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, provider_id, account_id)
);
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  connection_id TEXT NOT NULL REFERENCES connections(id),
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'group')),
  native_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, connection_id, kind, native_id, thread_id)
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  native_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT,
  text TEXT NOT NULL DEFAULT '',
  segments_json TEXT NOT NULL DEFAULT '[]',
  media_json TEXT NOT NULL DEFAULT '[]',
  occurred_at TEXT,
  received_at INTEGER NOT NULL,
  raw_ref TEXT,
  UNIQUE (tenant_id, conversation_id, native_id)
);
PRAGMA user_version = 1;
`;

function makeDir() {
  return mkdtempSync(join(ROOT, 'temp', 'migration-test-'));
}

function createV1Database(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(V1_FIXTURE);
  db.prepare('INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run('acme', 'Acme', 1000);
  db.prepare('INSERT INTO users (id, tenant_id, email, display_name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('u1', 'acme', 'old@example.com', 'Old User', 1001);
  db.prepare('INSERT INTO connections (id, tenant_id, user_id, provider_id, account_id, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('c1', 'acme', 'u1', 'http', 'acct-1', 'Acme HTTP', 1002);
  db.prepare('INSERT INTO conversations (id, tenant_id, connection_id, kind, native_id, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('conv1', 'acme', 'c1', 'dm', 'peer-1', '', 1003);
  db.prepare(`
    INSERT INTO messages (id, tenant_id, conversation_id, native_id, direction, sender_id, text, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('m1', 'acme', 'conv1', 'native-1', 'inbound', 'peer-1', 'hello', 1004);
  db.close();
}

test('迁移：v6 创建目录与事件保留索引', () => {
  const dir = makeDir();
  const path = join(dir, 'v6.db');
  try {
    const store = openStore({ path });
    store.close();
    const db = new DatabaseSync(path);
    try {
      const rows = db.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name IN ('idx_messages_sender_lookup', 'idx_event_log_retention')
        ORDER BY name
      `).all();
      assert.deepEqual(rows.map((row) => row.name), [
        'idx_event_log_retention',
        'idx_messages_sender_lookup',
      ]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：新库直接到 v6 并包含认证表', () => {
  const store = openStore();
  try {
    assert.equal(store.schemaVersion, SCHEMA_VERSION);
    assert.equal(SCHEMA_VERSION, 6);
    const stats = store.stats();
    assert.equal(stats.sessions, 0);
    assert.equal(stats.loginAttempts, 0);
    assert.ok(stats.users >= 1);
  } finally {
    store.close();
  }
});

test('迁移：v1 库升级到 v6 且保留原有数据', () => {
  const dir = makeDir();
  const path = join(dir, 'v1.db');
  try {
    createV1Database(path);
    const store = openStore({ path });
    try {
      assert.equal(store.schemaVersion, SCHEMA_VERSION);
      const user = store.getUserById({ tenantId: 'acme', userId: 'u1' });
      assert.equal(user.email, 'old@example.com');
      assert.equal(user.status, 'active');
      assert.equal(user.passwordHash, null);
      assert.equal(store.getConnection({ tenantId: 'acme', connectionId: 'c1' }).label, 'Acme HTTP');
      assert.equal(store.listMessages({ tenantId: 'acme', conversationId: 'conv1' }).length, 1);
      assert.equal(store.listSessions({ tenantId: 'acme', userId: 'u1' }).length, 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：重复打开最新版本库是幂等的', () => {
  const dir = makeDir();
  const path = join(dir, 'v2.db');
  try {
    const first = openStore({ path });
    const created = first.createUser({ tenantId: 'acme', email: 'a@example.com' });
    first.close();
    assert.equal(created.ok, true);

    const second = openStore({ path });
    try {
      assert.equal(second.schemaVersion, SCHEMA_VERSION);
      assert.equal(second.getUserByEmail({ tenantId: 'acme', email: 'a@example.com' }).id, created.user.id);
    } finally {
      second.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：版本高于程序支持时拒绝打开', () => {
  const dir = makeDir();
  const path = join(dir, 'future.db');
  try {
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    assert.throws(() => openStore({ path }), /高于程序支持/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：升级后仍保留默认租户与默认用户', () => {
  const dir = makeDir();
  const path = join(dir, 'seed.db');
  try {
    createV1Database(path);
    const store = openStore({ path });
    try {
      assert.ok(store.getTenant('default'));
      assert.equal(store.getUser('default').email, 'default@local');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：v2 的索引存在', () => {
  const dir = makeDir();
  const path = join(dir, 'index.db');
  try {
    const store = openStore({ path });
    store.close();
    const db = new DatabaseSync(path);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name);
    db.close();
    assert.ok(names.includes('idx_sessions_user'));
    assert.ok(names.includes('idx_email_tokens_user'));
    assert.ok(names.includes('idx_login_attempts_window'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：v4 的 messages.reply_to_json / extensions_json 存在', () => {
  const dir = makeDir();
  const path = join(dir, 'reply-ext.db');
  try {
    const store = openStore({ path });
    store.close();
    const db = new DatabaseSync(path);
    const columns = db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
    db.close();
    assert.ok(columns.includes('reply_to_json'));
    assert.ok(columns.includes('extensions_json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：v3 的 conversations.peer_name 存在', () => {
  const dir = makeDir();
  const path = join(dir, 'peer-name.db');
  try {
    const store = openStore({ path });
    store.close();
    const db = new DatabaseSync(path);
    const columns = db.prepare('PRAGMA table_info(conversations)').all().map((row) => row.name);
    db.close();
    assert.ok(columns.includes('peer_name'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('迁移：v4 出站占位、已确认回显和旧引用在 v5 保持可解析', () => {
  const dir = makeDir();
  const path = join(dir, 'v4-outbound.db');
  try {
    const owner = { tenantId: 'acme', userId: 'operator' };
    const store = openStore({ path });
    const connection = store.ensureConnection({ ...owner, providerId: 'onebot', accountId: 'primary' });
    const conversation = store.ensureConversation({
      tenantId: owner.tenantId, connectionId: connection.id, kind: 'dm', nativeId: 'peer-1',
    });
    const target = { connectionId: connection.id, conversationId: conversation.id };
    const enqueue = (idempotencyKey) => store.enqueueCommand({
      tenantId: owner.tenantId, botAppId: 'fixture', idempotencyKey, target,
      payload: { segments: [{ type: 'text', text: idempotencyKey }] },
      outboundMessage: { senderId: owner.userId, text: idempotencyKey },
    });
    const submitted = enqueue('submitted');
    const [attempt] = store.claimOutbox({ tenantId: owner.tenantId });
    store.completeAttempt({ commandId: submitted.commandId, attemptNo: attempt.attemptNo,
      ok: true, platformMessageId: 'platform-1' });
    const pending = enqueue('pending');
    store.close();

    // 恢复 v4 的表约束和命令占位值，并补入历史上单独持久化的回显。
    const db = new DatabaseSync(path);
    db.exec(`
      BEGIN;
      DROP TABLE message_aliases;
      CREATE TABLE messages_v4 (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id), native_id TEXT NOT NULL,
        direction TEXT NOT NULL, sender_id TEXT NOT NULL, sender_name TEXT, text TEXT NOT NULL DEFAULT '',
        segments_json TEXT NOT NULL DEFAULT '[]', media_json TEXT NOT NULL DEFAULT '[]',
        occurred_at TEXT, received_at INTEGER NOT NULL, raw_ref TEXT, reply_to_json TEXT,
        extensions_json TEXT NOT NULL DEFAULT '{}', UNIQUE (tenant_id, conversation_id, native_id)
      );
      INSERT INTO messages_v4 SELECT id, tenant_id, conversation_id, COALESCE(command_id, native_id),
        direction, sender_id, sender_name, text, segments_json, media_json, occurred_at, received_at,
        raw_ref, reply_to_json, extensions_json FROM messages;
      INSERT INTO messages_v4 (id, tenant_id, conversation_id, native_id, direction, sender_id, text, received_at)
      SELECT 'legacy-echo', tenant_id, conversation_id, 'platform-1', 'outbound', sender_id, text, received_at
      FROM messages_v4 WHERE text = 'submitted';
      DROP TABLE messages;
      ALTER TABLE messages_v4 RENAME TO messages;
      CREATE INDEX idx_messages_conversation ON messages (tenant_id, conversation_id, received_at);
      ALTER TABLE commands DROP COLUMN intent_hash;
      ALTER TABLE commands DROP COLUMN accepted_transformations_json;
      DELETE FROM event_log WHERE event_type = 'command.status';
      UPDATE event_log SET payload_json = json_remove(json_set(payload_json, '$.data.nativeId',
        json_extract(payload_json, '$.data.commandId')), '$.data.commandId', '$.data.delivery');
      PRAGMA user_version = 4;
      COMMIT;
    `);
    db.close();

    const upgraded = openStore({ path });
    try {
      const rows = upgraded.listMessages({ tenantId: owner.tenantId, conversationId: conversation.id });
      assert.equal(rows.length, 2);
      const byId = new Map(rows.map((row) => [row.id, row]));
      assert.equal(byId.get(submitted.messageId).nativeId, 'platform-1');
      assert.equal(byId.get(pending.messageId).nativeId, null);
      assert.equal(byId.get(pending.messageId).commandId, pending.commandId);
      assert.equal(upgraded.getMessageById({ tenantId: owner.tenantId, messageId: 'legacy-echo' }).id,
        submitted.messageId);
      const events = upgraded.listEvents({ tenantId: owner.tenantId });
      assert.equal(events[0].payload.data.nativeId, null);
      assert.equal(events[0].payload.data.commandId, submitted.commandId);
      assert.equal(events.at(-1).eventType, 'message.merged');
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
