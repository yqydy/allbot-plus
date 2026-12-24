// 预置共享适配器测试：pass-through、草稿校验、扩展钩子、共享计数与绑定集合。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createGenericAccessAdapter,
  createHttpAdapter,
  createWebhookAdapter,
  defineAccessAdapter,
} from '../index.js';
import { ACCESS_TYPES } from '../../contracts/index.js';
import { createHttpPlugin } from './fixtures/fake-plugins.mjs';

function baseDraft() {
  return {
    messageId: 'msg_example_01',
    sessionId: 'session_example_01',
    messageType: 'dm',
    messageStr: 'hello from fake channel',
    sender: { id: 'wxid_example_01', name: 'user_a' },
    segments: [{ type: 'text', text: 'hello from fake channel' }],
    timestamp: '2026-12-16T07:59:00.000Z',
    raw: { token: 'test-token-example', text: 'raw-not-logged' },
    token: 'test-token-example',
    headers: { authorization: 'Bearer test-token-example' },
  };
}

function inputFor(type, draft, plugin = createHttpPlugin('fake_plugin')) {
  return {
    plugin,
    accountId: 'account_a',
    accessType: type,
    draft,
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
  };
}

test('createHttpAdapter：类型、版本、默认状态与 pass-through 引用不变', () => {
  const adapter = createHttpAdapter();
  assert.equal(adapter.type, ACCESS_TYPES.HTTP);
  assert.equal(adapter.apiVersion, '1.0');
  assert.deepEqual(adapter.attached, []);
  assert.equal(adapter.attachedCount, 0);
  assert.equal(adapter.calls, 0);

  const draft = baseDraft();
  const snapshot = structuredClone(draft);
  const result = adapter.adaptInbound(inputFor('http', draft));
  assert.equal(result.ok, true);
  assert.equal(result.draft, draft);
  assert.equal(result.problem, undefined);
  assert.deepEqual(draft, snapshot);
  assert.equal(adapter.calls, 1);
  assert.equal(adapter.adaptCalls, 1);
  assert.deepEqual(adapter.stats(), { type: 'http', calls: 1, attached: 0 });
});

test('createHttpAdapter：非法草稿返回 INVALID_DRAFT，不抛错', () => {
  const adapter = createHttpAdapter();
  for (const draft of [null, undefined, 'text', 42, true, [], () => {}]) {
    const result = adapter.adaptInbound(inputFor('http', draft));
    assert.deepEqual(result, { ok: false, problem: 'INVALID_DRAFT' });
  }
  assert.equal(adapter.calls, 7);
});

test('createHttpAdapter：draft.http 只校验形状，不修改草稿', () => {
  const adapter = createHttpAdapter();
  const withMetadata = baseDraft();
  withMetadata.http = { method: 'POST', path: '/inbound' };
  const snapshot = structuredClone(withMetadata);
  const passed = adapter.adaptInbound(inputFor('http', withMetadata));
  assert.equal(passed.ok, true);
  assert.equal(passed.draft, withMetadata);
  assert.deepEqual(withMetadata, snapshot);

  const withNullMetadata = baseDraft();
  withNullMetadata.http = null;
  assert.equal(adapter.adaptInbound(inputFor('http', withNullMetadata)).ok, true);

  const bad = baseDraft();
  bad.http = 'not-an-object';
  assert.deepEqual(
    adapter.adaptInbound(inputFor('http', bad)),
    { ok: false, problem: 'INVALID_HTTP_METADATA' },
  );
  assert.equal(bad.http, 'not-an-object');
});

test('createHttpAdapter：validateRequest 扩展位与问题透传', () => {
  const seen = [];
  const adapter = createHttpAdapter({
    validateRequest(input) {
      seen.push(input);
      if (input.draft.messageId === 'msg_denied') return 'HTTP_AUTH_REQUIRED';
      if (input.draft.messageId === 'msg_false') return false;
      if (input.draft.messageId === 'msg_object') return { ok: false, problem: 'HTTP_REPLAYED' };
      return true;
    },
  });
  const plugin = createHttpPlugin('fake_http');
  const denied = baseDraft();
  denied.messageId = 'msg_denied';
  assert.deepEqual(
    adapter.adaptInbound({ ...inputFor('http', denied, plugin) }),
    { ok: false, problem: 'HTTP_AUTH_REQUIRED' },
  );
  const falsy = baseDraft();
  falsy.messageId = 'msg_false';
  assert.deepEqual(
    adapter.adaptInbound(inputFor('http', falsy, plugin)),
    { ok: false, problem: 'HTTP_REJECTED' },
  );
  const objectRejected = baseDraft();
  objectRejected.messageId = 'msg_object';
  assert.deepEqual(
    adapter.adaptInbound(inputFor('http', objectRejected, plugin)),
    { ok: false, problem: 'HTTP_REPLAYED' },
  );
  const accepted = baseDraft();
  const result = adapter.adaptInbound(inputFor('http', accepted, plugin));
  assert.equal(result.ok, true);
  assert.equal(result.draft, accepted);
  assert.equal(seen.length, 4);
  assert.equal(seen[0].plugin, plugin);
  assert.equal(seen[0].accountId, 'account_a');
  assert.equal(seen[0].accessType, 'http');
  assert.equal(typeof seen[0].now, 'function');

  // 扩展钩子必须同步返回；Promise 直接按契约错误抛出，由 pipeline 转 ACCESS_ERROR。
  const asyncHookAdapter = createHttpAdapter({ validateRequest: async () => true });
  assert.throws(
    () => asyncHookAdapter.adaptInbound(inputFor('http', baseDraft())),
    /同步/,
  );
});

