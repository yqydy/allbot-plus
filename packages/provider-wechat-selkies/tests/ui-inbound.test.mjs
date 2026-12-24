// 纯 UI 入站测试：解析真实 outline 样例 + 假 Pelorus 桌面，不碰网络/Docker。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createOutboundNotes,
  createUiInboundPoller,
  parseChatHeader,
  parseConversationItems,
  parseGroupMembers,
  parseHeaderLabel,
  parseMessageItems,
} from '../src/ui-inbound.js';

// 真机主窗口大纲（已登录容器实测形态）。
const REAL_OUTLINE = [
  'window 7 "微信"',
  '[e...] button ...',
  'label "文件传输助手"',
  'text "搜索" [focused] @1173,335',
  'list "会话"',
  '  list item "文件传输助手 啊实打实 昨天 13:55" @1181,391',
  '  list item "不瘦二十斤不改名 阿松大 昨天 17:33" @1181,456',
  'list "消息"',
  '  list item "31321" @1590,365',
  '  list item "啊双打赛场" @1590,422',
].join('\n');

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

// 假桌面：会话列表常驻；点击会话后 header/消息切到该会话，模拟真实主窗口。
function createFakeDesktop({ chats, messages, header = null } = {}) {
  const state = {
    chats: chats.map((chat) => ({ ...chat, messages: chat.messages ? [...chat.messages] : undefined })),
    messages: Object.fromEntries(
      Object.entries(messages ?? {}).map(([name, list]) => [name, [...list]]),
    ),
    openChat: header ? { name: header, header } : null,
  };
  const calls = { outline: 0, click: [] };

  function render() {
    const lines = ['window 7 "微信"'];
    const open = state.openChat;
    if (open) lines.push(`label "${open.header ?? open.name}"`);
    lines.push('text "搜索" [focused] @1173,335');
    lines.push('list "会话"');
    for (const chat of state.chats) {
      const selected = state.openChat === chat ? ' [selected]' : '';
      lines.push(`  list item "${chat.text}"${selected} @${chat.x},${chat.y}`);
    }
    lines.push('list "消息"');
    const visible = open ? (open.messages ?? state.messages[open.header ?? open.name] ?? []) : [];
    for (const [index, text] of visible.entries()) {
      lines.push(`  list item "${text}" @1590,${365 + index * 57}`);
    }
    return lines.join('\n');
  }

  return {
    state,
    calls,
    async listWindows() {
      return { windows: [{ id: 7, title: '微信', rect: [100, 100, 1200, 800] }] };
    },
    async outline() {
      calls.outline += 1;
      return render();
    },
    async invokeTool(name, args) {
      if (name === 'click') {
        calls.click.push(args.at);
        const chat = state.chats.find((item) => item.x === args.at[0] && item.y === args.at[1]);
        if (chat) state.openChat = chat;
        return { ok: true, text: 'ok', failed: [] };
      }
      return { ok: true, text: 'ok', failed: [] };
    },
  };
}

function singleChatDesktop() {
  return createFakeDesktop({
    chats: [{ name: '张三', text: '张三 你好 昨天 10:00', x: 1181, y: 391 }],
    messages: { 张三: ['你好'] },
  });
}

// ---------------------------------------------------------------------------
// 解析器：真实 outline 样例
// ---------------------------------------------------------------------------

test('parseConversationItems 解析会话列表、显示名/预览与坐标，忽略无坐标控件', () => {
  const items = parseConversationItems(REAL_OUTLINE);
  assert.deepEqual(items, [
    {
      text: '文件传输助手 啊实打实 昨天 13:55',
      name: '文件传输助手',
      preview: '啊实打实',
      x: 1181,
      y: 391,
    },
    {
      text: '不瘦二十斤不改名 阿松大 昨天 17:33',
      name: '不瘦二十斤不改名',
      preview: '阿松大',
      x: 1181,
      y: 456,
    },
  ]);
});

test('parseConversationItems 忽略 [covered] 与缺少坐标的会话项', () => {
  const outline = [
    'window 7 "微信"',
    'list "会话"',
    '  list item "张三 你好 昨天 10:00" @1181,391',
    '  list item "李四 在吗 昨天 10:01" [covered] @1181,456',
    '  list item "王五 无坐标"',
    'list "消息"',
  ].join('\n');
  const items = parseConversationItems(outline);
  assert.deepEqual(items.map((item) => item.name), ['张三']);
});

