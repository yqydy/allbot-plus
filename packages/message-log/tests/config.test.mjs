// 配置解析测试：环境变量 > config.messageLog > 默认值，以及 createMessageLogFromConfig 行为。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createMessageLogFromConfig,
  resolveMessageLogConfig,
} from '../index.js';

test('默认配置：sqlite / summary / strict=false / retention 30 / flush 默认值', () => {
  const resolved = resolveMessageLogConfig({ env: {} });
  assert.equal(resolved.backend, 'sqlite');
  assert.equal(resolved.contentMode, 'summary');
  assert.equal(resolved.strict, false);
  assert.equal(resolved.retentionDays, 30);
  assert.equal(resolved.flushBatch, 50);
  assert.equal(resolved.flushIntervalMs, 250);
  assert.equal(resolved.maxBuffer, 1000);
  assert.equal(resolved.sqlite.path, ':memory:');
  assert.deepEqual(resolved.postgres, {});
  assert.equal(resolved.logger, undefined);
});

test('config.messageLog 提供配置，sqlitePath 参数作为路径默认值', () => {
  const config = {
    messageLog: {
      backend: 'sqlite',
      sqlite: { path: './from-config.db' },
      contentMode: 'full',
      strict: true,
      retentionDays: 7,
      flushBatch: 10,
      flushIntervalMs: 100,
      maxBuffer: 20,
    },
  };
  const fromConfig = resolveMessageLogConfig({ config, env: {}, sqlitePath: 'F:/work/example-allbot.db' });
  assert.equal(fromConfig.backend, 'sqlite');
  assert.equal(fromConfig.sqlite.path, './from-config.db');
  assert.equal(fromConfig.contentMode, 'full');
  assert.equal(fromConfig.strict, true);
  assert.equal(fromConfig.retentionDays, 7);
  assert.equal(fromConfig.flushBatch, 10);
  assert.equal(fromConfig.flushIntervalMs, 100);
  assert.equal(fromConfig.maxBuffer, 20);

  const fromArgument = resolveMessageLogConfig({
    config: { messageLog: { backend: 'sqlite' } },
    env: {},
    sqlitePath: 'F:/work/example-allbot.db',
  });
  assert.equal(fromArgument.sqlite.path, 'F:/work/example-allbot.db');

  const logger = { error() {} };
  assert.equal(resolveMessageLogConfig({ config, env: {}, logger }).logger, logger);
});

test('环境变量优先级高于 config.messageLog 与默认值', () => {
  const config = {
    messageLog: {
      backend: 'sqlite',
      sqlite: { path: './from-config.db' },
      contentMode: 'summary',
      strict: false,
      retentionDays: 30,
      flushBatch: 50,
      flushIntervalMs: 250,
      maxBuffer: 1000,
    },
  };
  const env = {
    ALLBOT_LOG_BACKEND: 'memory',
    ALLBOT_LOG_SQLITE_PATH: 'F:/work/from-env.db',
    ALLBOT_LOG_CONTENT_MODE: 'none',
    ALLBOT_LOG_STRICT: '1',
    ALLBOT_LOG_RETENTION_DAYS: '3',
    ALLBOT_LOG_BUFFER_MAX: '77',
    ALLBOT_LOG_FLUSH_BATCH: '9',
    ALLBOT_LOG_FLUSH_INTERVAL_MS: '33',
  };
  const resolved = resolveMessageLogConfig({ config, env, sqlitePath: 'F:/work/from-arg.db' });
  assert.equal(resolved.backend, 'memory');
  assert.equal(resolved.sqlite.path, 'F:/work/from-env.db');
  assert.equal(resolved.contentMode, 'none');
  assert.equal(resolved.strict, true);
  assert.equal(resolved.retentionDays, 3);
  assert.equal(resolved.maxBuffer, 77);
  assert.equal(resolved.flushBatch, 9);
  assert.equal(resolved.flushIntervalMs, 33);

  const strictFalse = resolveMessageLogConfig({
    config: { messageLog: { strict: true } },
    env: { ALLBOT_LOG_STRICT: '0' },
  });
  assert.equal(strictFalse.strict, false);
  const strictTrueText = resolveMessageLogConfig({
    config: { messageLog: { strict: false } },
    env: { ALLBOT_LOG_STRICT: 'true' },
  });
  assert.equal(strictTrueText.strict, true);
});

