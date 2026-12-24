// 入站 pipeline 测试：同步路由、RPA 跳过适配器、日志失败策略、安全提取与扩展类型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, relative, resolve, sep } from 'node:path';

import {
  createAccessAdapterRegistry,
  createDefaultAccessRegistry,
  createIngressPipeline,
  defineAccessAdapter,
  isRpaAccess,
} from '../index.js';
import { LOG_API_VERSION } from '../../contracts/index.js';
import {
  createCapabilityPlugin,
  createFakePlugin,
  createHttpPlugin,
  createRpaPlugin,
  createWebhookPlugin,
} from './fixtures/fake-plugins.mjs';

const FIXED_NOW_MS = Date.parse('2026-12-16T08:00:00.000Z');
const FIXED_NOW_ISO = '2026-12-16T08:00:00.000Z';
const fixedNow = () => FIXED_NOW_MS;

function createFakeLog({ result = { ok: true, id: 'log_example_01' }, throwError = null } = {}) {
  const entries = [];
  return {
    entries,
    record(entry) {
      entries.push(entry);
      if (throwError) throw throwError;
      return typeof result === 'function' ? result(entry) : result;
    },
  };
}

function createSpyLogger() {
  const errors = [];
  return {
    errors,
    error(...args) {
      errors.push(args);
    },
  };
}

function baseDraft() {
  return {
    messageId: 'msg_example_01',
    sessionId: 'session_example_01',
    messageType: 'dm',
    sender: { id: 'wxid_example_01', name: 'user_a' },
    segments: [
      { type: 'text', text: 'hello from fake channel' },
      { type: 'image', mediaId: 'media_example_01' },
      { type: 'text', text: 'second text segment' },
    ],
    messageStr: 'hello from fake channel',
    timestamp: '2026-12-16T07:59:00.000Z',
    raw: {
      token: 'test-token-example',
      text: 'raw-text-not-for-log',
      headers: { authorization: 'Bearer test-token-example' },
    },
    token: 'draft-token-not-for-log',
    headers: { authorization: 'Bearer draft-token-not-for-log' },
  };
}

test('普通 http 路径：同步返回、适配器计数、日志字段安全提取且 draft 不变', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createHttpPlugin('fake_http');
  const log = createFakeLog();
  const logger = createSpyLogger();
  const pipeline = createIngressPipeline({ registry, log, logger, now: fixedNow });
  const draft = baseDraft();
  const snapshot = structuredClone(draft);

  const result = pipeline.runIngress(plugin, 'account_a', draft);

  assert.equal(result.ok, true);
  assert.equal(result.accessType, 'http');
  assert.equal(result.viaAdapter, true);
  assert.equal(result.adapterType, 'http');
  assert.equal(result.draft, draft);
  assert.equal(result.logFailed, false);
  assert.deepEqual(result.log, { ok: true, id: 'log_example_01' });
  assert.deepEqual(draft, snapshot);
  assert.equal(log.entries.length, 1);
  assert.equal(logger.errors.length, 0);
  assert.equal(registry.get('http').calls, 1);
  assert.equal(registry.get('http').attachedCount, 0);

  const entry = log.entries[0];
  assert.deepEqual(Object.keys(entry).sort(), [
    'accessType',
    'accountId',
    'adapterType',
    'apiVersion',
    'channelId',
    'content',
    'contentLength',
    'createdAt',
    'direction',
    'messageId',
    'messageType',
    'metadata',
    'occurredAt',
    'segmentTypes',
    'senderId',
    'senderName',
    'sessionId',
    'stage',
    'status',
    'viaAdapter',
  ]);
  assert.equal(entry.apiVersion, LOG_API_VERSION);
  assert.equal(entry.direction, 'inbound');
  assert.equal(entry.stage, 'ingress');
  assert.equal(entry.status, 'received');
  assert.equal(entry.channelId, 'fake_http');
  assert.equal(entry.accountId, 'account_a');
  assert.equal(entry.accessType, 'http');
  assert.equal(entry.viaAdapter, true);
  assert.equal(entry.adapterType, 'http');
  assert.equal(entry.messageId, 'msg_example_01');
  assert.equal(entry.sessionId, 'session_example_01');
  assert.equal(entry.messageType, 'dm');
  assert.equal(entry.senderId, 'wxid_example_01');
  assert.equal(entry.senderName, 'user_a');
  assert.deepEqual(entry.segmentTypes, ['text', 'image']);
  assert.equal(entry.content, 'hello from fake channel');
  assert.equal(entry.contentLength, 'hello from fake channel'.length);
  assert.equal(entry.occurredAt, '2026-12-16T07:59:00.000Z');
  assert.equal(entry.createdAt, FIXED_NOW_ISO);
  assert.deepEqual(entry.metadata, {});
  assert.equal('raw' in entry, false);
  assert.equal('token' in entry, false);
  assert.equal('headers' in entry, false);
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes('raw-text-not-for-log'), false);
  assert.equal(serialized.includes('test-token-example'), false);
  assert.equal(serialized.includes('draft-token-not-for-log'), false);

  const stats = pipeline.stats();
  assert.equal(stats.ingress, 1);
  assert.equal(stats.adapterCalls, 1);
  assert.equal(stats.rpaBypass, 0);
  assert.equal(stats.logCalls, 1);
  assert.equal(stats.logFailures, 0);
  assert.deepEqual(stats.byAccessType, { http: 1 });
  assert.deepEqual(stats.accessTypes, { http: 1 });
});

