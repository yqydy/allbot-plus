// AI takeover engine tests — deterministic fake AllBot/SkyBot clients, real
// SQLite store in a temp runtime dir (foundation adapter/src/store.mjs).
//
// Run: node --test tests/ai-takeover.test.mjs

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createAiEngine } from '../adapter/src/ai/engine.mjs';
import { createProviders, extractPipelineText } from '../adapter/src/ai/providers.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { openStore } from '../adapter/src/store.mjs';
import { register as registerAiRoutes } from '../adapter/src/routes/ai.mjs';
import { register as registerBindingRoutes } from '../adapter/src/routes/bindings.mjs';

function isoNow() {
  return new Date().toISOString();
}

function makeMessage({
  messageId,
  conversationId,
  direction = 'inbound',
  text,
  occurredAt = isoNow(),
  sender = {},
} = {}) {
  return {
    messageId,
    direction,
    conversation: { conversationId, kind: 'dm' },
    sender: {
      senderId: direction === 'outbound' ? 'self' : 'user_a',
      isSelf: direction === 'outbound',
      type: 'user',
      ...sender,
    },
    segments: [{ type: 'text', text }],
    text,
    occurredAt,
    receivedAt: occurredAt,
  };
}

function createFakeAllbot({
  connection = { providerId: 'http', accountId: 'local' },
  accountState = 'online',
  accountDetail = null,
  statusSupported = true,
  accountStatusError = null,
} = {}) {
  const handlers = new Set();
  const posts = [];
  const gets = [];
  const conversations = new Map();
  let outboundCounter = 0;

  function conversationResult(conversationId, limit = 50) {
    return {
      ok: true,
      conversation: { conversationId, kind: 'dm', nativeId: 'peer-1' },
      connection: { ...connection, connectionId: `conn-${connection.providerId}` },
      messages: (conversations.get(conversationId) ?? []).slice(-limit),
    };
  }

  return {
    posts,
    gets,
    conversations,
    subscribe(handler) {
      handlers.add(handler);
      return {
        stop() {
          handlers.delete(handler);
        },
      };
    },
    emit(event) {
      for (const handler of [...handlers]) handler(event);
    },
    async conversation(conversationId, { limit = 50 } = {}) {
      gets.push({ via: 'conversation', conversationId, limit });
      return conversationResult(conversationId, limit);
    },
    async get(pathname, options) {
      gets.push({ via: 'get', path: pathname, options });
      const match = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
      if (match) return conversationResult(decodeURIComponent(match[1]), options?.query?.limit ?? 50);
      if (pathname === '/api/inboxes') return { ok: true, inboxes: [] };
      if (pathname === '/api/accounts' || pathname.startsWith('/api/accounts?')) {
        if (accountStatusError) throw accountStatusError;
        return {
          ok: true,
          channels: [{
            id: connection.providerId,
            label: '测试渠道',
            statusSupported,
            accounts: [{
              id: connection.accountId,
              label: '测试账号',
              status: {
                state: accountState,
                ...(accountDetail === null ? {} : { detail: accountDetail }),
                checkedAt: isoNow(),
              },
            }],
          }],
        };
      }
      throw Object.assign(new Error(`unexpected GET ${pathname}`), { code: 'UNEXPECTED_REQUEST' });
    },
    async sendMessage(body) {
      posts.push({ path: '/api/messages', body, via: 'sendMessage' });
      outboundCounter += 1;
      const message = makeMessage({
        messageId: `ai-out-${outboundCounter}`,
        conversationId: body.conversationId,
        direction: 'outbound',
        text: body.text,
        sender: { senderId: 'self', name: 'AI' },
      });
      const list = conversations.get(body.conversationId) ?? [];
      list.push(message);
      conversations.set(body.conversationId, list);
      return {
        ok: true,
        commandId: `ai-cmd-${outboundCounter}`,
        messageId: message.messageId,
        conversationId: body.conversationId,
        status: 'accepted',
        replay: false,
      };
    },
  };
}

