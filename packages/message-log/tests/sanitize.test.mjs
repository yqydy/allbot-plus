// 脱敏与字段白名单测试：键名脱敏、raw/headers 丢弃、递归/长度限制、contentMode、正文凭据模式。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { sanitizeLogEntry } from '../index.js';
import { sanitizeMetadata } from '../src/sanitize.js';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('sanitizeLogEntry 只保留白名单字段并补齐默认值', () => {
  const input = {
    id: 'log_example_01',
    channelId: 'http',
    accountId: 'account_a',
    accessType: 'webhook',
    unknownField: 'dropped',
    raw: { body: 'secret-raw' },
    headers: { authorization: 'Bearer secret-header-example' },
    token: 'secret-top-level',
    content: 'hello',
    messageType: 'invalid-type',
    segmentTypes: ['text', 'text', 'image', 1],
    viaAdapter: 1,
    occurredAt: '2026-12-16T00:00:00Z',
    createdAt: '2026-12-16T00:01:00Z',
    metadata: { safe: 'kept' },
  };
  const output = sanitizeLogEntry(input);
  assert.equal(output.id, 'log_example_01');
  assert.equal(output.apiVersion, '1.0');
  assert.equal(output.unknownField, undefined);
  assert.equal(output.raw, undefined);
  assert.equal(output.headers, undefined);
  assert.equal(output.token, undefined);
  assert.equal(output.channelId, 'http');
  assert.equal(output.accountId, 'account_a');
  assert.equal(output.accessType, 'webhook');
  assert.equal(output.viaAdapter, true);
  assert.equal(output.adapterType, 'webhook');
  assert.equal(output.messageType, null);
  assert.deepEqual(output.segmentTypes, ['text', 'image']);
  assert.equal(output.direction, 'inbound');
  assert.equal(output.stage, 'ingress');
  assert.equal(output.status, 'received');
  assert.equal(output.occurredAt, '2026-12-16T00:00:00.000Z');
  assert.equal(output.createdAt, '2026-12-16T00:01:00.000Z');
  assert.deepEqual(output.metadata, { safe: 'kept' });
  assert.equal(output.senderName, null);
  assert.equal(output.errorCode, null);
});

test('sanitizeLogEntry 强制 RPA 无适配器语义，默认值符合约定', () => {
  const rpa = sanitizeLogEntry({
    accessType: 'rpa',
    viaAdapter: true,
    adapterType: 'webhook',
    id: 'log_rpa_01',
  });
  assert.equal(rpa.viaAdapter, false);
  assert.equal(rpa.adapterType, null);
  assert.equal(rpa.stage, 'ingress');

  const custom = sanitizeLogEntry({ accessType: 'custom', viaAdapter: false, adapterType: 'custom' });
  assert.equal(custom.viaAdapter, false);
  assert.equal(custom.adapterType, null);

  const webhook = sanitizeLogEntry({ accessType: 'webhook', adapterType: null });
  assert.equal(webhook.viaAdapter, true);
  assert.equal(webhook.adapterType, 'webhook');

  const outbound = sanitizeLogEntry({ direction: 'outbound' });
  assert.equal(outbound.direction, 'outbound');
  assert.equal(outbound.stage, 'outbound');
  assert.equal(outbound.status, 'received');
});

