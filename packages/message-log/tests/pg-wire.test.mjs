// PostgreSQL 线协议客户端单测：SQL 转义/标识符、配置解析、认证辅助函数、假服务端握手。
import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import {
  createPgClient,
  createScramSession,
  escapeLiteral,
  md5Password,
  parsePostgresConfig,
  qualifiedTableName,
  quoteIdentifier,
  validateIdentifier,
} from '../src/pg-wire.js';
import { startFakePgServer, startSilentTcpServer } from './fake-pg-server.mjs';

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('pg-wire: escapeLiteral 安全转义所有字面量类型', () => {
  assert.equal(escapeLiteral(null), 'NULL');
  assert.equal(escapeLiteral(undefined), 'NULL');
  assert.equal(escapeLiteral(true), 'TRUE');
  assert.equal(escapeLiteral(false), 'FALSE');
  assert.equal(escapeLiteral(42), '42');
  assert.equal(escapeLiteral(1.5), '1.5');
  assert.equal(escapeLiteral('plain'), "'plain'");
  assert.equal(escapeLiteral("O'Brien"), "'O''Brien'");
  assert.equal(escapeLiteral('a\\b'), "'a\\b'");
  assert.equal(escapeLiteral("'; DROP TABLE message_logs; --"), "'''; DROP TABLE message_logs; --'");
  assert.equal(escapeLiteral({ a: 1 }), '\'{"a":1}\'');
  assert.equal(escapeLiteral([1, 2]), "'[1,2]'");
  assert.throws(() => escapeLiteral(Number.NaN), /非法的 SQL 字面量/);
  assert.throws(() => escapeLiteral(Number.POSITIVE_INFINITY), /非法的 SQL 字面量/);
  assert.throws(() => escapeLiteral('bad\u0000byte'), /非法的 SQL 字面量/);
});

test('pg-wire: 标识符白名单校验拒绝注入', () => {
  assert.equal(validateIdentifier('message_logs'), 'message_logs');
  assert.equal(validateIdentifier('_schema_1'), '_schema_1');
  assert.equal(quoteIdentifier('message_logs'), '"message_logs"');
  assert.equal(qualifiedTableName('public', 'message_logs'), '"public"."message_logs"');
  assert.throws(() => quoteIdentifier('message_logs; DROP TABLE x'), /非法的 PostgreSQL 标识符/);
  assert.throws(() => quoteIdentifier('1abc'), /非法的 PostgreSQL 标识符/);
  assert.throws(() => quoteIdentifier(''), /非法的 PostgreSQL 标识符/);
  assert.throws(() => qualifiedTableName('bad-schema', 'message_logs'), /非法的 PostgreSQL 标识符/);
  assert.throws(() => quoteIdentifier('a"b'), /非法的 PostgreSQL 标识符/);
});

test('pg-wire: parsePostgresConfig 支持 URL/对象与 sslmode，且不回显密码', () => {
  const fromUrl = parsePostgresConfig(
    'postgres://user_a:pw%40example@127.0.0.1:55439/allbot_log_test?sslmode=disable&connect_timeout=3',
  );
  assert.equal(fromUrl.host, '127.0.0.1');
  assert.equal(fromUrl.port, 55439);
  assert.equal(fromUrl.user, 'user_a');
  assert.equal(fromUrl.password, 'pw@example');
  assert.equal(fromUrl.database, 'allbot_log_test');
  assert.equal(fromUrl.ssl, 'disable');
  assert.equal(fromUrl.schema, 'public');
  assert.equal(fromUrl.connectionTimeoutMs, 3000);
  assert.ok(!JSON.stringify(fromUrl).includes('pw@example'));
  assert.ok(!JSON.stringify(fromUrl).includes('pw%40example'));

  const postgresql = parsePostgresConfig('postgresql://user_a@db.example.test/allbot');
  assert.equal(postgresql.port, 5432);
  assert.equal(postgresql.password, undefined);
  assert.equal(postgresql.ssl, 'disable');

  assert.equal(parsePostgresConfig('postgres://u@h/d?sslmode=require').ssl, 'require');
  assert.equal(parsePostgresConfig('postgres://u@h/d?sslmode=verify-full').ssl, 'verify-full');
  assert.equal(parsePostgresConfig({ host: 'h', user: 'u', database: 'd', ssl: false }).ssl, 'disable');
  assert.equal(parsePostgresConfig({ host: 'h', user: 'u', database: 'd', ssl: true }).ssl, 'require');
  assert.equal(parsePostgresConfig({ host: 'h', user: 'u', database: 'd', ssl: 'verify-full' }).ssl, 'verify-full');

  const object = parsePostgresConfig({
    host: '127.0.0.1',
    port: 55439,
    user: 'user_a',
    password: 'secret-example',
    database: 'allbot_log_test',
    ssl: 'disable',
    connectionTimeoutMs: 1234,
    schema: 'log_test',
  });
  assert.equal(object.connectionTimeoutMs, 1234);
  assert.equal(object.schema, 'log_test');
  assert.ok(!JSON.stringify(object).includes('secret-example'));

  const overridden = parsePostgresConfig({ url: 'postgres://u:first@h/d', password: 'second', host: 'other' });
  assert.equal(overridden.password, 'second');
  assert.equal(overridden.host, 'other');

  const defaults = parsePostgresConfig({ host: '127.0.0.1', user: 'user_a' });
  assert.equal(defaults.database, 'user_a');
  assert.equal(defaults.port, 5432);
  assert.equal(defaults.connectionTimeoutMs, 5000);

  const secret = 'top-secret-password-example';
  assert.throws(
    () => parsePostgresConfig(`postgres://user_a:${secret}@[invalid`),
    (error) => {
      assert.equal(error.code, 'PG_CONFIG_INVALID');
      assert.ok(!String(error.message).includes(secret));
      return true;
    },
  );
  assert.throws(
    () => parsePostgresConfig(`http://user_a:${secret}@127.0.0.1/db`),
    (error) => {
      assert.equal(error.code, 'PG_CONFIG_INVALID');
      assert.ok(!String(error.message).includes(secret));
      return true;
    },
  );
  assert.throws(() => parsePostgresConfig('postgres://127.0.0.1:5432/db'), /缺少 user/);
  assert.throws(() => parsePostgresConfig({ host: '127.0.0.1', user: 'u', schema: 'bad-schema' }), /schema 非法/);
});

