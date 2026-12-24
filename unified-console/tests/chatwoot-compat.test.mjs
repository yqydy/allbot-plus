// Chatwoot 兼容层集成测试（node:test）：真实 AllBot + 进程内适配层。
//
// 覆盖任务书的四条必测：
//   1. GET /auth/validate_token 200 且 payload.data.id=1
//   2. GET /api/v1/accounts/1/inboxes 返回数组
//   3. http 渠道真实入站 → 会话出现 → messages 有 inbound → 回复 → 对端 8791 收到
//   4. /api/console/events 长轮询能取到 message.created

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  ensureAdapter,
  ensureAllBot,
  jsonFetch,
  log,
  logLines,
  postInbound,
  recordEvidence,
  startPeer,
  waitFor,
  WORKTREE_ROOT,
} from './support/allbot-stack.mjs';

const PEER_ID = 'peer-e2e';
const INBOUND_TEXT = '你好，这是 http 渠道真实入站消息';

const { toCid } = await import(pathToFileURL(path.join(WORKTREE_ROOT, 'adapter', 'src', 'ids.mjs')).href);
const { AllBotError } = await import(
  pathToFileURL(path.join(WORKTREE_ROOT, 'adapter', 'src', 'allbot', 'client.mjs')).href
);
const { createChatwootLayer } = await import(
  pathToFileURL(path.join(WORKTREE_ROOT, 'adapter', 'src', 'chatwoot', 'routes.mjs')).href
);
const { openStore } = await import(
  pathToFileURL(path.join(WORKTREE_ROOT, 'adapter', 'src', 'store.mjs')).href
);

let stack = null;
let peer = null;
let adapter = null;
let conversationId = null;

before(async () => {
  stack = await ensureAllBot();
  peer = await startPeer({ port: stack.peerPort });
  adapter = await ensureAdapter({ allbotBaseUrl: stack.baseUrl });
  log(`[test] stack: allbot=${stack.baseUrl} adapter=${adapter.baseUrl} peer=${peer.port}`);
});

after(async () => {
  recordEvidence(`chatwoot-compat 测试日志：\n${logLines.join('\n')}`);
  await adapter?.stop?.();
  await peer?.stop?.();
  await stack?.stop?.();
});

const api = (suffix, options) => jsonFetch(`${adapter.baseUrl}${suffix}`, options);

test('1. GET /auth/validate_token → 200 且 payload.data.id = 1', async () => {
  const result = await api('/auth/validate_token');
  assert.equal(result.status, 200);
  assert.equal(result.json?.payload?.data?.id, 1);
  assert.equal(result.json.payload.data.accounts[0].id, 1);
  assert.equal(result.json.payload.data.type, 'User');
  assert.ok(result.json.payload.data.accounts[0].permissions.includes('administrator'));
  log('[test] /auth/validate_token 200 id=1');

  const profile = await api('/api/v1/profile');
  assert.equal(profile.status, 200);
  assert.equal(profile.json.id, 1);
});

test('2. GET /api/v1/accounts/1/inboxes → 数组（由 AllBot 渠道账号生成）', async () => {
  const result = await api('/api/v1/accounts/1/inboxes');
  assert.equal(result.status, 200, `状态异常：${result.status} ${result.text}`);
  assert.ok(Array.isArray(result.json?.payload), 'payload 必须是数组');
  assert.ok(result.json.payload.length >= 1, '至少应有一个 inbox（http 渠道账号）');
  const inbox = result.json.payload[0];
  assert.equal(inbox.channel_type, 'Channel::Api');
  assert.ok(Number.isInteger(inbox.id) && inbox.id > 0);
  const httpInbox = result.json.payload.find(
    (item) => item.additional_attributes?.channelId === stack.inboundChannelId
      && item.additional_attributes?.accountId === stack.inboundAccountId,
  );
  assert.ok(httpInbox, `必须包含 ${stack.inboundChannelId} 渠道的 ${stack.inboundAccountId} 账号 inbox`);
  assert.equal(
    httpInbox.id,
    toCid(`${stack.inboundChannelId}|${stack.inboundAccountId}`),
    'inbox id 必须是 providerId|accountId 的稳定哈希',
  );
  log(`[test] inboxes=${result.json.payload.length} ${stack.inboundChannelId}.${stack.inboundAccountId} id=${httpInbox.id}`);
});