test('PostgreSQL 配置：URL 优先，环境变量逐字段覆盖 config', () => {
  const config = {
    messageLog: {
      backend: 'postgres',
      postgres: {
        url: 'postgres://config_user:config_pass@127.0.0.1:5432/allbot?sslmode=disable',
        schema: 'log_schema',
      },
    },
  };

  const urlWins = resolveMessageLogConfig({
    config,
    env: {
      ALLBOT_LOG_PG_URL: 'postgres://env_user:env_pass@127.0.0.1:55439/env_db?sslmode=disable',
      ALLBOT_LOG_PG_HOST: 'ignored.example.test',
      ALLBOT_LOG_PG_PORT: '9999',
    },
  });
  assert.deepEqual(urlWins.postgres, {
    url: 'postgres://env_user:env_pass@127.0.0.1:55439/env_db?sslmode=disable',
  });

  const fields = resolveMessageLogConfig({
    config: {
      messageLog: {
        backend: 'postgres',
        postgres: { host: 'config-host', port: 5432, user: 'config_user', database: 'config_db', schema: 'log_schema' },
      },
    },
    env: {
      ALLBOT_LOG_PG_HOST: '127.0.0.1',
      ALLBOT_LOG_PG_PORT: '55439',
      ALLBOT_LOG_PG_USER: 'env_user',
      ALLBOT_LOG_PG_PASSWORD: 'pass=with special chars',
      ALLBOT_LOG_PG_DATABASE: 'env_db',
      ALLBOT_LOG_PG_SSL: 'require',
    },
  });
  assert.deepEqual(fields.postgres, {
    host: '127.0.0.1',
    port: '55439',
    user: 'env_user',
    password: 'pass=with special chars',
    database: 'env_db',
    ssl: 'require',
    schema: 'log_schema',
  });

  const configOnly = resolveMessageLogConfig({
    config: {
      messageLog: {
        backend: 'postgres',
        postgres: { url: 'postgres://u@127.0.0.1:5432/db?sslmode=disable' },
      },
    },
    env: {},
  });
  assert.deepEqual(configOnly.postgres, {
    url: 'postgres://u@127.0.0.1:5432/db?sslmode=disable',
  });
});

test('非法 backend / contentMode 显式报错', () => {
  assert.throws(
    () => resolveMessageLogConfig({ config: { messageLog: { backend: 'mysql' } }, env: {} }),
    (error) => error.code === 'INVALID_LOG_BACKEND',
  );
  assert.throws(
    () => resolveMessageLogConfig({ env: { ALLBOT_LOG_BACKEND: 'redis' } }),
    (error) => error.code === 'INVALID_LOG_BACKEND',
  );
  assert.throws(
    () => resolveMessageLogConfig({ config: { messageLog: { contentMode: 'everything' } }, env: {} }),
    (error) => error.code === 'INVALID_LOG_CONTENT_MODE',
  );
  assert.throws(
    () => resolveMessageLogConfig({ env: { ALLBOT_LOG_CONTENT_MODE: 'everything' } }),
    (error) => error.code === 'INVALID_LOG_CONTENT_MODE',
  );
});

test('createMessageLogFromConfig 返回统一接口并暴露非敏感参数', async () => {
  const memory = createMessageLogFromConfig({
    config: { messageLog: { backend: 'memory', strict: true, contentMode: 'full', retentionDays: 5 } },
    env: {},
  });
  assert.equal(memory.apiVersion, '1.0');
  assert.equal(memory.backend, 'memory');
  assert.equal(memory.strict, true);
  assert.equal(memory.contentMode, 'full');
  assert.equal(memory.retentionDays, 5);
  await memory.init();
  const entry = {
    id: 'log_cfg_01',
    channelId: 'http',
    accountId: 'account_a',
    accessType: 'webhook',
    content: 'cfg body',
  };
  assert.equal(memory.record(entry).ok, true);
  assert.equal((await memory.query({ channelId: 'http' }))[0].content, 'cfg body');
  await memory.close();

  const sqlite = createMessageLogFromConfig({
    config: {},
    env: { ALLBOT_LOG_BACKEND: 'sqlite', ALLBOT_LOG_CONTENT_MODE: 'none' },
    sqlitePath: ':memory:',
  });
  assert.equal(sqlite.backend, 'sqlite');
  await sqlite.init();
  assert.equal(sqlite.record({ id: 'log_cfg_02', channelId: 'http', accountId: 'account_a', accessType: 'webhook', content: 'hidden' }).ok, true);
  const rows = await sqlite.query({ channelId: 'http' });
  assert.equal(rows[0].content, null);
  await sqlite.close();
});

test('createMessageLogFromConfig：postgres 缺失配置 init 失败；连接失败错误不含密码', async () => {
  const missing = createMessageLogFromConfig({
    config: {},
    env: { ALLBOT_LOG_BACKEND: 'postgres' },
  });
  await assert.rejects(() => missing.init(), (error) => {
    assert.equal(error.code, 'PG_INIT_FAILED');
    assert.match(error.message, /PG_CONFIG_INVALID/);
    return true;
  });
  await missing.close();

  const password = 'super-secret-password-example';
  const unreachable = createMessageLogFromConfig({
    config: {},
    env: {
      ALLBOT_LOG_BACKEND: 'postgres',
      ALLBOT_LOG_PG_HOST: '127.0.0.1',
      ALLBOT_LOG_PG_PORT: '1',
      ALLBOT_LOG_PG_USER: 'user_a',
      ALLBOT_LOG_PG_PASSWORD: password,
      ALLBOT_LOG_PG_DATABASE: 'allbot_log_test',
      ALLBOT_LOG_PG_SSL: 'disable',
    },
  });
  await assert.rejects(() => unreachable.init(), (error) => {
    assert.equal(error.code, 'PG_INIT_FAILED');
    assert.match(error.message, /PG_CONNECT_FAILED/);
    assert.ok(!String(error.message).includes(password));
    assert.ok(!String(error.cause?.message ?? '').includes(password));
    return true;
  });
  const failed = unreachable.record({ id: 'log_after_fail', channelId: 'http', accountId: 'account_a', accessType: 'webhook' });
  assert.equal(failed.ok, true);
  assert.equal(failed.queued, true);
  await unreachable.close();
});