test('敏感键名在 metadata 各层级替换为 [REDACTED]', () => {
  const output = sanitizeLogEntry({
    id: 'log_keys_01',
    metadata: {
      token: 'secret-token-example',
      accessToken: 'secret-access-token-example',
      accessKey: 'secret-access-key-example',
      API_KEY: 'secret-api-key-example',
      apikey: 'secret-apikey-example',
      'api-key': 'secret-api-key-hyphen-example',
      appSecret: 'secret-app-secret-example',
      encodingAesKey: 'secret-encoding-aes-example',
      ENCODINGAESKEY: 'secret-encoding-aes-upper-example',
      deviceKey: 'secret-device-key-example',
      sessionKey: 'secret-session-key-example',
      session_key: 'secret-session-key-underscore-example',
      password: 'secret-password-example',
      passwd: 'secret-passwd-example',
      secret: 'secret-value-example',
      privateKey: 'secret-private-key-example',
      'private-key': 'secret-private-key-hyphen-example',
      cookie: 'secret-cookie-example',
      Cookie: 'secret-cookie-upper-example',
      authorization: 'Bearer secret-authorization-example',
      credential: 'secret-credential-example',
      nested: {
        token: 'nested-secret-token-example',
        apiKey: { deep: 'secret-object-value-example' },
        note: 'kept-note',
        count: 3,
      },
      safe: 'kept-safe',
    },
  });
  const metadata = output.metadata;
  for (const key of [
    'token', 'accessToken', 'API_KEY', 'apikey', 'api-key', 'appSecret', 'encodingAesKey',
    'accessKey',
    'ENCODINGAESKEY', 'deviceKey', 'sessionKey', 'session_key', 'password', 'passwd', 'secret',
    'privateKey', 'private-key', 'cookie', 'Cookie', 'authorization', 'credential',
  ]) {
    assert.equal(metadata[key], '[REDACTED]', `${key} 应被脱敏`);
  }
  assert.equal(metadata.nested.token, '[REDACTED]');
  assert.equal(metadata.nested.apiKey, '[REDACTED]');
  assert.equal(metadata.nested.note, 'kept-note');
  assert.equal(metadata.nested.count, 3);
  assert.equal(metadata.safe, 'kept-safe');
  const serialized = JSON.stringify(metadata);
  for (const fragment of ['secret-token-example', 'secret-object-value-example', 'secret-cookie-example', 'nested-secret-token-example']) {
    assert.ok(!serialized.includes(fragment), `${fragment} 不应保留`);
  }
});

test('raw / headers / requestHeaders 在任何层级都被丢弃', () => {
  const output = sanitizeLogEntry({
    id: 'log_drop_01',
    raw: { body: 'top-raw' },
    headers: { authorization: 'top-header' },
    requestHeaders: { cookie: 'top-request-header' },
    metadata: {
      raw: 'meta-raw',
      headers: { authorization: 'meta-header' },
      Raw: 'meta-raw-upper',
      Headers: { cookie: 'meta-header-upper' },
      requestHeaders: { cookie: 'meta-request-header' },
      deep: {
        raw: 'deep-raw',
        headers: 'deep-headers',
        requestHeaders: 'deep-request-headers',
        nested: { raw: 'deeper-raw', keep: 'ok' },
      },
      keep: 'kept',
    },
  });
  assert.equal(output.raw, undefined);
  assert.equal(output.headers, undefined);
  assert.equal(output.requestHeaders, undefined);
  const metadata = output.metadata;
  assert.equal('raw' in metadata, false);
  assert.equal('headers' in metadata, false);
  assert.equal('Raw' in metadata, false);
  assert.equal('Headers' in metadata, false);
  assert.equal('requestHeaders' in metadata, false);
  assert.equal('raw' in metadata.deep, false);
  assert.equal('headers' in metadata.deep, false);
  assert.equal('requestHeaders' in metadata.deep, false);
  assert.deepEqual(metadata.deep.nested, { keep: 'ok' });
  assert.equal(metadata.keep, 'kept');
  const serialized = JSON.stringify(output);
  for (const fragment of [
    'top-raw', 'top-header', 'top-request-header', 'meta-raw', 'meta-header',
    'deep-raw', 'deep-headers', 'deep-request-headers', 'deeper-raw',
  ]) {
    assert.ok(!serialized.includes(fragment), `${fragment} 不应保留`);
  }
});

