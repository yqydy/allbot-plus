// SQLite 持久化核心：Inbox / Event Log / Message / Command / Outbox / Attempt / Cursor。
// 使用 Node 内置 node:sqlite，保持零运行时依赖；多租户作用域从第一版就进入表结构。
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_TENANT_ID = 'default';
export const DEFAULT_USER_ID = 'default';

const V1_DDL = `
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  email TEXT NOT NULL,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, email)
);

CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  provider_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  label TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, provider_id, account_id)
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  connection_id TEXT NOT NULL REFERENCES connections(id),
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'group')),
  native_id TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id, connection_id, kind, native_id, thread_id)
);

CREATE TABLE IF NOT EXISTS messages (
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

CREATE INDEX IF NOT EXISTS idx_messages_conversation
  ON messages (tenant_id, conversation_id, received_at);

CREATE TABLE IF NOT EXISTS inbox_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  connection_id TEXT NOT NULL REFERENCES connections(id),
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  processed_at INTEGER,
  raw_ref TEXT,
  UNIQUE (tenant_id, source, event_id)
);

CREATE TABLE IF NOT EXISTS event_log (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  conversation_id TEXT,
  message_id TEXT,
  payload_json TEXT NOT NULL,
  occurred_at TEXT,
  received_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_event_log_tenant_cursor
  ON event_log (tenant_id, cursor);

CREATE TABLE IF NOT EXISTS commands (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  bot_app_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  action TEXT NOT NULL,
  target_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'unknown',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  UNIQUE (tenant_id, bot_app_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_commands_tenant_status
  ON commands (tenant_id, status);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  command_id TEXT NOT NULL UNIQUE REFERENCES commands(id),
  connection_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_claim
  ON outbox (tenant_id, status, next_attempt_at);

CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  command_id TEXT NOT NULL REFERENCES commands(id),
  attempt_no INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  result_json TEXT,
  UNIQUE (command_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS sync_cursors (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  connection_id TEXT NOT NULL,
  cursor TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, connection_id)
);
`;

// v2：认证相关列与表。password_hash / email_verified_at 可空，
// 这样 seed 的 default@local 用户仍可存在但不能登录。
const V2_DDL = `
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN updated_at INTEGER;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  csrf_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  ip TEXT,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user
  ON sessions (tenant_id, user_id, expires_at);

CREATE TABLE IF NOT EXISTS email_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_email_tokens_user
  ON email_tokens (tenant_id, user_id, purpose);

CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  email TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  success INTEGER NOT NULL,
  attempted_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_window
  ON login_attempts (tenant_id, email, ip, attempted_at);
`;

// v3：会话显示名。历史消息里没有昵称时，可由 provider 的 resolvePeerName 补齐。
const V3_DDL = `
ALTER TABLE conversations ADD COLUMN peer_name TEXT;
`;

// v4：AMS §8/§9 要求 replyTo 与 extensions 原样保留到存储和页面；此前只在事件里透传一次就丢失。
const V4_DDL = `
ALTER TABLE messages ADD COLUMN reply_to_json TEXT;
ALTER TABLE messages ADD COLUMN extensions_json TEXT NOT NULL DEFAULT '{}';
`;

// 命令关联独立保存，平台未分配 ID 时允许出站消息的 native_id 为空。
const V5_DDL = `
CREATE TABLE messages_v5 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  native_id TEXT,
  direction TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT,
  text TEXT NOT NULL DEFAULT '',
  segments_json TEXT NOT NULL DEFAULT '[]',
  media_json TEXT NOT NULL DEFAULT '[]',
  occurred_at TEXT,
  received_at INTEGER NOT NULL,
  raw_ref TEXT,
  reply_to_json TEXT,
  extensions_json TEXT NOT NULL DEFAULT '{}',
  command_id TEXT UNIQUE REFERENCES commands(id),
  CHECK (native_id IS NOT NULL OR (direction = 'outbound' AND command_id IS NOT NULL)),
  UNIQUE (tenant_id, conversation_id, native_id)
);

INSERT INTO messages_v5
  (id, tenant_id, conversation_id, native_id, direction, sender_id, sender_name, text,
   segments_json, media_json, occurred_at, received_at, raw_ref, reply_to_json, extensions_json, command_id)
SELECT m.id, m.tenant_id, m.conversation_id,
  CASE WHEN o.command_id IS NULL THEN m.native_id ELSE NULL END,
  m.direction, m.sender_id, m.sender_name, m.text, m.segments_json, m.media_json,
  m.occurred_at, m.received_at, m.raw_ref, m.reply_to_json, m.extensions_json, o.command_id
FROM messages m
LEFT JOIN outbox o ON o.command_id = m.native_id AND o.tenant_id = m.tenant_id
  AND o.conversation_id = m.conversation_id AND m.direction = 'outbound';

DROP TABLE messages;
ALTER TABLE messages_v5 RENAME TO messages;
CREATE INDEX idx_messages_conversation ON messages (tenant_id, conversation_id, received_at);

CREATE TABLE message_aliases (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE
);

ALTER TABLE commands ADD COLUMN intent_hash TEXT;
ALTER TABLE commands ADD COLUMN accepted_transformations_json TEXT NOT NULL DEFAULT '[]';

UPDATE event_log AS e
SET payload_json = json_set(e.payload_json, '$.data.nativeId', NULL, '$.data.commandId',
  (SELECT m.command_id FROM messages m WHERE m.id = e.message_id),
  '$.data.delivery', json_object('status', 'queued', 'error', NULL))
WHERE e.event_type = 'message.created' AND json_valid(e.payload_json) AND EXISTS (
  SELECT 1 FROM messages m WHERE m.id = e.message_id AND m.command_id IS NOT NULL
);
`;

const V6_DDL = `
CREATE INDEX IF NOT EXISTS idx_messages_sender_lookup
  ON messages (tenant_id, conversation_id, direction, sender_id, received_at);
CREATE INDEX IF NOT EXISTS idx_event_log_retention
  ON event_log (tenant_id, received_at, event_type);
`;

export const SCHEMA_VERSION = 6;

const MIGRATIONS = [
  { version: 2, sql: V2_DDL },
  { version: 3, sql: V3_DDL },
  { version: 4, sql: V4_DDL },
  { version: 5, sql: V5_DDL, after: backfillPlatformMessageIds },
  { version: 6, sql: V6_DDL },
];

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function hashPayload(payload) {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${name} 必填`);
  return value;
}

function normalizeEmail(value) {
  return requireString(value, 'email').trim().toLowerCase();
}

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    displayName: row.display_name,
    passwordHash: row.password_hash ?? null,
    emailVerifiedAt: row.email_verified_at ?? null,
    status: row.status ?? 'active',
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? null,
  };
}

function mapSession(row, { includeSecret = false } = {}) {
  if (!row) return null;
  const session = {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at ?? null,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? null,
    ip: row.ip ?? null,
    userAgent: row.user_agent ?? null,
  };
  if (includeSecret) session.csrfHash = row.csrf_hash;
  return session;
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 事务可能已经结束
    }
    throw error;
  }
}

// 首批开启归并的渠道只发一个平台请求，返回值可唯一标识这条消息。
function hasSinglePlatformMessage(providerId) {
  return providerId === 'onebot' || providerId === 'kook' || providerId === 'http'
    || providerId?.startsWith('x-');
}

function appendCommandEvent(db, row, eventType, data, at) {
  const connection = db.prepare('SELECT provider_id FROM connections WHERE id = ? AND tenant_id = ?')
    .get(row.connection_id, row.tenant_id);
  if (!connection) return;
  const eventId = randomUUID();
  const payload = {
    protocolVersion: '1.0',
    eventId,
    eventType,
    source: { channelId: connection.provider_id, connectionId: row.connection_id },
    receivedAt: new Date(at).toISOString(),
    data,
  };
  db.prepare(`
    INSERT INTO event_log
      (tenant_id, event_id, event_type, connection_id, conversation_id, message_id, payload_json, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.tenant_id, eventId, eventType, row.connection_id, row.conversation_id,
    data.messageId ?? null, JSON.stringify(payload), at);
}

function bindPlatformMessageId(db, outbox, message, platformMessageId, at) {
  const existing = db.prepare(`
    SELECT id, direction, command_id FROM messages
    WHERE tenant_id = ? AND conversation_id = ? AND native_id = ?
  `).get(outbox.tenant_id, outbox.conversation_id, platformMessageId);
  if (existing?.id === message.id) return platformMessageId;
  if (existing) {
    // 只归并同会话、没有其他命令关联的自身回显。
    if (existing.direction !== 'outbound' || existing.command_id !== null) return null;
    db.prepare('UPDATE message_aliases SET message_id = ? WHERE message_id = ?').run(message.id, existing.id);
    db.prepare('INSERT INTO message_aliases (id, message_id) VALUES (?, ?)').run(existing.id, message.id);
    db.prepare('DELETE FROM messages WHERE id = ?').run(existing.id);
    appendCommandEvent(db, outbox, 'message.merged', { messageId: message.id, mergedMessageId: existing.id }, at);
  }
  db.prepare('UPDATE messages SET native_id = ? WHERE id = ?').run(platformMessageId, message.id);
  return platformMessageId;
}

function backfillPlatformMessageIds(db) {
  const rows = db.prepare(`
    SELECT o.*, m.id AS message_id, c.provider_id, a.result_json, a.finished_at
    FROM messages m
    JOIN outbox o ON o.command_id = m.command_id
    JOIN connections c ON c.id = o.connection_id AND c.tenant_id = o.tenant_id
    JOIN attempts a ON a.command_id = o.command_id AND a.attempt_no = o.attempts
    WHERE o.status = 'submitted'
    ORDER BY m.received_at, m.id
  `).all();
  for (const row of rows) {
    const result = parseJson(row.result_json, null);
    const id = result?.platformMessageId;
    if (hasSinglePlatformMessage(row.provider_id) && result?.ok && typeof id === 'string' && id) {
      bindPlatformMessageId(db, row, { id: row.message_id }, id, row.finished_at ?? row.updated_at);
    }
  }
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('消息身份迁移的外键检查失败');
}

function readSchemaVersion(db) {
  return Number(db.prepare('PRAGMA user_version').get().user_version);
}

function migrate(db) {
  let version = readSchemaVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new Error(`数据库版本 ${version} 高于程序支持的 ${SCHEMA_VERSION}`);
  }
  if (version === 0) {
    db.exec(V1_DDL);
    version = 1;
  }
  for (const step of MIGRATIONS) {
    if (version >= step.version) continue;
    transaction(db, () => {
      // 早期最小数据库可能只建了身份与消息表，补齐基线后再建立命令关联。
      if (step.version === 5) db.exec(V1_DDL);
      db.exec(step.sql);
      step.after?.(db);
      db.exec(`PRAGMA user_version = ${step.version}`);
    });
    version = step.version;
  }
  return version;
}

