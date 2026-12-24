import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WAY,
  STATUS,
  RISK,
  defineProvider,
  normalizeInbound,
  createHub,
} from '../index.js';

function makeDraft(overrides = {}) {
  return {
    messageId: 'm1',
    messageType: 'dm',
    sessionId: 'u1',
    sender: { id: 'u1', name: '张三' },
    messageStr: '你好',
    timestamp: '2026-11-12T00:00:00.000Z',
    raw: { source: 'test' },
    ...overrides,
  };
}

function makeProvider(overrides = {}) {
  return {
    id: 'demo',
    label: '演示渠道',
    platform: '演示平台',
    way: WAY.official,
    status: STATUS.implemented,
    risk: RISK.none,
    login: { kind: 'credentials', hint: '测试用' },
    capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['acc1'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: {
      async sendText() {
        return { ok: true };
      },
    },
    source: '测试',
    ...overrides,
  };
}

test('defineProvider：缺 id 直接抛错', () => {
  assert.throws(() => defineProvider({ ...makeProvider(), id: '' }), /id/);
});

test('defineProvider：implemented 缺 inbound 直接抛错', () => {
  const spec = makeProvider();
  delete spec.inbound;
  assert.throws(() => defineProvider(spec), /inbound/);
});

test('defineProvider：planned 允许缺 inbound/outbound/accounts', () => {
  const provider = defineProvider(makeProvider({
    status: STATUS.planned,
    accounts: undefined,
    inbound: undefined,
    outbound: undefined,
    note: '未实现',
  }));
  assert.equal(provider.status, STATUS.planned);
  assert.equal(provider.inbound, undefined);
});

test('defineProvider：非法 way 直接抛错', () => {
  assert.throws(() => defineProvider(makeProvider({ way: 'carrier-pigeon' })), /way/);
});

test('defineProvider：status 与 risk 有默认值', () => {
  const spec = makeProvider();
  delete spec.status;
  delete spec.risk;
  const provider = defineProvider(spec);
  assert.equal(provider.status, STATUS.implemented);
  assert.equal(provider.risk, RISK.none);
});

test('normalizeInbound：生成三元组会话键', () => {
  const provider = defineProvider(makeProvider());
  const message = normalizeInbound(provider, 'acc1', makeDraft());

  assert.equal(message.sessionKey, 'demo:dm:u1');
  assert.equal(message.channel, 'demo');
  assert.equal(message.platform, '演示平台');
  assert.equal(message.way, WAY.official);
  assert.equal(message.accountId, 'acc1');
  assert.equal(message.messageId, 'm1');
});

test('normalizeInbound：群聊与私聊同 sessionId 不会串会话', () => {
  const provider = defineProvider(makeProvider());
  const dm = normalizeInbound(provider, 'acc1', makeDraft({ messageType: 'dm', sessionId: '42' }));
  const group = normalizeInbound(provider, 'acc1', makeDraft({
    messageType: 'group',
    sessionId: '42',
    messageId: 'm2',
  }));

  assert.notEqual(dm.sessionKey, group.sessionKey);
});

test('normalizeInbound：缺 messageId 抛 MISSING_MESSAGE_ID', () => {
  const provider = defineProvider(makeProvider());
  assert.throws(
    () => normalizeInbound(provider, 'acc1', makeDraft({ messageId: '' })),
    (error) => error.code === 'MISSING_MESSAGE_ID',
  );
});

test('normalizeInbound：AMS 草稿校验并保留 replyTo，拒绝非法 replyTo', () => {
  const provider = makeProvider();
  const amsDraft = (overrides = {}) => makeDraft({
    segmentsFormat: 'ams',
    segments: [{ type: 'text', text: '你好' }],
    ...overrides,
  });

  const valid = normalizeInbound(provider, 'acc1', amsDraft({
    replyTo: { messageId: 'm0', mode: 'quote' },
  }));
  assert.deepEqual(valid.replyTo, { messageId: 'm0', mode: 'quote' });

  assert.throws(
    () => normalizeInbound(provider, 'acc1', amsDraft({
      replyTo: { messageId: 'm0', mode: 'unknown-mode' },
    })),
    /replyTo\.mode 非法/,
  );
  assert.throws(
    () => normalizeInbound(provider, 'acc1', amsDraft({
      replyTo: { messageId: 'm0', nativeMessageId: 42, mode: 'quote' },
    })),
    /replyTo\.nativeMessageId/,
  );
  // 平台时间不可信时不拒收整条消息。
  const noTime = normalizeInbound(provider, 'acc1', amsDraft({ timestamp: '昨天' }));
  assert.equal(noTime.timestamp, '昨天');
});

test('normalizeInbound：messageStr 从 text 降级，缺省为空串', () => {
  const provider = defineProvider(makeProvider());
  const withText = normalizeInbound(provider, 'acc1', makeDraft({ messageStr: undefined, text: '降级文本' }));
  const empty = normalizeInbound(provider, 'acc1', makeDraft({ messageStr: undefined }));

  assert.equal(withText.messageStr, '降级文本');
  assert.equal(empty.messageStr, '');
});

test('ingest：合法草稿返回 ok 并计入 inbound', () => {
  const provider = defineProvider(makeProvider());
  const hub = createHub({ now: () => 1000 });
  hub.register(provider);

  const result = hub.ingest(provider, 'acc1', makeDraft());

  assert.equal(result.ok, true);
  assert.equal(result.message.messageId, 'm1');
  assert.equal(hub.stats().inbound, 1);
});

test('ingest：缺 messageId 由 core 拒收并计数', () => {
  const provider = defineProvider(makeProvider());
  const hub = createHub({ now: () => 1000 });
  hub.register(provider);

  const result = hub.ingest(provider, 'acc1', makeDraft({ messageId: undefined }));

  assert.equal(result.ok, false);
  assert.equal(result.problem, 'MISSING_MESSAGE_ID');
  assert.equal(hub.stats().rejected, 1);
  assert.equal(hub.stats().inbound, 0);
});

test('ingest：重复消息命中去重', () => {
  const provider = defineProvider(makeProvider());
  const hub = createHub({ now: () => 1000 });
  hub.register(provider);

  const first = hub.ingest(provider, 'acc1', makeDraft());
  const second = hub.ingest(provider, 'acc1', makeDraft());

  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.problem, 'duplicate');
  assert.equal(hub.stats().deduped, 1);
  assert.equal(hub.stats().inbound, 1);
});