test('parseGroupMembers 解析群信息面板成员并排除「添加」', () => {
  const outline = [
    'window 7 "微信"',
    'list "聊天成员"',
    '  list item "不瘦二十斤不改名"',
    '  list item "氧气邮递员"',
    '  list item "添加"',
    'button "删除引用消息"',
  ].join('\n');
  assert.deepEqual(parseGroupMembers(outline), ['不瘦二十斤不改名', '氧气邮递员']);
  assert.deepEqual(parseGroupMembers('window 7 "微信"'), []);
});

test('parseHeaderLabel 取第一个 label；parseMessageItems 按顺序取消息正文', () => {
  assert.equal(parseHeaderLabel(REAL_OUTLINE), '文件传输助手');
  assert.deepEqual(parseMessageItems(REAL_OUTLINE), ['31321', '啊双打赛场']);
  assert.equal(parseHeaderLabel('window 7 "微信"'), null);
  assert.deepEqual(parseMessageItems('window 7 "微信"'), []);
});

test('parseChatHeader 去掉群成员数后缀并标记群聊；单聊标题保持原名', () => {
  const groupOutline = [
    'window 7 "微信"',
    'label "不瘦二十斤不改名(2)"',
    '  label "不瘦二十斤不改名"',
    '  label "(2)"',
  ].join('\n');
  assert.deepEqual(parseChatHeader(groupOutline), {
    raw: '不瘦二十斤不改名(2)',
    name: '不瘦二十斤不改名',
    isGroup: true,
    memberCount: 2,
  });

  assert.deepEqual(
    parseChatHeader('window 7 "微信"\nlabel "张三"'),
    { raw: '张三', name: '张三', isGroup: false, memberCount: null },
  );
  assert.equal(parseChatHeader('window 7 "微信"'), null);
});

test('parseMessageItems 过滤时间分隔行，只保留消息正文', () => {
  const outline = [
    'window 7 "微信"',
    'list "消息"',
    '  list item "09:35" @1410,425',
    '  list item "不回复" @1410,474',
    '  list item "昨天 13:55" @1410,523',
    '  list item "2026/12/10 09:41" @1410,572',
    '  list item "12月11日 星期五 14:12" @1410,621',
    '  list item "hv" @1410,670',
  ].join('\n');
  assert.deepEqual(parseMessageItems(outline), ['不回复', 'hv']);
});

test('createOutboundNotes：matches 消费一次，discard 撤回预记，窗口过期自动清理', () => {
  let clock = 1_000_000;
  const notes = createOutboundNotes({ now: () => clock, windowMs: 60_000 });

  notes('张三', '收到');
  assert.equal(notes.matches('张三', '收到'), true);
  assert.equal(notes.matches('张三', '收到'), false, '命中后消费，不重复跳过');

  notes('张三', '未发出');
  assert.equal(notes.discard('张三', '未发出'), true);
  assert.equal(notes.matches('张三', '未发出'), false);

  notes('张三', '旧消息');
  clock += 61_000;
  assert.equal(notes.matches('张三', '旧消息'), false, '超过 60 秒不再命中');
});

// ---------------------------------------------------------------------------
// 轮询器
// ---------------------------------------------------------------------------

test('首次轮询只记录会话基线：不点击、不发草稿', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    assert.equal(drafts.length, 0, '首轮不 emit');
    assert.deepEqual(desktop.calls.click, [], '首轮不点击');
  } finally {
    controller.abort();
    await running;
  }
});

test('预览变化 → 按会话项坐标点击，读 header/消息并 emit 新消息', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    // 预览变化 + 新消息到达。
    desktop.state.chats[0].text = '张三 新消息 昨天 10:01';
    desktop.state.messages.张三.push('新消息');

    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(desktop.calls.click, [[1181, 391]]);
    assert.equal(drafts[0].sessionId, '张三');
    assert.equal(drafts[0].messageId, 'ui:dm:张三:s:1');
    assert.equal(drafts[0].messageType, 'dm');
    assert.equal(drafts[0].direction, 'inbound');
    assert.equal(drafts[0].isSelf, false);
    assert.equal(drafts[0].segmentsFormat, 'ams');
    assert.deepEqual(drafts[0].segments, [{ type: 'text', text: '新消息' }]);
    assert.deepEqual(drafts[0].raw, { source: 'ui', chatName: '张三', text: '新消息' });
  } finally {
    controller.abort();
    await running;
  }
});