function createFakeSkybot() {
  const calls = [];
  return {
    calls,
    async call(method, pathname, options = {}) {
      calls.push({ method, path: pathname, options });
      if (method === 'POST' && /^\/api\/v1\/pipelines\/([^/]+)\/run$/.test(pathname)) {
        return {
          ok: true,
          code: 0,
          data: {
            pipeline_uuid: decodeURIComponent(pathname.split('/')[4]),
            query_id: 'query-1',
            status: 'completed',
            reply: '处理器回复：你好',
            replies: ['处理器回复：你好'],
          },
        };
      }
      if (method === 'GET' && pathname.includes('/monitoring/executions/pipeline/')) {
        return {
          ok: true,
          code: 0,
          data: {
            items: [{
              id: 'exec-1',
              status: 'completed',
              messages: [
                { role: 'user', content: [{ type: 'text', text: '你好' }] },
                { role: 'assistant', content: [{ type: 'text', text: '处理器轮询回复' }] },
              ],
            }],
          },
        };
      }
      if (method === 'POST' && pathname.includes('/knowledge/bases/')) {
        return {
          ok: true,
          code: 0,
          data: {
            results: [{ content: [{ type: 'text', text: '知识库片段：营业时间 9:00-18:00' }] }],
          },
        };
      }
      return { ok: false, code: 'FAKE_SKYBOT_UNKNOWN', msg: `fake skybot: ${method} ${pathname}` };
    },
  };
}

function createHarness({
  model = { provider: 'mock' },
  connection,
  accountState,
  accountDetail,
  statusSupported,
  accountStatusError,
} = {}) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-ai-'));
  const runtimeDir = path.join(tempRoot, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    path.join(runtimeDir, 'console.json'),
    JSON.stringify({ ai: { model } }, null, 2),
    'utf8',
  );

  const store = openStore(runtimeDir);
  const allbot = createFakeAllbot({
    connection,
    accountState,
    accountDetail,
    statusSupported,
    accountStatusError,
  });
  const skybot = createFakeSkybot();
  const logLines = [];
  const log = {
    log: (message) => logLines.push(String(message)),
    warn: (message) => logLines.push(String(message)),
    error: (message) => logLines.push(String(message)),
  };
  const config = {
    runtimeDir,
    paths: { runtimeDir, logsDir: path.join(runtimeDir, 'logs') },
    allbot: { baseUrl: 'http://127.0.0.1:8788' },
    skybot: { baseUrl: 'http://127.0.0.1:8789' },
  };
  const engine = createAiEngine({ config, store, allbot, skybot, log });

  function cleanup() {
    try {
      engine.stop();
    } finally {
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return { engine, store, allbot, skybot, config, logLines, runtimeDir, cleanup };
}

function seedMessage(allbot, conversationId, message) {
  const list = allbot.conversations.get(conversationId) ?? [];
  list.push(message);
  allbot.conversations.set(conversationId, list);
}

function inboundEvent(conversationId, message, eventId = 1) {
  return {
    event: 'message.created',
    eventId,
    data: {
      eventType: 'message.created',
      conversationId,
      messageId: message.messageId,
      source: { channelId: 'http' },
      data: message,
    },
  };
}

/**
 * Seed an inbound message and dispatch it through the engine.
 */
async function receive(harness, conversationId, messageId, text = '你好') {
  const message = makeMessage({ messageId, conversationId, text });
  seedMessage(harness.allbot, conversationId, message);
  return harness.engine.handleEvent(inboundEvent(conversationId, message));
}

test('mock + auto: replies in-conversation and writes one ok audit row', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
      skipIfHumanReplied: true,
    });

    const result = await receive(harness, 'conv-auto', 'm-1', '你好');
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);

    assert.equal(harness.allbot.posts.length, 1, 'expected exactly one send');
    const sent = harness.allbot.posts[0];
    assert.equal(sent.path, '/api/messages');
    assert.equal(sent.via, 'sendMessage', 'AI 回复必须经 outbound.mjs → allbot.sendMessage 统一入口');
    assert.equal(sent.body.conversationId, 'conv-auto');
    assert.match(sent.body.text, /【模拟 AI】/);
    assert.match(sent.body.text, /你好/);
    assert.equal(
      sent.body.idempotencyKey,
      'ai:conv-auto:m-1',
      'AI 幂等键必须是 ai:<conversationUuid>:<入站 message uuid>',
    );

    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, true);
    assert.equal(events[0].messageId, 'm-1');
    assert.equal(events[0].provider, 'mock');
    assert.match(String(events[0].output), /【模拟 AI】/);
  } finally {
    harness.cleanup();
  }
});

