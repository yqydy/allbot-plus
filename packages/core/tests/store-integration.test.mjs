import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WAY,
  RISK,
  defineProvider,
  createHub,
} from '../index.js';
import { openStore } from '../../store-sqlite/index.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

function makeProvider() {
  return defineProvider({
    id: 'demo',
    label: '演示渠道',
    platform: '演示平台',
    way: WAY.official,
    risk: RISK.none,
    login: { kind: 'credentials', hint: '测试' },
    capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => ['acc1'],
      resolveAccount: (id) => ({ id }),
    },
    inbound: { async start() {} },
    outbound: { async sendText() { return { ok: true }; } },
    source: '测试',
  });
}

function draft(overrides = {}) {
  return {
    messageId: 'm1',
    messageType: 'dm',
    sessionId: 'u1',
    sender: { id: 'u1', name: '张三' },
    messageStr: '你好',
    segments: [{ type: 'text', text: '你好' }],
    timestamp: '2026-11-13T00:00:00.000Z',
    raw: {},
    ...overrides,
  };
}

test('core + store：ingest 会持久化消息和事件', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const hub = createHub({ store });
    const provider = makeProvider();
    hub.register(provider);

    const result = hub.ingest(provider, 'acc1', draft());

    assert.equal(result.ok, true);
    assert.equal(hub.stats().inbound, 1);
    assert.equal(store.listMessages({ tenantId: 'default' }).length, 1);
    assert.equal(store.listEvents({ tenantId: 'default' }).length, 1);
  } finally {
    store.close();
  }
});

test('core + store：重复消息由持久化唯一约束去重', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const hub = createHub({ store });
    const provider = makeProvider();
    hub.register(provider);

    assert.equal(hub.ingest(provider, 'acc1', draft()).ok, true);
    const second = hub.ingest(provider, 'acc1', draft());

    assert.equal(second.ok, false);
    assert.equal(second.problem, 'duplicate');
    assert.equal(hub.stats().deduped, 1);
    assert.equal(store.listMessages({ tenantId: 'default' }).length, 1);
  } finally {
    store.close();
  }
});

test('core + store：两个 tenant 相同消息不串', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const provider = makeProvider();
    const hubA = createHub({ store, tenantId: 't1', userId: 'u1' });
    const hubB = createHub({ store, tenantId: 't2', userId: 'u2' });
    hubA.register(provider);
    hubB.register(provider);

    assert.equal(hubA.ingest(provider, 'acc1', draft()).ok, true);
    assert.equal(hubB.ingest(provider, 'acc1', draft()).ok, true);

    assert.equal(store.listMessages({ tenantId: 't1' }).length, 1);
    assert.equal(store.listMessages({ tenantId: 't2' }).length, 1);
    assert.equal(store.listConversations({ tenantId: 't1' }).length, 1);
    assert.equal(store.listConversations({ tenantId: 't2' }).length, 1);
  } finally {
    store.close();
  }
});

test('core + store：文件库重开后仍能去重', () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'core-store-'));
  const path = join(dir, 'allbot.db');
  const provider = makeProvider();

  try {
    let store = openStore({ path });
    let hub = createHub({ store });
    hub.register(provider);
    assert.equal(hub.ingest(provider, 'acc1', draft()).ok, true);
    store.close();

    store = openStore({ path });
    hub = createHub({ store });
    hub.register(provider);
    const duplicate = hub.ingest(provider, 'acc1', draft());
    assert.equal(duplicate.problem, 'duplicate');
    assert.equal(store.listMessages({ tenantId: 'default' }).length, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