test('日志字段兜底：id/conversationId/senderId、非法 messageType、文本优先级与时间', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createHttpPlugin('fake_http');
  const log = createFakeLog();
  const pipeline = createIngressPipeline({ registry, log, now: fixedNow });

  const fallbackDraft = {
    id: 'msg_fallback_01',
    conversationId: 'session_fallback_01',
    senderId: 'sender_example_01',
    text: 'fallback text',
    segments: [],
    messageType: 'unknown',
    timestamp: 'not-a-date',
  };
  const first = pipeline.runIngress(plugin, 'account_a', fallbackDraft);
  assert.equal(first.ok, true);
  const entryA = log.entries[0];
  assert.equal(entryA.messageId, 'msg_fallback_01');
  assert.equal(entryA.sessionId, 'session_fallback_01');
  assert.equal(entryA.messageType, null);
  assert.equal(entryA.senderId, 'sender_example_01');
  assert.equal(entryA.senderName, null);
  assert.deepEqual(entryA.segmentTypes, []);
  assert.equal(entryA.content, 'fallback text');
  assert.equal(entryA.contentLength, 'fallback text'.length);
  assert.equal(entryA.occurredAt, FIXED_NOW_ISO);
  assert.equal(entryA.createdAt, FIXED_NOW_ISO);

  const priorityDraft = {
    messageId: 'msg_priority_01',
    sessionId: 'session_priority_01',
    messageStr: { not: 'serialized' },
    text: 'from-text',
    content: 'from-content',
    segments: [{ type: 'text' }, { type: 'text' }, { type: '' }, { type: 7 }, { type: 'custom' }],
    sender: { id: 'sender_example_02' },
  };
  const second = pipeline.runIngress(plugin, 'account_a', priorityDraft);
  assert.equal(second.ok, true);
  const entryB = log.entries[1];
  assert.equal(entryB.content, 'from-text');
  assert.equal(entryB.contentLength, 'from-text'.length);
  assert.deepEqual(entryB.segmentTypes, ['text', 'custom']);
  assert.equal(entryB.senderId, 'sender_example_02');
  assert.equal(entryB.senderName, null);
  assert.equal(entryB.occurredAt, FIXED_NOW_ISO);
  assert.equal(JSON.stringify(entryB).includes('not'), false);

  const contentDraft = {
    messageId: 'msg_content_01',
    sessionId: 'session_content_01',
    content: 'from-content',
    messageStr: 123,
    text: 'ignored',
    messageType: 'group',
    timestamp: '2026-12-16T15:59:00+08:00',
  };
  const third = pipeline.runIngress(plugin, 'account_a', contentDraft);
  assert.equal(third.ok, true);
  const entryC = log.entries[2];
  assert.equal(entryC.content, '123');
  assert.equal(entryC.messageType, 'group');
  assert.equal(entryC.occurredAt, '2026-12-16T07:59:00.000Z');
  assert.equal(pipeline.stats().logCalls, 3);
  assert.equal(pipeline.stats().adapterCalls, 3);
  assert.equal(log.entries.length, 3);
});