test('AI 回复走统一发送入口：确定性幂等键 ai:<conversation>:<入站 message uuid>', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });

    const result = await receive(harness, 'conv-ai-entry', 'm-inbound-entry', '统一入口');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.sent, true);
    assert.equal(harness.allbot.posts.length, 1);
    const sent = harness.allbot.posts[0];
    assert.equal(sent.via, 'sendMessage');
    assert.equal(sent.body.conversationId, 'conv-ai-entry');
    assert.equal(sent.body.idempotencyKey, 'ai:conv-ai-entry:m-inbound-entry');
    assert.match(sent.body.text, /【模拟 AI】/);
  } finally {
    harness.cleanup();
  }
});

test('AI 发送门禁：账号 offline / expired 时不发送，log.warn 并按失败路径记账', async () => {
  for (const state of ['offline', 'expired']) {
    const harness = createHarness({ accountState: state, accountDetail: '请重新登录' });
    try {
      harness.store.upsertBinding({
        channelId: 'http',
        accountId: 'local',
        mode: 'auto',
        provider: 'mock',
        minIntervalMs: 0,
      });

      const result = await receive(harness, `conv-gate-${state}`, `m-gate-${state}`, '你好');
      assert.equal(result.ok, false, `${state} 账号不得发送`);
      assert.equal(result.sent, false);
      assert.equal(result.code, 'ACCOUNT_OFFLINE');
      assert.match(String(result.error), /账号已离线\/已过期/);
      assert.equal(harness.allbot.posts.length, 0, `${state} 账号不能调用 sendMessage`);
      assert.ok(
        harness.logLines.some((line) => line.includes('ACCOUNT_OFFLINE') || line.includes(state)),
        `log.warn 必须记录门禁原因：${harness.logLines.join(' | ')}`,
      );
      const events = harness.store.listAiEvents({ limit: 10 });
      assert.equal(events.length, 1);
      assert.equal(events[0].ok, false);
      assert.match(String(events[0].error), /ACCOUNT_OFFLINE/);
      assert.equal(harness.engine.status().failed, 1);
    } finally {
      harness.cleanup();
    }
  }
});

test('AI 发送门禁：账号状态 unknown 或渠道不支持状态检测时放行', async () => {
  for (const options of [
    { accountState: 'unknown', statusSupported: true },
    { accountState: 'unknown', statusSupported: false },
  ]) {
    const harness = createHarness(options);
    try {
      harness.store.upsertBinding({
        channelId: 'http',
        accountId: 'local',
        mode: 'auto',
        provider: 'mock',
        minIntervalMs: 0,
      });

      const result = await receive(harness, 'conv-gate-allow', 'm-gate-allow', '你好');
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.sent, true);
      assert.equal(harness.allbot.posts.length, 1);
    } finally {
      harness.cleanup();
    }
  }
});