test('入站引用气泡解析成 custom 引用段，正文单独成段', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    desktop.state.chats[0].text = '张三 我说的 10:03';
    desktop.state.messages.张三.push('我说的 引用 张三 的消息 : 你好');

    await waitFor(() => drafts.length >= 1);
    assert.equal(drafts[0].messageId, 'ui:dm:张三:s:1');
    assert.deepEqual(drafts[0].segments, [
      {
        type: 'custom',
        platform: 'wechat-selkies',
        schema: 'wechat-selkies.quote.v1',
        description: '微信引用消息：被引用者与被引用内容',
        payload: { quoteUser: '张三', quoteText: '你好' },
        fallbackText: '[引用 张三] 你好',
      },
      { type: 'text', text: '我说的' },
    ]);
  } finally {
    controller.abort();
    await running;
  }
});

test('自己发出的引用气泡回显按「引用」前的正文匹配，不会被当成入站', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];
  const notes = createOutboundNotes();

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
    noteOutbound: notes,
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    notes('张三', '我的回复');
    desktop.state.chats[0].text = '张三 我的回复 10:04';
    desktop.state.messages.张三.push('我的回复 引用 张三 的消息 : 你好');
    await waitFor(() => desktop.calls.outline >= 4);
    assert.equal(drafts.length, 0, '出站引用回显不应入库');

    desktop.state.chats[0].text = '张三 对方新消息 10:05';
    desktop.state.messages.张三.push('对方新消息');
    await waitFor(() => drafts.length >= 1);
    assert.equal(drafts[0].segments[0].text, '对方新消息');
  } finally {
    controller.abort();
    await running;
  }
});

test('同名单聊与群聊按类型分开处理，各自的新消息都不丢', async () => {
  const controller = new AbortController();
  const desktop = createFakeDesktop({
    chats: [
      {
        name: '张三',
        header: '张三',
        text: '张三 你好 09:35',
        x: 1181,
        y: 391,
        messages: ['你好'],
      },
      {
        name: '张三',
        header: '张三(2)',
        text: '张三 你好 09:35',
        x: 1181,
        y: 456,
        messages: ['你好'],
      },
    ],
    messages: {},
  });
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2, { timeout: 1000 });

    // 同名单聊先来一条新消息。
    desktop.state.chats[0].text = '张三 DM新消息 09:36';
    desktop.state.chats[0].messages.push('DM新消息');
    await waitFor(() => drafts.length >= 1, { timeout: 1000 });

    // 同名群聊随后也来一条；不能被单聊的已读集合吞掉。
    desktop.state.chats[1].text = '张三 群新消息 09:37';
    desktop.state.chats[1].messages.push('群新消息');
    await waitFor(() => drafts.length >= 2, { timeout: 1000 });

    assert.deepEqual(
      drafts.map((draft) => [draft.messageId, draft.messageType, draft.segments[0].text]),
      [
        ['ui:dm:张三:s:1', 'dm', 'DM新消息'],
        ['ui:group:张三:s:1', 'group', '群新消息'],
      ],
    );
    assert.ok(desktop.calls.click.some(([x, y]) => x === 1181 && y === 391));
    assert.ok(desktop.calls.click.some(([x, y]) => x === 1181 && y === 456));
  } finally {
    controller.abort();
    await running;
  }
});

test('群聊入站 @ 名字解析成 mention 段：零宽 token 与纯文本都支持', async () => {
  const controller = new AbortController();
  const desktop = createFakeDesktop({
    chats: [{
      name: '测试群',
      header: '测试群(2)',
      text: '测试群 你好 10:00',
      x: 1181,
      y: 391,
      messages: ['你好'],
    }],
    messages: {},
  });
  desktop.state.openChat = desktop.state.chats[0];
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await delay(60);
    // 手工输入的纯文本 @：名字后跟空格。
    desktop.state.chats[0].messages.push('@氧气邮递员 阿松大');
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts[0].segments, [
      { type: 'mention', kind: 'user', name: '氧气邮递员', nativeId: '氧气邮递员' },
      { type: 'text', text: ' 阿松大' },
    ]);

    // 微信原生提及：零宽空格包裹的 token，@ 与名字保持连字。
    desktop.state.chats[0].messages.push('​@氧气邮递员​阿松大三大啊');
    await waitFor(() => drafts.length >= 2);
    assert.deepEqual(drafts[1].segments, [
      { type: 'mention', kind: 'user', name: '氧气邮递员', nativeId: '氧气邮递员' },
      { type: 'text', text: '阿松大三大啊' },
    ]);
  } finally {
    controller.abort();
    await running;
  }
});

