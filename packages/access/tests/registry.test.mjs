// 适配器注册表测试：按 type 单例、默认注册表、绑定/解绑、RPA 不绑定与扩展类型。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAccessAdapterRegistry,
  createDefaultAccessRegistry,
  defineAccessAdapter,
  createIngressPipeline,
} from '../index.js';
import { ACCESS_TYPES } from '../../contracts/index.js';
import {
  createCapabilityPlugin,
  createFakePlugin,
  createHttpPlugin,
  createRpaPlugin,
  createWebhookPlugin,
} from './fixtures/fake-plugins.mjs';

const DRAFT = Object.freeze({
  messageId: 'msg_example_01',
  sessionId: 'session_example_01',
  messageStr: 'hello from fake plugin',
});

function createLog() {
  const entries = [];
  return {
    entries,
    record(entry) {
      entries.push(entry);
      return { ok: true, id: `log_example_${entries.length}` };
    },
  };
}

test('默认注册表预注册六种适配器类型且不含 rpa', () => {
  const registry = createDefaultAccessRegistry();
  const expected = ['http', 'webhook', 'websocket', 'cli', 'sdk', 'custom'];
  assert.deepEqual(registry.types().sort(), [...expected].sort());
  for (const type of expected) {
    assert.equal(registry.has(type), true);
    const adapter = registry.get(type);
    assert.ok(adapter);
    assert.equal(adapter.type, type);
    assert.equal(adapter.apiVersion, '1.0');
    assert.equal(typeof adapter.adaptInbound, 'function');
  }
  assert.equal(registry.has('rpa'), false);
  assert.equal(registry.get('rpa'), null);
  assert.equal(registry.has('mqtt'), false);
  assert.equal(registry.get('mqtt'), null);
});

test('get(type) 多次返回同一实例；types/entries 与注册内容一致', () => {
  const registry = createDefaultAccessRegistry();
  for (const type of registry.types()) {
    assert.equal(registry.get(type), registry.get(type));
  }
  const pairs = registry.entries();
  assert.equal(pairs.length, registry.types().length);
  for (const [type, adapter] of pairs) {
    assert.equal(type, adapter.type);
    assert.equal(registry.get(type), adapter);
  }
});

test('同一 type 重复 register 报错，先注册的实例保持不变', () => {
  const registry = createAccessAdapterRegistry({ adapters: [] });
  const first = defineAccessAdapter({
    type: 'mqtt',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
  });
  const second = defineAccessAdapter({
    type: 'mqtt',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
  });
  assert.equal(registry.register(first), first);
  assert.throws(() => registry.register(second), /已注册/);
  assert.throws(() => registry.register(first), /已注册/);
  assert.equal(registry.get('mqtt'), first);
});

test('非法适配器与 rpa 适配器拒绝注册', () => {
  const registry = createAccessAdapterRegistry({ adapters: [] });
  assert.throws(() => registry.register(null), TypeError);
  assert.throws(() => registry.register({}), TypeError);
  assert.throws(() => registry.register({ type: 'mqtt' }), /adaptInbound/);
  assert.throws(() => registry.register({ type: 'MQTT', adaptInbound() {} }), TypeError);
  assert.throws(
    () => registry.register({ type: ACCESS_TYPES.RPA, adaptInbound: ({ draft }) => ({ ok: true, draft }) }),
    /rpa/,
  );
  assert.throws(
    () => createAccessAdapterRegistry({
      adapters: [{ type: ACCESS_TYPES.RPA, adaptInbound: ({ draft }) => ({ ok: true, draft }) }],
    }),
    /rpa/,
  );
  assert.equal(registry.types().length, 0);
});

test('两个 http 插件 attach 到同一个适配器实例', () => {
  const registry = createDefaultAccessRegistry();
  const pluginA = createHttpPlugin('fake_http_a');
  const pluginB = createHttpPlugin('fake_http_b');
  const adapter = registry.get('http');

  assert.equal(registry.bindPlugin(pluginA), adapter);
  assert.equal(registry.bindPlugin(pluginB), adapter);
  assert.equal(registry.get('http'), registry.get('http'));
  assert.deepEqual(adapter.attached, [pluginA, pluginB]);
  assert.equal(adapter.attachedCount, 2);
  assert.deepEqual(registry.boundPlugins('http'), [pluginA, pluginB]);

  const callsBefore = adapter.calls;
  const resultA = adapter.adaptInbound({
    plugin: pluginA,
    accountId: 'account_a',
    accessType: 'http',
    draft: DRAFT,
  });
  const resultB = adapter.adaptInbound({
    plugin: pluginB,
    accountId: 'account_b',
    accessType: 'http',
    draft: DRAFT,
  });
  assert.equal(resultA.ok, true);
  assert.equal(resultA.draft, DRAFT);
  assert.equal(resultB.ok, true);
  assert.equal(resultB.draft, DRAFT);
  assert.equal(adapter.calls, callsBefore + 2);
  assert.equal(adapter.stats().calls, callsBefore + 2);
  assert.equal(adapter.stats().attached, 2);
});