test('构造时校验 registry/log/now/logger，缺失 log 立即抛错', () => {
  const registry = createDefaultAccessRegistry();
  const log = createFakeLog();
  assert.throws(() => createIngressPipeline(), /registry/);
  assert.throws(() => createIngressPipeline({ log }), /registry/);
  assert.throws(() => createIngressPipeline({ registry }), /log/);
  assert.throws(() => createIngressPipeline({ registry, log: {} }), /log/);
  assert.throws(() => createIngressPipeline({ registry, log: null }), /log/);
  assert.throws(
    () => createIngressPipeline({ registry, log, now: 'not-a-function' }),
    /now/,
  );
  assert.throws(
    () => createIngressPipeline({ registry, log, logger: {} }),
    /logger/,
  );
  assert.doesNotThrow(() => createIngressPipeline({ registry, log }));
  assert.doesNotThrow(() => createIngressPipeline({ registry, log, logger: null }));
});

test('resolve 失败、越界、异步与非法声明统一返回 ACCESS_ERROR，不访问适配器也不记日志', () => {
  let getCalls = 0;
  const registry = {
    get() {
      getCalls += 1;
      throw new Error('不应访问适配器');
    },
  };
  const log = createFakeLog();
  const logger = createSpyLogger();
  const pipeline = createIngressPipeline({ registry, log, logger, now: fixedNow });
  const plugins = [
    {
      id: 'fake_resolve_throw',
      access: {
        type: 'http',
        capabilities: ['http'],
        resolve() {
          throw new Error('账号配置非法');
        },
      },
    },
    {
      id: 'fake_resolve_out_of_scope',
      access: { type: 'http', capabilities: ['http'], resolve: () => 'webhook' },
    },
    {
      id: 'fake_resolve_async',
      access: { type: 'http', capabilities: ['http'], resolve: async () => 'http' },
    },
    {
      id: 'fake_resolve_async_reject',
      access: {
        type: 'http',
        capabilities: ['http'],
        resolve: async () => {
          throw new Error('异步失败');
        },
      },
    },
    {
      id: 'fake_decl_invalid',
      access: { type: 'HTTP' },
    },
    {
      id: 'fake_resolve_returns_null',
      access: { type: 'http', capabilities: ['http'], resolve: () => null },
    },
  ];
  for (const plugin of plugins) {
    assert.deepEqual(pipeline.runIngress(plugin, 'account_a', baseDraft()), {
      ok: false,
      problem: 'ACCESS_ERROR',
    });
  }
  assert.equal(getCalls, 0);
  assert.equal(log.entries.length, 0);
  assert.equal(pipeline.stats().ingress, 6);
  assert.equal(pipeline.stats().adapterCalls, 0);
  assert.equal(pipeline.stats().rpaBypass, 0);
  assert.equal(pipeline.stats().logCalls, 0);
  assert.equal(pipeline.stats().logFailures, 0);
  assert.deepEqual(pipeline.stats().byAccessType, {});
  assert.deepEqual(pipeline.stats().accessTypes, {});
  assert.equal(logger.errors.length, 6);
});

