// 同一套日志契约测试：对 memory / SQLite / PostgreSQL 三个后端注册相同用例。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildMessageLogEntry } from '../index.js';

const FIXED_NOW = Date.UTC(2026, 11, 16, 8, 0, 0);

function ids(rows) {
  return rows.map((row) => row.messageId);
}

function makeEntry(overrides = {}) {
  const draft = {
    messageId: overrides.messageId ?? 'msg_example_01',
    messageStr: overrides.messageStr ?? 'hello world',
    timestamp: overrides.timestamp,
    sender: overrides.sender ?? { id: 'user_a', name: 'user_a' },
    segments: overrides.segments ?? [{ type: 'text' }],
    ...(overrides.sessionId !== undefined ? { sessionId: overrides.sessionId } : {}),
    ...(overrides.messageType !== undefined ? { messageType: overrides.messageType } : {}),
  };
  return buildMessageLogEntry({
    id: overrides.id,
    provider: { id: overrides.channelId ?? 'http' },
    accountId: overrides.accountId ?? 'account_a',
    accessType: overrides.accessType ?? 'webhook',
    viaAdapter: overrides.viaAdapter ?? true,
    adapterType: overrides.adapterType === undefined ? 'webhook' : overrides.adapterType,
    direction: overrides.direction,
    stage: overrides.stage,
    status: overrides.status,
    draft,
    extra: overrides.extra,
    now: overrides.now ?? FIXED_NOW,
  });
}