test('metadata 递归深度、字符串、数组、对象键数限制与循环引用安全', () => {
  const circular = { name: 'loop' };
  circular.self = circular;
  const deep = { a: { b: { c: { d: { e: { f: { g: 'deep-value-example' } } } } } } };
  const manyKeys = {};
  for (let index = 0; index < 60; index += 1) manyKeys[`k${index}`] = index;
  const metadata = sanitizeMetadata({
    long: 'x'.repeat(2000),
    array: Array.from({ length: 150 }, (_, index) => index),
    manyKeys,
    circular,
    unsupported: {
      fn() {},
      undef: undefined,
      sym: Symbol('x'),
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      date: new Date('2026-01-01T00:00:00.000Z'),
      big: 10n,
      buffer: Buffer.from('binary'),
    },
    ...deep,
  });
  assert.equal(metadata.long.length, 1024);
  assert.ok(metadata.long.endsWith('…'));
  assert.equal(metadata.array.length, 100);
  assert.equal(metadata.array[99], 99);
  assert.equal(Object.keys(metadata.manyKeys).length, 50);
  assert.equal(metadata.manyKeys.k0, 0);
  assert.equal(metadata.manyKeys.k49, 49);
  assert.equal('k50' in metadata.manyKeys, false);
  assert.equal(metadata.a.b.c.d.e.f, '[TRUNCATED]');
  assert.ok(!JSON.stringify(metadata).includes('deep-value-example'));
  assert.equal(metadata.circular.name, 'loop');
  assert.equal(metadata.circular.self, '[CIRCULAR]');
  assert.doesNotThrow(() => JSON.stringify(metadata));
  assert.equal('fn' in metadata.unsupported, false);
  assert.equal('undef' in metadata.unsupported, false);
  assert.equal('sym' in metadata.unsupported, false);
  assert.equal('buffer' in metadata.unsupported, false);
  assert.equal(metadata.unsupported.nan, null);
  assert.equal(metadata.unsupported.inf, null);
  assert.equal(metadata.unsupported.date, '2026-01-01T00:00:00.000Z');
  assert.equal(metadata.unsupported.big, '10');
  assert.equal(sanitizeMetadata(null).constructor, Object);
  assert.deepEqual(sanitizeMetadata('not-object'), {});
});

test('contentMode none/summary/full 与 contentLength/contentHash', () => {
  const long = 'x'.repeat(600);
  const summary = sanitizeLogEntry({ content: long });
  assert.equal(summary.contentMode, undefined);
  assert.equal(summary.content.length, 513);
  assert.equal(summary.content, `${'x'.repeat(512)}…`);
  assert.equal(summary.contentLength, 600);
  assert.equal(summary.contentHash, sha256(long));

  const none = sanitizeLogEntry({ content: 'body-example', contentMode: 'none' });
  assert.equal(none.content, null);
  assert.equal(none.contentLength, 12);
  assert.equal(none.contentHash, sha256('body-example'));

  const noneByOption = sanitizeLogEntry({ content: 'body-example' }, { contentMode: 'none' });
  assert.equal(noneByOption.content, null);

  const entryOverride = sanitizeLogEntry(
    { content: 'y'.repeat(700), contentMode: 'full' },
    { contentMode: 'none' },
  );
  assert.equal(entryOverride.content.length, 700);

  const full = sanitizeLogEntry({ content: 'z'.repeat(9000), contentMode: 'full' });
  assert.equal(full.content.length, 8192);
  assert.equal(full.content, 'z'.repeat(8192));
  assert.equal(full.contentLength, 9000);
  assert.equal(full.contentHash, sha256('z'.repeat(9000)));

  const preserved = sanitizeLogEntry({
    content: 'abc',
    contentLength: 99,
    contentHash: 'A'.repeat(64),
  });
  assert.equal(preserved.contentLength, 99);
  assert.equal(preserved.contentHash, 'a'.repeat(64));

  const invalidMode = sanitizeLogEntry({ content: 'abc', contentMode: 'weird' });
  assert.equal(invalidMode.content, 'abc');
});