test('未知类型返回 NO_ACCESS_ADAPTER，不静默降级；注册新适配器后同一插件可路由', () => {
  const registry = createAccessAdapterRegistry({ adapters: [] });
  const log = createFakeLog();
  const pipeline = createIngressPipeline({ registry, log, now: fixedNow });
  const plugin = createFakePlugin('fake_mqtt', { type: 'mqtt', capabilities: ['mqtt'] });
  const draft = baseDraft();

  assert.deepEqual(pipeline.runIngress(plugin, 'account_a', draft), {
    ok: false,
    problem: 'NO_ACCESS_ADAPTER',
  });
  assert.equal(log.entries.length, 0);
  assert.equal(pipeline.stats().adapterCalls, 0);
  assert.equal(pipeline.stats().logCalls, 0);
  assert.deepEqual(pipeline.stats().byAccessType, { mqtt: 1 });

  let seen = null;
  const mqttAdapter = defineAccessAdapter({
    type: 'mqtt',
    adaptInbound(input) {
      seen = input;
      return { ok: true, draft: input.draft };
    },
  });
  assert.equal(registry.register(mqttAdapter), mqttAdapter);
  const result = pipeline.runIngress(plugin, 'account_a', draft);
  assert.equal(result.ok, true);
  assert.equal(result.accessType, 'mqtt');
  assert.equal(result.viaAdapter, true);
  assert.equal(result.adapterType, 'mqtt');
  assert.equal(result.draft, draft);
  assert.equal(result.logFailed, false);
  assert.equal(seen.plugin, plugin);
  assert.equal(seen.accountId, 'account_a');
  assert.equal(seen.accessType, 'mqtt');
  assert.equal(seen.draft, draft);
  assert.equal(seen.now, fixedNow);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].accessType, 'mqtt');
  assert.equal(log.entries[0].adapterType, 'mqtt');
  assert.equal(pipeline.stats().ingress, 2);
  assert.equal(pipeline.stats().adapterCalls, 1);
  assert.equal(pipeline.stats().logCalls, 1);
  assert.deepEqual(pipeline.stats().byAccessType, { mqtt: 2 });
});

test('适配器失败、抛错、异步与异常返回：问题透传，不进入日志', () => {
  const registry = createAccessAdapterRegistry({
    adapters: [
      {
        type: 'fail_custom',
        adaptInbound: () => ({ ok: false, problem: 'SIGNATURE_INVALID' }),
      },
      {
        type: 'fail_default',
        adaptInbound: () => ({ ok: false }),
      },
      {
        type: 'throws',
        adaptInbound: () => {
          throw new Error('adapter boom');
        },
      },
      {
        type: 'async_type',
        adaptInbound: async ({ draft }) => ({ ok: true, draft }),
      },
      {
        type: 'missing_draft',
        adaptInbound: () => ({ ok: true }),
      },
      {
        type: 'null_result',
        adaptInbound: () => null,
      },
    ],
  });
  const log = createFakeLog();
  const logger = createSpyLogger();
  const pipeline = createIngressPipeline({ registry, log, logger, now: fixedNow });
  const draft = baseDraft();

  for (const [type, problem] of [
    ['fail_custom', 'SIGNATURE_INVALID'],
    ['fail_default', 'ACCESS_ERROR'],
    ['throws', 'ACCESS_ERROR'],
    ['async_type', 'ACCESS_ERROR'],
    ['null_result', 'ACCESS_ERROR'],
  ]) {
    const plugin = createFakePlugin(`fake_${type}`, { type, capabilities: [type] });
    assert.deepEqual(pipeline.runIngress(plugin, 'account_a', draft), { ok: false, problem });
  }

  const missingDraftPlugin = createFakePlugin('fake_missing_draft', {
    type: 'missing_draft',
    capabilities: ['missing_draft'],
  });
  const recovered = pipeline.runIngress(missingDraftPlugin, 'account_a', draft);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.accessType, 'missing_draft');
  assert.equal(recovered.viaAdapter, true);
  assert.equal(recovered.adapterType, 'missing_draft');
  assert.equal(recovered.draft, draft);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].accessType, 'missing_draft');
  assert.equal(log.entries[0].adapterType, 'missing_draft');
  assert.equal(pipeline.stats().ingress, 6);
  assert.equal(pipeline.stats().adapterCalls, 6);
  assert.equal(pipeline.stats().logCalls, 1);
  assert.equal(pipeline.stats().logFailures, 0);
  assert.ok(logger.errors.length >= 2);
  assert.equal(draft.token, 'draft-token-not-for-log');
});

