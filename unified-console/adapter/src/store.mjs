// SQLite persistence for the adapter (node:sqlite, file runtime/console.db).
// All methods are synchronous; the store is a single-process singleton.

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { toCid } from './ids.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS id_map (
  kind TEXT NOT NULL,
  cid INTEGER NOT NULL,
  uuid TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, cid)
);
CREATE UNIQUE INDEX IF NOT EXISTS id_map_kind_uuid ON id_map(kind, uuid);

CREATE TABLE IF NOT EXISTS bindings (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  account_id TEXT,
  mode TEXT,
  pipeline_id TEXT,
  bot_id TEXT,
  kb_ids TEXT,
  provider TEXT,
  system_prompt TEXT,
  min_interval_ms INTEGER,
  skip_if_human_replied INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bindings_channel_account ON bindings(channel_id, account_id);

-- 关键词自动回复规则：按渠道/账号生效，用户消息命中触发词时发送固定回复。
-- 同一渠道/账号可以有多条规则，故与 bindings（渠道→智能体）分表存储。
CREATE TABLE IF NOT EXISTS auto_reply_rules (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  account_id TEXT,
  match_mode TEXT NOT NULL DEFAULT 'contains',
  keywords TEXT NOT NULL,
  reply_text TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auto_reply_rules_channel_account
  ON auto_reply_rules(channel_id, account_id);

CREATE TABLE IF NOT EXISTS conversation_overrides (
  conversation_uuid TEXT PRIMARY KEY,
  mode TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_state (
  conversation_uuid TEXT PRIMARY KEY,
  status TEXT,
  priority TEXT,
  updated_at INTEGER NOT NULL
);

-- 会话已读/未读状态（控制台「未处理」= 未读会话）。
-- last_read_at 为毫秒时间戳；marked_unread=1 表示用户手动「标记为未读」。
CREATE TABLE IF NOT EXISTS conversation_read_state (
  conversation_uuid TEXT PRIMARY KEY,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  marked_unread INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  conversation_uuid TEXT,
  message_uuid TEXT,
  native_id TEXT,
  rule_id TEXT,
  provider TEXT,
  ok INTEGER,
  latency_ms INTEGER,
  input TEXT,
  output TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS ai_events_at ON ai_events(at);
CREATE INDEX IF NOT EXISTS ai_events_conversation ON ai_events(conversation_uuid, at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- 知识库文件的原始显示名。SkyBot 内核的 file_name 是内部对象存储路径
-- （v1/.../<hash>.docx）；统一控制台上传时在这里记录用户选择的原始文件名，
-- 文件列表接口据此给行回填 display_name。
CREATE TABLE IF NOT EXISTS kb_file_names (
  kb_uuid TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kb_uuid, storage_key)
);
`;

const OVERRIDE_MODES = new Set(['off', 'auto', 'suggest']);
const RULE_DEFAULTS = {
  mode: 'off',
  pipelineId: null,
  botId: null,
  kbIds: [],
  provider: 'mock',
  systemPrompt: null,
  minIntervalMs: 1500,
  skipIfHumanReplied: true,
};

function nowMs() {
  return Date.now();
}

function toIso(value) {
  const ms = Number(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function normalizeAccountId(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

function normalizeKbIds(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return [];
  if (Array.isArray(value)) return value.filter((item) => item !== null && item !== undefined).map(String);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Fall back to a comma-separated list.
    }
    return trimmed.split(',').map((item) => item.trim()).filter(Boolean);
  }
  return [String(value)];
}

function normalizeBoolean(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0' || lower === '') return false;
  }
  return Boolean(value);
}

function normalizeInterval(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.trunc(number);
}

function toText(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Non-empty scalar → string key; objects/booleans/empty values → null. */
function toScalarKey(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return String(value);
  return null;
}

function ruleFromRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    channelId: row.channel_id,
    accountId: row.account_id ?? null,
    mode: row.mode ?? 'off',
    pipelineId: row.pipeline_id ?? null,
    botId: row.bot_id ?? null,
    kbIds: normalizeKbIds(row.kb_ids) ?? [],
    provider: row.provider ?? 'mock',
    systemPrompt: row.system_prompt ?? null,
    minIntervalMs: row.min_interval_ms === null || row.min_interval_ms === undefined
      ? null
      : Number(row.min_interval_ms),
    skipIfHumanReplied: row.skip_if_human_replied === null || row.skip_if_human_replied === undefined
      ? null
      : Boolean(row.skip_if_human_replied),
    updatedAt: toIso(row.updated_at),
  };
}

function autoReplyRuleFromRow(row) {
  if (!row) return null;
  let keywords = [];
  try {
    const parsed = JSON.parse(row.keywords ?? '[]');
    if (Array.isArray(parsed)) keywords = parsed.map(String);
  } catch {
    keywords = [];
  }
  return {
    id: row.id,
    channelId: row.channel_id,
    accountId: row.account_id ?? null,
    matchMode: row.match_mode === 'exact' ? 'exact' : 'contains',
    keywords,
    replyText: row.reply_text ?? '',
    enabled: row.enabled === null || row.enabled === undefined ? true : Boolean(row.enabled),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function eventFromRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    at: toIso(row.at),
    conversationId: row.conversation_uuid ?? null,
    messageId: row.message_uuid ?? null,
    nativeId: row.native_id ?? null,
    ruleId: row.rule_id ?? null,
    provider: row.provider ?? null,
    ok: row.ok === null || row.ok === undefined ? null : Boolean(row.ok),
    latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    input: row.input ?? null,
    output: row.output ?? null,
    error: row.error ?? null,
  };
}

/**
 * Open (and initialize) the adapter store.
 * @param {string} runtimeDir directory that holds console.db
 */
export function openStore(runtimeDir) {
  const directory = path.resolve(runtimeDir);
  mkdirSync(directory, { recursive: true });
  const dbPath = path.join(directory, 'console.db');
  const db = new DatabaseSync(dbPath);

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  // 迁移：老库的 ai_events 没有 native_id。列已存在时 ALTER 会抛错，忽略即可。
  try {
    const columns = db.prepare('PRAGMA table_info(ai_events)').all().map((row) => String(row.name));
    if (!columns.includes('native_id')) {
      db.exec('ALTER TABLE ai_events ADD COLUMN native_id TEXT');
    }
  } catch {
    // 表不存在（SCHEMA 已保证会建）或并发迁移：随后按需退化。
  }
  db.exec('CREATE INDEX IF NOT EXISTS ai_events_native ON ai_events(native_id)');

  let closed = false;
  const stmt = (sql) => db.prepare(sql);

  function ensureOpen() {
    if (closed) throw new Error('store is closed');
  }

  const store = {
    dbPath,
    runtimeDir: directory,

    /** Return (and persist on first use) the numeric id for a UUID. */
    idMap(kind, uuid) {
      ensureOpen();
      if (typeof kind !== 'string' || !kind) throw new TypeError('idMap(kind, uuid): kind must be a non-empty string');
      if (typeof uuid !== 'string' || !uuid) throw new TypeError('idMap(kind, uuid): uuid must be a non-empty string');
      const cid = toCid(uuid);

      const byCid = stmt('SELECT uuid FROM id_map WHERE kind = ? AND cid = ?').get(kind, cid);
      if (byCid) {
        if (byCid.uuid !== uuid) {
          const error = new Error(`id_map collision for kind=${kind} cid=${cid}`);
          error.code = 'ID_COLLISION';
          throw error;
        }
        return cid;
      }

      // Reuse an existing mapping created by an older hash if present.
      const byUuid = stmt('SELECT cid FROM id_map WHERE kind = ? AND uuid = ?').get(kind, uuid);
      if (byUuid) return Number(byUuid.cid);

      stmt('INSERT INTO id_map (kind, cid, uuid, updated_at) VALUES (?, ?, ?, ?)').run(
        kind,
        cid,
        uuid,
        nowMs(),
      );
      return cid;
    },

    /** Return the UUID for (kind, cid), or null. */
    uuidOf(kind, cid) {
      ensureOpen();
      const numeric = Number(cid);
      if (!Number.isFinite(numeric)) return null;
      const row = stmt('SELECT uuid FROM id_map WHERE kind = ? AND cid = ?').get(kind, numeric);
      return row?.uuid ?? null;
    },

    /** All binding rules, newest first. */
    listBindings() {
      ensureOpen();
      return stmt('SELECT * FROM bindings ORDER BY updated_at DESC, id ASC').all().map(ruleFromRow);
    },

    /** Rule for (channelId, accountId) or null. accountId may be null. */
    getBinding(channelId, accountId) {
      ensureOpen();
      const row = stmt('SELECT * FROM bindings WHERE channel_id = ? AND account_id IS ?').get(
        channelId,
        normalizeAccountId(accountId),
      );
      return ruleFromRow(row);
    },

    /**
     * Upsert a binding by (channelId, accountId). Missing fields keep their
     * existing value (or documented defaults when the rule is new).
     * Returns the complete rule.
     */
    upsertBinding(rule = {}) {
      ensureOpen();
      if (!rule || typeof rule !== 'object') throw new TypeError('upsertBinding(rule): rule must be an object');
      const channelId = rule.channelId ?? rule.channel_id;
      if (typeof channelId !== 'string' || !channelId) {
        throw new TypeError('upsertBinding(rule): channelId is required');
      }
      const accountId = normalizeAccountId(rule.accountId ?? rule.account_id);
      const existing = store.getBinding(channelId, accountId);
      const base = existing ?? { ...RULE_DEFAULTS, id: null };
      const updatedAt = nowMs();

      const mode = rule.mode ?? base.mode ?? 'off';
      const pipelineId = rule.pipelineId !== undefined ? rule.pipelineId : base.pipelineId;
      const botId = rule.botId !== undefined ? rule.botId : base.botId;
      const kbIds = normalizeKbIds(rule.kbIds) ?? base.kbIds ?? [];
      // A rule bound to a SkyBot pipeline always answers through that
      // pipeline, regardless of any legacy provider value. Normalise it so
      // the stored row agrees with what the engine will do.
      const provider = pipelineId
        ? 'pipeline'
        : (rule.provider !== undefined ? rule.provider : base.provider);
      const systemPrompt = rule.systemPrompt !== undefined ? rule.systemPrompt : base.systemPrompt;
      const minIntervalMs = normalizeInterval(rule.minIntervalMs);
      const skipIfHumanReplied = normalizeBoolean(rule.skipIfHumanReplied);

      const id = existing ? existing.id : (rule.id ? String(rule.id) : randomUUID());

      if (existing) {
        stmt(
          `UPDATE bindings SET
             account_id = ?, mode = ?, pipeline_id = ?, bot_id = ?, kb_ids = ?,
             provider = ?, system_prompt = ?, min_interval_ms = ?,
             skip_if_human_replied = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          accountId,
          mode,
          pipelineId,
          botId,
          JSON.stringify(kbIds),
          provider,
          systemPrompt,
          minIntervalMs !== undefined ? minIntervalMs : base.minIntervalMs,
          skipIfHumanReplied !== undefined
            ? (skipIfHumanReplied === null ? null : (skipIfHumanReplied ? 1 : 0))
            : (base.skipIfHumanReplied === null ? null : (base.skipIfHumanReplied ? 1 : 0)),
          updatedAt,
          id,
        );
      } else {
        const initialMin = minIntervalMs !== undefined ? minIntervalMs : RULE_DEFAULTS.minIntervalMs;
        const initialSkip = skipIfHumanReplied !== undefined && skipIfHumanReplied !== null
          ? (skipIfHumanReplied ? 1 : 0)
          : (RULE_DEFAULTS.skipIfHumanReplied ? 1 : 0);
        stmt(
          `INSERT INTO bindings
             (id, channel_id, account_id, mode, pipeline_id, bot_id, kb_ids,
              provider, system_prompt, min_interval_ms, skip_if_human_replied, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          channelId,
          accountId,
          mode,
          pipelineId ?? null,
          botId ?? null,
          JSON.stringify(kbIds),
          provider ?? null,
          systemPrompt ?? null,
          initialMin,
          initialSkip,
          updatedAt,
        );
      }

      return store.getBinding(channelId, accountId);
    },

    deleteBinding(id) {
      ensureOpen();
      if (!id) return false;
      const result = stmt('DELETE FROM bindings WHERE id = ?').run(String(id));
      return Number(result.changes) > 0;
    },

    /** 关键词自动回复规则（按更新时间倒序）。 */
    listAutoReplyRules() {
      ensureOpen();
      return stmt('SELECT * FROM auto_reply_rules ORDER BY updated_at DESC, id ASC')
        .all()
        .map(autoReplyRuleFromRow);
    },

    getAutoReplyRule(id) {
      ensureOpen();
      if (!id) return null;
      return autoReplyRuleFromRow(
        stmt('SELECT * FROM auto_reply_rules WHERE id = ?').get(String(id)),
      );
    },

    createAutoReplyRule(rule = {}) {
      ensureOpen();
      if (!rule || typeof rule !== 'object') {
        throw new TypeError('createAutoReplyRule(rule): rule must be an object');
      }
      const channelId = typeof rule.channelId === 'string' ? rule.channelId.trim() : '';
      if (!channelId) {
        throw new TypeError('createAutoReplyRule(rule): channelId is required');
      }
      const id = rule.id ? String(rule.id) : randomUUID();
      const now = nowMs();
      stmt(
        `INSERT INTO auto_reply_rules
           (id, channel_id, account_id, match_mode, keywords, reply_text, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        channelId,
        normalizeAccountId(rule.accountId),
        rule.matchMode === 'exact' ? 'exact' : 'contains',
        JSON.stringify(Array.isArray(rule.keywords) ? rule.keywords : []),
        String(rule.replyText ?? ''),
        rule.enabled === false ? 0 : 1,
        now,
        now,
      );
      return store.getAutoReplyRule(id);
    },

    /** 部分更新关键词自动回复规则；规则不存在时返回 null。 */
    updateAutoReplyRule(id, patch = {}) {
      ensureOpen();
      const existing = store.getAutoReplyRule(id);
      if (!existing) return null;
      if (!patch || typeof patch !== 'object') return existing;
      const next = {
        channelId: patch.channelId !== undefined ? String(patch.channelId).trim() : existing.channelId,
        accountId: patch.accountId !== undefined
          ? normalizeAccountId(patch.accountId)
          : existing.accountId,
        matchMode: patch.matchMode !== undefined
          ? (patch.matchMode === 'exact' ? 'exact' : 'contains')
          : existing.matchMode,
        keywords: Array.isArray(patch.keywords) ? patch.keywords.map(String) : existing.keywords,
        replyText: patch.replyText !== undefined ? String(patch.replyText) : existing.replyText,
        enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled,
      };
      stmt(
        `UPDATE auto_reply_rules SET
           channel_id = ?, account_id = ?, match_mode = ?, keywords = ?,
           reply_text = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        next.channelId,
        next.accountId,
        next.matchMode,
        JSON.stringify(next.keywords),
        next.replyText,
        next.enabled ? 1 : 0,
        nowMs(),
        String(id),
      );
      return store.getAutoReplyRule(id);
    },

    deleteAutoReplyRule(id) {
      ensureOpen();
      if (!id) return false;
      const result = stmt('DELETE FROM auto_reply_rules WHERE id = ?').run(String(id));
      return Number(result.changes) > 0;
    },

    getOverride(conversationUuid) {
      ensureOpen();
      const row = stmt(
        'SELECT mode, updated_at FROM conversation_overrides WHERE conversation_uuid = ?',
      ).get(String(conversationUuid));
      return row ? { mode: row.mode ?? 'off', updatedAt: toIso(row.updated_at) } : null;
    },

    setOverride(conversationUuid, mode) {
      ensureOpen();
      if (!conversationUuid) throw new TypeError('setOverride(conversationUuid, mode): conversationUuid is required');
      const normalizedMode = String(mode ?? '').trim();
      if (!OVERRIDE_MODES.has(normalizedMode)) {
        const error = new Error(`非法会话模式：${mode}（可选 off|auto|suggest）`);
        error.code = 'INVALID_MODE';
        throw error;
      }
      stmt(
        `INSERT INTO conversation_overrides (conversation_uuid, mode, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(conversation_uuid) DO UPDATE SET
           mode = excluded.mode,
           updated_at = excluded.updated_at`,
      ).run(String(conversationUuid), normalizedMode, nowMs());
      return store.getOverride(conversationUuid);
    },

    addAiEvent(event = {}) {
      ensureOpen();
      const rawAt = event.at;
      const parsedAt = typeof rawAt === 'string' ? Date.parse(rawAt) : Number(rawAt);
      const at = Number.isFinite(parsedAt) ? parsedAt : Number(rawAt);
      const occurredAt = Number.isFinite(at) ? Math.trunc(at) : nowMs();
      const okValue = normalizeBoolean(event.ok);
      const result = stmt(
        `INSERT INTO ai_events
           (at, conversation_uuid, message_uuid, native_id, rule_id, provider, ok, latency_ms, input, output, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        occurredAt,
        event.conversationUuid ?? event.conversation_uuid ?? null,
        event.messageUuid ?? event.message_uuid ?? null,
        event.nativeId ?? event.native_id ?? null,
        event.ruleId ?? event.rule_id ?? null,
        event.provider ?? null,
        okValue === undefined || okValue === null ? null : (okValue ? 1 : 0),
        (() => {
          const value = Number(event.latencyMs ?? event.latency_ms);
          return Number.isFinite(value) ? Math.trunc(value) : null;
        })(),
        toText(event.input),
        toText(event.output),
        event.error ?? null,
      );
      return Number(result.lastInsertRowid);
    },

    listAiEvents({ limit = 50, offset = 0, conversationId } = {}) {
      ensureOpen();
      const numericLimit = Number(limit);
      const safeLimit = Number.isFinite(numericLimit)
        ? Math.min(500, Math.max(1, Math.trunc(numericLimit)))
        : 50;
      const numericOffset = Number(offset);
      const safeOffset = Number.isFinite(numericOffset)
        ? Math.max(0, Math.trunc(numericOffset))
        : 0;
      if (conversationId) {
        return stmt(
          'SELECT * FROM ai_events WHERE conversation_uuid = ? ORDER BY at DESC, id DESC LIMIT ? OFFSET ?',
        ).all(String(conversationId), safeLimit, safeOffset).map(eventFromRow);
      }
      return stmt('SELECT * FROM ai_events ORDER BY at DESC, id DESC LIMIT ? OFFSET ?')
        .all(safeLimit, safeOffset)
        .map(eventFromRow);
    },

    countAiEvents({ conversationId } = {}) {
      ensureOpen();
      if (conversationId) {
        const row = stmt(
          'SELECT COUNT(*) AS count FROM ai_events WHERE conversation_uuid = ?',
        ).get(String(conversationId));
        return Number(row?.count ?? 0);
      }
      const row = stmt('SELECT COUNT(*) AS count FROM ai_events').get();
      return Number(row?.count ?? 0);
    },

    /**
     * The most recent audit row for one inbound message, matched by platform
     * (`nativeId`) first and then by AMS message uuid. Both lookups use an
     * index, so de-duplication no longer depends on a 500-row page.
     *
     * @param {{nativeId?: string|null, messageUuid?: string|null, messageId?: string|null}} identity
     */
    findAiEvent({ nativeId, messageUuid, messageId } = {}) {
      ensureOpen();
      const native = toScalarKey(nativeId);
      if (native) {
        const row = stmt('SELECT * FROM ai_events WHERE native_id = ? ORDER BY at DESC, id DESC LIMIT 1')
          .get(native);
        if (row) return eventFromRow(row);
      }
      const uuid = toScalarKey(messageUuid ?? messageId);
      if (uuid) {
        const row = stmt('SELECT * FROM ai_events WHERE message_uuid = ? ORDER BY at DESC, id DESC LIMIT 1')
          .get(uuid);
        if (row) return eventFromRow(row);
      }
      return null;
    },

    getSetting(key, fallback = null) {
      ensureOpen();
      const row = stmt('SELECT value FROM settings WHERE key = ?').get(String(key));
      if (!row) return fallback;
      try {
        return JSON.parse(row.value);
      } catch {
        return row.value;
      }
    },

    setSetting(key, value) {
      ensureOpen();
      const text = value === undefined ? 'null' : JSON.stringify(value);
      stmt(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(key), text);
      return value;
    },

    getConversationState(conversationUuid) {
      ensureOpen();
      const row = stmt(
        'SELECT status, priority, updated_at FROM conversation_state WHERE conversation_uuid = ?',
      ).get(String(conversationUuid));
      if (!row) return null;
      return {
        conversationUuid: String(conversationUuid),
        status: row.status ?? 'open',
        priority: row.priority ?? null,
        updatedAt: toIso(row.updated_at),
      };
    },

    setConversationState(conversationUuid, patch = {}) {
      ensureOpen();
      if (!conversationUuid) {
        throw new TypeError('setConversationState(conversationUuid, patch): conversationUuid is required');
      }
      const uuid = String(conversationUuid);
      const current = store.getConversationState(uuid);
      const status = patch.status !== undefined ? patch.status : (current?.status ?? 'open');
      const priority = patch.priority !== undefined ? patch.priority : (current?.priority ?? null);
      stmt(
        `INSERT INTO conversation_state (conversation_uuid, status, priority, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(conversation_uuid) DO UPDATE SET
           status = excluded.status,
           priority = excluded.priority,
           updated_at = excluded.updated_at`,
      ).run(uuid, status ?? null, priority ?? null, nowMs());
      return store.getConversationState(uuid);
    },

    /**
     * 会话已读状态。
     *
     * 没有记录时返回 lastReadAt=0（从未标记已读）：适配层据此把「最后一条消息
     * 是入站」的历史会话也算作未读，直到用户打开会话或手动标记已读。
     */
    getConversationReadState(conversationUuid) {
      ensureOpen();
      const uuid = String(conversationUuid);
      const row = stmt(
        'SELECT last_read_at, marked_unread FROM conversation_read_state WHERE conversation_uuid = ?',
      ).get(uuid);
      if (!row) {
        return { conversationUuid: uuid, lastReadAt: 0, markedUnread: false };
      }
      return {
        conversationUuid: uuid,
        lastReadAt: Number(row.last_read_at) || 0,
        markedUnread: row.marked_unread === 1,
      };
    },

    /** 打开会话/手动标记已读：记录已读时间并清除手动未读标记。 */
    markConversationRead(conversationUuid, at = nowMs()) {
      ensureOpen();
      if (!conversationUuid) {
        throw new TypeError('markConversationRead(conversationUuid, at): conversationUuid is required');
      }
      const uuid = String(conversationUuid);
      const readAt = Number.isFinite(Number(at)) ? Number(at) : nowMs();
      stmt(
        `INSERT INTO conversation_read_state
           (conversation_uuid, last_read_at, marked_unread, updated_at)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(conversation_uuid) DO UPDATE SET
           last_read_at = excluded.last_read_at,
           marked_unread = 0,
           updated_at = excluded.updated_at`,
      ).run(uuid, readAt, nowMs());
      return store.getConversationReadState(uuid);
    },

    /** 手动标记未读：保留已读时间，但强制显示为未读直到下次标记已读。 */
    markConversationUnread(conversationUuid, at = nowMs()) {
      ensureOpen();
      if (!conversationUuid) {
        throw new TypeError('markConversationUnread(conversationUuid, at): conversationUuid is required');
      }
      const uuid = String(conversationUuid);
      const readAt = Number.isFinite(Number(at)) ? Number(at) : nowMs();
      const current = store.getConversationReadState(uuid);
      stmt(
        `INSERT INTO conversation_read_state
           (conversation_uuid, last_read_at, marked_unread, updated_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(conversation_uuid) DO UPDATE SET
           last_read_at = excluded.last_read_at,
           marked_unread = 1,
           updated_at = excluded.updated_at`,
      ).run(uuid, Number(current?.lastReadAt) || readAt, nowMs());
      return store.getConversationReadState(uuid);
    },

    /** 记录一次知识库上传的原始文件名（key 为内核存储句柄 file_id）。 */
    rememberKbFileName(kbUuid, storageKey, displayName) {
      ensureOpen();
      const kb = String(kbUuid ?? '').trim();
      const key = String(storageKey ?? '').trim();
      const name = String(displayName ?? '').trim();
      if (!kb || !key || !name) {
        throw new TypeError(
          'rememberKbFileName(kbUuid, storageKey, displayName): all arguments are required',
        );
      }
      stmt(
        `INSERT INTO kb_file_names (kb_uuid, storage_key, display_name, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(kb_uuid, storage_key) DO UPDATE SET
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      ).run(kb, key, name, nowMs());
      return { kbUuid: kb, storageKey: key, displayName: name };
    },

    /** 返回某知识库的 {storageKey: displayName} 映射。 */
    getKbFileNames(kbUuid) {
      ensureOpen();
      const kb = String(kbUuid ?? '').trim();
      if (!kb) return {};
      const rows = stmt(
        'SELECT storage_key, display_name FROM kb_file_names WHERE kb_uuid = ?',
      ).all(kb);
      const names = {};
      for (const row of rows) names[row.storage_key] = row.display_name;
      return names;
    },

    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };

  return store;
}

export default openStore;
