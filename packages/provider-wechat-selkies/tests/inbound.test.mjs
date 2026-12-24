// 入站轮询测试：注入假导出客户端，不碰真实 HTTP/Docker。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createInboundPoller } from '../src/inbound.js';

function waitFor(predicate, { timeout = 2000, interval = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('等待条件超时'));
      }
    }, interval);
    timer.unref?.();
  });
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function chatOf(overrides = {}) {
  return {
    chat_id: 'wxid_friend',
    name: '张三',
    is_group: false,
    last_timestamp: Math.floor(Date.now() / 1000),
    unread: 0,
    ...overrides,
  };
}

function messageOf(id, overrides = {}) {
  return {
    local_id: String(id),
    server_id: `srv-${id}`,
    timestamp: String(1000 + id),
    type: 'text',
    sender: '张三',
    sender_id: 'wxid_friend',
    is_self: false,
    text: `消息 ${id}`,
    ...overrides,
  };
}

// 假导出客户端：chats() 返回 {chats}，messages() 返回最新一页；before 为严格小于。
function createFakeClient({ chats = [], messages = {}, failChatsTimes = 0 } = {}) {
  const state = { chats, messages, failChatsTimes };
  const messagesCalls = [];
  return {
    state,
    messagesCalls,
    async chats() {
      if (state.failChatsTimes > 0) {
        state.failChatsTimes -= 1;
        throw new Error('chats 暂不可用');
      }
      return { chats: state.chats };
    },
    async messages(chatId, options = {}) {
      messagesCalls.push({ chatId, ...options });
      const all = state.messages[chatId] ?? [];
      let filtered = all;
      if (options.before !== undefined && options.before !== null) {
        filtered = all.filter((message) => Number(message.timestamp) < options.before);
      }
      const limit = options.limit ?? 100;
      const page = filtered.slice(-limit);
      return {
        chat_id: chatId,
        messages: page,
        has_more: filtered.length > limit,
        next_before: page.length > 0 ? Number(page[0].timestamp) : null,
      };
    },
  };
}

test('首次启动只建基线不回补历史；新消息 emit 一次且游标推进', async () => {
  const controller = new AbortController();
  const client = createFakeClient({
    chats: [chatOf()],
    messages: { wxid_friend: [messageOf(1), messageOf(2), messageOf(3)] },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => client.messagesCalls.length >= 1);
    assert.equal(drafts.length, 0, '基线不应把历史消息灌入收件箱');

    client.state.messages.wxid_friend.push(messageOf(4));
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-4']);

    // 多跑几轮，游标推进后同一条消息不能重复 emit。
    await delay(40);
    assert.equal(drafts.length, 1);
  } finally {
    controller.abort();
    await running;
  }
});

test('initialLookbackMs：首次启动只回看窗口内的消息，按时间顺序 emit 一次', async () => {
  const controller = new AbortController();
  const nowMs = 1_700_000_000_000;
  const nowSec = nowMs / 1000;
  const client = createFakeClient({
    chats: [chatOf({ last_timestamp: nowSec })],
    messages: {
      wxid_friend: [
        messageOf(1, { timestamp: String(nowSec - 61) }), // 窗口外，跳过
        messageOf(2, { timestamp: String(nowSec - 60) }), // 边界（inclusive），回看
        messageOf(3, { timestamp: String(nowSec - 30) }), // 窗口内，回看
      ],
    },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    initialLookbackMs: 60_000,
    now: () => nowMs,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => drafts.length >= 2);
    assert.deepEqual(
      drafts.map((draft) => draft.nativeMessageId),
      ['srv-2', 'srv-3'],
      '只回看窗口内消息，并按时间正序 emit',
    );

    // 游标已推进到本页最大 local_id，多跑几轮不能重复 emit。
    await delay(40);
    assert.equal(drafts.length, 2);
  } finally {
    controller.abort();
    await running;
  }
});