test('3. http 渠道真实入站 → 会话/消息 → 回复 → 对端收到', async () => {
  // 3.1 记下当前事件游标，供长轮询断言使用
  const beforeEvents = await api('/api/console/events?wait=0');
  assert.equal(beforeEvents.status, 200);
  const cursorBefore = beforeEvents.json.cursor ?? 0;

  // 3.2 真实入站
  const inbound = await postInbound(stack, {
    messageId: `e2e-${Date.now()}`,
    sessionId: PEER_ID,
    sender: { id: PEER_ID, name: '测试对端' },
    text: INBOUND_TEXT,
    direction: 'inbound',
  });
  assert.equal(inbound.status, 200, `入站 POST 失败：${inbound.text}`);

  // 3.3 会话出现在 Chatwoot 收件箱（适配层有 2s 摘要缓存，轮询要放宽）
  const conversation = await waitFor(async () => {
    const list = await api('/api/v1/accounts/1/conversations?status=all&page=1');
    if (list.status !== 200) return null;
    const items = list.json?.data?.payload ?? [];
    return items.find((item) => item.meta?.sender?.identifier === PEER_ID) ?? null;
  }, { timeoutMs: 30000, intervalMs: 1000, label: '会话出现在收件箱' });

  conversationId = conversation.id;
  assert.ok(Number.isInteger(conversationId) && conversationId > 0, 'Chatwoot 会话 id 必须是数字');
  assert.equal(conversation.account_id, 1);
  assert.equal(conversation.meta.channel, 'Channel::Api');
  assert.equal(conversation.inbox_id, toCid(`${stack.inboundChannelId}|${stack.inboundAccountId}`));
  assert.equal(conversation.uuid, conversation.uuid);
  assert.ok(Number.isInteger(conversation.created_at) && conversation.created_at > 1600000000, 'At 必须是秒');
  assert.ok(Array.isArray(conversation.messages));
  log(`[test] 会话出现：chatwoot id=${conversationId} uuid=${conversation.uuid}`);

  // 3.4 消息列表包含 inbound
  const messages = await waitFor(async () => {
    const result = await api(`/api/v1/accounts/1/conversations/${conversationId}/messages`);
    if (result.status !== 200) return null;
    const payload = result.json?.payload ?? [];
    return payload.some((item) => item.content === INBOUND_TEXT) ? result.json : null;
  }, { timeoutMs: 20000, intervalMs: 700, label: '会话消息包含入站文本' });

  const inboundMessage = messages.payload.find((item) => item.content === INBOUND_TEXT);
  assert.equal(inboundMessage.message_type, 0, '入站必须是 incoming');
  assert.equal(inboundMessage.sender_type, 'Contact');
  assert.equal(inboundMessage.sender.identifier, PEER_ID);
  assert.equal(inboundMessage.private, false);
  assert.equal(messages.meta.contact.identifier, PEER_ID, 'meta.contact 必须是对端');
  assert.ok(Number.isInteger(messages.meta.assignee.id));
  assert.deepEqual(messages.meta.labels, []);
  const ascending = messages.payload.every(
    (item, index, list) => index === 0 || list[index - 1].created_at <= item.created_at,
  );
  assert.ok(ascending, '消息必须按时间升序');

  // 3.5 回复 → AllBot Outbox → 测试对端
  peer.clear();
  const replyText = `这是来自控制台的回复 ${Date.now()}`;
  const sent = await api(`/api/v1/accounts/1/conversations/${conversationId}/messages`, {
    method: 'POST',
    body: { content: replyText, message_type: 'outgoing', private: false },
  });
  assert.equal(sent.status, 200, `发送失败：${sent.status} ${sent.text}`);
  assert.equal(sent.json.message_type, 1, '出站必须是 outgoing');
  assert.equal(sent.json.content, replyText);
  assert.equal(sent.json.conversation_id, conversationId);
  assert.equal(sent.json.sender_type, 'User');
  assert.ok(Number.isInteger(sent.json.id));

  if (stack.controlsReplyUrl) {
    const delivered = await waitFor(
      () => peer.requests.find((request) => request.body?.text === replyText),
      { timeoutMs: 30000, intervalMs: 500, label: '测试对端收到出站消息' },
    );
    assert.equal(delivered.method, 'POST');
    assert.equal(delivered.url, '/reply');
    assert.equal(delivered.body.conversationId, PEER_ID);
    log(`[test] 对端收到回复：${JSON.stringify(delivered.body.text)}`);
  } else {
    // 复用外部 AllBot 时 replyUrl 由它的配置决定，这里只验证出站已落到 AllBot。
    const detail = await waitFor(async () => {
      const result = await api(`/api/v1/accounts/1/conversations/${conversationId}/messages`);
      const outgoing = (result.json?.payload ?? []).find(
        (item) => item.message_type === 1 && item.content === replyText,
      );
      return outgoing ?? null;
    }, { timeoutMs: 20000, intervalMs: 700, label: '出站消息出现在会话里' });
    assert.equal(detail.content, replyText);
    log('[test] 复用外部 AllBot：replyUrl 不受控，已改为验证出站消息落库');
  }
});