test('duplicate messageUuid is not answered twice', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });
    const message = makeMessage({ messageId: 'm-dup', conversationId: 'conv-dup', text: '重复一下' });
    seedMessage(harness.allbot, 'conv-dup', message);
    const event = inboundEvent('conv-dup', message);

    const first = await harness.engine.handleEvent(event);
    const second = await harness.engine.handleEvent(event);

    assert.equal(first.ok, true);
    assert.equal(second.skipped, 'duplicate');
    assert.equal(harness.allbot.posts.length, 1);
    assert.equal(harness.store.listAiEvents({ limit: 10 }).length, 1);
  } finally {
    harness.cleanup();
  }
});

test('same nativeId re-delivered with a new AMS uuid is not answered twice', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });
    const conversationId = 'conv-native';
    const first = makeMessage({ messageId: 'ams-1', conversationId, text: '平台重投同一条' });
    first.nativeId = 'native-dup-1';
    seedMessage(harness.allbot, conversationId, first);

    // 平台重投：nativeId 不变，但 AllBot 重新生成了 AMS messageId。
    const redelivered = makeMessage({ messageId: 'ams-2', conversationId, text: '平台重投同一条' });
    redelivered.nativeId = 'native-dup-1';
    seedMessage(harness.allbot, conversationId, redelivered);

    const one = await harness.engine.handleEvent(inboundEvent(conversationId, first));
    const two = await harness.engine.handleEvent(inboundEvent(conversationId, redelivered));

    assert.equal(one.ok, true);
    assert.equal(one.sent, true);
    assert.equal(two.skipped, 'duplicate', '同一 nativeId 的重投必须被去重');
    assert.equal(harness.allbot.posts.length, 1, '只允许一次真实发送');
    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1, '只允许一条审计');
    assert.equal(events[0].nativeId, 'native-dup-1');
    assert.equal(harness.store.findAiEvent({ nativeId: 'native-dup-1' })?.messageId, 'ams-1');
  } finally {
    harness.cleanup();
  }
});

test('a recent human outbound reply prevents takeover', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
      skipIfHumanReplied: true,
    });

    const conversationId = 'conv-human';
    seedMessage(
      harness.allbot,
      conversationId,
      makeMessage({
        messageId: 'human-out-1',
        conversationId,
        direction: 'outbound',
        text: '这条是人工回复',
        sender: { senderId: 'self', name: '人工客服' },
      }),
    );
    const result = await receive(harness, conversationId, 'm-human', '人工在吗');

    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'human-replied');
    assert.equal(harness.allbot.posts.length, 0);
    assert.equal(harness.store.listAiEvents({ limit: 10 }).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('mode=off does not answer', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'off',
      provider: 'mock',
      minIntervalMs: 0,
    });
    const result = await receive(harness, 'conv-off', 'm-off', '你好');

    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'mode-off');
    assert.equal(harness.allbot.posts.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('conversation override off wins over an auto rule', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });
    harness.store.setOverride('conv-override', 'off');

    const result = await receive(harness, 'conv-override', 'm-override', '你好');
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'override-off');
    assert.equal(harness.allbot.posts.length, 0);
  } finally {
    harness.cleanup();
  }
});

test('openai without a bound pipeline audits an error and never calls the LLM', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'openai',
      minIntervalMs: 0,
    });

    const result = await receive(harness, 'conv-openai', 'm-openai', '你好');
    assert.equal(result.ok, false);
    assert.equal(result.skipped, 'provider-failed');
    assert.equal(result.code, 'AI_PIPELINE_NOT_BOUND');
    assert.equal(harness.allbot.posts.length, 0);

    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, false);
    assert.match(String(events[0].error), /AI_PIPELINE_NOT_BOUND/);
  } finally {
    harness.cleanup();
  }
});