test('两个 webhook 插件 attach 到同一个适配器实例', () => {
  const registry = createDefaultAccessRegistry();
  const pluginA = createWebhookPlugin('fake_webhook_a');
  const pluginB = createWebhookPlugin('fake_webhook_b');
  const adapter = registry.get('webhook');
  const httpAdapter = registry.get('http');

  assert.equal(registry.bindPlugin(pluginA), adapter);
  assert.equal(registry.bindPlugin(pluginB), adapter);
  assert.notEqual(adapter, httpAdapter);
  assert.deepEqual(adapter.attached, [pluginA, pluginB]);
  assert.equal(adapter.attachedCount, 2);
  assert.equal(httpAdapter.attachedCount, 0);

  const callsBefore = adapter.calls;
  assert.equal(
    adapter.adaptInbound({
      plugin: pluginA,
      accountId: 'account_a',
      accessType: 'webhook',
      draft: DRAFT,
    }).ok,
    true,
  );
  assert.equal(
    adapter.adaptInbound({
      plugin: pluginB,
      accountId: 'account_b',
      accessType: 'webhook',
      draft: DRAFT,
    }).ok,
    true,
  );
  assert.equal(adapter.calls, callsBefore + 2);
});

test('detachPlugin 从共享适配器解绑并支持重新绑定', () => {
  const registry = createDefaultAccessRegistry();
  const pluginA = createHttpPlugin('fake_http_a');
  const pluginB = createHttpPlugin('fake_http_b');
  const adapter = registry.get('http');
  registry.bindPlugin(pluginA);
  registry.bindPlugin(pluginB);

  assert.deepEqual(registry.detachPlugin(pluginA), ['http']);
  assert.deepEqual(adapter.attached, [pluginB]);
  assert.equal(adapter.attachedCount, 1);
  assert.deepEqual(registry.boundPlugins('http'), [pluginB]);
  assert.deepEqual(registry.detachPlugin(pluginA), []);
  assert.deepEqual(registry.detachPlugin(null), []);

  assert.equal(registry.bindPlugin(pluginA), adapter);
  assert.deepEqual(adapter.attached, [pluginB, pluginA]);
  assert.equal(adapter.attachedCount, 2);
});

test('bindPlugin 对同一插件幂等：不重复 attach 也不重复计数', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createHttpPlugin('fake_http_a');
  const adapter = registry.get('http');
  assert.equal(registry.bindPlugin(plugin), adapter);
  assert.equal(registry.bindPlugin(plugin), adapter);
  assert.deepEqual(adapter.attached, [plugin]);
  assert.equal(adapter.attachedCount, 1);
});

test('RPA 插件 bindPlugin 返回 null、不绑定任何适配器', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createRpaPlugin('fake_rpa');
  assert.equal(registry.bindPlugin(plugin), null);
  assert.equal(registry.bindPlugin(plugin), null);
  assert.equal(registry.get('rpa'), null);
  assert.equal(registry.boundPlugins('rpa').length, 0);
  for (const type of registry.types()) {
    assert.equal(registry.get(type).attachedCount, 0);
    assert.equal(registry.boundPlugins(type).length, 0);
  }
});

test('混合能力插件按默认 access.type 绑定；resolve 返回 rpa 不影响注册', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createCapabilityPlugin('fake_mixed', {
    defaultType: ACCESS_TYPES.HTTP,
    capabilities: [ACCESS_TYPES.HTTP, ACCESS_TYPES.RPA],
    resolve: () => ACCESS_TYPES.RPA,
  });
  const adapter = registry.get('http');
  assert.equal(registry.bindPlugin(plugin), adapter);
  assert.deepEqual(adapter.attached, [plugin]);
  assert.equal(adapter.attachedCount, 1);
  assert.equal(registry.get('rpa'), null);
});

test('未知类型 bindPlugin 报 NO_ACCESS_ADAPTER，不静默降级', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createFakePlugin('fake_mqtt', { type: 'mqtt', capabilities: ['mqtt'] });
  let caught;
  assert.throws(() => registry.bindPlugin(plugin), (error) => {
    caught = error;
    return /没有可用适配器/.test(error.message);
  });
  assert.equal(caught.code, 'NO_ACCESS_ADAPTER');
  for (const type of registry.types()) {
    assert.equal(registry.get(type).attachedCount, 0);
  }
});

test('未声明 access 的旧插件绑定到 custom 适配器', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createFakePlugin('legacy_plugin');
  const adapter = registry.get('custom');
  assert.equal(registry.bindPlugin(plugin), adapter);
  assert.deepEqual(adapter.attached, [plugin]);
  assert.equal(adapter.attachedCount, 1);
});