test('createHttpAdapter：非法 options 抛出 TypeError', () => {
  assert.throws(() => createHttpAdapter('options'), TypeError);
  assert.throws(() => createHttpAdapter({ validateRequest: 'no' }), TypeError);
  assert.throws(() => createHttpAdapter({ attach: 'no' }), TypeError);
  assert.throws(() => createHttpAdapter({ detach: 'no' }), TypeError);
  assert.equal(createHttpAdapter(null).type, 'http');
});

test('createWebhookAdapter：类型、版本与 pass-through', () => {
  const adapter = createWebhookAdapter();
  assert.equal(adapter.type, ACCESS_TYPES.WEBHOOK);
  assert.equal(adapter.apiVersion, '1.0');
  const draft = baseDraft();
  const snapshot = structuredClone(draft);
  const result = adapter.adaptInbound(inputFor('webhook', draft));
  assert.equal(result.ok, true);
  assert.equal(result.draft, draft);
  assert.deepEqual(draft, snapshot);
  assert.equal(adapter.calls, 1);
});

test('createWebhookAdapter：非法草稿与信封元数据校验', () => {
  const adapter = createWebhookAdapter();
  assert.deepEqual(adapter.adaptInbound(inputFor('webhook', null)), {
    ok: false,
    problem: 'INVALID_DRAFT',
  });
  assert.deepEqual(adapter.adaptInbound(inputFor('webhook', [])), {
    ok: false,
    problem: 'INVALID_DRAFT',
  });
  const bad = baseDraft();
  bad.webhook = 'not-an-object';
  assert.deepEqual(adapter.adaptInbound(inputFor('webhook', bad)), {
    ok: false,
    problem: 'INVALID_WEBHOOK_METADATA',
  });
  assert.equal(bad.webhook, 'not-an-object');
  const ok = baseDraft();
  ok.webhook = { event: 'message.created', deliveryId: 'delivery_example_01' };
  const result = adapter.adaptInbound(inputFor('webhook', ok));
  assert.equal(result.ok, true);
  assert.equal(result.draft, ok);
});

test('createWebhookAdapter：verify 扩展位与问题透传', () => {
  const adapter = createWebhookAdapter({
    verify({ draft }) {
      if (draft.messageId === 'msg_bad_signature') return 'SIGNATURE_INVALID';
      if (draft.messageId === 'msg_false') return false;
      return { ok: true };
    },
  });
  const badSignature = baseDraft();
  badSignature.messageId = 'msg_bad_signature';
  assert.deepEqual(adapter.adaptInbound(inputFor('webhook', badSignature)), {
    ok: false,
    problem: 'SIGNATURE_INVALID',
  });
  const falsy = baseDraft();
  falsy.messageId = 'msg_false';
  assert.deepEqual(adapter.adaptInbound(inputFor('webhook', falsy)), {
    ok: false,
    problem: 'WEBHOOK_REJECTED',
  });
  const good = baseDraft();
  assert.equal(adapter.adaptInbound(inputFor('webhook', good)).ok, true);
});

test('createWebhookAdapter：非法 options 抛出 TypeError', () => {
  assert.throws(() => createWebhookAdapter('options'), TypeError);
  assert.throws(() => createWebhookAdapter({ verify: 'no' }), TypeError);
  assert.throws(() => createWebhookAdapter({ attach: 'no' }), TypeError);
  assert.throws(() => createWebhookAdapter({ detach: 'no' }), TypeError);
  assert.equal(createWebhookAdapter(null).type, 'webhook');
});

test('createGenericAccessAdapter：websocket/cli/sdk/custom 各自独立且共享计数', () => {
  for (const type of ['websocket', 'cli', 'sdk', 'custom']) {
    const adapter = createGenericAccessAdapter(type);
    assert.equal(adapter.type, type);
    assert.equal(adapter.apiVersion, '1.0');
    const draft = baseDraft();
    const snapshot = structuredClone(draft);
    const result = adapter.adaptInbound(inputFor(type, draft));
    assert.equal(result.ok, true);
    assert.equal(result.draft, draft);
    assert.deepEqual(draft, snapshot);
    assert.equal(adapter.calls, 1);
    assert.deepEqual(adapter.adaptInbound(inputFor(type, null)), {
      ok: false,
      problem: 'INVALID_DRAFT',
    });
    assert.equal(adapter.calls, 2);
  }
  const first = createGenericAccessAdapter('websocket');
  const second = createGenericAccessAdapter('websocket');
  first.adaptInbound(inputFor('websocket', baseDraft()));
  assert.equal(first.calls, 1);
  assert.equal(second.calls, 0);
  assert.notEqual(first, second);
});

