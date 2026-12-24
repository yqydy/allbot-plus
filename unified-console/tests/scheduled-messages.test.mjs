// 定时发送渠道消息：校验、持久化、调度发送、暂停恢复/编辑删除与路由。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const serviceUrl = pathToFileURL(path.join(adapterSrc, 'scheduled-messages.mjs')).href;
const routeUrl = pathToFileURL(path.join(adapterSrc, 'routes', 'scheduled-messages.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;

const service = await import(serviceUrl);
const { register } = await import(routeUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);

const CONV_UUID = '88888888-8888-4888-8888-888888888888';
const silentLog = { info() {}, warn() {}, error() {} };

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'console-scheduled-'));
  store = openStore(dir);
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function createStubAllBot() {
  const sent = [];
  return {
    sent,
    async sendMessage(body) {
      sent.push(body);
      return { ok: true, status: 'accepted', messageId: `msg-${sent.length}`, commandId: `cmd-${sent.length}` };
    },
    async accounts() {
      return {
        ok: true,
        channels: [
          {
            id: 'wechat_ipad',
            label: '微信 iPad',
            platform: 'wechat_ipad',
            accounts: [{ id: 'wxid_example_01', status: { state: 'online' } }],
          },
        ],
      };
    },
    async inbox() {
      return {
        ok: true,
        conversations: [
          {
            id: CONV_UUID,
            providerId: 'wechat_ipad',
            accountId: 'wxid_example_01',
            peerId: 'peer-1',
            peerName: '示例联系人',
            lastMessageAt: '2026-12-22T01:00:00.000Z',
          },
        ],
      };
    },
  };
}

test('目标列表包含渠道账号与会话', async () => {
  const allbot = createStubAllBot();
  const targets = await service.loadScheduledMessageTargets({ allbot });
  assert.equal(targets.channels.length, 1);
  assert.equal(targets.channels[0].key, 'wechat_ipad|wxid_example_01');
  assert.equal(targets.channels[0].name, '微信 iPad · wxid_example_01');
  assert.equal(targets.conversations.length, 1);
  assert.equal(targets.conversations[0].id, CONV_UUID);
  assert.equal(targets.conversations[0].name, '示例联系人');
  assert.equal(targets.conversations[0].channelKey, 'wechat_ipad|wxid_example_01');
});

test('创建任务会校验内容与时间并持久化', () => {
  const base = new Date(2026, 11, 22, 10, 0, 0).getTime();
  assert.throws(
    () => service.createScheduledMessage({
      store,
      now: base,
      input: { content: '   ', conversationId: CONV_UUID, scheduleType: 'once', runAt: base + 60_000 },
    }),
    /消息内容不能为空/
  );
  assert.throws(
    () => service.createScheduledMessage({
      store,
      now: base,
      input: { content: '你好', conversationId: CONV_UUID, scheduleType: 'once', runAt: base - 1 },
    }),
    /发送时间必须晚于当前时间/
  );

  const once = service.createScheduledMessage({
    store,
    now: base,
    input: {
      content: '明天见',
      conversationId: CONV_UUID,
      channelKey: 'wechat_ipad|wxid_example_01',
      channelName: '微信 iPad · wxid_example_01',
      targetName: '示例联系人',
      scheduleType: 'once',
      runAt: base + 60_000,
    },
  });
  assert.equal(once.scheduleType, 'once');
  assert.equal(once.nextRunAt, base + 60_000);
  assert.equal(once.enabled, true);
  assert.equal(once.lastStatus, null);

  const daily = service.createScheduledMessage({
    store,
    now: base,
    input: {
      content: '每天提醒',
      conversationId: CONV_UUID,
      scheduleType: 'daily',
      timeOfDay: '09:05',
    },
  });
  assert.equal(daily.nextRunAt, new Date(2026, 11, 23, 9, 5, 0, 0).getTime());

  const weekly = service.createScheduledMessage({
    store,
    now: base,
    input: {
      content: '每周提醒',
      conversationId: CONV_UUID,
      scheduleType: 'weekly',
      weekday: new Date(2026, 11, 23, 12, 0, 0, 0).getDay(),
      timeOfDay: '8:30',
    },
  });
  assert.equal(weekly.timeOfDay, '08:30');
  const expected = new Date(2026, 11, 23, 8, 30, 0, 0).getTime();
  assert.equal(weekly.nextRunAt, expected);

  assert.equal(service.listScheduledMessages({ store }).length, 3);

  // 重新打开同一个 runtime 目录，任务仍在。
  store.close();
  store = openStore(dir);
  assert.equal(service.listScheduledMessages({ store }).length, 3);
});