test('非法 access 声明与非法插件对象在 bindPlugin 阶段抛错', () => {
  const registry = createDefaultAccessRegistry();
  assert.throws(() => registry.bindPlugin(null), TypeError);
  assert.throws(() => registry.bindPlugin('plugin'), TypeError);
  const badType = createFakePlugin('fake_bad', { type: 'HTTP' });
  assert.throws(() => registry.bindPlugin(badType), TypeError);
  const badCapabilities = createFakePlugin('fake_bad_caps', { type: 'http', capabilities: ['rpa'] });
  assert.throws(() => registry.bindPlugin(badCapabilities), /capabilities/);
});

test('自定义适配器工厂：attach/detach 钩子与绑定集合/调用计数', () => {
  const registry = createAccessAdapterRegistry({ adapters: [] });
  const attachHooks = [];
  const detachHooks = [];
  const adapter = defineAccessAdapter({
    type: 'mqtt',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
    attach(plugin) {
      attachHooks.push(plugin.id);
    },
    detach(plugin) {
      detachHooks.push(plugin.id);
    },
  });
  registry.register(adapter);
  const pluginA = createFakePlugin('fake_mqtt_a', { type: 'mqtt' });
  const pluginB = createFakePlugin('fake_mqtt_b', { type: 'mqtt' });

  assert.equal(registry.bindPlugin(pluginA), adapter);
  assert.equal(registry.bindPlugin(pluginA), adapter);
  assert.equal(registry.bindPlugin(pluginB), adapter);
  assert.deepEqual(attachHooks, ['fake_mqtt_a', 'fake_mqtt_b']);
  assert.deepEqual(adapter.attached, [pluginA, pluginB]);
  assert.equal(adapter.attachedCount, 2);

  assert.equal(adapter.adaptInbound({ plugin: pluginA, accountId: 'a', accessType: 'mqtt', draft: DRAFT }).ok, true);
  assert.equal(adapter.adaptInbound({ plugin: pluginB, accountId: 'b', accessType: 'mqtt', draft: DRAFT }).ok, true);
  assert.equal(adapter.calls, 2);
  adapter.resetStats();
  assert.equal(adapter.calls, 0);
  assert.equal(adapter.attachedCount, 2);

  registry.detachPlugin(pluginA);
  assert.deepEqual(detachHooks, ['fake_mqtt_a']);
  assert.deepEqual(adapter.attached, [pluginB]);
  registry.detachPlugin(pluginA);
  assert.deepEqual(detachHooks, ['fake_mqtt_a']);
});

test('未提供 attach/detach 的原始适配器也可注册绑定并保持实例身份', () => {
  const registry = createAccessAdapterRegistry({ adapters: [] });
  const rawAdapter = {
    type: 'sse',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
  };
  registry.register(rawAdapter);
  const plugin = createFakePlugin('fake_sse', { type: 'sse' });
  assert.equal(registry.bindPlugin(plugin), rawAdapter);
  assert.equal(registry.get('sse'), rawAdapter);
  assert.deepEqual(registry.boundPlugins('sse'), [plugin]);
  assert.deepEqual(registry.detachPlugin(plugin), ['sse']);
  assert.deepEqual(registry.boundPlugins('sse'), []);
});

test('attach 钩子抛错时回滚绑定集合与适配器状态', () => {
  const registry = createAccessAdapterRegistry({ adapters: [] });
  const adapter = defineAccessAdapter({
    type: 'broken',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
    attach() {
      throw new Error('attach 钩子失败');
    },
  });
  registry.register(adapter);
  const plugin = createFakePlugin('fake_broken', { type: 'broken' });
  assert.throws(() => registry.bindPlugin(plugin), /attach 钩子失败/);
  assert.equal(adapter.attachedCount, 0);
  assert.deepEqual(registry.boundPlugins('broken'), []);
  assert.deepEqual(adapter.attached, []);
});

test('registry 通过 pipeline 可共享复用（基础路由预检）', async () => {
  // 这里只验证 registry 与 pipeline 的导出能协同加载；完整 pipeline 语义在 pipeline 测试中覆盖。
  const registry = createDefaultAccessRegistry();
  const plugin = createHttpPlugin('fake_http_pipeline');
  registry.bindPlugin(plugin);
  const log = createLog();
  const pipeline = createIngressPipeline({ registry, log, now: () => Date.parse('2026-12-16T08:00:00.000Z') });
  const result = pipeline.runIngress(plugin, 'account_a', DRAFT);
  assert.equal(result.ok, true);
  assert.equal(result.accessType, 'http');
  assert.equal(result.viaAdapter, true);
  assert.equal(registry.get('http').attachedCount, 1);
  assert.equal(log.entries.length, 1);
});