test('RPA 插件跳过适配器与 registry.get，但仍调用 log.record 并返回 draft 原样', () => {
  let getCalls = 0;
  const registry = {
    get() {
      getCalls += 1;
      throw new Error('RPA 路径不应访问 registry.get');
    },
  };
  const log = createFakeLog();
  const logger = createSpyLogger();
  const pipeline = createIngressPipeline({ registry, log, logger, now: fixedNow });
  const plugin = createRpaPlugin('fake_rpa');
  const draft = baseDraft();
  const snapshot = structuredClone(draft);

  const result = pipeline.runIngress(plugin, 'account_a', draft);

  assert.equal(getCalls, 0);
  assert.equal(result.ok, true);
  assert.equal(result.accessType, 'rpa');
  assert.equal(result.viaAdapter, false);
  assert.equal(result.adapterType, null);
  assert.equal(result.draft, draft);
  assert.equal(result.logFailed, false);
  assert.deepEqual(result.log, { ok: true, id: 'log_example_01' });
  assert.deepEqual(draft, snapshot);
  assert.equal(log.entries.length, 1);
  const entry = log.entries[0];
  assert.equal(entry.direction, 'inbound');
  assert.equal(entry.stage, 'ingress');
  assert.equal(entry.status, 'received');
  assert.equal(entry.channelId, 'fake_rpa');
  assert.equal(entry.accountId, 'account_a');
  assert.equal(entry.accessType, 'rpa');
  assert.equal(entry.viaAdapter, false);
  assert.equal(entry.adapterType, null);
  assert.equal(entry.messageId, 'msg_example_01');
  assert.equal(entry.content, 'hello from fake channel');
  assert.equal(JSON.stringify(entry).includes('raw-text-not-for-log'), false);
  assert.equal(JSON.stringify(entry).includes('test-token-example'), false);

  const stats = pipeline.stats();
  assert.equal(stats.ingress, 1);
  assert.equal(stats.adapterCalls, 0);
  assert.equal(stats.rpaBypass, 1);
  assert.equal(stats.logCalls, 1);
  assert.equal(stats.logFailures, 0);
  assert.deepEqual(stats.byAccessType, { rpa: 1 });
  assert.equal(logger.errors.length, 0);
});

test('混合能力插件按消息 resolve 为 rpa 时跳过适配器，其他消息走默认适配器', () => {
  const realRegistry = createDefaultAccessRegistry();
  let getCalls = 0;
  const registry = {
    get(type) {
      getCalls += 1;
      return realRegistry.get(type);
    },
  };
  const log = createFakeLog();
  const pipeline = createIngressPipeline({ registry, log, now: fixedNow });
  const plugin = createCapabilityPlugin('fake_mixed', {
    defaultType: 'http',
    capabilities: ['http', 'rpa'],
    resolve: ({ accountId }) => (accountId === 'account_ui' ? 'rpa' : 'http'),
  });
  const draft = baseDraft();

  const rpaResult = pipeline.runIngress(plugin, 'account_ui', draft);
  assert.equal(getCalls, 0);
  assert.equal(rpaResult.ok, true);
  assert.equal(rpaResult.accessType, 'rpa');
  assert.equal(rpaResult.viaAdapter, false);
  assert.equal(rpaResult.adapterType, null);
  assert.equal(rpaResult.draft, draft);
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].accessType, 'rpa');
  assert.equal(log.entries[0].viaAdapter, false);
  assert.equal(log.entries[0].adapterType, null);
  assert.equal(pipeline.stats().adapterCalls, 0);
  assert.equal(pipeline.stats().rpaBypass, 1);
  assert.equal(pipeline.stats().logCalls, 1);

  const httpResult = pipeline.runIngress(plugin, 'account_export', draft);
  assert.equal(getCalls, 1);
  assert.equal(httpResult.ok, true);
  assert.equal(httpResult.accessType, 'http');
  assert.equal(httpResult.viaAdapter, true);
  assert.equal(httpResult.adapterType, 'http');
  assert.equal(httpResult.draft, draft);
  assert.equal(log.entries.length, 2);
  assert.equal(log.entries[1].accessType, 'http');
  assert.equal(log.entries[1].viaAdapter, true);
  assert.equal(log.entries[1].adapterType, 'http');
  const stats = pipeline.stats();
  assert.equal(stats.ingress, 2);
  assert.equal(stats.adapterCalls, 1);
  assert.equal(stats.rpaBypass, 1);
  assert.equal(stats.logCalls, 2);
  assert.deepEqual(stats.byAccessType, { rpa: 1, http: 1 });
  assert.equal(realRegistry.get('http').calls, 1);
});