test('到期调度通过 AllBot 发送固定文本；单次任务发送后停用', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const base = new Date(2026, 11, 22, 10, 0, 0).getTime();
  const allbot = createStubAllBot();
  const task = service.createScheduledMessage({
    store,
    now: base,
    input: {
      content: '固定消息 A',
      conversationId: CONV_UUID,
      scheduleType: 'once',
      runAt: base + 60_000,
    },
  });
  const scheduler = service.createScheduledMessageScheduler({ store, allbot, log: silentLog });
  assert.equal(await scheduler.tick(base), 0);
  assert.equal(allbot.sent.length, 0);

  const fired = await scheduler.tick(base + 60_000);
  assert.equal(fired, 1);
  assert.equal(allbot.sent.length, 1);
  assert.equal(allbot.sent[0].conversationId, CONV_UUID);
  assert.equal(allbot.sent[0].text, '固定消息 A');
  assert.match(allbot.sent[0].idempotencyKey, new RegExp(`^scheduled:${task.id}:`));

  const after = service.listScheduledMessages({ store }).find(item => item.id === task.id);
  assert.equal(after.enabled, false);
  assert.equal(after.nextRunAt, null);
  assert.equal(after.lastStatus, 'sent');
  assert.ok(after.lastRunAt > 0);

  // 再次 tick 不会重复发送已经停用的单次任务。
  assert.equal(await scheduler.tick(base + 120_000), 0);
  assert.equal(allbot.sent.length, 1);
});

test('每天任务发送后推进到下一次；发送失败记录 lastError', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const base = new Date(2026, 11, 22, 10, 0, 0).getTime();
  const allbot = createStubAllBot();
  allbot.sendMessage = async body => {
    allbot.sent.push(body);
    return { ok: true, status: 'accepted', messageId: 'msg-daily', commandId: 'cmd-daily' };
  };
  const task = service.createScheduledMessage({
    store,
    now: base,
    input: {
      content: '每日固定消息',
      conversationId: CONV_UUID,
      scheduleType: 'daily',
      timeOfDay: '10:05',
    },
  });
  assert.equal(task.nextRunAt, new Date(2026, 11, 22, 10, 5, 0, 0).getTime());
  const scheduler = service.createScheduledMessageScheduler({ store, allbot, log: silentLog });
  await scheduler.tick(new Date(2026, 11, 22, 10, 5, 30).getTime());
  let updated = service.listScheduledMessages({ store }).find(item => item.id === task.id);
  assert.equal(updated.lastStatus, 'sent');
  assert.equal(updated.enabled, true);
  assert.equal(updated.nextRunAt, new Date(2026, 11, 23, 10, 5, 0, 0).getTime());

  // 手动发送失败：记录失败，不改计划。
  allbot.sendMessage = async () => ({ ok: true, status: 'failed', error: '渠道离线' });
  const before = updated.nextRunAt;
  await assert.rejects(
    () => service.runScheduledMessage({ store, allbot, log: silentLog, id: task.id, trigger: 'manual' }),
    /AllBot 投递失败|渠道离线/
  );
  updated = service.listScheduledMessages({ store }).find(item => item.id === task.id);
  assert.equal(updated.lastStatus, 'failed');
  assert.ok(updated.lastError);
  assert.equal(updated.nextRunAt, before);
  assert.equal(updated.enabled, true);
});

test('立即发送成功后消耗当前计划，不会再被定时器发送第二次', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const base = Date.now() + 60_000;
  const allbot = createStubAllBot();
  const task = service.createScheduledMessage({
    store,
    now: Date.now(),
    input: {
      content: '只发送一次',
      conversationId: CONV_UUID,
      scheduleType: 'once',
      runAt: base,
    },
  });
  const manual = await service.runScheduledMessage({
    store, allbot, log: silentLog, id: task.id, trigger: 'manual',
  });
  assert.equal(allbot.sent.length, 1);
  assert.equal(manual.enabled, false, '单次任务立即发送后应完成');
  assert.equal(manual.nextRunAt, null);
  assert.equal(manual.lastStatus, 'sent');
  assert.equal(manual.lastTrigger, 'manual');

  // 原定时间到达时，任务已停用，不应再次发送。
  const scheduler = service.createScheduledMessageScheduler({ store, allbot, log: silentLog });
  assert.equal(await scheduler.tick(base + 1000), 0);
  assert.equal(allbot.sent.length, 1, '立即发送后定时器不能再发一次');
});

