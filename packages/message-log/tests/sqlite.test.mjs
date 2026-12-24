// SQLite 专项测试：文件库持久化、DDL 一致性、WAL 与导出工厂。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  createMemoryLogStore,
  createMessageLog,
  createPostgresLogStore,
  createSqliteLogStore,
  createMessageLogFromConfig,
  buildMessageLogEntry,
  sanitizeLogEntry,
  createMemoryLogStore as memoryFactory,
} from '../index.js';

const NOW = Date.UTC(2026, 11, 16, 8, 0, 0);

test('导出接口完整：必需工厂/构建/脱敏函数与统一日志对象方法', async () => {
  for (const fn of [
    createMessageLog,
    createMessageLogFromConfig,
    createMemoryLogStore,
    createSqliteLogStore,
    createPostgresLogStore,
    buildMessageLogEntry,
    sanitizeLogEntry,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  assert.equal(memoryFactory, createMemoryLogStore);

  const memory = createMemoryLogStore({ now: () => NOW });
  for (const method of ['init', 'record', 'flush', 'query', 'count', 'prune', 'close', 'stats']) {
    assert.equal(typeof memory[method], 'function', `缺少方法 ${method}`);
  }
  assert.equal(memory.apiVersion, '1.0');
  assert.equal(memory.backend, 'memory');
  await memory.init();
  const entry = buildMessageLogEntry({
    provider: { id: 'http' },
    accountId: 'account_a',
    accessType: 'webhook',
    draft: { messageId: 'msg_export_01', messageStr: 'export check' },
    now: NOW,
  });
  assert.equal(memory.record(entry).ok, true);
  assert.equal((await memory.query({ channelId: 'http' })).length, 1);
  await memory.close();

  const sqlite = createSqliteLogStore({ path: ':memory:' });
  for (const method of ['init', 'record', 'flush', 'query', 'count', 'prune', 'close', 'stats']) {
    assert.equal(typeof sqlite[method], 'function', `缺少方法 ${method}`);
  }
  assert.equal(sqlite.backend, 'sqlite');
  await sqlite.init();
  assert.equal(sqlite.record(entry).ok, true);
  assert.equal((await sqlite.query({ channelId: 'http' })).length, 1);
  await sqlite.close();

  assert.throws(
    () => createMessageLog({ backend: 'mysql' }),
    (error) => error.code === 'INVALID_LOG_BACKEND',
  );

  const defaultBackend = createMessageLog({ path: ':memory:' });
  assert.equal(defaultBackend.backend, 'sqlite');
  assert.equal(typeof defaultBackend.record, 'function');
  await defaultBackend.init();
  assert.equal(defaultBackend.record(entry).ok, true);
  assert.equal((await defaultBackend.query({})).length, 1);
  await defaultBackend.close();
});

test('SQLite 文件库：WAL、幂等 DDL、持久化重开与表结构一致', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'allbot-message-log-'));
  const dbPath = join(directory, 'allbot.db');
  try {
    const log = createMessageLog({ backend: 'sqlite', sqlite: { path: dbPath } });
    assert.equal(log.backend, 'sqlite');
    await log.init();
    await log.init();
    const entry = buildMessageLogEntry({
      id: 'log_file_01',
      provider: { id: 'http' },
      accountId: 'account_a',
      accessType: 'webhook',
      draft: {
        messageId: 'msg_file_01',
        messageStr: 'file body',
        sender: { id: 'user_a', name: 'user_a' },
        segments: [{ type: 'text' }],
      },
      now: NOW,
    });
    assert.equal(log.record(entry).ok, true);
    assert.equal(log.record(entry).duplicate, true);
    const rows = await log.query({ channelId: 'http' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].content, 'file body');
    assert.equal(rows[0].viaAdapter, true);
    assert.deepEqual(rows[0].segmentTypes, ['text']);
    assert.deepEqual(rows[0].metadata, {});

    const inspector = new DatabaseSync(dbPath);
    try {
      const journal = inspector.prepare('PRAGMA journal_mode').get();
      assert.equal(String(Object.values(journal)[0]).toLowerCase(), 'wal');
      const columns = inspector.prepare('PRAGMA table_info(message_logs)').all();
      const names = columns.map((column) => column.name);
      assert.deepEqual(names, [
        'id', 'api_version', 'occurred_at', 'created_at', 'direction', 'stage',
        'channel_id', 'account_id', 'access_type', 'via_adapter', 'adapter_type',
        'message_id', 'session_id', 'message_type', 'sender_id', 'sender_name',
        'segment_types', 'content', 'content_length', 'content_hash', 'metadata',
        'status', 'error_code',
      ]);
      const byName = Object.fromEntries(columns.map((column) => [column.name, column]));
      assert.equal(byName.id.pk, 1);
      assert.equal(byName.via_adapter.type, 'INTEGER');
      assert.equal(byName.via_adapter.notnull, 1);
      assert.equal(byName.segment_types.type, 'TEXT');
      assert.equal(byName.segment_types.dflt_value, "'[]'");
      assert.equal(byName.metadata.dflt_value, "'{}'");
      const indexes = inspector.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'message_logs' ORDER BY name",
      ).all().map((row) => row.name).filter((name) => name.startsWith('idx_'));
      assert.deepEqual(indexes, [
        'idx_message_logs_channel_created',
        'idx_message_logs_created_at',
        'idx_message_logs_message_id',
      ]);
      const ddl = inspector.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'message_logs'",
      ).get().sql;
      assert.match(ddl, /api_version TEXT NOT NULL DEFAULT '1\.0'/);
      assert.match(ddl, /via_adapter INTEGER NOT NULL/);
      assert.match(ddl, /segment_types TEXT NOT NULL DEFAULT '\[\]'/);
      assert.match(ddl, /metadata TEXT NOT NULL DEFAULT '\{\}'/);
    } finally {
      inspector.close();
    }
    await log.close();
    await log.close();

    // 关闭后重新打开同一文件，记录仍在且 init 幂等。
    const reopened = createSqliteLogStore({ path: dbPath });
    await reopened.init();
    const persisted = await reopened.query({ messageId: 'msg_file_01' });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, 'log_file_01');
    assert.equal(persisted[0].contentHash.length, 64);
    assert.equal(await reopened.count({ channelId: 'http' }), 1);
    await reopened.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SQLite：文件打开失败时 init 抛错、record 返回失败且统计可观测', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'allbot-message-log-bad-'));
  const badPath = join(directory, 'missing-dir', 'allbot.db');
  try {
    const log = createSqliteLogStore({ path: badPath });
    await assert.rejects(() => log.init());
    const result = log.record({
      id: 'log_bad_01',
      channelId: 'http',
      accountId: 'account_a',
      accessType: 'webhook',
      content: 'x',
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'LOG_WRITE_FAILED');
    assert.equal(typeof result.then, 'undefined');
    const stats = log.stats();
    assert.equal(stats.failed, 1);
    assert.equal(typeof stats.lastError, 'string');
    await log.close();
    await log.close();
    assert.equal(log.record({}).error, 'LOG_CLOSED');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('prune() 未传 before 时使用 retentionDays 默认保留期', async () => {
  const log = createMemoryLogStore({ now: () => NOW, retentionDays: 1 });
  await log.init();
  assert.equal(log.record({
    id: 'log_retention_old',
    channelId: 'retention_channel',
    accountId: 'account_a',
    accessType: 'webhook',
    createdAt: new Date(NOW - 3 * 86400000).toISOString(),
  }).ok, true);
  assert.equal(log.record({
    id: 'log_retention_new',
    channelId: 'retention_channel',
    accountId: 'account_a',
    accessType: 'webhook',
    createdAt: new Date(NOW - 3 * 3600000).toISOString(),
  }).ok, true);
  assert.deepEqual(await log.prune(), { deleted: 1 });
  const rows = await log.query({ channelId: 'retention_channel' });
  assert.deepEqual(rows.map((row) => row.id), ['log_retention_new']);
  await log.close();
});