test('isRpaAccess 辅助判断支持类型字符串、插件与 context resolve', () => {
  assert.equal(isRpaAccess('rpa'), true);
  assert.equal(isRpaAccess('http'), false);
  assert.equal(isRpaAccess(createRpaPlugin('fake_rpa')), true);
  assert.equal(isRpaAccess(createHttpPlugin('fake_http')), false);
  assert.equal(isRpaAccess({ type: 'rpa' }), true);
  assert.equal(isRpaAccess({ type: 'http' }), false);
  assert.equal(isRpaAccess(null), false);
  assert.equal(isRpaAccess({ id: 'bad', access: { type: 'HTTP' } }), false);

  const mixed = createCapabilityPlugin('fake_mixed', {
    defaultType: 'http',
    capabilities: ['http', 'rpa'],
    resolve: ({ accountId }) => (accountId === 'account_ui' ? 'rpa' : 'http'),
  });
  assert.equal(isRpaAccess(mixed, { accountId: 'account_ui' }), true);
  assert.equal(isRpaAccess(mixed, { accountId: 'account_export' }), false);
});

test('日志返回 ok:false：默认 fail-open 且 logFailures+1，strictLog 返回 LOG_ERROR', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createHttpPlugin('fake_http');
  const log = createFakeLog({ result: { ok: false, error: 'LOG_BUFFER_FULL' } });
  const logger = createSpyLogger();
  const pipeline = createIngressPipeline({ registry, log, logger, now: fixedNow });
  const draft = baseDraft();

  const result = pipeline.runIngress(plugin, 'account_a', draft);
  assert.equal(result.ok, true);
  assert.equal(result.accessType, 'http');
  assert.equal(result.viaAdapter, true);
  assert.equal(result.adapterType, 'http');
  assert.equal(result.draft, draft);
  assert.equal(result.logFailed, true);
  assert.deepEqual(result.log, { ok: false, error: 'LOG_BUFFER_FULL' });
  assert.equal(log.entries.length, 1);
  assert.equal(pipeline.stats().logCalls, 1);
  assert.equal(pipeline.stats().logFailures, 1);
  assert.equal(pipeline.stats().ingress, 1);
  assert.equal(pipeline.stats().adapterCalls, 1);
  assert.equal(logger.errors.length, 1);

  const strictRegistry = createDefaultAccessRegistry();
  const strictLog = createFakeLog({ result: { ok: false, error: 'LOG_BUFFER_FULL' } });
  const strictLogger = createSpyLogger();
  const strictPipeline = createIngressPipeline({
    registry: strictRegistry,
    log: strictLog,
    strictLog: true,
    logger: strictLogger,
    now: fixedNow,
  });
  const strictResult = strictPipeline.runIngress(plugin, 'account_a', draft);
  assert.deepEqual(strictResult, { ok: false, problem: 'LOG_ERROR' });
  assert.equal(strictLog.entries.length, 1);
  assert.equal(strictPipeline.stats().ingress, 1);
  assert.equal(strictPipeline.stats().adapterCalls, 1);
  assert.equal(strictPipeline.stats().logCalls, 1);
  assert.equal(strictPipeline.stats().logFailures, 1);
  assert.equal(strictLogger.errors.length, 1);
  assert.equal(strictRegistry.get('http').calls, 1);

  // RPA 路径同样遵循 strictLog，且不经过适配器。
  const rpaRegistry = createDefaultAccessRegistry();
  const rpaLog = createFakeLog({ result: { ok: false, error: 'LOG_BUFFER_FULL' } });
  const rpaPipeline = createIngressPipeline({
    registry: rpaRegistry,
    log: rpaLog,
    strictLog: true,
    now: fixedNow,
  });
  const rpaResult = rpaPipeline.runIngress(createRpaPlugin('fake_rpa'), 'account_a', draft);
  assert.deepEqual(rpaResult, { ok: false, problem: 'LOG_ERROR' });
  assert.equal(rpaPipeline.stats().adapterCalls, 0);
  assert.equal(rpaPipeline.stats().rpaBypass, 1);
  assert.equal(rpaPipeline.stats().logCalls, 1);
  assert.equal(rpaPipeline.stats().logFailures, 1);
});