test('a bound pipeline wins over provider=openai in generate()', async () => {
  const calls = [];
  const providers = createProviders({
    config: {},
    skybot: {
      async call(method, pathname, options = {}) {
        calls.push({ method, path: pathname, options });
        if (method === 'POST' && pathname.endsWith('/run')) {
          return {
            ok: true,
            code: 0,
            data: { status: 'completed', reply: 'pipeline reply', replies: ['pipeline reply'] },
          };
        }
        return { ok: false, code: 'UNEXPECTED', msg: 'unexpected call' };
      },
    },
    log: {},
  });
  const result = await providers.generate({
    rule: { provider: 'openai', pipelineId: 'pipeline-1' },
    prompt: '你好',
    history: [],
    kbContext: '',
  });
  assert.equal(result.provider, 'pipeline');
  assert.equal(result.text, 'pipeline reply');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/v1/pipelines/pipeline-1/run');
  assert.equal(calls[0].options.body.message, '你好');
});

test('binding a pipeline normalises provider to pipeline', async () => {
  const harness = createHarness();
  try {
    const rule = harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'openai',
      pipelineId: 'pipeline-1',
      minIntervalMs: 0,
    });
    assert.equal(rule.provider, 'pipeline');
    assert.equal(rule.pipelineId, 'pipeline-1');
  } finally {
    harness.cleanup();
  }
});

test('rebinding a channel replaces its agent and one agent can serve many channels', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      pipelineId: 'pipeline-1',
      minIntervalMs: 0,
    });
    const first = await receive(harness, 'conv-rebind', 'm-r1', '第一条');
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      pipelineId: 'pipeline-2',
    });
    const second = await receive(harness, 'conv-rebind', 'm-r2', '第二条');
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);

    const runs = harness.skybot.calls.filter(
      (call) => call.method === 'POST' && /\/pipelines\/pipeline-[12]\/run$/.test(call.path),
    );
    assert.deepEqual(
      runs.map((call) => call.path),
      ['/api/v1/pipelines/pipeline-1/run', '/api/v1/pipelines/pipeline-2/run'],
    );

    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'other-agent-channel',
      mode: 'auto',
      pipelineId: 'pipeline-2',
    });
    assert.equal(
      harness.store.listBindings().filter((rule) => rule.pipelineId === 'pipeline-2').length,
      2,
    );
    assert.equal(
      harness.store.listBindings().filter(
        (rule) => rule.channelId === 'http' && String(rule.accountId ?? '') === 'local',
      ).length,
      1,
    );
  } finally {
    harness.cleanup();
  }
});

test('pipeline provider sends the SkyBot execution result', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'pipeline',
      pipelineId: 'pipeline-1',
      minIntervalMs: 0,
    });

    const result = await receive(harness, 'conv-pipeline', 'm-pipeline', '你好');
    assert.equal(result.ok, true);
    assert.equal(result.sent, true);
    assert.equal(result.provider, 'pipeline');

    assert.equal(harness.allbot.posts.length, 1);
    assert.equal(harness.allbot.posts[0].body.text, '处理器回复：你好');

    const runCall = harness.skybot.calls.find((call) => call.method === 'POST' && call.path.endsWith('/run'));
    assert.ok(runCall, 'expected a SkyBot pipeline run call');
    assert.equal(runCall.options.body.message, '你好');

    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, true);
    assert.equal(events[0].provider, 'pipeline');
  } finally {
    harness.cleanup();
  }
});

test('pipeline runs reuse a stable session id per AllBot conversation', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      pipelineId: 'pipeline-1',
      minIntervalMs: 0,
    });

    const first = await receive(harness, 'conv-session-a', 'm-s1', '第一条');
    const second = await receive(harness, 'conv-session-a', 'm-s2', '第二条');
    const other = await receive(harness, 'conv-session-b', 'm-s3', '别的会话');
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(other.ok, true);

    const runs = harness.skybot.calls.filter(
      (call) => call.method === 'POST' && call.path.endsWith('/pipelines/pipeline-1/run'),
    );
    assert.equal(runs.length, 3);
    const firstSession = runs[0].options.body.session_id;
    assert.match(
      String(firstSession),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.equal(runs[1].options.body.session_id, firstSession);
    assert.notEqual(runs[2].options.body.session_id, firstSession);
  } finally {
    harness.cleanup();
  }
});