test('pg-wire: MD5 认证响应向量', () => {
  assert.equal(md5Password('user_a', 'pw_example', Buffer.from('01020304', 'hex')), 'md5d08a152ab7da0597d95a9a4bdeb687a9');
  assert.throws(() => md5Password('u', 'p', Buffer.from([1, 2])), /盐值长度非法/);
});

test('pg-wire: SCRAM-SHA-256 会话符合 RFC 7677 测试向量', () => {
  const session = createScramSession({
    user: 'user',
    password: 'pencil',
    nonce: 'rOprNGfwEbeRWgbNEkqO',
  });
  assert.equal(session.clientFirstMessage, 'n,,n=user,r=rOprNGfwEbeRWgbNEkqO');
  const serverFirst = 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096';
  assert.equal(
    session.clientFinalMessage(serverFirst),
    'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=',
  );
  assert.equal(
    session.verifyServerFinal('v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4='),
    true,
  );
  assert.throws(
    () => session.verifyServerFinal('v=AAAA'),
    (error) => error.code === 'PG_AUTH_FAILED',
  );
  const badNonce = createScramSession({ user: 'user', password: 'pencil', nonce: 'abc' });
  assert.throws(
    () => badNonce.clientFinalMessage('r=other,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096'),
    (error) => error.code === 'PG_AUTH_FAILED',
  );
});