test('日志抛错、返回 Promise：不向主链路抛出，按 strict 策略可观测', () => {
  const registry = createDefaultAccessRegistry();
  const plugin = createHttpPlugin('fake_http');

  const throwingLog = createFakeLog({ throwError: new Error('disk full') });
  const throwingLogger = createSpyLogger();
  const throwingPipeline = createIngressPipeline({
    registry,
    log: throwingLog,
    logger: throwingLogger,
    now: fixedNow,
  });
  const throwingResult = throwingPipeline.runIngress(plugin, 'account_a', baseDraft());
  assert.equal(throwingResult.ok, true);
  assert.equal(throwingResult.logFailed, true);
  assert.equal(throwingResult.log, null);
  assert.equal(throwingLog.entries.length, 1);
  assert.equal(throwingPipeline.stats().logFailures, 1);
  assert.equal(throwingLogger.errors.length, 1);

  const asyncLog = createFakeLog({ result: () => Promise.resolve({ ok: true, id: 'log_async' }) });
  const asyncPipeline = createIngressPipeline({
    registry: createDefaultAccessRegistry(),
    log: asyncLog,
    now: fixedNow,
  });
  const asyncResult = asyncPipeline.runIngress(plugin, 'account_a', baseDraft());
  assert.equal(asyncResult.ok, true);
  assert.equal(asyncResult.logFailed, true);
  assert.equal(asyncResult.log, null);
  assert.equal(asyncPipeline.stats().logFailures, 1);
  assert.equal(asyncLog.entries.length, 1);

  const strictThrowLog = createFakeLog({ throwError: new Error('disk full') });
  const strictThrowPipeline = createIngressPipeline({
    registry: createDefaultAccessRegistry(),
    log: strictThrowLog,
    strictLog: true,
    now: fixedNow,
  });
  assert.deepEqual(strictThrowPipeline.runIngress(plugin, 'account_a', baseDraft()), {
    ok: false,
    problem: 'LOG_ERROR',
  });

  // logger.error 自身抛错也不能破坏主链路。
  const brokenLogger = {
    error() {
      throw new Error('logger boom');
    },
  };
  const brokenLoggerLog = createFakeLog({ result: { ok: false, error: 'LOG_BUFFER_FULL' } });
  const brokenLoggerPipeline = createIngressPipeline({
    registry: createDefaultAccessRegistry(),
    log: brokenLoggerLog,
    logger: brokenLogger,
    now: fixedNow,
  });
  const brokenLoggerResult = brokenLoggerPipeline.runIngress(plugin, 'account_a', baseDraft());
  assert.equal(brokenLoggerResult.ok, true);
  assert.equal(brokenLoggerResult.logFailed, true);
  assert.equal(brokenLoggerPipeline.stats().logFailures, 1);
});

