// 公共契约测试：access 声明校验、默认 custom、字符串简写与同步 resolve 语义。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCESS_TYPES,
  LOG_API_VERSION,
  PLUGIN_API_VERSION,
  defineAccessDeclaration,
  normalizeAccessDeclaration,
  resolveAccessType,
} from '../index.js';

test('版本常量与 ACCESS_TYPES 固定', () => {
  assert.equal(PLUGIN_API_VERSION, '1.0');
  assert.equal(LOG_API_VERSION, '1.0');
  assert.deepEqual(ACCESS_TYPES, {
    HTTP: 'http',
    WEBHOOK: 'webhook',
    RPA: 'rpa',
    WEBSOCKET: 'websocket',
    CLI: 'cli',
    SDK: 'sdk',
    CUSTOM: 'custom',
  });
  assert.equal(Object.isFrozen(ACCESS_TYPES), true);
});

test('defineAccessDeclaration 校验静态声明并冻结', () => {
  const declaration = defineAccessDeclaration({ type: 'webhook', capabilities: ['webhook'] });
  assert.equal(declaration.type, 'webhook');
  assert.deepEqual(declaration.capabilities, ['webhook']);
  assert.equal(Object.isFrozen(declaration), true);
  assert.equal(Object.isFrozen(declaration.capabilities), true);
  assert.throws(() => {
    declaration.type = 'http';
  }, TypeError);
  assert.throws(() => {
    declaration.capabilities.push('rpa');
  }, TypeError);
});

test('capabilities 省略时等于 [type]，重复项去重保序', () => {
  assert.deepEqual(defineAccessDeclaration({ type: 'http' }).capabilities, ['http']);
  assert.deepEqual(
    defineAccessDeclaration({ type: 'http', capabilities: ['http', 'rpa', 'http'] }).capabilities,
    ['http', 'rpa'],
  );
});

test('支持 resolve/note 与未来扩展字段', () => {
  const resolve = () => 'rpa';
  const declaration = defineAccessDeclaration({
    type: 'http',
    capabilities: ['http', 'rpa'],
    resolve,
    note: '说明',
    future: { flag: true },
  });
  assert.equal(declaration.resolve, resolve);
  assert.equal(declaration.note, '说明');
  assert.deepEqual(declaration.future, { flag: true });
});

test('非法 access 输入与 type 抛出 TypeError', () => {
  for (const type of ['', 'HTTP', '1http', 'http space', 'http!', 'rpa?', 1, null, undefined]) {
    assert.throws(() => defineAccessDeclaration({ type }), TypeError);
  }
  for (const input of [null, undefined, 'http', [], 42, true]) {
    assert.throws(() => defineAccessDeclaration(input), TypeError);
  }
});

test('capabilities 校验：非数组、空数组、非法项、缺少默认 type', () => {
  assert.throws(() => defineAccessDeclaration({ type: 'http', capabilities: 'http' }), TypeError);
  assert.throws(() => defineAccessDeclaration({ type: 'http', capabilities: [] }), TypeError);
  assert.throws(
    () => defineAccessDeclaration({ type: 'http', capabilities: ['http', 'BAD'] }),
    TypeError,
  );
  assert.throws(
    () => defineAccessDeclaration({ type: 'http', capabilities: ['rpa'] }),
    /必须包含默认类型/,
  );
  assert.throws(
    () => defineAccessDeclaration({ type: 'http', capabilities: ['http', 42] }),
    TypeError,
  );
  assert.doesNotThrow(
    () => defineAccessDeclaration({ type: 'http', capabilities: ['http', 'http'] }),
  );
});

test('resolve 与 note 字段类型校验', () => {
  assert.throws(() => defineAccessDeclaration({ type: 'http', resolve: 'rpa' }), TypeError);
  assert.throws(() => defineAccessDeclaration({ type: 'http', resolve: null }), TypeError);
  assert.throws(() => defineAccessDeclaration({ type: 'http', note: 42 }), TypeError);
  assert.throws(
    () => defineAccessDeclaration({ type: 'http', resolve: async () => 'http' }),
    /同步函数/,
  );
});

test('normalizeAccessDeclaration：undefined/null 默认 custom，字符串简写', () => {
  for (const input of [undefined, null]) {
    const declaration = normalizeAccessDeclaration(input);
    assert.equal(declaration.type, 'custom');
    assert.deepEqual(declaration.capabilities, ['custom']);
    assert.equal(Object.isFrozen(declaration), true);
  }
  const fromString = normalizeAccessDeclaration('http');
  assert.equal(fromString.type, 'http');
  assert.deepEqual(fromString.capabilities, ['http']);
  assert.equal(fromString.resolve, undefined);
  assert.throws(() => normalizeAccessDeclaration('HTTP'), TypeError);
  assert.throws(() => normalizeAccessDeclaration(''), TypeError);
  assert.throws(() => normalizeAccessDeclaration(123), TypeError);
  assert.throws(() => normalizeAccessDeclaration([]), TypeError);
});