test('suggest mode records the draft without sending it', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'suggest',
      provider: 'mock',
      minIntervalMs: 0,
    });

    const result = await receive(harness, 'conv-suggest', 'm-suggest', '给我一句建议');
    assert.equal(result.ok, true);
    assert.equal(result.suggested, true);
    assert.equal(harness.allbot.posts.length, 0);

    const events = harness.store.listAiEvents({ limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].ok, true);
    assert.equal(events[0].error, 'suggested');
    assert.match(String(events[0].output), /【模拟 AI】/);
  } finally {
    harness.cleanup();
  }
});

test('AI takeover leaves knowledge retrieval to the bound robot pipeline', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'pipeline',
      pipelineId: 'pipeline-1',
      kbIds: ['kb-1'],
      minIntervalMs: 0,
    });

    const result = await receive(harness, 'conv-kb', 'm-kb', '几点营业');
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'pipeline');
    assert.equal(harness.allbot.posts.length, 1);
    const retrieveCalls = harness.skybot.calls.filter(
      (call) => call.path.includes('/knowledge/bases/'),
    );
    assert.equal(retrieveCalls.length, 0, 'the adapter must not retrieve channel kbIds itself');
    const runCall = harness.skybot.calls.find(
      (call) => call.method === 'POST' && call.path.endsWith('/pipelines/pipeline-1/run'),
    );
    assert.ok(runCall, 'expected a SkyBot pipeline run call');
    assert.equal(runCall.options.body.message, '几点营业');
    assert.doesNotMatch(runCall.options.body.message, /知识库参考/);
  } finally {
    harness.cleanup();
  }
});

test('pipeline polling uses the exact execution id and ignores older executions', async () => {
  const pollPaths = [];
  const providers = createProviders({
    config: {},
    skybot: {
      async call(method, pathname, options = {}) {
        if (method === 'POST' && pathname === '/api/v1/pipelines/pipeline-1/run') {
          return {
            ok: true,
            code: 0,
            data: {
              status: 'unknown',
              query_id: 'query-1',
              message_id: 'exec-2',
              replies: [],
              reply: '',
            },
          };
        }
        if (method === 'GET' && pathname === '/api/v1/monitoring/executions') {
          pollPaths.push(pathname);
          return {
            ok: true,
            code: 0,
            data: {
              items: [
                {
                  id: 'exec-1',
                  status: 'completed',
                  messages: [{ role: 'assistant', content: [{ type: 'text', text: '旧回复' }] }],
                },
                {
                  id: 'exec-2',
                  status: 'completed',
                  messages: [
                    { role: 'user', content: [{ type: 'text', text: '你好' }] },
                    { role: 'assistant', content: [{ type: 'text', text: '精确回复' }] },
                  ],
                },
              ],
            },
          };
        }
        return { ok: false, code: 'UNEXPECTED', msg: `unexpected ${method} ${pathname}` };
      },
    },
    log: {},
  });
  const result = await providers.generate({
    rule: { pipelineId: 'pipeline-1' },
    prompt: '你好',
    history: [],
  });
  assert.equal(result.provider, 'pipeline');
  assert.equal(result.text, '精确回复');
  assert.ok(pollPaths.length >= 1, 'expected monitoring list polling');
  assert.equal(pollPaths[0], '/api/v1/monitoring/executions');
});

test('inbound events emitted by subscribe reach the engine', async () => {
  const harness = createHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });
    harness.engine.start();
    assert.equal(harness.engine.status().watching, true);

    const message = makeMessage({ messageId: 'm-live', conversationId: 'conv-live', text: '实时事件' });
    seedMessage(harness.allbot, 'conv-live', message);
    harness.allbot.emit(inboundEvent('conv-live', message, 42));
    // The listener hops through a microtask; yield twice to be deterministic.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.allbot.posts.length, 1);
    assert.match(harness.allbot.posts[0].body.text, /实时事件/);
    const status = harness.engine.status();
    assert.equal(status.processed, 1);
    assert.ok(status.lastEventAt);
  } finally {
    harness.cleanup();
  }
});