test('pg-wire: trust 握手、简单查询类型转换与 Terminate', async () => {
  const server = await startFakePgServer({
    auth: 'trust',
    selectResult: {
      columns: [
        { name: 'b', typeOid: 16 },
        { name: 'i', typeOid: 23 },
        { name: 'j', typeOid: 3802 },
        { name: 't', typeOid: 25 },
        { name: 'n', typeOid: 23 },
      ],
      rows: [['t', '42', '{"a":1}', 'hello', null]],
    },
  });
  const client = createPgClient({
    host: '127.0.0.1',
    port: server.port,
    user: 'user_a',
    database: 'allbot_log_test',
    ssl: 'disable',
    connectionTimeoutMs: 2000,
  });
  try {
    await client.connect();
    assert.equal(client.isConnected(), true);
    assert.equal(client.serverVersion, '16.2');
    assert.equal(typeof client.backendPid, 'number');
    const result = await client.query('SELECT 1');
    assert.deepEqual(result.rows, [{ b: true, i: 42, j: { a: 1 }, t: 'hello', n: null }]);
    assert.equal(result.command, 'SELECT');
    assert.equal(result.rowCount, 1);
    assert.equal(server.received.startup.user, 'user_a');
    assert.equal(server.received.startup.database, 'allbot_log_test');
    await client.close();
    await client.close();
    assert.equal(server.received.terminated, true);
    await assert.rejects(() => client.query('SELECT 1'), (error) => error.code === 'PG_CLOSED');
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: cleartext 密码认证成功与失败路径', async () => {
  const server = await startFakePgServer({ auth: 'cleartext', password: 'pw_example' });
  const client = createPgClient({
    host: '127.0.0.1', port: server.port, user: 'user_a', password: 'pw_example', database: 'db', ssl: 'disable',
  });
  try {
    await client.connect();
    assert.equal(server.received.cleartextPassword, 'pw_example');
    const wrong = createPgClient({
      host: '127.0.0.1', port: server.port, user: 'user_a', password: 'wrong-password-example', database: 'db', ssl: 'disable',
    });
    await assert.rejects(() => wrong.connect(), (error) => {
      assert.equal(error.code, 'PG_AUTH_FAILED');
      assert.ok(!String(error.message).includes('wrong-password-example'));
      return true;
    });
    await wrong.close();
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: md5 密码认证路径', async () => {
  const server = await startFakePgServer({ auth: 'md5', password: 'pw_example' });
  const client = createPgClient({
    host: '127.0.0.1', port: server.port, user: 'user_a', password: 'pw_example', database: 'db', ssl: 'disable',
  });
  try {
    await client.connect();
    assert.equal(server.received.md5Hash, 'md5d08a152ab7da0597d95a9a4bdeb687a9');
    await client.query('SELECT 1');
    const wrong = createPgClient({
      host: '127.0.0.1', port: server.port, user: 'user_a', password: 'pw_wrong', database: 'db', ssl: 'disable',
    });
    await assert.rejects(() => wrong.connect(), (error) => {
      assert.equal(error.code, 'PG_AUTH_FAILED');
      assert.ok(!String(error.message).includes('pw_wrong'));
      return true;
    });
    await wrong.close();
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: SCRAM-SHA-256 密码认证路径（假服务端校验 proof）', async () => {
  const server = await startFakePgServer({ auth: 'scram', password: 'pw_example' });
  const client = createPgClient({
    host: '127.0.0.1', port: server.port, user: 'user_a', password: 'pw_example', database: 'db', ssl: 'disable',
  });
  try {
    await client.connect();
    assert.equal(server.received.scramVerified, true);
    const result = await client.query('SELECT 1');
    assert.equal(result.rows[0].n, 1);
    const wrong = createPgClient({
      host: '127.0.0.1', port: server.port, user: 'user_a', password: 'pw_wrong', database: 'db', ssl: 'disable',
    });
    await assert.rejects(() => wrong.connect(), (error) => {
      assert.equal(error.code, 'PG_AUTH_FAILED');
      assert.ok(!String(error.message).includes('pw_wrong'));
      return true;
    });
    await wrong.close();
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: sslmode=require 在服务端不支持 SSL 时报错', async () => {
  const server = await startFakePgServer({ auth: 'trust' });
  const client = createPgClient({
    host: '127.0.0.1', port: server.port, user: 'user_a', database: 'db', ssl: 'require', connectionTimeoutMs: 1000,
  });
  try {
    await assert.rejects(() => client.connect(), (error) => {
      assert.equal(error.code, 'PG_SSL_UNSUPPORTED');
      assert.ok(!String(error.message).includes('password'));
      return true;
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: ErrorResponse 保留 SQLSTATE 与错误消息', async () => {
  const server = await startFakePgServer({
    auth: 'trust',
    queryError: { code: '42601', message: 'syntax error at end of input' },
  });
  const client = createPgClient({
    host: '127.0.0.1', port: server.port, user: 'user_a', database: 'db', ssl: 'disable',
  });
  try {
    await client.connect();
    await assert.rejects(() => client.query('SELECT broken'), (error) => {
      assert.equal(error.code, 'PG_QUERY_FAILED');
      assert.equal(error.pgCode, '42601');
      assert.match(error.message, /syntax error at end of input/);
      return true;
    });
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: 并发 query 串行执行并保持顺序', async () => {
  const server = await startFakePgServer({
    auth: 'trust',
    selectResult: (sql) => ({
      columns: [{ name: 'n', typeOid: 23 }],
      rows: [[sql.includes('2') ? '2' : '1']],
    }),
  });
  const client = createPgClient({
    host: '127.0.0.1', port: server.port, user: 'user_a', database: 'db', ssl: 'disable',
  });
  try {
    await client.connect();
    const [first, second] = await Promise.all([client.query('SELECT 1'), client.query('SELECT 2')]);
    assert.equal(first.rows[0].n, 1);
    assert.equal(second.rows[0].n, 2);
    assert.deepEqual(server.received.queries, ['SELECT 1', 'SELECT 2']);
  } finally {
    await client.close();
    await server.close();
  }
});

test('pg-wire: 连接超时与连接拒绝错误不含密码', async () => {
  const silent = await startSilentTcpServer();
  const timeoutClient = createPgClient({
    host: '127.0.0.1', port: silent.port, user: 'user_a', password: 'pw_example', database: 'db', ssl: 'disable', connectionTimeoutMs: 150,
  });
  try {
    await assert.rejects(() => timeoutClient.connect(), (error) => {
      assert.equal(error.code, 'PG_CONNECT_TIMEOUT');
      assert.ok(!String(error.message).includes('pw_example'));
      return true;
    });
  } finally {
    await timeoutClient.close();
    await silent.close();
  }

  const port = await unusedPort();
  const refusedClient = createPgClient({
    host: '127.0.0.1', port, user: 'user_a', password: 'pw_example', database: 'db', ssl: 'disable', connectionTimeoutMs: 1000,
  });
  try {
    await assert.rejects(() => refusedClient.connect(), (error) => {
      assert.equal(error.code, 'PG_CONNECT_FAILED');
      assert.ok(!String(error.message).includes('pw_example'));
      assert.ok(!String(error.message).includes('user_a'));
      return true;
    });
  } finally {
    await refusedClient.close();
  }
});