test('去重：TTL 过期后同一条消息可以再次通过', () => {
  const provider = defineProvider(makeProvider());
  let nowMs = 1000;
  const hub = createHub({ dedupeTtlMs: 100, now: () => nowMs });
  hub.register(provider);

  hub.ingest(provider, 'acc1', makeDraft());
  nowMs += 101;
  const result = hub.ingest(provider, 'acc1', makeDraft());

  assert.equal(result.ok, true);
  assert.equal(hub.stats().deduped, 0);
  assert.equal(hub.stats().inbound, 2);
});

test('去重：超过上限淘汰最老的键', () => {
  const provider = defineProvider(makeProvider());
  const hub = createHub({ dedupeMax: 2, now: () => 1000 });
  hub.register(provider);

  hub.ingest(provider, 'acc1', makeDraft({ messageId: 'm1' }));
  hub.ingest(provider, 'acc1', makeDraft({ messageId: 'm2' }));
  hub.ingest(provider, 'acc1', makeDraft({ messageId: 'm3' }));
  const again = hub.ingest(provider, 'acc1', makeDraft({ messageId: 'm1' }));

  assert.equal(again.ok, true);
});

test('register：重复渠道 id 抛错', () => {
  const provider = defineProvider(makeProvider());
  const hub = createHub();
  hub.register(provider);

  assert.throws(() => hub.register(provider), /重复/);
});