export function registerLogContractTests({ backend, createLog }) {
  test(`[${backend}] 01 init 幂等，空库查询返回空数组`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      await log.init();
      assert.equal(log.apiVersion, '1.0');
      assert.equal(log.backend, backend);
      assert.deepEqual(await log.query({}), []);
      assert.deepEqual(await log.query(), []);
      assert.equal(await log.count({}), 0);
      assert.deepEqual(log.stats(), { recorded: 0, failed: 0, dropped: 0, pending: 0 });
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 02 record 同步返回，字段类型与查询一致`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const entry = makeEntry({
        messageId: 'msg_example_01',
        sessionId: 'session_example_01',
        messageType: 'dm',
        messageStr: 'hello world',
        timestamp: '2026-12-16T07:59:00.000Z',
        segments: [{ type: 'text' }, { type: 'image' }, { type: 'text' }],
        extra: { adapterNote: 'webhook-check', token: 'test-token-example' },
      });
      const result = log.record(entry);
      assert.equal(result.ok, true);
      assert.equal(result.id, entry.id);
      assert.equal(typeof result.then, 'undefined');
      await log.flush();

      const rows = await log.query({ channelId: 'http' });
      assert.equal(rows.length, 1);
      const row = rows[0];
      assert.equal(row.id, entry.id);
      assert.equal(row.apiVersion, '1.0');
      assert.equal(row.messageId, 'msg_example_01');
      assert.equal(row.sessionId, 'session_example_01');
      assert.equal(row.messageType, 'dm');
      assert.equal(row.senderId, 'user_a');
      assert.equal(row.senderName, 'user_a');
      assert.equal(row.accessType, 'webhook');
      assert.equal(row.viaAdapter, true);
      assert.equal(typeof row.viaAdapter, 'boolean');
      assert.equal(row.adapterType, 'webhook');
      assert.deepEqual(row.segmentTypes, ['text', 'image']);
      assert.equal(Array.isArray(row.segmentTypes), true);
      assert.equal(row.metadata.adapterNote, 'webhook-check');
      assert.equal(row.metadata.token, '[REDACTED]');
      assert.equal(typeof row.metadata, 'object');
      assert.equal(Array.isArray(row.metadata), false);
      assert.equal(row.content, 'hello world');
      assert.equal(row.contentLength, 11);
      assert.equal(row.contentHash.length, 64);
      assert.equal(row.direction, 'inbound');
      assert.equal(row.stage, 'ingress');
      assert.equal(row.status, 'received');
      assert.equal(row.occurredAt, '2026-12-16T07:59:00.000Z');
      assert.equal(row.createdAt, new Date(FIXED_NOW).toISOString());
      assert.equal(row.errorCode, null);

      const byMessage = await log.query({ messageId: 'msg_example_01' });
      assert.equal(byMessage.length, 1);
      assert.equal(byMessage[0].id, entry.id);
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 03 普通路径与 RPA 路径记录（viaAdapter/accessType/adapterType）`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const normal = makeEntry({
        channelId: 'http',
        accessType: 'webhook',
        viaAdapter: true,
        adapterType: 'webhook',
        messageId: 'msg_normal_01',
        messageStr: 'normal',
      });
      const rpa = makeEntry({
        channelId: 'wechat_selkies',
        accessType: 'rpa',
        viaAdapter: false,
        adapterType: null,
        messageId: 'msg_rpa_01',
        messageStr: 'rpa',
        now: FIXED_NOW + 1000,
      });
      assert.equal(log.record(normal).ok, true);
      assert.equal(log.record(rpa).ok, true);
      await log.flush();

      const rpaRows = await log.query({ channelId: 'wechat_selkies' });
      assert.equal(rpaRows.length, 1);
      assert.equal(rpaRows[0].accessType, 'rpa');
      assert.equal(rpaRows[0].viaAdapter, false);
      assert.equal(rpaRows[0].adapterType, null);
      assert.equal(rpaRows[0].messageId, 'msg_rpa_01');

      const normalRows = await log.query({ messageId: 'msg_normal_01' });
      assert.equal(normalRows.length, 1);
      assert.equal(normalRows[0].accessType, 'webhook');
      assert.equal(normalRows[0].viaAdapter, true);
      assert.equal(normalRows[0].adapterType, 'webhook');
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 04 query 过滤、limit/offset、since/until 与排序`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const specs = [
        { channelId: 'http', accountId: 'account_a', accessType: 'webhook', viaAdapter: true, adapterType: 'webhook', direction: 'inbound', messageId: 'msg_filter_01', offset: 1000 },
        { channelId: 'http', accountId: 'account_a', accessType: 'webhook', viaAdapter: true, adapterType: 'webhook', direction: 'outbound', messageId: 'msg_filter_02', offset: 2000 },
        { channelId: 'wechat_selkies', accountId: 'account_b', accessType: 'rpa', viaAdapter: false, adapterType: null, direction: 'inbound', messageId: 'msg_filter_03', offset: 3000 },
        { channelId: 'http', accountId: 'account_b', accessType: 'webhook', viaAdapter: true, adapterType: 'webhook', direction: 'inbound', messageId: 'msg_filter_04', offset: 4000 },
        { channelId: 'http', accountId: 'account_a', accessType: 'webhook', viaAdapter: true, adapterType: 'webhook', direction: 'inbound', messageId: 'msg_filter_05', offset: 5000 },
      ];
      for (const spec of specs) {
        const now = FIXED_NOW + spec.offset;
        const entry = buildMessageLogEntry({
          provider: { id: spec.channelId },
          accountId: spec.accountId,
          accessType: spec.accessType,
          viaAdapter: spec.viaAdapter,
          adapterType: spec.adapterType,
          direction: spec.direction,
          ...(spec.direction === 'outbound' ? { stage: 'outbound', status: 'sent' } : {}),
          draft: {
            messageId: spec.messageId,
            messageStr: `filter-${spec.messageId}`,
            timestamp: new Date(now).toISOString(),
          },
          now,
        });
        assert.equal(log.record(entry).ok, true);
      }
      await log.flush();

      const all = await log.query({});
      assert.deepEqual(ids(all), [
        'msg_filter_01', 'msg_filter_02', 'msg_filter_03', 'msg_filter_04', 'msg_filter_05',
      ]);
      for (let index = 1; index < all.length; index += 1) {
        assert.ok(all[index - 1].createdAt <= all[index].createdAt);
      }

      assert.deepEqual(ids(await log.query({ channelId: 'http' })), [
        'msg_filter_01', 'msg_filter_02', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ accountId: 'account_a' })), [
        'msg_filter_01', 'msg_filter_02', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ accessType: 'rpa' })), ['msg_filter_03']);
      assert.deepEqual(ids(await log.query({ accessType: 'webhook' })), [
        'msg_filter_01', 'msg_filter_02', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ viaAdapter: false })), ['msg_filter_03']);
      assert.deepEqual(ids(await log.query({ viaAdapter: true })), [
        'msg_filter_01', 'msg_filter_02', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ direction: 'inbound' })), [
        'msg_filter_01', 'msg_filter_03', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ direction: 'outbound' })), ['msg_filter_02']);
      assert.deepEqual(ids(await log.query({ stage: 'ingress' })), [
        'msg_filter_01', 'msg_filter_03', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ stage: 'outbound' })), ['msg_filter_02']);
      assert.deepEqual(ids(await log.query({ messageId: 'msg_filter_03' })), ['msg_filter_03']);
      assert.deepEqual(ids(await log.query({ status: 'sent' })), ['msg_filter_02']);
      assert.deepEqual(ids(await log.query({ status: 'received' })), [
        'msg_filter_01', 'msg_filter_03', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ direction: 'inbound', accountId: 'account_a' })), [
        'msg_filter_01', 'msg_filter_05',
      ]);

      assert.deepEqual(ids(await log.query({ limit: 2 })), ['msg_filter_01', 'msg_filter_02']);
      assert.deepEqual(ids(await log.query({ limit: 2, offset: 2 })), ['msg_filter_03', 'msg_filter_04']);
      assert.deepEqual(ids(await log.query({ offset: 4 })), ['msg_filter_05']);
      assert.equal((await log.query({ limit: 5000 })).length, 5);

      assert.deepEqual(ids(await log.query({ since: new Date(FIXED_NOW + 2000).toISOString() })), [
        'msg_filter_02', 'msg_filter_03', 'msg_filter_04', 'msg_filter_05',
      ]);
      assert.deepEqual(ids(await log.query({ until: new Date(FIXED_NOW + 3000).toISOString() })), [
        'msg_filter_01', 'msg_filter_02', 'msg_filter_03',
      ]);
      assert.deepEqual(ids(await log.query({
        since: new Date(FIXED_NOW + 2000).toISOString(),
        until: new Date(FIXED_NOW + 4000).toISOString(),
      })), ['msg_filter_02', 'msg_filter_03', 'msg_filter_04']);

      const filters = [
        { channelId: 'http' },
        { accountId: 'account_a' },
        { accessType: 'webhook' },
        { viaAdapter: false },
        { direction: 'outbound' },
        { stage: 'ingress' },
        { messageId: 'msg_filter_04' },
        { status: 'received' },
        { since: new Date(FIXED_NOW + 2000).toISOString() },
        { until: new Date(FIXED_NOW + 3000).toISOString() },
        { channelId: 'http', direction: 'inbound' },
      ];
      for (const filter of filters) {
        assert.equal(
          (await log.query(filter)).length,
          await log.count(filter),
          `count 与 query 不一致：${JSON.stringify(filter)}`,
        );
      }
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 05 count 与 prune 只删除早于 before 的记录`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const times = [
        Date.UTC(2026, 11, 10, 0, 0, 0),
        Date.UTC(2026, 11, 12, 0, 0, 0),
        Date.UTC(2026, 11, 16, 7, 0, 0),
        Date.UTC(2026, 11, 16, 8, 0, 0),
      ];
      for (const [index, now] of times.entries()) {
        const entry = makeEntry({
          channelId: 'prune_channel',
          messageId: `msg_prune_0${index + 1}`,
          messageStr: `prune-${index}`,
          now,
        });
        assert.equal(log.record(entry).ok, true);
      }
      await log.flush();
      const filter = { channelId: 'prune_channel' };
      assert.equal(await log.count(filter), 4);
      assert.equal((await log.query(filter)).length, await log.count(filter));

      const pruned = await log.prune({ before: '2026-12-13T00:00:00.000Z' });
      assert.deepEqual(pruned, { deleted: 2 });
      assert.equal(await log.count(filter), 2);
      assert.deepEqual(ids(await log.query(filter)), ['msg_prune_03', 'msg_prune_04']);
      assert.deepEqual(await log.prune({ before: '2026-12-13T00:00:00.000Z' }), { deleted: 0 });
      assert.equal(await log.count({ ...filter, since: '2026-12-16T00:00:00.000Z' }), 2);
      await assert.rejects(
        () => log.prune({ before: 'not-a-date' }),
        (error) => error.code === 'INVALID_BEFORE',
      );
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 06a 敏感键脱敏、raw/headers 丢弃、metadata 安全保留`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const entry = makeEntry({
        channelId: 'redact_channel',
        messageId: 'msg_redact_01',
        messageStr: 'redact body',
        extra: {
          token: 'secret-token-example',
          apiKey: 'api-key-example',
          appSecret: 'app-secret-example',
          encodingAesKey: 'encoding-aes-example',
          deviceKey: 'device-key-example',
          sessionKey: 'session-key-example',
          cookie: 'cookie-example',
          authorization: 'Bearer authorization-example-123456',
          password: 'password-example',
          secret: 'secret-example',
          raw: { body: 'raw-secret-example' },
          headers: { authorization: 'Bearer header-example-123456' },
          requestHeaders: { cookie: 'request-cookie-example' },
          safe: 'kept',
          nested: {
            api_key: 'nested-api-key',
            password: 'nested-password',
            note: 'nested-note',
            raw: 'nested-raw',
            inner: { ok: true },
          },
        },
      });
      assert.equal(log.record(entry).ok, true);
      await log.flush();
      const rows = await log.query({ channelId: 'redact_channel' });
      assert.equal(rows.length, 1);
      const metadata = rows[0].metadata;
      for (const key of [
        'token', 'apiKey', 'appSecret', 'encodingAesKey', 'deviceKey', 'sessionKey',
        'cookie', 'authorization', 'password', 'secret',
      ]) {
        assert.equal(metadata[key], '[REDACTED]', `${key} 应被脱敏`);
      }
      assert.equal('raw' in metadata, false);
      assert.equal('headers' in metadata, false);
      assert.equal('requestHeaders' in metadata, false);
      assert.equal(metadata.safe, 'kept');
      assert.equal(metadata.nested.api_key, '[REDACTED]');
      assert.equal(metadata.nested.password, '[REDACTED]');
      assert.equal(metadata.nested.note, 'nested-note');
      assert.equal('raw' in metadata.nested, false);
      assert.deepEqual(metadata.nested.inner, { ok: true });
      const serialized = JSON.stringify(rows[0]);
      assert.ok(!serialized.includes('secret-token-example'));
      assert.ok(!serialized.includes('raw-secret-example'));
      assert.ok(!serialized.includes('nested-raw'));
      assert.ok(!serialized.includes('header-example-123456'));
      assert.ok(!serialized.includes('request-cookie-example'));
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 06b contentMode none/summary/full、长文本截断与正文凭据脱敏`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const longSummary = 'a'.repeat(600);
      const summaryEntry = makeEntry({
        channelId: 'content_channel',
        messageId: 'msg_content_summary',
        messageStr: longSummary,
      });
      assert.equal(log.record(summaryEntry).ok, true);

      const noneText = 'this body must not be stored';
      const noneEntry = {
        ...makeEntry({
          channelId: 'content_channel',
          messageId: 'msg_content_none',
          messageStr: noneText,
          now: FIXED_NOW + 1000,
        }),
        contentMode: 'none',
      };
      assert.equal(log.record(noneEntry).ok, true);

      const longFull = 'b'.repeat(9000);
      const fullEntry = {
        ...makeEntry({
          channelId: 'content_channel',
          messageId: 'msg_content_full',
          messageStr: longFull,
          now: FIXED_NOW + 2000,
        }),
        contentMode: 'full',
      };
      assert.equal(log.record(fullEntry).ok, true);

      const secretText = 'token Bearer abcdefghijklmnopqrstuvwxyz sk-abcdefghijkl123456 api_key=verysecretvalue123 msg_example_01 2026-12-16';
      const secretEntry = {
        ...makeEntry({
          channelId: 'content_channel',
          messageId: 'msg_content_secret',
          messageStr: secretText,
          now: FIXED_NOW + 3000,
        }),
        contentMode: 'full',
      };
      assert.equal(log.record(secretEntry).ok, true);
      await log.flush();

      const rows = await log.query({ channelId: 'content_channel', limit: 100 });
      assert.equal(rows.length, 4);
      const byMessage = new Map(rows.map((row) => [row.messageId, row]));

      const summary = byMessage.get('msg_content_summary');
      assert.equal(summary.content.length, 513);
      assert.equal(summary.content, `${'a'.repeat(512)}…`);
      assert.equal(summary.contentLength, 600);
      assert.equal(summary.contentHash, createHash('sha256').update(longSummary).digest('hex'));

      const none = byMessage.get('msg_content_none');
      assert.equal(none.content, null);
      assert.equal(none.contentLength, noneText.length);
      assert.equal(none.contentHash, createHash('sha256').update(noneText).digest('hex'));
      assert.ok(!JSON.stringify(none).includes(noneText));

      const full = byMessage.get('msg_content_full');
      assert.equal(full.content.length, 8192);
      assert.equal(full.content, 'b'.repeat(8192));
      assert.equal(full.contentLength, 9000);
      assert.equal(full.contentHash, createHash('sha256').update(longFull).digest('hex'));

      const secret = byMessage.get('msg_content_secret');
      assert.ok(!secret.content.includes('abcdefghijklmnopqrstuvwxyz'));
      assert.ok(!secret.content.includes('sk-abcdefghijkl123456'));
      assert.ok(!secret.content.includes('verysecretvalue123'));
      assert.ok(secret.content.includes('Bearer [REDACTED]'));
      assert.ok(secret.content.includes('[REDACTED]'));
      assert.ok(secret.content.includes('api_key=[REDACTED]'));
      assert.ok(secret.content.includes('msg_example_01'));
      assert.ok(secret.content.includes('2026-12-16'));
      assert.equal(secret.contentLength, secretText.length);
      assert.equal(secret.contentHash, createHash('sha256').update(secretText).digest('hex'));
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 06c 存储默认 contentMode 生效（none / full）`, async () => {
    const noneLog = await createLog({ contentMode: 'none' });
    try {
      await noneLog.log.init();
      const text = 'store default none body';
      const entry = makeEntry({
        channelId: 'mode_channel',
        messageId: 'msg_mode_none',
        messageStr: text,
      });
      assert.equal(noneLog.log.record(entry).ok, true);
      await noneLog.log.flush();
      const rows = await noneLog.log.query({ channelId: 'mode_channel' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, null);
      assert.equal(rows[0].contentLength, text.length);
    } finally {
      await noneLog.cleanup();
    }

    const fullLog = await createLog({ contentMode: 'full' });
    try {
      await fullLog.log.init();
      const text = 'c'.repeat(9000);
      const entry = makeEntry({
        channelId: 'mode_channel',
        messageId: 'msg_mode_full',
        messageStr: text,
      });
      assert.equal(fullLog.log.record(entry).ok, true);
      await fullLog.log.flush();
      const rows = await fullLog.log.query({ channelId: 'mode_channel' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content.length, 8192);
      assert.equal(rows[0].contentLength, 9000);
    } finally {
      await fullLog.cleanup();
    }
  });

  test(`[${backend}] 07 相同 id 二次 record 不覆盖也不报错`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const first = makeEntry({
        id: 'log_dup_01',
        channelId: 'dup_channel',
        messageId: 'msg_dup_01',
        messageStr: 'first version',
      });
      const second = makeEntry({
        id: 'log_dup_01',
        channelId: 'dup_channel',
        messageId: 'msg_dup_01',
        messageStr: 'second version',
        now: FIXED_NOW + 1000,
      });
      const firstResult = log.record(first);
      const secondResult = log.record(second);
      assert.equal(firstResult.ok, true);
      assert.equal(secondResult.ok, true);
      assert.equal(secondResult.id, 'log_dup_01');
      if (secondResult.duplicate !== undefined) assert.equal(secondResult.duplicate, true);
      else assert.equal(secondResult.queued, true);
      await log.flush();
      const rows = await log.query({ channelId: 'dup_channel' });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, 'log_dup_01');
      assert.equal(rows[0].content, 'first version');
      assert.equal(rows[0].createdAt, new Date(FIXED_NOW).toISOString());
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 08 stats 计数与失败可观测（INVALID_ENTRY）`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const first = makeEntry({
        channelId: 'stats_channel', messageId: 'msg_stats_01', messageStr: 'one',
      });
      const second = makeEntry({
        channelId: 'stats_channel', messageId: 'msg_stats_02', messageStr: 'two', now: FIXED_NOW + 1000,
      });
      assert.equal(log.record(first).ok, true);
      assert.equal(log.record(second).ok, true);
      const initial = log.stats();
      assert.equal(initial.recorded, 2);
      assert.equal(initial.failed, 0);
      assert.equal(initial.dropped, 0);
      await log.flush();
      assert.equal(log.stats().pending, 0);
      assert.equal(await log.count({ channelId: 'stats_channel' }), 2);

      const invalid = log.record(null);
      assert.equal(invalid.ok, false);
      assert.equal(invalid.error, 'INVALID_ENTRY');
      const invalidArray = log.record([]);
      assert.equal(invalidArray.ok, false);
      assert.equal(invalidArray.error, 'INVALID_ENTRY');
      const after = log.stats();
      assert.equal(after.recorded, 2);
      assert.equal(after.failed, 2);
      assert.equal(after.dropped, 0);
      assert.equal(after.lastError, 'INVALID_ENTRY');
      assert.equal(after.pending, 0);
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 09 close 幂等，close 后 record 返回失败但不抛异常`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const first = makeEntry({
        channelId: 'close_channel', messageId: 'msg_close_01', messageStr: 'before close',
      });
      assert.equal(log.record(first).ok, true);
      await log.flush();
      await log.close();
      await log.close();
      const second = makeEntry({
        channelId: 'close_channel', messageId: 'msg_close_02', messageStr: 'after close', now: FIXED_NOW + 1000,
      });
      const result = log.record(second);
      assert.equal(result.ok, false);
      assert.equal(result.error, 'LOG_CLOSED');
      assert.equal(typeof result.then, 'undefined');
      const stats = log.stats();
      assert.ok(stats.failed >= 1);
      assert.equal(stats.pending, 0);
    } finally {
      await cleanup();
    }
  });

  test(`[${backend}] 10 批量 25 条：flush 后全部可查且按时间/ID 升序`, async () => {
    const { log, cleanup } = await createLog();
    try {
      await log.init();
      const total = 25;
      for (let index = 0; index < total; index += 1) {
        const entry = makeEntry({
          channelId: 'batch_channel',
          accountId: 'account_a',
          messageId: `msg_batch_${String(index).padStart(2, '0')}`,
          messageStr: `batch-${index}`,
          now: FIXED_NOW + index * 1000,
        });
        const result = log.record(entry);
        assert.equal(result.ok, true);
        assert.equal(typeof result.then, 'undefined');
        if (backend === 'postgres') assert.equal(result.queued, true);
      }
      const statsBeforeFlush = log.stats();
      assert.equal(statsBeforeFlush.recorded, total);
      if (backend === 'postgres') assert.equal(statsBeforeFlush.pending, total);
      else assert.equal(statsBeforeFlush.pending, 0);
      await Promise.all([log.flush(), log.flush()]);
      assert.equal(log.stats().pending, 0);
      const rows = await log.query({ channelId: 'batch_channel', limit: 1000 });
      assert.equal(rows.length, total);
      for (let index = 0; index < total; index += 1) {
        assert.equal(rows[index].messageId, `msg_batch_${String(index).padStart(2, '0')}`);
        assert.equal(rows[index].content, `batch-${index}`);
      }
      assert.equal(await log.count({ channelId: 'batch_channel' }), total);
    } finally {
      await cleanup();
    }
  });
}