test('normalizeAccessDeclaration：对象形态校验并保留 capabilities', () => {
  const declaration = normalizeAccessDeclaration({
    type: 'http',
    capabilities: ['http', 'rpa'],
    note: 'mixed access',
  });
  assert.equal(declaration.type, 'http');
  assert.deepEqual(declaration.capabilities, ['http', 'rpa']);
  assert.equal(declaration.note, 'mixed access');
  assert.equal(Object.isFrozen(declaration), true);
});

test('resolveAccessType：缺省 access 返回 custom，静态声明返回 type', () => {
  assert.equal(resolveAccessType({ id: 'legacy_plugin' }), 'custom');
  assert.equal(resolveAccessType({ id: 'legacy_plugin', access: null }), 'custom');
  assert.equal(
    resolveAccessType({ id: 'static_http', access: { type: 'http', capabilities: ['http'] } }),
    'http',
  );
  assert.equal(resolveAccessType({ id: 'string_access', access: 'webhook' }), 'webhook');
  assert.equal(resolveAccessType({ id: 'rpa_plugin', access: { type: 'rpa' } }), 'rpa');
});

test('resolveAccessType：resolve 收到同一 context 并返回 capabilities 内类型', () => {
  const context = {
    accountId: 'account_a',
    draft: { messageId: 'msg_example_01' },
    provider: { id: 'fake_mixed' },
  };
  let received;
  const plugin = {
    id: 'fake_mixed',
    access: {
      type: 'http',
      capabilities: ['http', 'rpa'],
      resolve(input) {
        received = input;
        return 'rpa';
      },
    },
  };
  assert.equal(resolveAccessType(plugin, context), 'rpa');
  assert.equal(received, context);
});

test('resolveAccessType：越界返回值、抛错、Promise/thenable 均抛错', () => {
  const make = (resolve, capabilities = ['http']) => ({
    id: 'fake_resolve',
    access: { type: 'http', capabilities, resolve },
  });

  assert.throws(() => resolveAccessType(make(() => 'webhook')), /capabilities/);
  assert.throws(() => resolveAccessType(make(() => null)), /capabilities/);
  assert.throws(() => resolveAccessType(make(() => 42)), /capabilities/);
  assert.throws(
    () => resolveAccessType(make(() => {
      throw new Error('账号配置损坏');
    })),
    /账号配置损坏/,
  );
  assert.throws(() => resolveAccessType(make(async () => 'http')), /同步/);
  assert.throws(
    () => resolveAccessType(make(async () => {
      throw new Error('异步失败');
    })),
    /同步/,
  );
  assert.throws(
    () => resolveAccessType(make(() => Promise.resolve('http'))),
    /同步/,
  );
  assert.throws(
    () => resolveAccessType(make(() => Promise.reject(new Error('异步拒绝')))),
    /同步/,
  );
  assert.throws(
    () => resolveAccessType(make(() => ({ then() {} }))),
    /同步/,
  );
});

test('resolveAccessType：非法插件或非法声明抛错', () => {
  assert.throws(() => resolveAccessType(null), TypeError);
  assert.throws(() => resolveAccessType('http'), TypeError);
  assert.throws(() => resolveAccessType({ id: 'bad_type', access: { type: 'HTTP' } }), TypeError);
  assert.throws(
    () => resolveAccessType({ id: 'bad_caps', access: { type: 'http', capabilities: ['rpa'] } }),
    /capabilities/,
  );
  assert.throws(
    () => resolveAccessType({ id: 'bad_resolve', access: { type: 'http', resolve: 'rpa' } }),
    TypeError,
  );
});

test('resolveAccessType：自定义扩展类型可直接声明', () => {
  const plugin = {
    id: 'mqtt_plugin',
    access: {
      type: 'mqtt',
      capabilities: ['mqtt', 'custom'],
      resolve: ({ accountId }) => (accountId === 'account_a' ? 'mqtt' : 'custom'),
    },
  };
  assert.equal(resolveAccessType(plugin, { accountId: 'account_a' }), 'mqtt');
  assert.equal(resolveAccessType(plugin, { accountId: 'account_b' }), 'custom');
});