test('正文中的 Bearer / sk- / token= 等凭据模式被脱敏，普通数字和消息 ID 保留', () => {
  const text = 'token Bearer abcdefghijklmnopqrstuvwxyz sk-abcdefghijkl123456 '
    + 'api_key=verysecretvalue123 user_a msg_12345 2026-12-16 13800138000';
  const output = sanitizeLogEntry({ content: text, contentMode: 'full' });
  const content = output.content;
  assert.ok(content.includes('Bearer [REDACTED]'));
  assert.ok(content.includes('[REDACTED]'));
  assert.ok(content.includes('api_key=[REDACTED]'));
  assert.ok(content.includes('user_a'));
  assert.ok(content.includes('msg_12345'));
  assert.ok(content.includes('2026-12-16'));
  assert.ok(content.includes('13800138000'));
  assert.ok(!content.includes('abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!content.includes('sk-abcdefghijkl123456'));
  assert.ok(!content.includes('verysecretvalue123'));
  assert.equal(output.contentLength, text.length);
  assert.equal(output.contentHash, sha256(text));

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyX2EifQ.signaturepart123456';
  const outputJwt = sanitizeLogEntry({ content: `jwt ${jwt} end`, contentMode: 'full' });
  assert.equal(outputJwt.content, 'jwt [REDACTED] end');

  const shortTokens = sanitizeLogEntry({
    content: 'a sk-abc123 b Bearer token123 c',
    contentMode: 'full',
  });
  assert.equal(shortTokens.content, 'a [REDACTED] b Bearer [REDACTED] c');
});

test('errorCode 同样脱敏并截断到 256 字符，普通错误码保留', () => {
  const bearer = sanitizeLogEntry({ errorCode: 'UPSTREAM_FAILED: Bearer test-token-example' });
  assert.equal(bearer.errorCode, 'UPSTREAM_FAILED: Bearer [REDACTED]');

  const keyed = sanitizeLogEntry({
    errorCode: 'token=secret-token-example api_key=secret-api-key-example',
  });
  assert.equal(keyed.errorCode, 'token=[REDACTED] api_key=[REDACTED]');

  const plain = sanitizeLogEntry({ errorCode: 'RPA_BLOCKED' });
  assert.equal(plain.errorCode, 'RPA_BLOCKED');

  const ordinary = sanitizeLogEntry({ errorCode: 'AUTH_FORBIDDEN user_a msg_12345 2026-12-16' });
  assert.equal(ordinary.errorCode, 'AUTH_FORBIDDEN user_a msg_12345 2026-12-16');

  const long = sanitizeLogEntry({ errorCode: 'E'.repeat(300) });
  assert.equal(long.errorCode.length, 256);
  assert.equal(long.errorCode, `${'E'.repeat(255)}…`);

  const exact = sanitizeLogEntry({ errorCode: 'F'.repeat(256) });
  assert.equal(exact.errorCode, 'F'.repeat(256));

  const longBearer = sanitizeLogEntry({ errorCode: `upstream Bearer ${'t'.repeat(300)}` });
  assert.equal(longBearer.errorCode, 'upstream Bearer [REDACTED]…');
  assert.ok(!longBearer.errorCode.includes('tttt'));

  assert.equal(sanitizeLogEntry({ errorCode: '' }).errorCode, null);
  assert.equal(sanitizeLogEntry({ errorCode: undefined }).errorCode, null);
  assert.equal(sanitizeLogEntry({ errorCode: null }).errorCode, null);
});

test('其余字符串字段与 segmentTypes 也受限，非对象输入返回 null', () => {
  const output = sanitizeLogEntry({
    id: 'log_extra_01',
    senderName: `Bearer abcdefghijklmnopqrstuvwxyz ${'n'.repeat(2000)}`,
    adapterType: 'webhook',
    segmentTypes: [
      ...Array.from({ length: 150 }, () => 'same'),
      'first',
      'second',
      '',
      123,
    ],
  });
  assert.ok(output.senderName.startsWith('Bearer [REDACTED]'));
  assert.ok(output.senderName.length <= 1024);
  assert.deepEqual(output.segmentTypes, ['same', 'first', 'second']);
  assert.equal(output.adapterType, 'webhook');
  assert.equal(sanitizeLogEntry(null), null);
  assert.equal(sanitizeLogEntry(undefined), null);
  assert.equal(sanitizeLogEntry([]), null);
  assert.equal(sanitizeLogEntry('text'), null);
});