export function openStore({ path = ':memory:', now = Date.now } = {}) {
  const db = new DatabaseSync(path);
  const currentTime = () => Number(now());

  db.exec('PRAGMA foreign_keys = ON');
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } catch {
    // :memory: 或受限文件系统不支持 WAL
  }
  db.exec('PRAGMA synchronous = FULL');
  // CLI send 与常驻 listen/serve 会同时打开同一个库；等待写锁而不是立刻报 database is locked。
  db.exec('PRAGMA busy_timeout = 5000');
  let schemaVersion;
  try {
    schemaVersion = migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }

  function upsertTenant({ id = DEFAULT_TENANT_ID, name = id } = {}) {
    const ts = currentTime();
    db.prepare(`
      INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name
    `).run(id, name, ts);
    return getTenant(id);
  }

  function getTenant(id = DEFAULT_TENANT_ID) {
    return db.prepare('SELECT * FROM tenants WHERE id = ?').get(id) ?? null;
  }

  function upsertUser({
    id = DEFAULT_USER_ID,
    tenantId = DEFAULT_TENANT_ID,
    email = `${id}@local`,
    displayName = id,
  } = {}) {
    const ts = currentTime();
    upsertTenant({ id: tenantId });
    db.prepare(`
      INSERT INTO users (id, tenant_id, email, display_name, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(id, tenantId, email, displayName, ts);
    return getUser(id);
  }

  function getUser(id = DEFAULT_USER_ID) {
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function ensureConnection({ tenantId, userId, providerId, accountId, connectionId, label }) {
    const id = connectionId ?? `${tenantId}:${userId}:${providerId}:${accountId}`;
    const ts = currentTime();
    upsertTenant({ id: tenantId });
    upsertUser({ id: userId, tenantId });
    db.prepare(`
      INSERT INTO connections (id, tenant_id, user_id, provider_id, account_id, label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET label = excluded.label
    `).run(id, tenantId, userId, providerId, accountId, label ?? null, ts);

    const row = db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
    if (row.tenant_id !== tenantId) throw new Error(`connection 跨租户冲突：${id}`);
    return row;
  }

  function recordInbound(input) {
    const tenantId = requireString(input?.tenantId ?? DEFAULT_TENANT_ID, 'tenantId');
    const userId = requireString(input?.userId ?? DEFAULT_USER_ID, 'userId');
    const providerId = requireString(input?.providerId, 'providerId');
    const accountId = requireString(input?.accountId, 'accountId');
    const conversation = input?.conversation ?? {};
    const message = input?.message ?? {};
    const kind = conversation.kind === 'group' ? 'group' : 'dm';
    const conversationNativeId = requireString(conversation.nativeId, 'conversation.nativeId');
    const messageNativeId = requireString(message.nativeId, 'message.nativeId');
    const threadId = conversation.threadId ?? '';
    const receivedAt = Number(message.receivedAt ?? currentTime());
    const eventType = input?.eventType ?? 'message.created';
    const rawRef = input?.rawRef ?? message.rawRef ?? null;
    const connection = ensureConnection({
      tenantId,
      userId,
      providerId,
      accountId,
      connectionId: input?.connectionId,
      label: input?.connectionLabel,
    });
    const source = input?.source ?? `${providerId}:${accountId}`;
    const eventId = input?.eventId
      ?? `${connection.id}:${kind}:${conversationNativeId}:${threadId || ''}:${eventType}:${messageNativeId}`;

    const markPlatformEvent = () => db.prepare(`
      INSERT INTO inbox_events
        (id, tenant_id, connection_id, source, event_id, event_type, status, received_at, processed_at, raw_ref)
      VALUES (?, ?, ?, ?, ?, ?, 'processed', ?, ?, ?)
    `).run(randomUUID(), tenantId, connection.id, source, eventId, eventType, receivedAt, receivedAt, rawRef);

    return transaction(db, () => {
      const duplicateEvent = db.prepare(`
        SELECT id FROM inbox_events WHERE tenant_id = ? AND source = ? AND event_id = ?
      `).get(tenantId, source, eventId);
      if (duplicateEvent) {
        return { ok: false, duplicate: true, reason: 'duplicate_event' };
      }

      let conversationRow = db.prepare(`
        SELECT * FROM conversations
        WHERE tenant_id = ? AND connection_id = ? AND kind = ? AND native_id = ? AND thread_id = ?
      `).get(tenantId, connection.id, kind, conversationNativeId, threadId);

      if (!conversationRow) {
        const conversationId = randomUUID();
        db.prepare(`
          INSERT INTO conversations (id, tenant_id, connection_id, kind, native_id, thread_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(conversationId, tenantId, connection.id, kind, conversationNativeId, threadId, currentTime());
        conversationRow = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
      }

      if (providerId.startsWith('x-') && message.direction === 'outbound' && typeof input.commandId === 'string') {
        const reconciled = reconcileCommandEcho({
          tenantId, connectionId: connection.id, conversationId: conversationRow.id,
          commandId: input.commandId, nativeId: messageNativeId, at: receivedAt,
        });
        if (reconciled) {
          markPlatformEvent();
          return { ok: true, reconciled: true, tenantId, messageId: reconciled, conversationId: conversationRow.id, eventId };
        }
      }

      const duplicateMessage = db.prepare(`
        SELECT id FROM messages WHERE tenant_id = ? AND conversation_id = ? AND native_id = ?
      `).get(tenantId, conversationRow.id, messageNativeId);
      if (duplicateMessage) {
        return { ok: false, duplicate: true, reason: 'duplicate_message' };
      }

      const messageId = randomUUID();
      // AMS 要求 native MediaRef 的 connectionId 是本连接的 id，而不是 provider 拼的平台键。
      const normalizeNative = (value) => {
        if (!value?.native || typeof value.native !== 'object') return value;
        if (value.native.connectionId === connection.id) return value;
        return {
          ...value,
          native: { ...value.native, connectionId: connection.id },
        };
      };
      const normalizeSegment = (segment) => (
        segment?.media?.native ? { ...segment, media: normalizeNative(segment.media) } : segment
      );
      const segments = Array.isArray(message.segments) ? message.segments.map(normalizeSegment) : [];
      const media = Array.isArray(message.media) ? message.media.map(normalizeNative) : [];
      const senderId = String(message.senderId ?? message.sender?.id ?? '');
      const senderName = message.senderName ?? message.sender?.name ?? null;
      const text = String(message.text ?? '');
      const direction = message.direction ?? 'inbound';
      const occurredAt = message.occurredAt ?? null;
      const replyTo = message.replyTo ?? null;
      const extensions = message.extensions && typeof message.extensions === 'object'
        ? message.extensions
        : {};

      markPlatformEvent();

      db.prepare(`
        INSERT INTO messages
          (id, tenant_id, conversation_id, native_id, direction, sender_id, sender_name, text,
           segments_json, media_json, occurred_at, received_at, raw_ref, reply_to_json, extensions_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        messageId, tenantId, conversationRow.id, messageNativeId, direction,
        senderId, senderName, text, JSON.stringify(segments), JSON.stringify(media),
        occurredAt, receivedAt, rawRef,
        replyTo === null ? null : JSON.stringify(replyTo), JSON.stringify(extensions),
      );

      // 私聊的会话名跟随最近一条带昵称的入站消息；群聊的 peer_name 留给 provider 解析群名。
      // 昵称与 ID 相同说明 provider 只是回退，不写入，避免覆盖之后补全的真实名字。
      if (kind === 'dm' && direction === 'inbound'
        && typeof senderName === 'string' && senderName.trim() !== '' && senderName.trim() !== senderId) {
        db.prepare('UPDATE conversations SET peer_name = ? WHERE id = ?')
          .run(senderName.trim(), conversationRow.id);
      }

      const payload = {
        protocolVersion: '1.0',
        eventId,
        eventType,
        source: { channelId: providerId, connectionId: connection.id },
        occurredAt,
        receivedAt: new Date(receivedAt).toISOString(),
        // AMS §14.2：message.created 的 data 是完整 AMS Message，而不是自定义薄对象。
        data: {
          protocolVersion: '1.0',
          messageId,
          nativeId: messageNativeId,
          direction,
          connectionId: connection.id,
          conversation: {
            conversationId: conversationRow.id,
            kind,
            nativeId: conversationNativeId,
            threadId: threadId || null,
          },
          sender: {
            senderId,
            ...(senderId ? { nativeId: senderId } : {}),
            ...(senderName ? { name: senderName } : {}),
            isSelf: direction === 'outbound',
            type: direction === 'system' ? 'system' : 'user',
          },
          segments,
          text,
          replyTo,
          ...(occurredAt ? { occurredAt } : {}),
          receivedAt: new Date(receivedAt).toISOString(),
          extensions,
          rawRef: null,
        },
      };

      const inserted = db.prepare(`
        INSERT INTO event_log
          (tenant_id, event_id, event_type, connection_id, conversation_id, message_id, payload_json, occurred_at, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tenantId, eventId, eventType, connection.id, conversationRow.id, messageId,
        JSON.stringify(payload), occurredAt, receivedAt,
      );

      return {
        ok: true,
        duplicate: false,
        tenantId,
        messageId,
        conversationId: conversationRow.id,
        eventId,
        eventCursor: Number(inserted.lastInsertRowid),
      };
    });
  }

  // 出站消息也写入 messages/event_log，收件箱时间线才能看到自己发出的内容。
  function recordOutbound(input) {
    return transaction(db, () => writeOutbound(input));
  }

  function writeOutbound({
    tenantId = DEFAULT_TENANT_ID,
    conversationId,
    nativeId = null,
    commandId = null,
    text = '',
    senderId = DEFAULT_USER_ID,
    senderName = null,
    segments = null,
    replyTo = null,
    extensions = null,
    eventType = 'message.created',
    now: recordNow = currentTime(),
  } = {}) {
    requireString(conversationId, 'conversationId');
    if (!commandId) requireString(nativeId, 'nativeId');
    const at = Number(recordNow);

    const conversation = db.prepare(`
      SELECT * FROM conversations WHERE tenant_id = ? AND id = ?
    `).get(tenantId, conversationId);
    if (!conversation) return { ok: false, reason: 'CONVERSATION_NOT_FOUND' };
    const linked = db.prepare(`
      SELECT * FROM outbox WHERE tenant_id = ? AND conversation_id = ? AND command_id = ?
    `).get(tenantId, conversationId, commandId ?? nativeId);
    if (linked) {
      commandId = linked.command_id;
      nativeId = null;
    } else if (commandId) {
      return { ok: false, reason: 'COMMAND_NOT_FOUND' };
    }

    const duplicate = db.prepare(`
      SELECT id FROM messages WHERE tenant_id = ? AND conversation_id = ?
        AND (native_id = ? OR command_id = ?)
    `).get(tenantId, conversationId, nativeId, commandId);
    if (duplicate) return { ok: false, duplicate: true, reason: 'duplicate_message' };

    const content = String(text);
    const contentSegments = Array.isArray(segments) ? segments : [{ type: 'text', text: content }];
    const contentExtensions = extensions && typeof extensions === 'object' ? extensions : {};
    const connection = db.prepare(
      'SELECT provider_id FROM connections WHERE tenant_id = ? AND id = ?',
    ).get(tenantId, conversation.connection_id);
    const messageId = randomUUID();
    db.prepare(`
      INSERT INTO messages
        (id, tenant_id, conversation_id, native_id, direction, sender_id, sender_name, text,
         segments_json, media_json, occurred_at, received_at, raw_ref, reply_to_json, extensions_json, command_id)
      VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, '[]', ?, ?, NULL, ?, ?, ?)
    `).run(
      messageId, tenantId, conversationId, nativeId, String(senderId), senderName, content,
      JSON.stringify(contentSegments), new Date(at).toISOString(), at,
      replyTo === null ? null : JSON.stringify(replyTo), JSON.stringify(contentExtensions), commandId,
    );

    const payload = {
      protocolVersion: '1.0',
      eventId: `outbound:${messageId}`,
      eventType,
      source: { channelId: connection?.provider_id ?? null, connectionId: conversation.connection_id },
      occurredAt: new Date(at).toISOString(),
      receivedAt: new Date(at).toISOString(),
      // AMS §14.2：出站消息同样发 message.created，data 为完整 AMS Message。
      data: {
        protocolVersion: '1.0',
        messageId,
        nativeId,
        ...(commandId ? { commandId, delivery: { status: linked.status, error: null } } : {}),
        direction: 'outbound',
        connectionId: conversation.connection_id,
        conversation: {
          conversationId,
          kind: conversation.kind,
          nativeId: conversation.native_id,
          threadId: conversation.thread_id || null,
        },
        sender: {
          senderId: String(senderId),
          ...(senderName ? { name: senderName } : {}),
          isSelf: true,
          type: 'user',
        },
        segments: contentSegments,
        text: content,
        replyTo,
        occurredAt: new Date(at).toISOString(),
        receivedAt: new Date(at).toISOString(),
        extensions: contentExtensions,
        rawRef: null,
      },
    };

    const inserted = db.prepare(`
      INSERT INTO event_log
        (tenant_id, event_id, event_type, connection_id, conversation_id, message_id, payload_json, occurred_at, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      tenantId, payload.eventId, eventType, conversation.connection_id, conversationId,
      messageId, JSON.stringify(payload), payload.occurredAt, at,
    );

    return { ok: true, messageId, eventCursor: Number(inserted.lastInsertRowid) };
  }

  // AMS §14：非消息事件只写 event_log，不建会话/消息；去重复用 inbox_events。
  // 新代码不依赖哨兵身份：tenantId/userId 必须由调用方显式给出。
  function recordEvent(input) {
    const tenantId = requireString(input?.tenantId, 'tenantId');
    const userId = requireString(input?.userId, 'userId');
    const providerId = requireString(input?.providerId, 'providerId');
    const accountId = requireString(input?.accountId, 'accountId');
    const eventId = requireString(input?.eventId, 'eventId');
    const eventType = requireString(input?.eventType, 'eventType');
    const data = input?.data && typeof input.data === 'object' && !Array.isArray(input.data)
      ? input.data
      : {};
    const occurredAt = input?.occurredAt ?? null;
    const rawReceivedAt = input?.receivedAt;
    const receivedAt = typeof rawReceivedAt === 'number'
      ? rawReceivedAt
      : (rawReceivedAt ? Date.parse(rawReceivedAt) : currentTime());
    if (!Number.isFinite(receivedAt)) throw new Error('receivedAt 非法');

    const connection = ensureConnection({
      tenantId,
      userId,
      providerId,
      accountId,
      connectionId: input?.connectionId,
      label: input?.connectionLabel,
    });
    // 用 connection.id 作为事件去重命名空间，与 design §3.6 的 connectionId 对齐，
    // 同时避免与 recordInbound 的 `${providerId}:${accountId}` source 混淆。
    const source = `event|${connection.id}`;

    let conversationRow = null;
    if (input?.conversation) {
      const conv = input.conversation;
      const kind = conv.kind === 'group' ? 'group' : 'dm';
      const nativeId = requireString(conv.nativeId, 'conversation.nativeId');
      const threadId = conv.threadId ?? '';
      conversationRow = db.prepare(`
        SELECT * FROM conversations
        WHERE tenant_id = ? AND connection_id = ? AND kind = ? AND native_id = ? AND thread_id = ?
      `).get(tenantId, connection.id, kind, nativeId, threadId) ?? null;
    }

    let messageId = null;
    if (input?.messageRef?.nativeId) {
      const nativeId = String(input.messageRef.nativeId);
      if (conversationRow) {
        const row = db.prepare(`
          SELECT id FROM messages
          WHERE tenant_id = ? AND conversation_id = ? AND native_id = ?
        `).get(tenantId, conversationRow.id, nativeId);
        messageId = row?.id ?? null;
      } else {
        // 平台事件只给原始消息 ID 时（如飞书撤回），按当前连接反查消息与会话。
        const row = db.prepare(`
          SELECT m.id AS message_id, m.conversation_id
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id AND c.tenant_id = m.tenant_id
          WHERE m.tenant_id = ? AND c.connection_id = ? AND m.native_id = ?
          ORDER BY m.received_at DESC, m.id DESC
          LIMIT 1
        `).get(tenantId, connection.id, nativeId);
        if (row) {
          messageId = row.message_id;
          conversationRow = { id: row.conversation_id };
        }
      }
    }

    return transaction(db, () => {
      const duplicateEvent = db.prepare(`
        SELECT id FROM inbox_events WHERE tenant_id = ? AND source = ? AND event_id = ?
      `).get(tenantId, source, eventId);
      if (duplicateEvent) {
        return { ok: false, duplicate: true, reason: 'duplicate_event' };
      }

      db.prepare(`
        INSERT INTO inbox_events
          (id, tenant_id, connection_id, source, event_id, event_type, status, received_at, processed_at, raw_ref)
        VALUES (?, ?, ?, ?, ?, ?, 'processed', ?, ?, NULL)
      `).run(randomUUID(), tenantId, connection.id, source, eventId, eventType, receivedAt, receivedAt);

      // §14.2 要求 message.updated/deleted/read 的 data 带 messageId 与 occurredAt；
      // 统一在落库时补齐，provider 只给平台侧能拿到的字段。
      const eventData = {
        ...data,
        ...(messageId ? { messageId } : {}),
        ...(occurredAt ? { occurredAt } : {}),
      };

      const payload = {
        protocolVersion: '1.0',
        eventId,
        eventType,
        source: { channelId: providerId, connectionId: connection.id },
        ...(occurredAt ? { occurredAt } : {}),
        receivedAt: new Date(receivedAt).toISOString(),
        ...(conversationRow ? { conversationId: conversationRow.id } : {}),
        data: eventData,
      };

      const inserted = db.prepare(`
        INSERT INTO event_log
          (tenant_id, event_id, event_type, connection_id, conversation_id, message_id, payload_json, occurred_at, received_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tenantId, eventId, eventType, connection.id, conversationRow?.id ?? null, messageId,
        JSON.stringify(payload), occurredAt, receivedAt,
      );

      return {
        ok: true,
        duplicate: false,
        tenantId,
        connectionId: connection.id,
        conversationId: conversationRow?.id ?? null,
        messageId,
        eventCursor: Number(inserted.lastInsertRowid),
      };
    });
  }

  // 系统事件与消息生命周期事件默认保留；只清理新增的高频事件（reaction/成员等）。
  const DEFAULT_KEPT_EVENT_TYPES = [
    'message.created',
    'message.updated',
    'message.deleted',
    'message.read',
    'command.status',
    'message.merged',
    'connection.status',
  ];

  // 显式保留策略：只清理早于阈值、且不在保留列表里的事件类型。
  function pruneEvents({
    tenantId = DEFAULT_TENANT_ID,
    before,
    keepEventTypes = DEFAULT_KEPT_EVENT_TYPES,
  } = {}) {
    const at = typeof before === 'number' ? before : Date.parse(before);
    if (!Number.isFinite(at)) throw new Error('before 必填');
    const keep = Array.isArray(keepEventTypes) && keepEventTypes.length > 0
      ? keepEventTypes
      : DEFAULT_KEPT_EVENT_TYPES;
    const placeholders = keep.map(() => '?').join(',');
    const result = db.prepare(`
      DELETE FROM event_log
      WHERE tenant_id = ? AND received_at < ? AND event_type NOT IN (${placeholders})
    `).run(tenantId, at, ...keep);
    return { ok: true, deleted: Number(result.changes) };
  }

  function listConversations({ tenantId = DEFAULT_TENANT_ID, userId = null, limit = 100 } = {}) {
    const rows = userId
      ? db.prepare(`
          SELECT c.*, (
            SELECT MAX(m.received_at) FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ) AS last_message_at
          FROM conversations c
          JOIN connections cn ON cn.id = c.connection_id AND cn.tenant_id = c.tenant_id
          WHERE c.tenant_id = ? AND cn.user_id = ?
          ORDER BY last_message_at DESC, c.created_at DESC
          LIMIT ?
        `).all(tenantId, userId, limit)
      : db.prepare(`
          SELECT c.*, (
            SELECT MAX(m.received_at) FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ) AS last_message_at
          FROM conversations c
          WHERE c.tenant_id = ?
          ORDER BY last_message_at DESC, c.created_at DESC
          LIMIT ?
        `).all(tenantId, limit);

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      connectionId: row.connection_id,
      kind: row.kind,
      nativeId: row.native_id,
      threadId: row.thread_id || null,
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at ?? null,
    }));
  }

  function listConversationSummaries({ tenantId = DEFAULT_TENANT_ID, userId = null, limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const filter = userId ? 'AND cn.user_id = ?' : '';
    const params = userId ? [tenantId, userId, safeLimit] : [tenantId, safeLimit];
    const rows = db.prepare(`
      SELECT c.*, cn.provider_id, cn.account_id, cn.label,
        (SELECT MAX(m.received_at) FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id) AS last_message_at,
        (SELECT m.id FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_message_id,
        (SELECT m.text FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_text,
        (SELECT m.segments_json FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_segments_json,
        (SELECT m.occurred_at FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_occurred_at,
        (SELECT m.direction FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_direction,
        (SELECT m.sender_name FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_sender_name,
        -- 会话名要长期保留：最后一次回复后 last_sender_name 会变成空，
        -- 因此单独取最近一条带昵称的入站消息。
        (SELECT m.sender_name FROM messages m
          WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id AND m.direction = 'inbound'
            AND m.sender_name IS NOT NULL AND m.sender_name <> ''
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS derived_peer_name,
        (SELECT m.received_at FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_received_at
      FROM conversations c
      JOIN connections cn ON cn.id = c.connection_id AND cn.tenant_id = c.tenant_id
      WHERE c.tenant_id = ? ${filter}
      ORDER BY last_message_at DESC, c.created_at DESC
      LIMIT ?
    `).all(...params);

    // 会话最后一条被撤回时，列表预览也要能显示“已撤回”，不继续展示原文。
    const lastMessageIds = [...new Set(rows.map((row) => row.last_message_id).filter(Boolean))];
    const lastDeletedAt = new Map();
    if (lastMessageIds.length > 0) {
      const placeholders = lastMessageIds.map(() => '?').join(',');
      const deletedEvents = db.prepare(`
        SELECT message_id, occurred_at, received_at FROM event_log
        WHERE tenant_id = ? AND event_type = 'message.deleted' AND message_id IN (${placeholders})
        ORDER BY cursor ASC
      `).all(tenantId, ...lastMessageIds);
      for (const event of deletedEvents) {
        lastDeletedAt.set(
          event.message_id,
          event.occurred_at ?? new Date(event.received_at).toISOString(),
        );
      }
    }

    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      connectionId: row.connection_id,
      providerId: row.provider_id,
      accountId: row.account_id,
      label: row.label,
      kind: row.kind,
      nativeId: row.native_id,
      peerName: row.peer_name ?? row.derived_peer_name ?? null,
      threadId: row.thread_id || null,
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at ?? null,
      lastMessage: row.last_received_at === null || row.last_received_at === undefined
        ? null
        : {
          messageId: row.last_message_id ?? null,
          text: row.last_text ?? '',
          segments: (() => {
            const parsed = parseJson(row.last_segments_json, []);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
            return row.last_text ? [{ type: 'text', text: row.last_text }] : [];
          })(),
          direction: row.last_direction ?? null,
          senderName: row.last_sender_name ?? null,
          occurredAt: row.last_occurred_at ?? null,
          receivedAt: row.last_received_at,
          ...(lastDeletedAt.has(row.last_message_id)
            ? { deletedAt: lastDeletedAt.get(row.last_message_id) }
            : {}),
        },
    }));
  }

  // 会话显示名补齐：provider 解析出昵称/群名后写入 conversations.peer_name。
  function setConversationPeerName({ tenantId = DEFAULT_TENANT_ID, conversationId, peerName } = {}) {
    requireString(conversationId, 'conversationId');
    const name = typeof peerName === 'string' ? peerName.trim() : '';
    if (name === '') return { ok: false, reason: 'EMPTY_PEER_NAME' };
    const result = db.prepare(`
      UPDATE conversations SET peer_name = ? WHERE tenant_id = ? AND id = ?
    `).run(name, tenantId, conversationId);
    return result.changes > 0 ? { ok: true } : { ok: false, reason: 'CONVERSATION_NOT_FOUND' };
  }

  function listConversationsMissingPeerName({ tenantId = DEFAULT_TENANT_ID, limit = 200 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 200));
    return db.prepare(`
      SELECT c.id, c.kind, c.native_id, cn.provider_id, cn.account_id,
        (SELECT m.text FROM messages m
          WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id AND m.direction = 'inbound'
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS last_inbound_text
      FROM conversations c
      JOIN connections cn ON cn.id = c.connection_id AND cn.tenant_id = c.tenant_id
      WHERE c.tenant_id = ?
        AND (c.peer_name IS NULL OR c.peer_name = '')
        AND (
          c.kind = 'group'
          OR NOT EXISTS (
            SELECT 1 FROM messages m
            WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id AND m.direction = 'inbound'
              AND m.sender_name IS NOT NULL AND m.sender_name <> ''
              AND m.sender_name <> m.sender_id
          )
        )
      ORDER BY c.created_at ASC
      LIMIT ?
    `).all(tenantId, safeLimit).map((row) => ({
      id: row.id,
      kind: row.kind,
      nativeId: row.native_id,
      providerId: row.provider_id,
      accountId: row.account_id,
      lastMessageText: row.last_inbound_text ?? null,
    }));
  }

  function listMessages({ tenantId = DEFAULT_TENANT_ID, conversationId = null, limit = 50 } = {}) {
    const select = `
      SELECT m.*, o.status AS outbox_status, o.last_error AS outbox_error
      FROM messages m
      LEFT JOIN outbox o ON o.tenant_id = m.tenant_id AND o.command_id = m.command_id
    `;
    // 先取最新 limit 条，再翻回时间正序；否则会话超过 limit 条后新消息永远看不到。
    const rows = conversationId
      ? db.prepare(`
          ${select}
          WHERE m.tenant_id = ? AND m.conversation_id = ?
          ORDER BY m.received_at DESC, m.id DESC
          LIMIT ?
        `).all(tenantId, conversationId, limit)
      : db.prepare(`
          ${select}
          WHERE m.tenant_id = ?
          ORDER BY m.received_at DESC, m.id DESC
          LIMIT ?
        `).all(tenantId, limit);
    rows.reverse();
    // 一次批量取出本页命令最近一次成功 attempt 的投递元数据（note/nativeQuote），避免 N+1。
    const deliveryMeta = deliveryMetaByCommand(rows.map((row) => row.command_id));
    // 撤回只在时间线加墓碑标记：一次取出本会话的 message.deleted，
    // 不删除消息本身，由展示层决定隐藏原文。
    const deletedAtByMessage = new Map();
    const deletedEvents = conversationId
      ? db.prepare(`
          SELECT message_id, occurred_at, received_at FROM event_log
          WHERE tenant_id = ? AND conversation_id = ? AND event_type = 'message.deleted'
            AND message_id IS NOT NULL
          ORDER BY cursor ASC
        `).all(tenantId, conversationId)
      : db.prepare(`
          SELECT message_id, occurred_at, received_at FROM event_log
          WHERE tenant_id = ? AND event_type = 'message.deleted'
            AND message_id IS NOT NULL
          ORDER BY cursor ASC
        `).all(tenantId);
    for (const event of deletedEvents) {
      deletedAtByMessage.set(
        event.message_id,
        event.occurred_at ?? new Date(event.received_at).toISOString(),
      );
    }
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      conversationId: row.conversation_id,
      nativeId: row.native_id,
      ...(deletedAtByMessage.has(row.id) ? { deletedAt: deletedAtByMessage.get(row.id) } : {}),
      ...(row.command_id ? { commandId: row.command_id } : {}),
      direction: row.direction,
      senderId: row.sender_id,
      senderName: row.sender_name,
      text: row.text,
      segments: parseJson(row.segments_json, []),
      media: parseJson(row.media_json, []),
      replyTo: parseJson(row.reply_to_json ?? null, null),
      extensions: parseJson(row.extensions_json ?? '{}', {}),
      occurredAt: row.occurred_at,
      receivedAt: row.received_at,
      delivery: row.outbox_status
        ? {
          status: row.outbox_status,
          error: row.outbox_error ?? null,
          ...(deliveryMeta.get(row.command_id) ?? {}),
        }
        : null,
    }));
  }

  // 从各命令最新一次 ok=1 attempt 的 result_json 提取投递元数据。
  // 旧库/旧 result_json 没有 note/nativeQuote 时返回空对象，保持既有 delivery 契约。
  function deliveryMetaByCommand(commandIds) {
    const ids = [...new Set(commandIds.filter((id) => typeof id === 'string' && id))];
    const byCommand = new Map();
    for (let start = 0; start < ids.length; start += 200) {
      const chunk = ids.slice(start, start + 200);
      const rows = db.prepare(`
        SELECT command_id, result_json FROM attempts
        WHERE command_id IN (${chunk.map(() => '?').join(', ')})
        ORDER BY command_id ASC, attempt_no DESC
      `).all(...chunk);
      for (const row of rows) {
        if (byCommand.has(row.command_id)) continue;
        const result = parseJson(row.result_json, null);
        if (result?.ok !== true) continue;
        byCommand.set(row.command_id, {
          ...(result.note !== null && result.note !== undefined && result.note !== ''
            ? { note: result.note } : {}),
          ...(result.nativeQuote !== null && result.nativeQuote !== undefined
            ? { nativeQuote: result.nativeQuote } : {}),
        });
      }
    }
    return byCommand;
  }

  // 引用回复按标识找回被引用的消息：内部 ID → 平台 nativeId → 已发送消息的平台消息 ID。
  function getMessageById({ tenantId = DEFAULT_TENANT_ID, messageId } = {}) {
    const id = requireString(messageId, 'messageId');
    const row = db.prepare(`
      SELECT * FROM messages WHERE tenant_id = ? AND id = ?
      UNION ALL
      SELECT m.* FROM message_aliases a JOIN messages m ON m.id = a.message_id
      WHERE m.tenant_id = ? AND a.id = ?
      LIMIT 1
    `).get(tenantId, id, tenantId, id);
    if (!row) return null;
    const outbox = row.command_id
      ? db.prepare('SELECT status, last_error FROM outbox WHERE command_id = ?').get(row.command_id)
      : null;
    const delivery = outbox
      ? {
        status: outbox.status,
        error: outbox.last_error ?? null,
        ...(deliveryMetaByCommand([row.command_id]).get(row.command_id) ?? {}),
      }
      : null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      nativeId: row.native_id,
      direction: row.direction,
      senderId: row.sender_id,
      senderName: row.sender_name,
      text: row.text,
      segments: parseJson(row.segments_json, []),
      media: parseJson(row.media_json, []),
      replyTo: parseJson(row.reply_to_json ?? null, null),
      extensions: parseJson(row.extensions_json ?? '{}', {}),
      occurredAt: row.occurred_at,
      receivedAt: row.received_at,
      delivery,
    };
  }

  function findQuotedMessage({ tenantId = DEFAULT_TENANT_ID, conversationId, identifier } = {}) {
    const key = requireString(identifier, 'identifier');
    requireString(conversationId, 'conversationId');
    const internal = getMessageById({ tenantId, messageId: key });
    const projected = internal?.conversationId === conversationId ? internal : null;
    const row = db.prepare(`
      SELECT m.* FROM messages m
      WHERE m.tenant_id = ? AND m.conversation_id = ?
        AND (m.id = ? OR m.native_id = ? OR m.command_id = ?)
      ORDER BY CASE WHEN m.id = ? THEN 0 WHEN m.native_id = ? THEN 1 ELSE 2 END
      LIMIT 1
    `).get(tenantId, conversationId, projected?.id ?? null, projected ? null : key,
      key, projected?.id ?? null, key)
      ?? db.prepare(`
        SELECT m.* FROM messages m
        JOIN attempts a ON a.command_id = m.command_id
        WHERE m.tenant_id = ? AND m.conversation_id = ?
          AND json_extract(a.result_json, '$.platformMessageId') = ?
        ORDER BY m.received_at ASC
        LIMIT 1
      `).get(tenantId, conversationId, key);
    if (!row) return null;
    // 非首批归并渠道仍支持由历史回执定位引用目标。
    const platformMessageId = row.native_id ?? (row.command_id
      ? db.prepare(`
        SELECT json_extract(result_json, '$.platformMessageId') AS pid
        FROM attempts WHERE command_id = ? AND json_extract(result_json, '$.ok') = 1
        ORDER BY attempt_no DESC LIMIT 1
      `).get(row.command_id)?.pid ?? null
      : null);
    const deleted = db.prepare(`
      SELECT occurred_at, received_at FROM event_log
      WHERE tenant_id = ? AND message_id = ? AND event_type = 'message.deleted'
      ORDER BY cursor DESC LIMIT 1
    `).get(tenantId, row.id);
    return {
      id: row.id,
      nativeId: row.native_id,
      ...(deleted
        ? { deletedAt: deleted.occurred_at ?? new Date(deleted.received_at).toISOString() }
        : {}),
      direction: row.direction,
      senderId: row.sender_id,
      senderName: row.sender_name,
      text: row.text,
      segments: parseJson(row.segments_json, []),
      extensions: parseJson(row.extensions_json ?? '{}', {}),
      receivedAt: row.received_at,
      platformMessageId,
    };
  }

  // 引用旧消息时补发送者 openDingTalkId：同一发送者在同一会话后续消息里可能已存过。
  function findSenderOpenDingTalkId({ tenantId = DEFAULT_TENANT_ID, conversationId, senderId } = {}) {
    requireString(conversationId, 'conversationId');
    requireString(senderId, 'senderId');
    const row = db.prepare(`
      SELECT json_extract(extensions_json, '$."dingtalk.sender".value.openDingTalkId') AS open_id
      FROM messages
      WHERE tenant_id = ? AND conversation_id = ? AND sender_id = ?
        AND json_extract(extensions_json, '$."dingtalk.sender".value.openDingTalkId') IS NOT NULL
      ORDER BY received_at DESC
      LIMIT 1
    `).get(tenantId, conversationId, senderId);
    return typeof row?.open_id === 'string' && row.open_id !== '' ? row.open_id : null;
  }

  // 后续消息拿到昵称后，回填同会话同发送者此前缺失/仍是平台 ID 的昵称。
  function updateSenderName({ tenantId = DEFAULT_TENANT_ID, conversationId, senderId, name } = {}) {
    requireString(conversationId, 'conversationId');
    requireString(senderId, 'senderId');
    const value = String(name ?? '').trim();
    if (value === '') return 0;
    const result = db.prepare(`
      UPDATE messages SET sender_name = ?
      WHERE tenant_id = ? AND conversation_id = ? AND sender_id = ?
        AND direction = 'inbound'
        AND (sender_name IS NULL OR sender_name = '' OR sender_name = sender_id)
    `).run(value, tenantId, conversationId, senderId);
    return Number(result.changes);
  }

  // 群成员目录没有官方接口时的本地兜底：列出本会话最近发言的入站发送者。
  function listConversationSenders({ tenantId = DEFAULT_TENANT_ID, conversationId, limit = 50 } = {}) {
    requireString(conversationId, 'conversationId');
    const rows = db.prepare(`
      SELECT sender_id, MAX(sender_name) AS sender_name, MAX(received_at) AS last_at,
        MAX(rowid) AS last_row
      FROM messages
      WHERE tenant_id = ? AND conversation_id = ? AND direction = 'inbound' AND sender_id != ''
      GROUP BY sender_id
      ORDER BY last_at DESC, last_row DESC
      LIMIT ?
    `).all(tenantId, conversationId, Math.max(1, Math.min(200, Number(limit) || 50)));
    return rows.map((row) => ({
      senderId: row.sender_id,
      name: row.sender_name ?? null,
    }));
  }

  function listEvents({ tenantId = DEFAULT_TENANT_ID, userId = null, afterCursor = 0, limit = 100 } = {}) {
    const rows = userId
      ? db.prepare(`
          SELECT e.* FROM event_log e
          JOIN connections c ON c.id = e.connection_id AND c.tenant_id = e.tenant_id
          WHERE e.tenant_id = ? AND c.user_id = ? AND e.cursor > ?
          ORDER BY e.cursor ASC
          LIMIT ?
        `).all(tenantId, userId, afterCursor, limit)
      : db.prepare(`
          SELECT * FROM event_log
          WHERE tenant_id = ? AND cursor > ?
          ORDER BY cursor ASC
          LIMIT ?
        `).all(tenantId, afterCursor, limit);

    return rows.map((row) => ({
      cursor: row.cursor,
      tenantId: row.tenant_id,
      eventId: row.event_id,
      eventType: row.event_type,
      connectionId: row.connection_id,
      conversationId: row.conversation_id,
      messageId: row.message_id,
      occurredAt: row.occurred_at,
      receivedAt: row.received_at,
      payload: parseJson(row.payload_json, null),
    }));
  }

  function latestEventCursor({ tenantId = DEFAULT_TENANT_ID, userId = null } = {}) {
    const row = userId
      ? db.prepare(`
          SELECT COALESCE(MAX(e.cursor), 0) AS cursor
          FROM event_log e
          JOIN connections c ON c.id = e.connection_id AND c.tenant_id = e.tenant_id
          WHERE e.tenant_id = ? AND c.user_id = ?
        `).get(tenantId, userId)
      : db.prepare('SELECT COALESCE(MAX(cursor), 0) AS cursor FROM event_log WHERE tenant_id = ?').get(tenantId);
    return Number(row.cursor);
  }

  function getConnection({ tenantId = DEFAULT_TENANT_ID, connectionId } = {}) {
    requireString(connectionId, 'connectionId');
    const row = db.prepare('SELECT * FROM connections WHERE tenant_id = ? AND id = ?').get(tenantId, connectionId);
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      providerId: row.provider_id,
      accountId: row.account_id,
      label: row.label,
    };
  }

  function getConnectionByAccount({ tenantId = DEFAULT_TENANT_ID, providerId, accountId } = {}) {
    requireString(providerId, 'providerId');
    requireString(accountId, 'accountId');
    const row = db.prepare(`
      SELECT * FROM connections WHERE tenant_id = ? AND provider_id = ? AND account_id = ?
    `).get(tenantId, providerId, accountId);
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      providerId: row.provider_id,
      accountId: row.account_id,
      label: row.label,
    };
  }

  function ensureConversation({
    tenantId = DEFAULT_TENANT_ID,
    connectionId,
    kind = 'dm',
    nativeId,
    threadId = '',
  } = {}) {
    requireString(connectionId, 'connectionId');
    requireString(nativeId, 'nativeId');
    const normalizedKind = kind === 'group' ? 'group' : 'dm';
    upsertTenant({ id: tenantId });
    let row = db.prepare(`
      SELECT * FROM conversations
      WHERE tenant_id = ? AND connection_id = ? AND kind = ? AND native_id = ? AND thread_id = ?
    `).get(tenantId, connectionId, normalizedKind, nativeId, threadId);

    if (!row) {
      const id = randomUUID();
      db.prepare(`
        INSERT INTO conversations (id, tenant_id, connection_id, kind, native_id, thread_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, tenantId, connectionId, normalizedKind, nativeId, threadId, currentTime());
      row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    }

    return {
      id: row.id,
      tenantId: row.tenant_id,
      connectionId: row.connection_id,
      kind: row.kind,
      nativeId: row.native_id,
      threadId: row.thread_id || null,
    };
  }

  function getConversationById({ tenantId = DEFAULT_TENANT_ID, conversationId } = {}) {
    requireString(conversationId, 'conversationId');
    const row = db.prepare(`
      SELECT * FROM conversations WHERE tenant_id = ? AND id = ?
    `).get(tenantId, conversationId);
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      connectionId: row.connection_id,
      kind: row.kind,
      nativeId: row.native_id,
      threadId: row.thread_id || null,
    };
  }

  function saveCursor({ tenantId = DEFAULT_TENANT_ID, connectionId, cursor } = {}) {
    requireString(connectionId, 'connectionId');
    requireString(cursor, 'cursor');
    upsertTenant({ id: tenantId });
    const ts = currentTime();
    db.prepare(`
      INSERT INTO sync_cursors (tenant_id, connection_id, cursor, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(tenant_id, connection_id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at
    `).run(tenantId, connectionId, cursor, ts);
    return { tenantId, connectionId, cursor, updatedAt: ts };
  }

  function getCursor({ tenantId = DEFAULT_TENANT_ID, connectionId } = {}) {
    requireString(connectionId, 'connectionId');
    return db.prepare(`
      SELECT cursor FROM sync_cursors WHERE tenant_id = ? AND connection_id = ?
    `).get(tenantId, connectionId)?.cursor ?? null;
  }

  function commandReplay(input, acceptLegacy) {
    const existing = db.prepare(`
      SELECT c.*, m.id AS message_id FROM commands c
      LEFT JOIN messages m ON m.command_id = c.id
      WHERE c.tenant_id = ? AND c.bot_app_id = ? AND c.idempotency_key = ?
    `).get(input.tenantId, input.botAppId, input.idempotencyKey);
    if (!existing) return null;
    const target = parseJson(existing.target_json, {});
    const expected = input.target;
    const conflict = { ok: false, problem: 'IDEMPOTENCY_CONFLICT', commandId: existing.id };
    if (existing.action !== input.action || existing.expires_at !== input.expiresAt
      || target.connectionId !== expected.connectionId || target.conversationId !== expected.conversationId) {
      return conflict;
    }
    if (existing.intent_hash !== null) {
      if (existing.intent_hash !== hashPayload(input.intentPayload ?? input.payload)) return conflict;
    } else {
      // 旧命令只有已处理的 payload，须等完成旧格式转换后再比较。
      if (!acceptLegacy) return null;
      const { requireReplyNativeId: _requireId, replyTransformations: _quoteChanges, ...legacyPayload } = input.payload ?? {};
      if (existing.payload_hash !== input.payloadHash && existing.payload_hash !== hashPayload(legacyPayload)) {
        return conflict;
      }
    }
    return {
      ok: true, replay: true, commandId: existing.id, status: existing.status,
      ...(existing.message_id ? { messageId: existing.message_id } : {}),
      transformations: parseJson(existing.accepted_transformations_json, []),
    };
  }

  function findCommandReplay(input) {
    return commandReplay(input, false);
  }

  function enqueueCommand(input) {
    const tenantId = requireString(input?.tenantId ?? DEFAULT_TENANT_ID, 'tenantId');
    const botAppId = requireString(input?.botAppId ?? 'cli', 'botAppId');
    const idempotencyKey = requireString(input?.idempotencyKey, 'idempotencyKey');
    const action = requireString(input?.action ?? 'message.send', 'action');
    const target = input?.target ?? {};
    const connectionId = requireString(target.connectionId, 'target.connectionId');
    const conversationId = requireString(target.conversationId, 'target.conversationId');
    const payload = input?.payload ?? {};
    const payloadHash = input?.payloadHash ?? hashPayload(payload);
    const ts = currentTime();
    const expiresAt = input?.expiresAt ?? null;

    return transaction(db, () => {
      upsertTenant({ id: tenantId });
      const replay = commandReplay({
        tenantId, botAppId, idempotencyKey, action, target, expiresAt,
        intentPayload: input?.intentPayload, payload, payloadHash,
      }, true);
      if (replay) return replay;

      const commandId = randomUUID();
      db.prepare(`
        INSERT INTO commands
          (id, tenant_id, bot_app_id, idempotency_key, payload_hash, action, target_json, payload_json,
           status, delivery_status, created_at, updated_at, expires_at, intent_hash, accepted_transformations_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted', 'unknown', ?, ?, ?, ?, ?)
      `).run(
        commandId, tenantId, botAppId, idempotencyKey, payloadHash, action,
        JSON.stringify(target), JSON.stringify(payload), ts, ts, expiresAt,
        hashPayload(input?.intentPayload ?? payload), JSON.stringify(input?.transformations ?? []),
      );

      db.prepare(`
        INSERT INTO outbox
          (id, tenant_id, command_id, connection_id, conversation_id, status, attempts,
           next_attempt_at, lease_until, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', 0, ?, NULL, ?, ?)
      `).run(randomUUID(), tenantId, commandId, connectionId, conversationId, ts, ts, ts);

      let messageId;
      if (input?.outboundMessage) {
        const recorded = writeOutbound({ ...input.outboundMessage, tenantId, conversationId, commandId });
        if (!recorded.ok) throw new Error(`出站消息入库失败：${recorded.reason}`);
        messageId = recorded.messageId;
      }

      return {
        ok: true, replay: false, commandId, status: 'accepted',
        ...(messageId ? { messageId } : {}),
        transformations: input?.transformations ?? [],
      };
    });
  }

  function getCommand({ tenantId = DEFAULT_TENANT_ID, commandId } = {}) {
    requireString(commandId, 'commandId');
    const command = db.prepare('SELECT * FROM commands WHERE tenant_id = ? AND id = ?').get(tenantId, commandId);
    if (!command) return null;
    const outbox = db.prepare('SELECT * FROM outbox WHERE tenant_id = ? AND command_id = ?').get(tenantId, commandId);
    const attempts = db.prepare(`
      SELECT * FROM attempts WHERE command_id = ? ORDER BY attempt_no ASC
    `).all(commandId).map((row) => ({
      attemptNo: row.attempt_no,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      result: parseJson(row.result_json, null),
    }));

    return {
      command: {
        id: command.id,
        tenantId: command.tenant_id,
        botAppId: command.bot_app_id,
        idempotencyKey: command.idempotency_key,
        action: command.action,
        target: parseJson(command.target_json, {}),
        payload: parseJson(command.payload_json, {}),
        status: command.status,
        deliveryStatus: command.delivery_status,
        createdAt: command.created_at,
        updatedAt: command.updated_at,
        expiresAt: command.expires_at,
      },
      outbox: outbox ? {
        id: outbox.id,
        status: outbox.status,
        attempts: outbox.attempts,
        nextAttemptAt: outbox.next_attempt_at,
        leaseUntil: outbox.lease_until,
        lastError: outbox.last_error,
      } : null,
      attempts,
    };
  }

  function listOutbox({ tenantId = DEFAULT_TENANT_ID, status = null } = {}) {
    const rows = status
      ? db.prepare('SELECT * FROM outbox WHERE tenant_id = ? AND status = ? ORDER BY next_attempt_at ASC').all(tenantId, status)
      : db.prepare('SELECT * FROM outbox WHERE tenant_id = ? ORDER BY next_attempt_at ASC').all(tenantId);
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      commandId: row.command_id,
      connectionId: row.connection_id,
      conversationId: row.conversation_id,
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: row.next_attempt_at,
      leaseUntil: row.lease_until,
      lastError: row.last_error,
    }));
  }

  function publishCommandStatus(row, status, at, { errorCode, nativeId, transformations } = {}) {
    const message = db.prepare('SELECT id, native_id FROM messages WHERE command_id = ?').get(row.command_id);
    if (!message) return;
    appendCommandEvent(db, row, 'command.status', {
      commandId: row.command_id,
      messageId: message.id,
      nativeId: nativeId ?? message.native_id,
      status,
      ...(row.attempts > 0 ? { attempt: row.attempts } : {}),
      ...(errorCode ? { error: { code: errorCode } } : {}),
      ...(transformations?.length ? { transformations } : {}),
    }, at);
  }

  function reconcileCommandEcho({ tenantId, connectionId, conversationId, commandId, nativeId, at }) {
    const outbox = db.prepare(`
      SELECT o.*, m.id AS message_id, m.native_id
      FROM outbox o JOIN messages m ON m.command_id = o.command_id
      WHERE o.tenant_id = ? AND o.connection_id = ? AND o.conversation_id = ? AND o.command_id = ?
        AND o.status IN ('sending', 'unknown', 'submitted')
    `).get(tenantId, connectionId, conversationId, commandId);
    if (!outbox || (outbox.native_id !== null && outbox.native_id !== nativeId)) return null;
    if (outbox.native_id === nativeId && outbox.status === 'submitted') return outbox.message_id;
    const id = bindPlatformMessageId(db, outbox, { id: outbox.message_id }, nativeId, at);
    if (!id) return null;
    db.prepare("UPDATE commands SET status = 'submitted', updated_at = ? WHERE id = ?").run(at, commandId);
    db.prepare(`
      UPDATE outbox SET status = 'submitted', lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?
    `).run(at, outbox.id);
    db.prepare(`
      UPDATE attempts SET finished_at = ?, result_json = ?
      WHERE command_id = ? AND attempt_no = ? AND finished_at IS NULL
    `).run(at, JSON.stringify({ ok: true, platformMessageId: id, outcomeKnown: true, confirmedBy: 'echo' }),
      commandId, outbox.attempts);
    publishCommandStatus(outbox, 'submitted', at, { nativeId: id });
    return outbox.message_id;
  }

  function claimOutbox({ tenantId = DEFAULT_TENANT_ID, limit = 10, leaseMs = 60000, now: claimNow = currentTime() } = {}) {
    const at = Number(claimNow);
    return transaction(db, () => {
      const interrupted = db.prepare(`
        SELECT * FROM outbox WHERE tenant_id = ? AND status = 'sending' AND lease_until <= ?
      `).all(tenantId, at);
      for (const row of interrupted) {
        db.prepare("UPDATE commands SET status = 'unknown', updated_at = ? WHERE id = ?").run(at, row.command_id);
        db.prepare(`
          UPDATE outbox SET status = 'unknown', lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?
        `).run('LEASE_EXPIRED', at, row.id);
        db.prepare(`
          UPDATE attempts SET finished_at = ?, result_json = ?
          WHERE command_id = ? AND attempt_no = ? AND finished_at IS NULL
        `).run(at, JSON.stringify({ ok: false, error: 'LEASE_EXPIRED', outcomeKnown: false }), row.command_id, row.attempts);
        publishCommandStatus(row, 'unknown', at, { errorCode: 'LEASE_EXPIRED' });
      }
      const candidates = db.prepare(`
        SELECT o.*, c.action, c.idempotency_key, c.target_json, c.payload_json, c.expires_at, c.status AS command_status
        FROM outbox o
        JOIN commands c ON c.id = o.command_id
        WHERE o.tenant_id = ?
          AND o.status IN ('queued', 'retry_wait')
          AND (o.next_attempt_at <= ? OR c.expires_at <= ?)
        ORDER BY o.next_attempt_at ASC, o.rowid ASC
        LIMIT ?
      `).all(tenantId, at, at, limit);

      const claimed = [];
      for (const row of candidates) {
        if (row.expires_at !== null && row.expires_at <= at) {
          db.prepare(`UPDATE commands SET status = 'expired', updated_at = ? WHERE id = ?`).run(at, row.command_id);
          db.prepare(`UPDATE outbox SET status = 'expired', lease_until = NULL, updated_at = ? WHERE id = ?`).run(at, row.id);
          publishCommandStatus(row, 'expired', at);
          continue;
        }

        const attemptNo = row.attempts + 1;
        db.prepare(`
          UPDATE outbox
          SET status = 'sending', attempts = ?, lease_until = ?, updated_at = ?
          WHERE id = ?
        `).run(attemptNo, at + leaseMs, at, row.id);
        db.prepare(`
          INSERT INTO attempts (command_id, attempt_no, started_at) VALUES (?, ?, ?)
        `).run(row.command_id, attemptNo, at);
        db.prepare("UPDATE commands SET status = 'sending', updated_at = ? WHERE id = ?").run(at, row.command_id);
        publishCommandStatus({ ...row, attempts: attemptNo }, 'sending', at);

        claimed.push({
          outboxId: row.id,
          commandId: row.command_id,
          tenantId,
          connectionId: row.connection_id,
          conversationId: row.conversation_id,
          idempotencyKey: row.idempotency_key,
          action: row.action,
          target: parseJson(row.target_json, {}),
          payload: parseJson(row.payload_json, {}),
          attemptNo,
          expiresAt: row.expires_at,
        });
      }

      return claimed;
    });
  }

  function completeAttempt({
    commandId,
    attemptNo,
    ok,
    platformMessageId = null,
    content = null,
    error = null,
    retryable = false,
    outcomeKnown = true,
    retryAfterMs = 0,
    transformations = [],
    note = null,
    nativeQuote = null,
    now: completeNow = currentTime(),
  } = {}) {
    requireString(commandId, 'commandId');
    const at = Number(completeNow);

    return transaction(db, () => {
      const command = db.prepare('SELECT * FROM commands WHERE id = ?').get(commandId);
      const outbox = db.prepare('SELECT * FROM outbox WHERE command_id = ?').get(commandId);
      if (!command || !outbox) return { ok: false, error: 'UNKNOWN_COMMAND' };
      if (outbox.status !== 'sending' || (attemptNo !== undefined && outbox.attempts !== attemptNo)) {
        return { ok: false, error: 'STALE_ATTEMPT', status: outbox.status };
      }

      let status;
      if (ok) status = 'submitted';
      else if (!outcomeKnown) status = 'unknown';
      else if (retryable) status = 'retry_wait';
      else status = 'failed';

      const result = {
        ok, platformMessageId, error, retryable, outcomeKnown, retryAfterMs,
          ...(transformations.length ? { transformations } : {}),
          ...(note !== null && note !== undefined && note !== '' ? { note } : {}),
          ...(nativeQuote !== null && nativeQuote !== undefined ? { nativeQuote } : {}),
      };
      db.prepare(`
        UPDATE attempts SET finished_at = ?, result_json = ?
        WHERE command_id = ? AND attempt_no = ?
      `).run(at, JSON.stringify(result), commandId, outbox.attempts);

      const backoff = Math.min(60000, 1000 * 2 ** (outbox.attempts - 1));
      const nextAttemptAt = status === 'retry_wait' ? at + (retryAfterMs > 0 ? retryAfterMs : backoff) : at;

      db.prepare(`
        UPDATE commands SET status = ?, updated_at = ?, delivery_status = 'unknown' WHERE id = ?
      `).run(status, at, commandId);
      db.prepare(`
        UPDATE outbox SET status = ?, lease_until = NULL, last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE command_id = ?
      `).run(status, error, nextAttemptAt, at, commandId);

      const message = db.prepare('SELECT id FROM messages WHERE command_id = ?').get(commandId);
      if (message && status === 'submitted') {
        if (content) {
          db.prepare(`
            UPDATE messages SET text = ?, segments_json = ?, reply_to_json = ?, extensions_json = ? WHERE id = ?
          `).run(content.text, JSON.stringify(content.segments),
            content.replyTo ? JSON.stringify(content.replyTo) : null,
            JSON.stringify(content.extensions ?? {}), message.id);
        }
        const connection = getConnection({ tenantId: outbox.tenant_id, connectionId: outbox.connection_id });
        if (hasSinglePlatformMessage(connection?.providerId)
          && typeof platformMessageId === 'string' && platformMessageId) {
          bindPlatformMessageId(db, outbox, message, platformMessageId, at);
        }
      }
      const publicErrorCode = status === 'unknown' ? 'OUTCOME_UNKNOWN'
        : status === 'retry_wait' ? 'SEND_RETRY' : status === 'failed' ? 'SEND_FAILED' : null;
      publishCommandStatus(outbox, status, at, { errorCode: publicErrorCode, transformations });
      return { ok: true, status, nextAttemptAt };
    });
  }

  function createUser({
    tenantId = DEFAULT_TENANT_ID,
    email,
    displayName = null,
    passwordHash = null,
    emailVerifiedAt = null,
    status = null,
  } = {}) {
    const normalized = normalizeEmail(email);
    const ts = currentTime();
    upsertTenant({ id: tenantId });
    const existing = db.prepare('SELECT id FROM users WHERE tenant_id = ? AND email = ?').get(tenantId, normalized);
    if (existing) return { ok: false, reason: 'EMAIL_TAKEN' };

    const id = randomUUID();
    const userStatus = status ?? (emailVerifiedAt === null ? 'pending' : 'active');
    db.prepare(`
      INSERT INTO users
        (id, tenant_id, email, display_name, created_at, password_hash, email_verified_at, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenantId, normalized, displayName, ts, passwordHash, emailVerifiedAt, userStatus, ts);
    return { ok: true, user: getUserById({ tenantId, userId: id }) };
  }

  function getUserById({ tenantId = DEFAULT_TENANT_ID, userId } = {}) {
    requireString(userId, 'userId');
    const row = db.prepare('SELECT * FROM users WHERE tenant_id = ? AND id = ?').get(tenantId, userId);
    return mapUser(row);
  }

  function ensureSeedUser({ id = DEFAULT_USER_ID, tenantId = DEFAULT_TENANT_ID, email = `${id}@local`, displayName = id } = {}) {
    const ts = currentTime();
    db.prepare(`
      INSERT INTO users (id, tenant_id, email, display_name, created_at, status, updated_at)
      SELECT ?, ?, ?, ?, ?, 'active', ?
      WHERE NOT EXISTS (SELECT 1 FROM users WHERE tenant_id = ? AND id = ?)
    `).run(id, tenantId, email, displayName, ts, ts, tenantId, id);
    return getUserById({ tenantId, userId: id });
  }

  // 本地 B 的引导规则：第一个注册账号接管 seeded 的 default 用户，
  // 从而能看到本机渠道（Hub 以 userId='default' 写入）的会话。
  function claimDefaultUser({
    tenantId = DEFAULT_TENANT_ID,
    email,
    displayName = null,
    passwordHash,
  } = {}) {
    const normalized = normalizeEmail(email);
    requireString(passwordHash, 'passwordHash');
    const ts = currentTime();
    return transaction(db, () => {
      const row = db.prepare('SELECT * FROM users WHERE tenant_id = ? AND id = ?').get(tenantId, DEFAULT_USER_ID);
      if (!row) return { ok: false, reason: 'NO_DEFAULT_USER' };
      if (row.password_hash !== null) return { ok: false, reason: 'ALREADY_CLAIMED' };

      const conflict = db.prepare(`
        SELECT id FROM users WHERE tenant_id = ? AND email = ? AND id != ?
      `).get(tenantId, normalized, DEFAULT_USER_ID);
      if (conflict) return { ok: false, reason: 'EMAIL_TAKEN' };

      db.prepare(`
        UPDATE users
        SET email = ?, display_name = ?, password_hash = ?, status = 'active', updated_at = ?
        WHERE tenant_id = ? AND id = ?
      `).run(normalized, displayName, passwordHash, ts, tenantId, DEFAULT_USER_ID);
      return { ok: true, user: getUserById({ tenantId, userId: DEFAULT_USER_ID }) };
    });
  }

  function countAuthUsers({ tenantId = DEFAULT_TENANT_ID } = {}) {
    const row = db.prepare(`
      SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND password_hash IS NOT NULL
    `).get(tenantId);
    return Number(row.n);
  }

  function getUserByEmail({ tenantId = DEFAULT_TENANT_ID, email } = {}) {
    const normalized = normalizeEmail(email);
    const row = db.prepare('SELECT * FROM users WHERE tenant_id = ? AND email = ?').get(tenantId, normalized);
    return mapUser(row);
  }

  function setUserPassword({ tenantId = DEFAULT_TENANT_ID, userId, passwordHash } = {}) {
    requireString(userId, 'userId');
    requireString(passwordHash, 'passwordHash');
    const result = db.prepare(`
      UPDATE users SET password_hash = ?, updated_at = ? WHERE tenant_id = ? AND id = ?
    `).run(passwordHash, currentTime(), tenantId, userId);
    return result.changes > 0 ? { ok: true } : { ok: false, reason: 'USER_NOT_FOUND' };
  }

  function markEmailVerified({ tenantId = DEFAULT_TENANT_ID, userId } = {}) {
    requireString(userId, 'userId');
    const ts = currentTime();
    const result = db.prepare(`
      UPDATE users SET email_verified_at = ?, status = 'active', updated_at = ?
      WHERE tenant_id = ? AND id = ? AND status != 'disabled'
    `).run(ts, ts, tenantId, userId);
    return result.changes > 0 ? { ok: true } : { ok: false, reason: 'USER_NOT_FOUND' };
  }

  function activatePendingUser({ tenantId = DEFAULT_TENANT_ID, userId, passwordHash } = {}) {
    requireString(userId, 'userId');
    requireString(passwordHash, 'passwordHash');
    const result = db.prepare(`
      UPDATE users SET status = 'active', updated_at = ?
      WHERE tenant_id = ? AND id = ? AND status = 'pending' AND password_hash = ?
    `).run(currentTime(), tenantId, userId, passwordHash);
    if (result.changes > 0) return { ok: true };
    const user = getUserById({ tenantId, userId });
    return { ok: user?.status === 'active' && user.passwordHash === passwordHash };
  }

  function setUserStatus({ tenantId = DEFAULT_TENANT_ID, userId, status } = {}) {
    requireString(userId, 'userId');
    requireString(status, 'status');
    if (!['pending', 'active', 'disabled'].includes(status)) throw new Error(`未知用户状态：${status}`);
    const result = db.prepare(`
      UPDATE users SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?
    `).run(status, currentTime(), tenantId, userId);
    return result.changes > 0 ? { ok: true } : { ok: false, reason: 'USER_NOT_FOUND' };
  }

  function createSession({
    tenantId = DEFAULT_TENANT_ID,
    userId,
    tokenHash,
    csrfHash,
    expiresAt,
    ip = null,
    userAgent = null,
  } = {}) {
    requireString(userId, 'userId');
    requireString(tokenHash, 'tokenHash');
    requireString(csrfHash, 'csrfHash');
    const ts = currentTime();
    const id = randomUUID();
    db.prepare(`
      INSERT INTO sessions
        (id, tenant_id, user_id, token_hash, csrf_hash, created_at, last_seen_at, expires_at, revoked_at, ip, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(id, tenantId, userId, tokenHash, csrfHash, ts, ts, Number(expiresAt), ip, userAgent);
    const row = db.prepare('SELECT * FROM sessions WHERE tenant_id = ? AND id = ?').get(tenantId, id);
    return { ok: true, session: mapSession(row, { includeSecret: true }) };
  }

  function getSessionByTokenHash({ tenantId = DEFAULT_TENANT_ID, tokenHash } = {}) {
    requireString(tokenHash, 'tokenHash');
    const row = db.prepare(`
      SELECT s.*, u.email AS user_email, u.display_name AS user_display_name,
             u.status AS user_status, u.email_verified_at AS user_email_verified_at,
             u.password_hash AS user_password_hash, u.created_at AS user_created_at,
             u.updated_at AS user_updated_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
      WHERE s.tenant_id = ? AND s.token_hash = ?
    `).get(tenantId, tokenHash);
    if (!row) return null;
    return {
      session: mapSession(row, { includeSecret: true }),
      user: mapUser({
        id: row.user_id,
        tenant_id: row.tenant_id,
        email: row.user_email,
        display_name: row.user_display_name,
        password_hash: row.user_password_hash,
        email_verified_at: row.user_email_verified_at,
        status: row.user_status,
        created_at: row.user_created_at,
        updated_at: row.user_updated_at,
      }),
    };
  }

  function listSessions({ tenantId = DEFAULT_TENANT_ID, userId, now: listNow = currentTime() } = {}) {
    requireString(userId, 'userId');
    return db.prepare(`
      SELECT * FROM sessions
      WHERE tenant_id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY created_at DESC
    `).all(tenantId, userId, Number(listNow)).map((row) => mapSession(row));
  }

  function touchSession({ tenantId = DEFAULT_TENANT_ID, sessionId, now: touchNow = currentTime() } = {}) {
    requireString(sessionId, 'sessionId');
    const result = db.prepare(`
      UPDATE sessions SET last_seen_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL
    `).run(Number(touchNow), tenantId, sessionId);
    return result.changes > 0;
  }

  function setSessionCsrf({ tenantId = DEFAULT_TENANT_ID, sessionId, csrfHash } = {}) {
    requireString(sessionId, 'sessionId');
    requireString(csrfHash, 'csrfHash');
    const result = db.prepare(`
      UPDATE sessions SET csrf_hash = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL
    `).run(csrfHash, tenantId, sessionId);
    return result.changes > 0;
  }

  function revokeSession({ tenantId = DEFAULT_TENANT_ID, userId, sessionId } = {}) {
    requireString(userId, 'userId');
    requireString(sessionId, 'sessionId');
    const result = db.prepare(`
      UPDATE sessions SET revoked_at = ?
      WHERE tenant_id = ? AND user_id = ? AND id = ? AND revoked_at IS NULL
    `).run(currentTime(), tenantId, userId, sessionId);
    return result.changes > 0;
  }

  function revokeAllSessions({ tenantId = DEFAULT_TENANT_ID, userId, exceptSessionId = null } = {}) {
    requireString(userId, 'userId');
    const ts = currentTime();
    const result = exceptSessionId
      ? db.prepare(`
          UPDATE sessions SET revoked_at = ?
          WHERE tenant_id = ? AND user_id = ? AND revoked_at IS NULL AND id != ?
        `).run(ts, tenantId, userId, exceptSessionId)
      : db.prepare(`
          UPDATE sessions SET revoked_at = ?
          WHERE tenant_id = ? AND user_id = ? AND revoked_at IS NULL
        `).run(ts, tenantId, userId);
    return result.changes;
  }

  function createEmailToken({
    tenantId = DEFAULT_TENANT_ID,
    userId,
    purpose,
    tokenHash,
    expiresAt,
  } = {}) {
    requireString(userId, 'userId');
    requireString(purpose, 'purpose');
    requireString(tokenHash, 'tokenHash');
    if (!['verify_email', 'reset_password'].includes(purpose)) throw new Error(`未知 token 用途：${purpose}`);
    const ts = currentTime();

    return transaction(db, () => {
      db.prepare(`
        UPDATE email_tokens SET used_at = ?
        WHERE tenant_id = ? AND user_id = ? AND purpose = ? AND used_at IS NULL
      `).run(ts, tenantId, userId, purpose);
      const id = randomUUID();
      db.prepare(`
        INSERT INTO email_tokens (id, tenant_id, user_id, purpose, token_hash, created_at, expires_at, used_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, tenantId, userId, purpose, tokenHash, ts, Number(expiresAt));
      return { ok: true, id, createdAt: ts };
    });
  }

  function getLatestEmailToken({ tenantId = DEFAULT_TENANT_ID, userId, purpose } = {}) {
    requireString(userId, 'userId');
    requireString(purpose, 'purpose');
    const row = db.prepare(`
      SELECT * FROM email_tokens
      WHERE tenant_id = ? AND user_id = ? AND purpose = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(tenantId, userId, purpose);
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      purpose: row.purpose,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      usedAt: row.used_at ?? null,
    };
  }

  function consumeEmailToken({ tenantId = DEFAULT_TENANT_ID, purpose, tokenHash } = {}) {
    requireString(purpose, 'purpose');
    requireString(tokenHash, 'tokenHash');
    const at = currentTime();

    return transaction(db, () => {
      const row = db.prepare(`
        SELECT * FROM email_tokens WHERE tenant_id = ? AND purpose = ? AND token_hash = ?
      `).get(tenantId, purpose, tokenHash);
      if (!row || row.used_at !== null) return { ok: false, reason: 'INVALID_TOKEN' };
      if (row.expires_at <= at) {
        db.prepare('UPDATE email_tokens SET used_at = ? WHERE id = ?').run(at, row.id);
        return { ok: false, reason: 'EXPIRED_TOKEN' };
      }
      db.prepare('UPDATE email_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(at, row.id);
      return { ok: true, userId: row.user_id };
    });
  }

  function recordLoginAttempt({
    tenantId = DEFAULT_TENANT_ID,
    email,
    ip = '',
    success = false,
  } = {}) {
    const normalized = normalizeEmail(email);
    const at = currentTime();
    db.prepare('DELETE FROM login_attempts WHERE tenant_id = ? AND attempted_at < ?')
      .run(tenantId, at - 24 * 3600 * 1000);
    db.prepare(`
      INSERT INTO login_attempts (tenant_id, email, ip, success, attempted_at) VALUES (?, ?, ?, ?, ?)
    `).run(tenantId, normalized, String(ip ?? ''), success ? 1 : 0, at);
    return { ok: true };
  }

  function countRecentFailures({ tenantId = DEFAULT_TENANT_ID, email, ip = '', since } = {}) {
    const normalized = normalizeEmail(email);
    const from = Number(since);
    const byEmail = db.prepare(`
      SELECT COUNT(*) AS count, MIN(attempted_at) AS oldest_at
      FROM login_attempts
      WHERE tenant_id = ? AND email = ? AND success = 0 AND attempted_at >= ?
    `).get(tenantId, normalized, from);
    const byIp = ip
      ? db.prepare(`
          SELECT COUNT(*) AS count, MIN(attempted_at) AS oldest_at
          FROM login_attempts
          WHERE tenant_id = ? AND ip = ? AND success = 0 AND attempted_at >= ?
        `).get(tenantId, String(ip), from)
      : { count: 0, oldest_at: null };
    return {
      byEmail: { count: Number(byEmail.count), oldestAt: byEmail.oldest_at ?? null },
      byIp: { count: Number(byIp.count), oldestAt: byIp.oldest_at ?? null },
    };
  }

  function clearLoginFailures({ tenantId = DEFAULT_TENANT_ID, email } = {}) {
    const normalized = normalizeEmail(email);
    const result = db.prepare(`
      DELETE FROM login_attempts WHERE tenant_id = ? AND email = ? AND success = 0
    `).run(tenantId, normalized);
    return result.changes;
  }

  function stats() {
    const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    return {
      tenants: count('tenants'),
      users: count('users'),
      connections: count('connections'),
      conversations: count('conversations'),
      messages: count('messages'),
      events: count('event_log'),
      commands: count('commands'),
      outbox: count('outbox'),
      sessions: count('sessions'),
      loginAttempts: count('login_attempts'),
    };
  }

  // 换绑后账号 id 会变，旧连接下的会话会变成「孤儿」。
  // 这里把它们并回当前唯一在用的那条连接（同一个对方合并成一条会话），
  // 历史消息因此不会丢，也不会在收件箱里出现重复条目。
  function mergeOrphanedConnections({
    tenantId = DEFAULT_TENANT_ID,
    userId = DEFAULT_USER_ID,
    providerId,
    accountIds = [],
  } = {}) {
    requireString(providerId, 'providerId');
    const configured = [...new Set(accountIds)];
    const connections = db.prepare(`
      SELECT id, account_id FROM connections WHERE tenant_id = ? AND provider_id = ?
    `).all(tenantId, providerId);
    const live = connections.filter((row) => configured.includes(row.account_id));
    const orphans = connections.filter((row) => !configured.includes(row.account_id));

    if (orphans.length === 0) {
      return { ok: true, merged: 0, connections: 0, skipped: 'NOTHING_TO_DO' };
    }
    // 只有一个当前账号才能安全判断旧会话并到哪个连接。
    if (configured.length !== 1 || live.length > 1) {
      return { ok: true, merged: 0, connections: 0, skipped: 'AMBIGUOUS' };
    }

    // 新账号还没收到过消息时没有 connection；先建目标连接，否则无法并入。
    const target = live.length === 1
      ? live[0].id
      : ensureConnection({
        tenantId,
        userId,
        providerId,
        accountId: configured[0],
      }).id;
    return transaction(db, () => {
      let merged = 0;
      let connections = 0;

      for (const orphan of orphans) {
        const conversations = db.prepare(`
          SELECT id, kind, native_id, thread_id FROM conversations WHERE tenant_id = ? AND connection_id = ?
        `).all(tenantId, orphan.id);

        for (const conversation of conversations) {
          const existing = db.prepare(`
            SELECT id FROM conversations
            WHERE tenant_id = ? AND connection_id = ? AND kind = ? AND native_id = ? AND thread_id = ?
          `).get(tenantId, target, conversation.kind, conversation.native_id, conversation.thread_id);

          if (!existing) {
            db.prepare('UPDATE conversations SET connection_id = ? WHERE id = ?').run(target, conversation.id);
            db.prepare('UPDATE event_log SET connection_id = ? WHERE tenant_id = ? AND conversation_id = ?')
              .run(target, tenantId, conversation.id);
          } else {
            // 同一对方已经在新连接下有会话：把消息改挂过去，
            // 重复的（native_id 相同）直接丢弃，避免撞 UNIQUE 约束。
            const taken = new Set(db.prepare(`
              SELECT native_id FROM messages WHERE tenant_id = ? AND conversation_id = ?
            `).all(tenantId, existing.id).map((row) => row.native_id));
            const messages = db.prepare(`
              SELECT id, native_id FROM messages WHERE tenant_id = ? AND conversation_id = ?
            `).all(tenantId, conversation.id);
            for (const message of messages) {
              if (message.native_id !== null && taken.has(message.native_id)) {
                db.prepare('DELETE FROM messages WHERE id = ?').run(message.id);
              } else {
                db.prepare('UPDATE messages SET conversation_id = ? WHERE id = ?').run(existing.id, message.id);
                taken.add(message.native_id);
              }
            }
            db.prepare('UPDATE event_log SET conversation_id = ?, connection_id = ? WHERE tenant_id = ? AND conversation_id = ?')
              .run(existing.id, target, tenantId, conversation.id);
            db.prepare('DELETE FROM conversations WHERE id = ?').run(conversation.id);
          }
          merged += 1;
        }

        // 换绑前已排队但还没发出去的命令，也要挂到新连接，否则会报「未知账号」。
        db.prepare('UPDATE outbox SET connection_id = ? WHERE tenant_id = ? AND connection_id = ?')
          .run(target, tenantId, orphan.id);

        const left = db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE tenant_id = ? AND connection_id = ?')
          .get(tenantId, orphan.id).n;
        if (left === 0) {
          db.prepare('DELETE FROM inbox_events WHERE tenant_id = ? AND connection_id = ?').run(tenantId, orphan.id);
          db.prepare('DELETE FROM sync_cursors WHERE tenant_id = ? AND connection_id = ?').run(tenantId, orphan.id);
          db.prepare('DELETE FROM connections WHERE id = ?').run(orphan.id);
          connections += 1;
        }
      }

      return { ok: true, merged, connections };
    });
  }

  function close() {
    db.close();
  }

  // 默认租户/用户，便于本地开发和测试；已存在时不能覆盖（首个注册账号可能已接管）。
  upsertTenant({ id: DEFAULT_TENANT_ID, name: 'Default' });
  ensureSeedUser({ id: DEFAULT_USER_ID, tenantId: DEFAULT_TENANT_ID, email: 'default@local', displayName: 'Default' });

  return {
    path,
    schemaVersion,
    close,
    mergeOrphanedConnections,
    upsertTenant,
    getTenant,
    upsertUser,
    getUser,
    createUser,
    claimDefaultUser,
    getUserById,
    countAuthUsers,
    getUserByEmail,
    setUserPassword,
    markEmailVerified,
    activatePendingUser,
    setUserStatus,
    createSession,
    getSessionByTokenHash,
    listSessions,
    touchSession,
    setSessionCsrf,
    revokeSession,
    revokeAllSessions,
    createEmailToken,
    getLatestEmailToken,
    consumeEmailToken,
    recordLoginAttempt,
    countRecentFailures,
    clearLoginFailures,
    ensureConnection,
    getConnection,
    getConnectionByAccount,
    ensureConversation,
    getConversationById,
    recordInbound,
    recordOutbound,
    recordEvent,
    pruneEvents,
    listConversations,
    listConversationSummaries,
    setConversationPeerName,
    listConversationsMissingPeerName,
    listMessages,
    getMessageById,
    findQuotedMessage,
    findSenderOpenDingTalkId,
    updateSenderName,
    listConversationSenders,
    listEvents,
    latestEventCursor,
    saveCursor,
    getCursor,
    enqueueCommand,
    findCommandReplay,
    getCommand,
    listOutbox,
    claimOutbox,
    completeAttempt,
    stats,
  };
}