test('stats 聚合普通路径、RPA 与 custom，并返回独立副本', () => {
  const registry = createDefaultAccessRegistry();
  const log = createFakeLog();
  const pipeline = createIngressPipeline({ registry, log, now: fixedNow });
  const httpPlugin = createHttpPlugin('fake_http');
  const webhookPlugin = createWebhookPlugin('fake_webhook');
  const rpaPlugin = createRpaPlugin('fake_rpa');
  const legacyPlugin = createFakePlugin('legacy_plugin');

  assert.equal(pipeline.runIngress(httpPlugin, 'account_a', baseDraft()).ok, true);
  assert.equal(pipeline.runIngress(httpPlugin, 'account_a', baseDraft()).ok, true);
  assert.equal(pipeline.runIngress(webhookPlugin, 'account_a', baseDraft()).ok, true);
  assert.equal(pipeline.runIngress(rpaPlugin, 'account_a', baseDraft()).ok, true);
  const legacyResult = pipeline.runIngress(legacyPlugin, 'account_a', baseDraft());
  assert.equal(legacyResult.ok, true);
  assert.equal(legacyResult.accessType, 'custom');
  assert.equal(legacyResult.viaAdapter, true);
  assert.equal(legacyResult.adapterType, 'custom');

  const stats = pipeline.stats();
  assert.deepEqual(stats, {
    ingress: 5,
    adapterCalls: 4,
    rpaBypass: 1,
    logCalls: 5,
    logFailures: 0,
    byAccessType: { http: 2, webhook: 1, rpa: 1, custom: 1 },
    accessTypes: { http: 2, webhook: 1, rpa: 1, custom: 1 },
  });
  assert.equal(log.entries.length, 5);
  assert.equal(registry.get('http').calls, 2);
  assert.equal(registry.get('http').attachedCount, 0);

  stats.ingress = 999;
  stats.byAccessType.http = 999;
  stats.accessTypes.webhook = 999;
  const fresh = pipeline.stats();
  assert.equal(fresh.ingress, 5);
  assert.equal(fresh.byAccessType.http, 2);
  assert.equal(fresh.accessTypes.webhook, 1);
});

test('插件不依赖具体适配器实现：替换 http 适配器后同一假插件仍可路由', () => {
  let alternativeCalls = 0;
  const alternative = defineAccessAdapter({
    type: 'http',
    adaptInbound({ draft }) {
      alternativeCalls += 1;
      return { ok: true, draft };
    },
  });
  const registry = createAccessAdapterRegistry({ adapters: [alternative] });
  const log = createFakeLog();
  const pipeline = createIngressPipeline({ registry, log, now: fixedNow });
  const plugin = createHttpPlugin('fake_http');
  const draft = baseDraft();

  assert.equal(registry.get('http'), alternative);
  const result = pipeline.runIngress(plugin, 'account_a', draft);
  assert.equal(result.ok, true);
  assert.equal(result.accessType, 'http');
  assert.equal(result.adapterType, 'http');
  assert.equal(alternativeCalls, 1);
  assert.equal(alternative.calls, 1);
  assert.equal(log.entries.length, 1);
});

test('假插件 fixture 只 import packages/contracts，不 import 具体适配器', () => {
  const fixturePath = fileURLToPath(new URL('./fixtures/fake-plugins.mjs', import.meta.url));
  const source = readFileSync(fixturePath, 'utf8');
  const specifiers = [];
  const pattern = /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(pattern)) specifiers.push(match[1]);
  assert.ok(specifiers.length > 0, 'fixture 至少应 import 公共契约');

  const fixtureDir = dirname(fixturePath);
  const packagesDir = resolve(fixtureDir, '../../..');
  for (const specifier of specifiers) {
    assert.doesNotMatch(specifier, /(^|\/)(access|adapters?)(\/|$)/);
    assert.doesNotMatch(specifier, /packages\/access/);
    const target = resolve(fixtureDir, specifier);
    const relativeTarget = relative(packagesDir, target).split(sep).join('/');
    assert.ok(
      relativeTarget.startsWith('contracts/'),
      `假插件只能依赖 packages/contracts，发现：${specifier} → ${relativeTarget}`,
    );
  }
});