test('每天任务立即发送成功后顺延，不会在原定时间再发', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const now = new Date();
  const later = new Date(now.getTime() + 10 * 60 * 1000);
  const pad = value => String(value).padStart(2, '0');
  const timeOfDay = `${pad(later.getHours())}:${pad(later.getMinutes())}`;
  const allbot = createStubAllBot();
  const task = service.createScheduledMessage({
    store,
    now: now.getTime(),
    input: {
      content: '每天只发一次',
      conversationId: CONV_UUID,
      scheduleType: 'daily',
      timeOfDay,
    },
  });
  const oldNext = task.nextRunAt;
  assert.ok(oldNext > now.getTime());

  const manual = await service.runScheduledMessage({
    store, allbot, log: silentLog, id: task.id, trigger: 'manual',
  });
  assert.equal(allbot.sent.length, 1);
  assert.equal(manual.lastStatus, 'sent');
  assert.equal(manual.enabled, true, '每天任务应继续生效');
  assert.ok(manual.nextRunAt > oldNext, '立即发送成功后下一次计划应顺延到未来');

  const scheduler = service.createScheduledMessageScheduler({ store, allbot, log: silentLog });
  assert.equal(await scheduler.tick(oldNext + 1000), 0);
  assert.equal(allbot.sent.length, 1, '顺延后原定时间不再发送');
});

test('立即发送失败时保留原计划，到点仍按计划发送', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const base = Date.now() + 60_000;
  const allbot = createStubAllBot();
  const originalSend = allbot.sendMessage;
  const task = service.createScheduledMessage({
    store,
    now: Date.now(),
    input: {
      content: '失败后计划保留',
      conversationId: CONV_UUID,
      scheduleType: 'once',
      runAt: base,
    },
  });
  allbot.sendMessage = async body => ({ ok: true, status: 'failed', error: '渠道离线' });
  await assert.rejects(
    () => service.runScheduledMessage({
      store, allbot, log: silentLog, id: task.id, trigger: 'manual',
    }),
    /AllBot 投递失败|渠道离线/
  );
  let current = service.listScheduledMessages({ store }).find(item => item.id === task.id);
  assert.equal(current.lastStatus, 'failed');
  assert.equal(current.enabled, true, '失败不应停用一次性任务');
  assert.equal(current.nextRunAt, base, '失败不应消耗原计划');

  allbot.sendMessage = originalSend;
  const scheduler = service.createScheduledMessageScheduler({ store, allbot, log: silentLog });
  assert.equal(await scheduler.tick(base + 5000), 1);
  assert.equal(allbot.sent.length, 1);
  current = service.listScheduledMessages({ store }).find(item => item.id === task.id);
  assert.equal(current.lastStatus, 'sent');
  assert.equal(current.enabled, false, '到点发送成功后单次任务完成');
});

test('编辑、暂停、恢复与删除任务', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const base = new Date(2026, 11, 22, 10, 0, 0).getTime();
  const task = service.createScheduledMessage({
    store,
    now: base,
    input: {
      content: '旧内容',
      conversationId: CONV_UUID,
      channelKey: 'wechat_ipad|wxid_example_01',
      channelName: '微信 iPad · wxid_example_01',
      targetName: '旧联系人',
      scheduleType: 'daily',
      timeOfDay: '10:30',
    },
  });

  const updated = service.updateScheduledMessage({
    store,
    id: task.id,
    now: base + 1000,
    input: {
      content: '新内容',
      conversationId: CONV_UUID,
      channelKey: 'wechat_ipad|wxid_example_01',
      channelName: '微信 iPad · wxid_example_01',
      targetName: '新联系人',
      scheduleType: 'daily',
      timeOfDay: '11:15',
    },
  });
  assert.equal(updated.content, '新内容');
  assert.equal(updated.targetName, '新联系人');
  assert.equal(updated.nextRunAt, new Date(2026, 11, 22, 11, 15, 0, 0).getTime());
  assert.equal(updated.enabled, true);

  const paused = service.pauseScheduledMessage({ store, id: task.id, now: base + 2000 });
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, null);
  const resumed = service.resumeScheduledMessage({ store, id: task.id, now: base + 3000 });
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.nextRunAt, new Date(2026, 11, 22, 11, 15, 0, 0).getTime());

  service.deleteScheduledMessage({ store, id: task.id });
  assert.equal(service.listScheduledMessages({ store }).length, 0);
  assert.throws(
    () => service.deleteScheduledMessage({ store, id: task.id }),
    /定时发送任务不存在/
  );
});