test('4. GET /api/console/events 长轮询取到 message.created', async () => {
  const before = await api('/api/console/events?wait=0');
  const after = before.json?.cursor ?? 0;

  const text = `长轮询事件测试 ${Date.now()}`;
  const inbound = await postInbound(stack, {
    messageId: `evt-${Date.now()}`,
    sessionId: PEER_ID,
    sender: { id: PEER_ID, name: '测试对端' },
    text,
    direction: 'inbound',
  });
  assert.equal(inbound.status, 200);

  const events = await waitFor(async () => {
    const result = await api(`/api/console/events?after=${after}&wait=8`);
    if (result.status !== 200) return null;
    const list = result.json?.events ?? [];
    return list.some((item) => item.type === 'message.created' && item.data?.message?.content === text)
      ? result.json
      : null;
  }, { timeoutMs: 30000, intervalMs: 500, label: '长轮询取到 message.created' });

  const event = events.events.find((item) => item.type === 'message.created' && item.data?.message?.content === text);
  assert.ok(Number.isInteger(event.data.conversation_id) && event.data.conversation_id > 0);
  assert.equal(event.data.message.conversation_id, event.data.conversation_id);
  assert.equal(event.data.message.message_type, 0);
  assert.equal(event.data.message.sender.identifier, PEER_ID);
  assert.ok(Number.isInteger(event.eventId));
  log(`[test] 长轮询事件 type=${event.type} eventId=${event.eventId}`);
});