test('createGenericAccessAdapter：非法类型、rpa 与 options 校验', () => {
  assert.throws(() => createGenericAccessAdapter('rpa'), /rpa/);
  assert.throws(() => createGenericAccessAdapter('RPA'), TypeError);
  assert.throws(() => createGenericAccessAdapter(''), TypeError);
  assert.throws(() => createGenericAccessAdapter(undefined), TypeError);
  assert.throws(() => createGenericAccessAdapter('custom', 'options'), TypeError);
  assert.throws(() => createGenericAccessAdapter('custom', { validate: 'no' }), TypeError);
  assert.throws(() => createGenericAccessAdapter('custom', { attach: 'no' }), TypeError);
  assert.throws(() => createGenericAccessAdapter('custom', { detach: 'no' }), TypeError);
});

test('createGenericAccessAdapter：validate 扩展位', () => {
  const adapter = createGenericAccessAdapter('custom', {
    validate({ draft }) {
      if (draft.messageId === 'msg_false') return false;
      if (draft.messageId === 'msg_problem') return 'CUSTOM_REJECTED';
      return { ok: false, problem: 'CUSTOM_BLOCKED' };
    },
  });
  const falsy = baseDraft();
  falsy.messageId = 'msg_false';
  assert.deepEqual(adapter.adaptInbound(inputFor('custom', falsy)), {
    ok: false,
    problem: 'ACCESS_REJECTED',
  });
  const problem = baseDraft();
  problem.messageId = 'msg_problem';
  assert.deepEqual(adapter.adaptInbound(inputFor('custom', problem)), {
    ok: false,
    problem: 'CUSTOM_REJECTED',
  });
  assert.deepEqual(adapter.adaptInbound(inputFor('custom', baseDraft())), {
    ok: false,
    problem: 'CUSTOM_BLOCKED',
  });
});

test('defineAccessAdapter：校验规格并维护 attached/calls 与钩子', () => {
  const attachedHooks = [];
  const detachedHooks = [];
  const adapter = defineAccessAdapter({
    type: 'custom_mqtt',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
    attach(plugin) {
      attachedHooks.push(plugin.id);
    },
    detach(plugin) {
      detachedHooks.push(plugin.id);
    },
  });
  const pluginA = { id: 'plugin_a' };
  const pluginB = { id: 'plugin_b' };
  assert.equal(adapter.attach(pluginA), adapter);
  adapter.attach(pluginA);
  adapter.attach(pluginB);
  assert.deepEqual(attachedHooks, ['plugin_a', 'plugin_b']);
  assert.deepEqual(adapter.attached, [pluginA, pluginB]);
  assert.equal(adapter.attachedCount, 2);
  assert.equal(adapter.adaptInbound({ draft: { messageId: 'msg_example_01' } }).ok, true);
  assert.equal(adapter.calls, 1);
  adapter.detach(pluginA);
  adapter.detach(pluginA);
  assert.deepEqual(detachedHooks, ['plugin_a']);
  assert.deepEqual(adapter.attached, [pluginB]);
  assert.equal(adapter.attachedCount, 1);
});

test('defineAccessAdapter：非法规格与钩子抛错回滚', () => {
  assert.throws(() => defineAccessAdapter(null), TypeError);
  assert.throws(
    () => defineAccessAdapter({ type: 'rpa', adaptInbound: ({ draft }) => ({ ok: true, draft }) }),
    /rpa/,
  );
  assert.throws(() => defineAccessAdapter({ type: 'mqtt' }), /adaptInbound/);
  assert.throws(
    () => defineAccessAdapter({ type: 'mqtt', adaptInbound: ({ draft }) => ({ ok: true, draft }), attach: 'no' }),
    /attach/,
  );
  assert.throws(
    () => defineAccessAdapter({ type: 'mqtt', adaptInbound: ({ draft }) => ({ ok: true, draft }), apiVersion: null }),
    TypeError,
  );

  const adapter = defineAccessAdapter({
    type: 'custom_broken',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
    attach() {
      throw new Error('attach 失败');
    },
  });
  const plugin = { id: 'plugin_broken' };
  assert.throws(() => adapter.attach(plugin), /attach 失败/);
  assert.deepEqual(adapter.attached, []);
  assert.equal(adapter.attachedCount, 0);
});

test('defineAccessAdapter：attach 接受多个同类型插件并由调用计数累计', () => {
  const adapter = defineAccessAdapter({
    type: 'custom_shared',
    adaptInbound: ({ draft }) => ({ ok: true, draft }),
  });
  const pluginA = createHttpPlugin('plugin_a');
  const pluginB = createHttpPlugin('plugin_b');
  adapter.attach(pluginA);
  adapter.attach(pluginB);
  assert.deepEqual(adapter.attached, [pluginA, pluginB]);
  assert.equal(adapter.attachedCount, 2);
  assert.equal(adapter.adaptInbound({ plugin: pluginA, draft: baseDraft() }).ok, true);
  assert.equal(adapter.adaptInbound({ plugin: pluginB, draft: baseDraft() }).ok, true);
  assert.equal(adapter.calls, 2);
});