async function startHarness(allbot) {
  const router = createRouter();
  const shutdown = [];
  register({
    route: router.route,
    config: {},
    store,
    allbot,
    log: silentLog,
    onShutdown: hook => shutdown.push(hook),
  });
  const server = http.createServer((req, res) => {
    router.handle(req, res, { config: {}, store, allbot, log: silentLog }).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        async stop() {
          for (const hook of shutdown.splice(0).reverse()) await hook();
          await new Promise(done => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

async function requestJson(baseUrl, suffix, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${suffix}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

test('HTTP 路由：目标、创建、编辑、立即发送、暂停恢复、删除', async () => {
  store.setSetting(service.SCHEDULED_MESSAGES_KEY, []);
  const allbot = createStubAllBot();
  const harness = await startHarness(allbot);
  try {
    const targets = await requestJson(harness.baseUrl, '/api/console/scheduled-messages/targets');
    assert.equal(targets.status, 200, targets.text);
    assert.equal(targets.json.channels.length, 1);
    assert.equal(targets.json.conversations[0].id, CONV_UUID);

    const future = Date.now() + 30 * 60 * 1000;
    const created = await requestJson(harness.baseUrl, '/api/console/scheduled-messages', {
      method: 'POST',
      body: {
        content: '路由固定消息',
        conversationId: CONV_UUID,
        channelKey: 'wechat_ipad|wxid_example_01',
        channelName: '微信 iPad · wxid_example_01',
        targetName: '示例联系人',
        scheduleType: 'once',
        runAt: future,
      },
    });
    assert.equal(created.status, 200, created.text);
    const id = created.json.task.id;
    assert.ok(id);

    const invalid = await requestJson(harness.baseUrl, '/api/console/scheduled-messages', {
      method: 'POST',
      body: { content: 'x', conversationId: CONV_UUID, scheduleType: 'once', runAt: Date.now() - 1000 },
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.code, 'INVALID_INPUT');

    const edited = await requestJson(harness.baseUrl, `/api/console/scheduled-messages/${id}`, {
      method: 'PUT',
      body: {
        content: '修改后的固定消息',
        conversationId: CONV_UUID,
        scheduleType: 'daily',
        timeOfDay: '09:30',
      },
    });
    assert.equal(edited.status, 200, edited.text);
    assert.equal(edited.json.task.content, '修改后的固定消息');
    assert.equal(edited.json.task.scheduleType, 'daily');

    const paused = await requestJson(harness.baseUrl, `/api/console/scheduled-messages/${id}/pause`, {
      method: 'POST',
    });
    assert.equal(paused.status, 200, paused.text);
    assert.equal(paused.json.task.enabled, false);

    const resumed = await requestJson(harness.baseUrl, `/api/console/scheduled-messages/${id}/resume`, {
      method: 'POST',
    });
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(resumed.json.task.enabled, true);

    const ran = await requestJson(harness.baseUrl, `/api/console/scheduled-messages/${id}/run`, {
      method: 'POST',
    });
    assert.equal(ran.status, 200, ran.text);
    assert.equal(ran.json.task.lastStatus, 'sent');
    assert.equal(allbot.sent.length, 1);
    assert.equal(allbot.sent[0].text, '修改后的固定消息');

    const listed = await requestJson(harness.baseUrl, '/api/console/scheduled-messages');
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.tasks.length, 1);

    const removed = await requestJson(harness.baseUrl, `/api/console/scheduled-messages/${id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 200, removed.text);
    const after = await requestJson(harness.baseUrl, '/api/console/scheduled-messages');
    assert.equal(after.json.tasks.length, 0);
  } finally {
    await harness.stop();
  }
});