test('重复同一句回复时，会话项时间变化也要 emit 最后一条', async () => {
  const controller = new AbortController();
  const desktop = createFakeDesktop({
    chats: [{
      name: '微信团队',
      header: '微信团队',
      text: '微信团队 固定回复 10:20',
      x: 1181,
      y: 391,
      messages: ['固定回复'],
    }],
    messages: {},
  });
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    // 同文重复：预览文字不变，只有时间变了。
    desktop.state.chats[0].text = '微信团队 固定回复 10:24';
    desktop.state.chats[0].messages.push('固定回复');
    await waitFor(() => drafts.length >= 1);

    assert.equal(drafts[0].messageId, 'ui:dm:微信团队:s:1');
    assert.equal(drafts[0].segments[0].text, '固定回复');
  } finally {
    controller.abort();
    await running;
  }
});

test('当前会话预览文字不变（连续图片）也按消息列表增量入库', async () => {
  const controller = new AbortController();
  const desktop = createFakeDesktop({
    chats: [{
      name: '不瘦二十斤不改名',
      header: '不瘦二十斤不改名(2)',
      text: '不瘦二十斤不改名 [图片] 14:06',
      x: 1181,
      y: 391,
      messages: ['图片'],
    }],
    messages: {},
  });
  desktop.state.openChat = desktop.state.chats[0];
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 3);
    // 预览文字完全不变，只多了一张图片：不能因为预览没变就跳过。
    desktop.state.chats[0].messages.push('图片');
    await waitFor(() => drafts.length >= 1);
    assert.equal(drafts[0].segments[0].text, '图片');
    assert.equal(drafts[0].messageId, 'ui:group:不瘦二十斤不改名:s:1');
  } finally {
    controller.abort();
    await running;
  }
});

test('视窗跳转但尾部未变时不会把旧消息当新消息', async () => {
  const controller = new AbortController();
  const desktop = createFakeDesktop({
    chats: [{
      name: '测试群',
      header: '测试群(2)',
      text: '测试群 [图片] 14:00',
      x: 1181,
      y: 391,
      messages: ['A', 'B', 'C'],
    }],
    messages: {},
  });
  desktop.state.openChat = desktop.state.chats[0];
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 3);
    // 窗口向前滚动，尾部仍是 C：没有新消息。
    desktop.state.chats[0].messages = ['B', 'C'];
    await waitFor(() => desktop.calls.outline >= 6);
    assert.equal(drafts.length, 0, '视窗跳转不应产生入站');

    desktop.state.chats[0].messages.push('D');
    await waitFor(() => drafts.length >= 1);
    assert.equal(drafts[0].segments[0].text, 'D');
  } finally {
    controller.abort();
    await running;
  }
});

test('连续多条新消息按顺序 emit', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    desktop.state.chats[0].text = '张三 第二条 昨天 10:02';
    desktop.state.messages.张三.push('第一条', '第二条');

    await waitFor(() => drafts.length >= 2);
    assert.deepEqual(drafts.map((draft) => draft.segments[0].text), ['第一条', '第二条']);
    assert.deepEqual(drafts.map((draft) => draft.messageId), ['ui:dm:张三:s:1', 'ui:dm:张三:s:2']);
  } finally {
    controller.abort();
    await running;
  }
});

test('自己的出站回显被跳过，对方新消息仍会 emit', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];
  const notes = createOutboundNotes();

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    noteOutbound: notes,
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    // 我方刚发送一条：会话预览变成己方回显。
    notes('张三', '我发的');
    desktop.state.chats[0].text = '张三 我发的 昨天 10:01';
    desktop.state.messages.张三.push('我发的');

    await delay(60);
    assert.deepEqual(drafts, [], '出站回显不应作为入站 emit');

    // 对方随后回复。
    desktop.state.chats[0].text = '张三 对方消息 昨天 10:02';
    desktop.state.messages.张三.push('对方消息');
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.segments[0].text), ['对方消息']);
  } finally {
    controller.abort();
    await running;
  }
});

test('同一正文出现两次按出现次数 emit 两次；界面重复读取不会多 emit', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
  });

  const running = poller.start();
  try {
    await waitFor(() => desktop.calls.outline >= 2);
    desktop.state.chats[0].text = '张三 收到 昨天 10:01';
    desktop.state.messages.张三.push('收到');
    await waitFor(() => drafts.length >= 1);

    // 同一段正文真的又出现一次：这是第二条消息，应再 emit 一次。
    desktop.state.chats[0].text = '张三 收到 昨天 10:05';
    desktop.state.messages.张三.push('收到');
    await waitFor(() => drafts.length >= 2);

    // 界面重复读取同一份列表不应再 emit。
    await delay(60);
    assert.deepEqual(drafts.map((draft) => draft.segments[0].text), ['收到', '收到']);
  } finally {
    controller.abort();
    await running;
  }
});