test('initialLookbackMs：回看消息也按 server_id 去重，基线后同 id 不再重复', async () => {
  const controller = new AbortController();
  const nowMs = 1_700_000_000_000;
  const nowSec = nowMs / 1000;
  const client = createFakeClient({
    chats: [chatOf({ last_timestamp: nowSec })],
    messages: {
      wxid_friend: [
        messageOf(1, { timestamp: String(nowSec - 20) }),
        // 不同 local_id、相同 server_id：回看时也应只算一条。
        messageOf(2, { server_id: 'srv-1', timestamp: String(nowSec - 10) }),
      ],
    },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    initialLookbackMs: 60_000,
    now: () => nowMs,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-1']);

    // 基线后新增一行相同 server_id：去重集合应继续拦截。
    client.state.messages.wxid_friend.push(
      messageOf(3, { server_id: 'srv-1', timestamp: String(nowSec + 1) }),
    );
    await delay(40);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-1']);
  } finally {
    controller.abort();
    await running;
  }
});

test('initialLookbackMs 为 0 时仍跳过全部历史，只收启动后的新消息', async () => {
  const controller = new AbortController();
  const nowMs = 1_700_000_000_000;
  const nowSec = nowMs / 1000;
  const client = createFakeClient({
    chats: [chatOf({ last_timestamp: nowSec })],
    messages: {
      wxid_friend: [
        messageOf(1, { timestamp: String(nowSec - 10) }),
        messageOf(2, { timestamp: String(nowSec - 5) }),
      ],
    },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    initialLookbackMs: 0,
    now: () => nowMs,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => client.messagesCalls.length >= 1);
    await delay(30);
    assert.equal(drafts.length, 0, 'initialLookbackMs=0 不应回看历史');

    client.state.messages.wxid_friend.push(
      messageOf(3, { timestamp: String(nowSec + 1) }),
    );
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-3']);
  } finally {
    controller.abort();
    await running;
  }
});

test('重复 server_id 只 emit 一次', async () => {
  const controller = new AbortController();
  const client = createFakeClient({
    chats: [chatOf()],
    messages: { wxid_friend: [] },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => client.messagesCalls.length >= 1);

    client.state.messages.wxid_friend.push(messageOf(5));
    await waitFor(() => drafts.length >= 1);

    // 不同 local_id 但相同 server_id：平台 ID 已见过，不能再进收件箱。
    client.state.messages.wxid_friend.push(messageOf(6, { server_id: 'srv-5' }));
    await delay(40);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-5']);
  } finally {
    controller.abort();
    await running;
  }
});

test('两轮之间新增超过一页时向前翻页回补，不漏收', async () => {
  const controller = new AbortController();
  const client = createFakeClient({
    chats: [chatOf()],
    messages: { wxid_friend: [messageOf(1)] },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    perChatLimit: 2,
    maxPages: 10,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => client.messagesCalls.length >= 1);

    // 两轮之间新增 7 条，单页只能装 2 条，必须向前翻页回补。
    for (let id = 2; id <= 8; id += 1) {
      client.state.messages.wxid_friend.push(messageOf(id));
    }

    await waitFor(() => drafts.length >= 7);
    assert.deepEqual(
      drafts.map((draft) => draft.nativeMessageId),
      ['srv-2', 'srv-3', 'srv-4', 'srv-5', 'srv-6', 'srv-7', 'srv-8'],
    );
    assert.ok(
      client.messagesCalls.some((call) => call.before !== undefined),
      '超过一页时应出现 before 翻页调用',
    );
  } finally {
    controller.abort();
    await running;
  }
});

test('自发消息默认不 emit，但水位继续推进', async () => {
  const controller = new AbortController();
  const client = createFakeClient({
    chats: [chatOf()],
    messages: { wxid_friend: [] },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => client.messagesCalls.length >= 1);

    client.state.messages.wxid_friend.push(
      messageOf(10, { is_self: true, sender: '我', sender_id: 'wxid_self' }),
      messageOf(11),
    );
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-11']);
    assert.equal(drafts[0].direction, 'inbound');
  } finally {
    controller.abort();
    await running;
  }
});

test('includeSelf:true 时自发消息以 outbound emit（默认不 emit 已由上例覆盖）', async () => {
  const controller = new AbortController();
  const client = createFakeClient({
    chats: [chatOf()],
    messages: { wxid_friend: [] },
  });
  const drafts = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    includeSelf: true,
    logger: { warn() {} },
  });

  const running = poller.start();
  try {
    await waitFor(() => client.messagesCalls.length >= 1);

    client.state.messages.wxid_friend.push(
      messageOf(12, { is_self: true, sender: '我', sender_id: 'wxid_self' }),
    );
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-12']);
    assert.equal(drafts[0].direction, 'outbound');
    assert.equal(drafts[0].isSelf, true);
  } finally {
    controller.abort();
    await running;
  }
});

test('signal.aborted 时退出轮询循环', async () => {
  const controller = new AbortController();
  const client = createFakeClient({ chats: [chatOf()], messages: { wxid_friend: [] } });
  const poller = createInboundPoller({
    client,
    emit() {},
    signal: controller.signal,
    intervalMs: 1000,
    logger: { warn() {} },
  });

  const running = poller.start();
  await waitFor(() => client.messagesCalls.length >= 1);
  controller.abort();
  await Promise.race([
    running,
    delay(500).then(() => {
      throw new Error('abort 后轮询未退出');
    }),
  ]);
});

test('请求失败时退避重试，不崩溃且后续消息仍能收到', async () => {
  const controller = new AbortController();
  const client = createFakeClient({
    chats: [chatOf()],
    messages: { wxid_friend: [] },
    failChatsTimes: 1,
  });
  const drafts = [];
  const warnings = [];
  const poller = createInboundPoller({
    client,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    logger: { warn: (message) => warnings.push(message) },
  });

  let failure = null;
  const running = poller.start();
  running.catch((error) => {
    failure = error;
  });

  try {
    await waitFor(() => warnings.some((message) => message.includes('入站轮询失败')));
    // 失败后重试，基线成功建立。
    await waitFor(() => client.messagesCalls.length >= 1);

    client.state.messages.wxid_friend.push(messageOf(9));
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-9']);
    assert.equal(failure, null, '轮询循环不应向外抛错');
  } finally {
    controller.abort();
    await running;
  }
});
