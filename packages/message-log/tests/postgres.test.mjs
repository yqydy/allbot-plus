// PostgreSQL 专项测试：迁移/DDL、自动 flush 阈值与定时器、缓冲满、失败重试可观测、注入安全。
// 需要真实 PostgreSQL（ALLBOT_TEST_PG_URL），未设置时明确 skip。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { buildMessageLogEntry, createMessageLog } from '../index.js';
import { createPgClient } from '../src/pg-wire.js';

const NOW = Date.UTC(2026, 11, 16, 8, 0, 0);
const pgUrl = process.env.ALLBOT_TEST_PG_URL;

async function waitFor(check, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

function makeEntry({ id, channelId = 'pg_test_channel', accountId = 'account_a', messageId, content, now = NOW, extra, metadata }) {
  return buildMessageLogEntry({
    id,
    provider: { id: channelId },
    accountId,
    accessType: 'webhook',
    viaAdapter: true,
    adapterType: 'webhook',
    draft: { messageId, messageStr: content },
    extra,
    metadata,
    now,
  });
}

if (!pgUrl) {
  test('[postgres] PG 专项测试跳过：ALLBOT_TEST_PG_URL 未设置', {
    skip: 'ALLBOT_TEST_PG_URL 未设置；最终验收必须连接真实 PostgreSQL 运行',
  }, () => {});
} else {
  async function createPgLog(options = {}) {
    const schema = `ml_pg_${randomBytes(6).toString('hex')}`;
    const admin = createPgClient(pgUrl);
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    let log;
    try {
      log = createMessageLog({
        ...options,
        backend: 'postgres',
        postgres: options.postgres ?? { url: pgUrl },
        schema,
      });
    } catch (error) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
      throw error;
    }
    const cleanup = async () => {
      try {
        await log.close();
      } finally {
        try {
          await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        } finally {
          await admin.close();
        }
      }
    };
    return { log, admin, schema, cleanup };
  }

  test('[postgres] 迁移幂等：表结构/索引/版本记录 001_message_logs 与 PG 版本', async () => {
    const { log, admin, schema, cleanup } = await createPgLog();
    try {
      await log.init();
      await log.init();
      const version = await admin.query(
        'SELECT version() AS version, current_setting(\'server_version\') AS server_version',
      );
      assert.match(version.rows[0].version, /PostgreSQL/);
      assert.match(version.rows[0].server_version, /^\d+/);
      const migration = await admin.query(
        `SELECT version, applied_at FROM "${schema}"."message_log_schema_migrations" ORDER BY version`,
      );
      assert.equal(migration.rows.length, 1);
      assert.equal(migration.rows[0].version, '001_message_logs');
      assert.equal(typeof migration.rows[0].applied_at, 'string');
      assert.ok(!Number.isNaN(Date.parse(migration.rows[0].applied_at)));

      const columns = await admin.query(`
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_schema = '${schema}' AND table_name = 'message_logs'
        ORDER BY ordinal_position
      `);
      const types = Object.fromEntries(columns.rows.map((row) => [row.column_name, row.data_type]));
      assert.equal(columns.rows.length, 23);
      assert.equal(types.via_adapter, 'boolean');
      assert.equal(types.segment_types, 'jsonb');
      assert.equal(types.metadata, 'jsonb');
      assert.equal(types.occurred_at, 'text');
      assert.equal(types.created_at, 'text');
      assert.equal(types.content_length, 'integer');
      assert.equal(types.id, 'text');

      const primaryKey = await admin.query(`
        SELECT a.attname
        FROM pg_index i
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = '"${schema}"."message_logs"'::regclass AND i.indisprimary
      `);
      assert.deepEqual(primaryKey.rows.map((row) => row.attname), ['id']);

      const indexes = await admin.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = '${schema}' ORDER BY indexname`,
      );
      const names = indexes.rows.map((row) => row.indexname);
      for (const name of [
        'idx_message_logs_created_at',
        'idx_message_logs_channel_created',
        'idx_message_logs_message_id',
      ]) {
        assert.ok(names.includes(name), `缺少索引 ${name}`);
      }
    } finally {
      await cleanup();
    }
  });

  test('[postgres] flushBatch 阈值与 flushIntervalMs 定时器自动落库', async () => {
    const batch = await createPgLog({ flushBatch: 3, flushIntervalMs: 60000 });
    try {
      await batch.log.init();
      for (let index = 0; index < 2; index += 1) {
        const result = batch.log.record(makeEntry({
          channelId: 'auto_batch_channel',
          messageId: `msg_batch_auto_0${index}`,
          content: `batch-auto-${index}`,
          now: NOW + index * 1000,
        }));
        assert.equal(result.ok, true);
        assert.equal(result.queued, true);
      }
      assert.equal(batch.log.stats().pending, 2);
      await sleep(60);
      assert.equal(await batch.log.count({ channelId: 'auto_batch_channel' }), 0);
      const third = batch.log.record(makeEntry({
        channelId: 'auto_batch_channel',
        messageId: 'msg_batch_auto_02',
        content: 'batch-auto-2',
        now: NOW + 2000,
      }));
      assert.equal(third.ok, true);
      const visible = await waitFor(async () => {
        const rows = await batch.log.query({ channelId: 'auto_batch_channel' });
        return rows.length === 3 ? rows : null;
      });
      assert.equal(visible.length, 3);
      assert.equal(batch.log.stats().pending, 0);
      assert.deepEqual(
        visible.map((row) => row.messageId),
        ['msg_batch_auto_00', 'msg_batch_auto_01', 'msg_batch_auto_02'],
      );
    } finally {
      await batch.cleanup();
    }

    const timed = await createPgLog({ flushBatch: 100, flushIntervalMs: 40 });
    try {
      await timed.log.init();
      const result = timed.log.record(makeEntry({
        channelId: 'auto_timer_channel',
        messageId: 'msg_timer_01',
        content: 'timer-auto',
      }));
      assert.equal(result.ok, true);
      assert.equal(result.queued, true);
      assert.equal(timed.log.stats().pending, 1);
      const visible = await waitFor(async () => {
        const rows = await timed.log.query({ channelId: 'auto_timer_channel' });
        return rows.length === 1 ? rows : null;
      });
      assert.equal(visible.length, 1);
      assert.equal(visible[0].messageId, 'msg_timer_01');
    } finally {
      await timed.cleanup();
    }
  });

  test('[postgres] close 先 flush 缓冲再关闭连接，记录仍可从外部查询', async () => {
    const { log, admin, schema, cleanup } = await createPgLog({
      flushBatch: 100,
      flushIntervalMs: 60000,
    });
    try {
      await log.init();
      const first = log.record(makeEntry({
        channelId: 'close_flush_channel', messageId: 'msg_close_flush_01', content: 'one',
      }));
      const second = log.record(makeEntry({
        channelId: 'close_flush_channel', messageId: 'msg_close_flush_02', content: 'two', now: NOW + 1000,
      }));
      assert.equal(first.queued, true);
      assert.equal(second.queued, true);
      assert.equal(log.stats().pending, 2);
      await log.close();
      await log.close();
      const result = await admin.query(`
        SELECT COUNT(*) AS n FROM "${schema}"."message_logs"
        WHERE channel_id = 'close_flush_channel'
      `);
      assert.equal(Number(result.rows[0].n), 2);
      assert.equal(log.stats().pending, 0);
    } finally {
      await cleanup();
    }
  });

  test('[postgres] maxBuffer 满返回 LOG_BUFFER_FULL 并计入 dropped/failed', async () => {
    const { log, cleanup } = await createPgLog({
      maxBuffer: 1,
      flushBatch: 50,
      flushIntervalMs: 60000,
    });
    try {
      await log.init();
      const first = makeEntry({
        channelId: 'buffer_channel', messageId: 'msg_buffer_01', content: 'one',
      });
      const second = makeEntry({
        channelId: 'buffer_channel', messageId: 'msg_buffer_02', content: 'two', now: NOW + 1000,
      });
      const accepted = log.record(first);
      assert.equal(accepted.ok, true);
      assert.equal(accepted.queued, true);
      assert.equal(accepted.id, first.id);
      assert.equal(log.stats().pending, 1);
      assert.equal(log.stats().recorded, 1);
      const rejected = log.record(second);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.error, 'LOG_BUFFER_FULL');
      assert.equal(typeof rejected.then, 'undefined');
      const stats = log.stats();
      assert.equal(stats.pending, 1);
      assert.equal(stats.dropped, 1);
      assert.equal(stats.failed, 1);
      assert.equal(stats.lastError, 'LOG_BUFFER_FULL');
      await log.flush();
      assert.equal(log.stats().pending, 0);
      const rows = await log.query({ channelId: 'buffer_channel' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, first.id);
    } finally {
      await cleanup();
    }
  });

  test('[postgres] 批量失败重试后 dropped/failed/lastError 可观测，logger 不泄露密码与正文', async () => {
    const password = 'super-secret-password-example';
    const secretContent = 'secret-content-example';
    const messages = [];
    const logger = { error: (message) => messages.push(String(message)) };
    let insertAttempts = 0;
    const clientFactory = () => ({
      async connect() {},
      async close() {},
      async query(sql) {
        if (/^\s*INSERT\s+INTO/i.test(sql) && sql.includes('"message_logs"')) {
          insertAttempts += 1;
          const error = new Error('injected insert failure');
          error.code = 'PG_QUERY_FAILED';
          throw error;
        }
        return { rows: [], rowCount: 0 };
      },
    });
    const log = createMessageLog({
      backend: 'postgres',
      host: '127.0.0.1',
      port: 1,
      user: 'user_a',
      password,
      database: 'allbot_log_test',
      ssl: 'disable',
      clientFactory,
      logger,
      maxRetries: 1,
      flushBatch: 50,
      flushIntervalMs: 60000,
    });
    try {
      await log.init();
      const first = log.record(makeEntry({
        channelId: 'fail_channel', messageId: 'msg_fail_01', content: secretContent,
      }));
      const second = log.record(makeEntry({
        channelId: 'fail_channel', messageId: 'msg_fail_02', content: secretContent, now: NOW + 1000,
      }));
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      await log.flush();
      assert.equal(insertAttempts, 2);
      const stats = log.stats();
      assert.equal(stats.pending, 0);
      assert.equal(stats.failed, 2);
      assert.equal(stats.dropped, 2);
      assert.equal(stats.lastError, 'PG_QUERY_FAILED');
      assert.equal(messages.length, 1);
      assert.match(messages[0], /PG_QUERY_FAILED/);
      assert.ok(!messages[0].includes(password));
      assert.ok(!messages[0].includes(secretContent));
      assert.ok(!String(stats.lastError).includes(password));
      assert.ok(!String(stats.lastError).includes(secretContent));
    } finally {
      await log.close();
    }
  });

  test('[postgres] 单次失败后重试成功：不计 dropped，最终 COMMIT 一次', async () => {
    let insertAttempts = 0;
    let commits = 0;
    const messages = [];
    const logger = { error: (message) => messages.push(String(message)) };
    const clientFactory = () => ({
      async connect() {},
      async close() {},
      async query(sql) {
        if (/^\s*INSERT\s+INTO/i.test(sql) && sql.includes('"message_logs"')) {
          insertAttempts += 1;
          if (insertAttempts === 1) {
            const error = new Error('injected transient failure');
            error.code = 'PG_QUERY_FAILED';
            throw error;
          }
          return { rows: [], rowCount: 1 };
        }
        if (/^\s*COMMIT\s*$/i.test(sql)) commits += 1;
        return { rows: [], rowCount: 0 };
      },
    });
    const log = createMessageLog({
      backend: 'postgres',
      host: '127.0.0.1',
      port: 1,
      user: 'user_a',
      password: 'pw_example',
      database: 'allbot_log_test',
      ssl: 'disable',
      clientFactory,
      logger,
      maxRetries: 1,
      flushBatch: 50,
      flushIntervalMs: 60000,
    });
    try {
      await log.init();
      // init 的迁移事务也会 COMMIT，这里只统计写入批次。
      commits = 0;
      const result = log.record(makeEntry({
        channelId: 'retry_channel', messageId: 'msg_retry_01', content: 'retry content',
      }));
      assert.equal(result.ok, true);
      await log.flush();
      assert.equal(insertAttempts, 2);
      assert.equal(commits, 1);
      const stats = log.stats();
      assert.equal(stats.recorded, 1);
      assert.equal(stats.failed, 0);
      assert.equal(stats.dropped, 0);
      assert.equal(stats.pending, 0);
      assert.equal(stats.lastError, undefined);
      assert.equal(messages.length, 0);
    } finally {
      await log.close();
    }
  });

  test('[postgres] 过滤器与正文中的引号/SQL 注入字符安全转义', async () => {
    const { log, cleanup } = await createPgLog();
    try {
      await log.init();
      const channelId = "http' OR '1'='1";
      const accountId = "account'); DROP TABLE message_logs; --";
      const messageId = "msg'); DROP TABLE message_logs; --";
      const content = "x'; DROP TABLE message_logs; --";
      const note = "O'Brien \\ path";
      const entry = makeEntry({
        channelId,
        accountId,
        messageId,
        content,
        extra: { note },
      });
      assert.equal(log.record(entry).ok, true);
      await log.flush();

      const rows = await log.query({ channelId });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].channelId, channelId);
      assert.equal(rows[0].accountId, accountId);
      assert.equal(rows[0].messageId, messageId);
      assert.equal(rows[0].content, content);
      assert.equal(rows[0].metadata.note, note);
      assert.equal((await log.query({ channelId: 'http' })).length, 0);
      assert.equal(await log.count({ accountId }), 1);
      assert.equal(await log.count({ messageId }), 1);
      assert.equal((await log.query({})).length, 1);
    } finally {
      await cleanup();
    }
  });
}