// 视窗只有两条消息高：一连串图片到达后，更早的图片会滚出视窗。
// 轮询必须向上补扫把它们重新渲染出来，并按解密副本数量补齐。
function createScrollingDesktop({ messages, viewSize = 2 }) {
  const state = { messages: [...messages], top: 0 };
  const calls = { outline: 0, scroll: [] };
  const clamp = () => {
    state.top = Math.max(0, Math.min(state.top, Math.max(0, state.messages.length - viewSize)));
  };
  function render() {
    clamp();
    const visible = state.messages.slice(state.top, state.top + viewSize);
    return [
      'window 7 "微信"',
      'label "测试群(2)"',
      'list "会话"',
      `  list item "测试群 ${state.messages.at(-1)} 14:00" [selected] @1181,391`,
      'list "消息"',
      ...visible.map((text, index) => `  list item "${text}" @1590,${365 + index * 57}`),
    ].join('\n');
  }
  return {
    state,
    calls,
    async listWindows() {
      return { windows: [{ id: 7, title: '微信', rect: [100, 100, 1200, 800] }] };
    },
    async outline() {
      calls.outline += 1;
      return render();
    },
    async invokeTool(name, args) {
      if (name === 'scroll') {
        calls.scroll.push(args.direction);
        if (args.direction === 'up') state.top -= 1;
        else state.top += 1;
        clamp();
      }
      return { ok: true, failed: [] };
    },
  };
}

test('连续图片把视窗整体顶走时向上补扫，并按解密副本数量补齐图片', async () => {
  const controller = new AbortController();
  const desktop = createScrollingDesktop({ messages: ['A', 'B', '图片'], viewSize: 2 });
  const drafts = [];
  const resolveCalls = [];
  const media = (index) => ({ kind: 'uploadId', uploadId: `upl_${index}`, mime: 'image/png', size: 4 });

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    resolveImages: async () => {
      resolveCalls.push(1);
      return [media(1), media(2), media(3)];
    },
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    // 等基线轮读完（滚动会多次读取大纲），否则基线会直接包含新图片。
    await delay(80);
    // 三张图片到达：底部视窗只剩最后两张，更早的图片已滚出。
    desktop.state.messages.push('图片', '图片', '图片');
    await waitFor(() => drafts.length >= 3);

    assert.ok(desktop.calls.scroll.includes('up'), '应向上补扫');
    assert.equal(resolveCalls.length, 1, '每批图片只读一次解密副本');
    assert.equal(drafts.length, 3, '三张图片都要入库');
    assert.ok(drafts.every((draft) => draft.segments[0]?.type === 'image'));
    assert.deepEqual(
      drafts.map((draft) => draft.segments[0].media.uploadId),
      ['upl_1', 'upl_2', 'upl_3'],
    );
    assert.equal(new Set(drafts.map((draft) => draft.messageId)).size, 3, 'messageId 唯一');
  } finally {
    controller.abort();
    await running;
  }
});

test('图片解密副本缺失时保留「[图片]」文本降级', async () => {
  const controller = new AbortController();
  const desktop = createScrollingDesktop({ messages: ['A', 'B', '图片'], viewSize: 2 });
  const drafts = [];

  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: (draft) => drafts.push(draft),
    resolveImages: async () => [],
    signal: controller.signal,
    intervalMs: 5,
    wait: async () => {},
    sessionId: 's',
  });

  const running = poller.start();
  try {
    await delay(80);
    desktop.state.messages.push('图片', '图片', '图片');
    await waitFor(() => drafts.length >= 1);

    assert.equal(drafts[0].segments[0].type, 'text');
    assert.equal(drafts[0].segments[0].text, '图片');
    assert.equal(drafts[0].raw.imageHandled, true, '降级文本不再重复解析媒体');
  } finally {
    controller.abort();
    await running;
  }
});

test('abort 后轮询立即退出', async () => {
  const controller = new AbortController();
  const desktop = singleChatDesktop();
  const poller = createUiInboundPoller({
    pelorus: desktop,
    emit: () => {},
    signal: controller.signal,
    intervalMs: 10_000,
    wait: async () => {},
  });

  const running = poller.start();
  await waitFor(() => desktop.calls.outline >= 1);
  controller.abort();
  let exited = false;
  await Promise.race([
    running.then(() => { exited = true; }),
    delay(1000),
  ]);
  assert.equal(exited, true, 'abort 后轮询应立即退出');
});