test('extractPipelineText tolerates the kit execution shapes', () => {
  assert.equal(extractPipelineText({ reply: '直接回复' }), '直接回复');
  assert.equal(
    extractPipelineText({
      data: {
        items: [{
          updatedAt: isoNow(),
          messages: [
            { role: 'user', content: [{ type: 'text', text: '问题' }] },
            { role: 'assistant', content: [{ type: 'text', text: '答案' }] },
          ],
        }],
      },
    }),
    '答案',
  );
  assert.equal(extractPipelineText({ data: { output: '输出文本' } }), '输出文本');
  assert.equal(extractPipelineText({ result: { text: '嵌套文本' } }), '嵌套文本');
  assert.equal(extractPipelineText(null), '');
  assert.equal(extractPipelineText({ status: 'failed', error: 'boom' }), '');
  assert.equal(
    extractPipelineText({ messages: [{ role: 'user', content: [{ type: 'text', text: '只问了问题' }] }] }),
    '',
    'a user-only execution must never be echoed as an assistant reply',
  );
});

// ---------------------------------------------------------------------------
// Route-level tests: register the real route modules on the foundation router
// and drive them with synthetic req/res objects (no HTTP listener needed).

function createRouteHarness() {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'unified-console-ai-routes-'));
  const runtimeDir = path.join(tempRoot, 'runtime');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(
    path.join(runtimeDir, 'console.json'),
    JSON.stringify({ ai: { model: { provider: 'mock' } } }, null, 2),
    'utf8',
  );

  const store = openStore(runtimeDir);
  const allbot = createFakeAllbot();
  const skybot = createFakeSkybot();
  const logLines = [];
  const log = {
    log: (message) => logLines.push(String(message)),
    warn: (message) => logLines.push(String(message)),
    error: (message) => logLines.push(String(message)),
  };
  const config = {
    runtimeDir,
    paths: { runtimeDir, logsDir: path.join(runtimeDir, 'logs') },
    allbot: { baseUrl: 'http://127.0.0.1:8788' },
    skybot: { baseUrl: 'http://127.0.0.1:8789' },
  };

  const router = createRouter();
  const base = { route: router.route, config, store, allbot, skybot, ai: undefined, log };
  registerBindingRoutes(base);
  registerAiRoutes(base);

  async function call(method, url, body) {
    const hasBody = body !== undefined;
    const req = {
      method,
      url,
      headers: {
        host: '127.0.0.1:6180',
        ...(hasBody ? { 'content-type': 'application/json' } : {}),
      },
      resume() {},
      async *[Symbol.asyncIterator]() {
        if (hasBody) yield Buffer.from(JSON.stringify(body));
      },
    };
    const res = {
      statusCode: 0,
      headers: {},
      body: null,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writeHead(status, headers) {
        this.statusCode = status;
        this.headers = { ...headers };
        this.headersSent = true;
      },
      end(buffer) {
        this.body = buffer ? JSON.parse(String(buffer)) : null;
        this.writableEnded = true;
      },
      destroy() {
        this.destroyed = true;
      },
      on() {},
    };
    await router.handle(req, res, base);
    return { status: res.statusCode, body: res.body };
  }

  function cleanup() {
    try {
      globalThis.__consoleAiEngine?.stop?.();
    } finally {
      delete globalThis.__consoleAiEngine;
      delete globalThis.__consoleAiStore;
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  return { runtimeDir, store, allbot, skybot, logLines, config, call, cleanup };
}

test('bindings routes: rule CRUD, settings write-only apiKey', async () => {
  const harness = createRouteHarness();
  try {
    let response = await harness.call('PUT', '/api/console/bindings', {
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      kbIds: ['kb-1'],
      minIntervalMs: 0,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.ok(response.body.rule.id, 'store must generate the rule id');
    const ruleId = response.body.rule.id;

    response = await harness.call('PUT', '/api/console/bindings', {
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'openai',
      pipelineId: 'pipeline-1',
      minIntervalMs: 0,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.rule.provider, 'pipeline');
    assert.equal(response.body.rule.pipelineId, 'pipeline-1');

    response = await harness.call('GET', '/api/console/bindings');
    assert.equal(response.status, 200);
    assert.equal(response.body.rules.length, 1);
    assert.equal(response.body.settings.model.apiKeySet, false);
    assert.equal(Object.hasOwn(response.body.settings.model, 'apiKey'), false);

    response = await harness.call('PUT', '/api/console/bindings/settings', {
      model: {
        provider: 'openai',
        baseUrl: 'http://127.0.0.1:18080/v1',
        model: 'mock-llm',
        apiKey: 'sk-test-only',
      },
      defaults: { mode: 'auto', minIntervalMs: 1000 },
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.settings.model.apiKeySet, true);
    assert.equal(Object.hasOwn(response.body.settings.model, 'apiKey'), false);

    const written = JSON.parse(readFileSync(path.join(harness.runtimeDir, 'console.json'), 'utf8'));
    assert.equal(written.ai.model.apiKey, 'sk-test-only');
    assert.equal(written.ai.model.provider, 'openai');
    assert.equal(written.ai.defaults.mode, 'auto');

    response = await harness.call('DELETE', `/api/console/bindings/${ruleId}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.deleted, true);
  } finally {
    harness.cleanup();
  }
});

test('ai routes: status, events, override and idempotent replay', async () => {
  const harness = createRouteHarness();
  try {
    harness.store.upsertBinding({
      channelId: 'http',
      accountId: 'local',
      mode: 'auto',
      provider: 'mock',
      minIntervalMs: 0,
    });

    const conversationId = 'conv-replay';
    seedMessage(
      harness.allbot,
      conversationId,
      makeMessage({ messageId: 'm-replay', conversationId, text: '请重放' }),
    );
    harness.store.addAiEvent({
      at: Date.now() - 1000,
      conversationUuid: conversationId,
      messageUuid: 'm-replay',
      ruleId: 'rule-x',
      provider: 'mock',
      ok: false,
      error: 'AI_PROVIDER_FAILED: previous failure',
    });

    let response = await harness.call('GET', '/api/console/ai/status');
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(typeof response.body.watching, 'boolean');

    response = await harness.call('GET', '/api/console/ai/events?limit=10');
    assert.equal(response.status, 200);
    assert.equal(response.body.events.length, 1);
    assert.equal(response.body.events[0].messageId, 'm-replay');

    response = await harness.call('PUT', `/api/console/ai/conversations/${conversationId}`, {
      mode: 'auto',
      clearContext: true,
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.override.mode, 'auto');

    response = await harness.call('GET', `/api/console/ai/conversations/${conversationId}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.override.mode, 'auto');
    assert.equal(response.body.contextTurns, 1);

    response = await harness.call('POST', '/api/console/ai/replay/m-replay');
    assert.equal(response.status, 200);
    assert.equal(response.body.replay, true);
    assert.equal(response.body.result.sent, true);
    assert.equal(harness.allbot.posts.length, 1);
    assert.match(harness.allbot.posts[0].body.text, /【模拟 AI】/);

    // Replaying the same message again must not send a second reply.
    response = await harness.call('POST', '/api/console/ai/replay/m-replay');
    assert.equal(response.status, 200);
    assert.equal(response.body.alreadyHandled, true);
    assert.equal(harness.allbot.posts.length, 1);

    response = await harness.call('GET', `/api/console/ai/conversations/${conversationId}`);
    assert.ok(response.body.lastAiReplyAt, 'expected lastAiReplyAt after replay');
  } finally {
    harness.cleanup();
  }
});