test('register：replace 热替换 provider 并停掉旧账号', async () => {
  let aborted = false;
  const first = defineProvider(makeProvider({
    inbound: {
      start(accountId, emit, signal) {
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        });
      },
    },
  }));
  const hub = createHub();
  hub.register(first);
  hub.startChannel('demo', 'acc1');
  await new Promise((resolve) => setTimeout(resolve, 0));

  const second = defineProvider(makeProvider({
    label: '新演示渠道',
    accounts: {
      listAccountIds: () => ['acc1', 'acc2'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
  }));
  hub.register(second, { replace: true });

  assert.equal(aborted, true);
  assert.equal(hub.channels()[0].label, '新演示渠道');
});

test('defineProvider：accounts.login 提供时 start/poll 必填', () => {
  const provider = makeProvider();
  assert.throws(() => defineProvider({
    ...provider,
    accounts: {
      ...provider.accounts,
      login: { async start() {} },
    },
  }), /poll/);
});

test('defineProvider：accounts.status 必须是函数', () => {
  const provider = makeProvider();
  assert.throws(() => defineProvider({
    ...provider,
    accounts: { ...provider.accounts, status: 'online' },
  }), /status/);
});

test('channels：返回完整自描述字段', () => {
  const provider = defineProvider(makeProvider());
  const hub = createHub();
  hub.register(provider);

  const [channel] = hub.channels();

  for (const key of ['id', 'label', 'platform', 'way', 'status', 'risk', 'login', 'capabilities', 'source']) {
    assert.ok(key in channel, `缺少字段 ${key}`);
  }
  assert.equal(channel.id, 'demo');
});

test('startChannel：同步返回，不 await 长任务', async () => {
  let started = false;
  const provider = defineProvider(makeProvider({
    inbound: {
      start(_accountId, _emit, signal) {
        started = true;
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    },
  }));
  const hub = createHub();
  hub.register(provider);

  const result = hub.startChannel('demo', 'acc1');

  assert.equal(result.ok, true);
  assert.equal(typeof result.then, 'undefined');
  assert.equal(typeof result.promise.then, 'function');

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, true);

  hub.stopChannel('demo', 'acc1');
  await result.promise;
});

test('stopChannel：早于启动时会先 abort，provider 能看到 aborted', async () => {
  let observed = null;
  const provider = defineProvider(makeProvider({
    inbound: {
      start(_accountId, _emit, signal) {
        observed = signal.aborted;
        return Promise.resolve();
      },
    },
  }));
  const hub = createHub();
  hub.register(provider);

  const result = hub.startChannel('demo', 'acc1');
  hub.stopChannel('demo', 'acc1');
  await result.promise;

  assert.equal(observed, true);
});

test('startAll/stopAll：运行中渠道计数正确', async () => {
  const provider = defineProvider(makeProvider({
    inbound: {
      start(_accountId, _emit, signal) {
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    },
  }));
  const hub = createHub();
  hub.register(provider);

  const result = hub.startAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.started, 1);
  assert.equal(hub.stats().running, 1);

  hub.stopAll();
  await Promise.all(result.promises);
  assert.equal(hub.stats().running, 0);
});

test('send：成功与失败分别计入 outbound / failed', async () => {
  let shouldFail = false;
  const provider = defineProvider(makeProvider({
    outbound: {
      async sendText() {
        return shouldFail
          ? { ok: false, error: 'boom', retryable: false }
          : { ok: true, platformMessageId: 'p1' };
      },
    },
  }));
  const hub = createHub();
  hub.register(provider);

  const ok = await hub.send('demo', 'acc1', { messageType: 'dm', id: 'u1' }, { text: 'hi' });
  shouldFail = true;
  const failed = await hub.send('demo', 'acc1', { messageType: 'dm', id: 'u1' }, { text: 'hi' });

  assert.equal(ok.ok, true);
  assert.equal(failed.ok, false);
  assert.equal(hub.stats().outbound, 1);
  assert.equal(hub.stats().failed, 1);
});

test('defineProvider：入站媒体下载入口按需保留并校验', () => {
  const fetch = async () => ({ bytes: Buffer.from('x') });
  const provider = defineProvider({ ...makeProvider(), media: { fetch } });
  assert.equal(provider.media.fetch, fetch);
  assert.throws(() => defineProvider({ ...makeProvider(), media: {} }), /media\.fetch/);
});