test('5. SSE 事件流（Accept: text/event-stream）可读', async () => {
  const controller = new AbortController();
  const response = await fetch(`${adapter.baseUrl}/api/console/events?after=0`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + 8000;
  try {
    while (Date.now() < deadline && !buffer.includes('retry:')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
  } finally {
    controller.abort();
    try {
      await reader.cancel();
    } catch {
      // 已中止
    }
  }
  assert.match(buffer, /retry: 2000/, 'SSE 首帧必须带 retry: 2000');
});

test('6. 会话状态与附属端点：PUT status、labels、contact、unread counts、reports', async () => {
  assert.ok(conversationId, '依赖第 3 条测试建立的会话');

  const updated = await api(`/api/v1/accounts/1/conversations/${conversationId}`, {
    method: 'PUT',
    body: { status: 'resolved', priority: 'high' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.status, 'resolved');
  assert.equal(updated.json.priority, 'high');

  const resolvedList = await api('/api/v1/accounts/1/conversations?status=resolved');
  assert.equal(resolvedList.status, 200);
  assert.ok(resolvedList.json.data.payload.some((item) => item.id === conversationId));

  const reopened = await api(`/api/v1/accounts/1/conversations/${conversationId}`, {
    method: 'PUT',
    body: { status: 'open' },
  });
  assert.equal(reopened.json.status, 'open');

  const labels = await api(`/api/v1/accounts/1/conversations/${conversationId}/labels`);
  assert.equal(labels.status, 200);
  assert.deepEqual(labels.json, { payload: [] });

  const contact = await api(`/api/v1/accounts/1/conversations/${conversationId}/contact`);
  assert.equal(contact.status, 200);
  assert.equal(contact.json.identifier, PEER_ID);

  const assignments = await api(`/api/v1/accounts/1/conversations/${conversationId}/assignments`, {
    method: 'POST',
    body: { assignee_id: 1 },
  });
  assert.equal(assignments.status, 200);
  assert.equal(assignments.json.id, 1);

  const unread = await api('/api/v1/accounts/1/conversation_unread_counts');
  assert.equal(unread.status, 200);
  assert.ok(Number.isInteger(unread.json.payload.all_count));

  const metrics = await api('/api/v2/accounts/1/live_reports/conversation_metrics');
  assert.equal(metrics.status, 200);
  for (const key of ['open', 'unattended', 'unassigned', 'pending']) {
    assert.ok(Number.isInteger(metrics.json[key]), `${key} 必须是整数`);
  }

  const grouped = await api('/api/v2/accounts/1/live_reports/grouped_conversation_metrics');
  assert.equal(grouped.status, 200);
  assert.deepEqual(grouped.json, []);

  const reports = await api('/api/v2/accounts/1/reports/summary');
  assert.equal(reports.status, 200);
  // 报告页依赖真实聚合：summary 是指标对象（带上一周期），不是空壳。
  for (const key of [
    'conversations_count',
    'incoming_messages_count',
    'outgoing_messages_count',
    'resolutions_count',
  ]) {
    assert.ok(Number.isInteger(reports.json[key]), `summary.${key} 必须是整数`);
  }
  assert.ok(reports.json.previous && typeof reports.json.previous === 'object');

  const series = await api('/api/v2/accounts/1/reports?metric=conversations_count');
  assert.equal(series.status, 200);
  assert.ok(Array.isArray(series.json), 'reports 时间序列必须是裸数组');
  assert.ok(series.json.length > 0);
  assert.ok(series.json.every((point) => Number.isInteger(point.timestamp)));

  const contacts = await api('/api/v1/accounts/1/contacts');
  assert.equal(contacts.status, 200);
  assert.ok(contacts.json.payload.some((item) => item.identifier === PEER_ID));

  const agents = await api('/api/v1/accounts/1/agents');
  assert.equal(agents.status, 200);
  assert.equal(agents.json[0].id, 1);

  const labelsIndex = await api('/api/v1/accounts/1/labels');
  assert.deepEqual(labelsIndex.json, { payload: [] });

  // 会话附件：Chatwoot 形状 {meta:{total_count},payload:[]}（前端取 data.payload 再展开）
  const attachments = await api(`/api/v1/accounts/1/conversations/${conversationId}/attachments`);
  assert.equal(attachments.status, 200);
  assert.ok(Array.isArray(attachments.json?.payload), 'attachments.payload 必须是数组');
  assert.equal(typeof attachments.json?.meta?.total_count, 'number');

  // 前端会 POST update_last_seen：必须放行，不能因为“未登记子路径”变成 404
  const lastSeen = await api(`/api/v1/accounts/1/conversations/${conversationId}/update_last_seen`, {
    method: 'POST',
    body: {},
  });
  assert.equal(lastSeen.status, 200);

  // 未登记的会话子路径必须 404 {error:'Not found'}（验收缺陷 2）
  const bogusSub = await api(`/api/v1/accounts/1/conversations/${conversationId}/does-not-exist`);
  assert.equal(bogusSub.status, 404);
  assert.equal(bogusSub.json?.error, 'Not found');
  const missingConversation = await api('/api/v1/accounts/1/conversations/987654321012');
  assert.equal(missingConversation.status, 404);
  assert.equal(missingConversation.json?.error, 'Not found');
});

test('7. 未列出的 /api/v1/*、/api/v2/*、/enterprise/api/* 不 404', async () => {
  for (const suffix of [
    '/api/v1/accounts/1/unknown_thing',
    '/api/v1/accounts/1/custom_attribute_definitions',
    '/api/v1/accounts/1/teams',
    '/api/v1/accounts/1/cache_keys',
    '/api/v1/accounts/1/notifications/unread_count',
    '/api/v1/some/unknown/endpoint',
    '/api/v2/accounts/1/unknown',
    '/enterprise/api/v1/something',
  ]) {
    const result = await api(suffix);
    assert.equal(result.status, 200, `${suffix} 必须返回 200，实际 ${result.status}`);
    assert.ok(result.json !== null, `${suffix} 必须返回 JSON`);
  }
});

test('8. AllBot 不可达时列表接口返回 503 {error:AllBot 不可达}，不是 500', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'adapter-core-503-'));
  const store = openStore(dir);
  const failing = {
    inbox: async () => { throw new AllBotError('ALLBOT_UNREACHABLE', '连接失败', 503, { transport: true }); },
    accounts: async () => { throw new AllBotError('ALLBOT_UNREACHABLE', '连接失败', 503, { transport: true }); },
    channels: async () => { throw new AllBotError('ALLBOT_UNREACHABLE', '连接失败', 503, { transport: true }); },
  };
  const layer = createChatwootLayer({
    config: {},
    store,
    allbot: failing,
    log: { warn() {}, info() {}, error() {} },
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    req.path = url.pathname;
    req.query = Object.fromEntries(url.searchParams);
    req.body = null;
    layer.dispatch(req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const conversations = await jsonFetch(`${base}/api/v1/accounts/1/conversations`);
    assert.equal(conversations.status, 503);
    assert.equal(conversations.json.error, 'AllBot 不可达');

    const inboxes = await jsonFetch(`${base}/api/v1/accounts/1/inboxes`);
    assert.equal(inboxes.status, 503);
    assert.equal(inboxes.json.error, 'AllBot 不可达');
  } finally {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
