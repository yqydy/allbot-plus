// wechat-selkies 出站单元测试：目标解析、内容规划、Pelorus outline 坐标发送序列。
// 全部使用注入的假 Pelorus，不碰网络、不碰 Docker。
// outline 字符串按真实容器返回的格式构造：一行一个控件，role 可含空格，坐标写成 @x,y。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatMap,
  parseOutline,
  planOutbound,
  resolveTarget,
  sendText,
} from '../src/outbound.js';

const WINDOW_RECT = [1000, 100, 900, 800];
const INPUT_AT = [1592, 825];
const SEARCH_AT = [1173, 335];

function conversationItem(name, { x = 1181, y = 391, flags = '' } = {}) {
  return { name, x, y, flags };
}

// 按真实 outline 形态拼一个窗口快照。
function makeOutline({
  header = '文件传输助手',
  input = '',
  conversations = [],
  messages = [],
  search = true,
  searchResults = [],
  extraLines = [],
} = {}) {
  const lines = ['window 7 "微信"'];
  lines.push('button "发送" [disabled] @1835,886');
  // 真实大纲：控件名是会话标题（群聊不带成员数后缀），草稿在 `="..."` 值注解里。
  const inputName = (header || '文件传输助手').replace(/\s*[(（]\s*\d+\s*[)）]$/u, '');
  lines.push(input === ''
    ? `text "${inputName}" [focused] @${INPUT_AT[0]},${INPUT_AT[1]}`
    : `text "${inputName}" ="${input}" [focused] @${INPUT_AT[0]},${INPUT_AT[1]}`);
  if (search) lines.push(`text "搜索" [focused] @${SEARCH_AT[0]},${SEARCH_AT[1]}`);
  if (header) lines.push(`label "${header}"`);
  lines.push('list "会话"');
  for (const item of conversations) {
    const flags = item.flags ? ` [${item.flags}]` : '';
    lines.push(`  list item "${item.name}"${flags} @${item.x},${item.y}`);
  }
  if (searchResults.length > 0) {
    lines.push('list "搜索"');
    for (const [index, name] of searchResults.entries()) {
      lines.push(`  list item "${name}" @${1200 + index * 10},${380 + index * 30}`);
    }
  }
  lines.push(...extraLines);
  lines.push('list "消息"');
  for (const [index, text] of messages.entries()) {
    lines.push(`  list item "${text}" @1590,${593 + index * 60}`);
  }
  return lines.join('\n');
}

// 记录调用顺序的假 Pelorus；outline 按顺序返回预设快照（字符串）。
function createFakePelorus({
  outlines = [],
  windows = [{ id: 7, title: '微信', rect: WINDOW_RECT }],
  overrides = {},
} = {}) {
  const calls = [];
  let outlineIndex = 0;

  return {
    calls,
    async listWindows() {
      calls.push({ name: 'listWindows', args: [] });
      if (overrides.listWindows) return overrides.listWindows();
      return { windows };
    },
    async outline(id) {
      calls.push({ name: 'outline', args: [id] });
      if (overrides.outline) return overrides.outline(id, outlineIndex);
      const snapshot = outlines[Math.min(outlineIndex, outlines.length - 1)] ?? '';
      outlineIndex += 1;
      return typeof snapshot === 'function' ? snapshot(id) : snapshot;
    },
    async invokeTool(name, args) {
      calls.push({ name: 'invokeTool', args: [name, args] });
      if (overrides.invokeTool) return overrides.invokeTool(name, args);
      return { ok: true, text: 'ok', failed: [] };
    },
    async type(text) {
      calls.push({ name: 'type', args: [text] });
      if (overrides.type) return overrides.type(text);
      return {};
    },
    async key(keys) {
      calls.push({ name: 'key', args: [keys] });
      if (overrides.key) return overrides.key(keys);
      return {};
    },
  };
}

// ---------------------------------------------------------------------------
// outline 解析
// ---------------------------------------------------------------------------

test('parseOutline 解析 role/name/flags/坐标与缩进，支持带空格的 role', () => {
  const nodes = parseOutline([
    'window 7 "微信"',
    'label "文件传输助手"',
    'button "发送" [disabled] @1835,886',
    'text "搜索" [focused] @1173,335',
    'list "会话"',
    '  list item "文件传输助手 啊实打实 昨天 13:55" @1181,391',
    'list "消息"',
    '  list item "阿松大" @1590,593',
  ].join('\n'));

  assert.equal(nodes.length, 8);
  assert.deepEqual(nodes[0], { role: 'window', id: 7, name: '微信', flags: [], indent: 0 });
  assert.deepEqual(nodes[1], { role: 'label', name: '文件传输助手', flags: [], indent: 0 });
  assert.equal(nodes[2].role, 'button');
  assert.deepEqual(nodes[2].flags, ['disabled']);
  assert.deepEqual([nodes[2].x, nodes[2].y], [1835, 886]);
  assert.equal(nodes[4].role, 'list');
  assert.equal(nodes[4].name, '会话');
  assert.equal(nodes[5].role, 'list item');
  assert.equal(nodes[5].indent, 2);
  assert.equal(nodes[5].name, '文件传输助手 啊实打实 昨天 13:55');
  assert.deepEqual([nodes[5].x, nodes[5].y], [1181, 391]);
  assert.equal(nodes[6].role, 'list');
  assert.equal(nodes[6].name, '消息');
  assert.equal(nodes[7].role, 'list item');
  assert.equal(nodes[7].name, '阿松大');
});

test('parseOutline 对空文本和无法识别的行返回空/跳过', () => {
  assert.deepEqual(parseOutline(''), []);
  assert.deepEqual(parseOutline(null), []);
  assert.deepEqual(parseOutline('this line has no quoted name'), []);
});

test('parseOutline 读取可编辑文本的 ="" 真实值（草稿在 value 而不是控件名）', () => {
  const [node] = parseOutline('text "不瘦二十斤不改名" ="你好" [focused] @1412,871');
  assert.equal(node.name, '不瘦二十斤不改名');
  assert.equal(node.value, '你好');
  const [empty] = parseOutline('text "不瘦二十斤不改名" [focused] @1412,871');
  assert.equal(empty.value, undefined);
});

// ---------------------------------------------------------------------------
// 目标解析与内容规划
// ---------------------------------------------------------------------------

test('buildChatMap 标记同名会话并推断群聊', () => {
  const chatMap = buildChatMap([
    { chat_id: 'wxid_a', name: '张三' },
    { chat_id: 'wxid_b', name: '张三' },
    { chat_id: '123@chatroom', name: '项目群' },
    { chat_id: 'wxid_c', name: '李四', is_group: false },
  ]);

  assert.deepEqual(chatMap.get('wxid_a'), { name: '张三', isGroup: false, ambiguous: true });
  assert.deepEqual(chatMap.get('wxid_b'), { name: '张三', isGroup: false, ambiguous: true });
  assert.deepEqual(chatMap.get('123@chatroom'), { name: '项目群', isGroup: true, ambiguous: false });
  assert.deepEqual(chatMap.get('wxid_c'), { name: '李四', isGroup: false, ambiguous: false });
});

test('resolveTarget 唯一名称成功、同名拒绝、override 消除歧义、缺失报错', () => {
  const chatMap = buildChatMap([
    { chat_id: 'wxid_a', name: '张三' },
    { chat_id: 'wxid_b', name: '张三' },
    { chat_id: '123@chatroom', name: '项目群' },
  ]);

  assert.deepEqual(
    resolveTarget({ chatId: '123@chatroom', chatMap }),
    { ok: true, target: { id: '123@chatroom', name: '项目群', isGroup: true } },
  );

  const ambiguous = resolveTarget({ chatId: 'wxid_a', chatMap });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'AMBIGUOUS_TARGET');

  const overridden = resolveTarget({
    chatId: 'wxid_a',
    chatMap,
    overrides: { wxid_a: '张三（同事）' },
  });
  assert.deepEqual(overridden, {
    ok: true,
    target: { id: 'wxid_a', name: '张三（同事）', isGroup: false },
  });

  const missing = resolveTarget({ chatId: 'wxid_missing', chatMap });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'TARGET_NOT_FOUND');
});

test('planOutbound 接受原生引用、拒绝空文本和非文本段', () => {
  assert.equal(planOutbound({ segments: [] }).code, 'EMPTY_MESSAGE');
  assert.equal(planOutbound({ segments: [{ type: 'text', text: '' }] }).code, 'EMPTY_MESSAGE');
  assert.equal(planOutbound({}).code, 'EMPTY_MESSAGE');

  const replyTo = { nativeMessageId: '123', quotedText: '你好' };
  const reply = planOutbound({
    replyTo,
    segments: [{ type: 'text', text: '收到' }],
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.text, '收到');
  assert.deepEqual(reply.quote, replyTo);

  // 原生引用必须有正文，否则无法构造引用气泡。
  const emptyReply = planOutbound({ replyTo, segments: [] });
  assert.equal(emptyReply.ok, false);
  assert.equal(emptyReply.code, 'UNSUPPORTED_REPLY');

  const media = { kind: 'url', url: 'https://example.com/a.png' };
  const image = planOutbound({ segments: [{ type: 'image', media }] });
  assert.equal(image.ok, true);
  assert.deepEqual(image.parts, [{ kind: 'image', media, alt: undefined }]);

  for (const type of ['file', 'audio', 'video', 'custom', 'unknown', 'mention_all_typo']) {
    const result = planOutbound({ segments: [{ type, text: 'x' }] });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  }
});

test('planOutbound 按顺序拼接多个文本段', () => {
  const planned = planOutbound({
    segments: [{ type: 'text', text: '你' }, { type: 'text', text: '好' }],
  });
  assert.equal(planned.text, '你好');
  assert.deepEqual(planned.parts, [{ kind: 'text', text: '你' }, { kind: 'text', text: '好' }]);
});

test('planOutbound 支持 mention/mention_all 并按 AMS §5.3 生成文本', () => {
  const planned = planOutbound({
    segments: [
      { type: 'text', text: '请' },
      { type: 'mention', name: '张三' },
      { type: 'text', text: '看一下' },
      { type: 'mention_all' },
    ],
  });
  assert.equal(planned.text, '请@张三看一下@所有人');
  assert.deepEqual(planned.parts, [
    { kind: 'text', text: '请' },
    { kind: 'mention', name: '张三' },
    { kind: 'text', text: '看一下' },
    { kind: 'mention_all' },
  ]);

  const noName = planOutbound({ segments: [{ type: 'mention', userId: 'u1' }] });
  assert.equal(noName.ok, false);
  assert.equal(noName.code, 'UNSUPPORTED_SEGMENT');
  assert.match(noName.error, /name/);
});

test('planOutbound 把 wechat-selkies 引用段渲染成文本引用块，未知 custom schema 拒绝', () => {
  const quoted = planOutbound({
    segments: [
      { type: 'text', text: '收到：' },
      {
        type: 'custom',
        schema: 'wechat-selkies.quote.v1',
        payload: { senderName: '张三', text: '原文' },
      },
    ],
  });
  assert.equal(quoted.text, '收到：「引用 张三」原文');

  const quoteOnly = planOutbound({
    segments: [{
      type: 'custom',
      schema: 'wechat-selkies.quote.v1',
      payload: { senderName: '李四', text: '引用内容' },
    }],
  });
  assert.equal(quoteOnly.text, '「引用 李四」引用内容');

  const unknown = planOutbound({
    segments: [{
      type: 'custom',
      schema: 'other-platform.card.v1',
      payload: { senderName: '张三', text: '原文' },
    }],
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'UNSUPPORTED_SEGMENT');
});

// ---------------------------------------------------------------------------
// sendText：真实 outline + 坐标
// ---------------------------------------------------------------------------

test('sendText 从会话列表按坐标打开会话、点输入框、输入并确认发送', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({
        conversations: [conversationItem('张三 你好 昨天 10:00', { x: 1181, y: 456 })],
      }),
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '收到' }),
      makeOutline({ header: '张三', messages: ['你好', '收到'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.deepEqual(pelorus.calls, [
    { name: 'listWindows', args: [] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: [1181, 456] }] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: INPUT_AT }] },
    { name: 'outline', args: [7] },
    { name: 'type', args: ['收到'] },
    { name: 'outline', args: [7] },
    { name: 'key', args: ['Return'] },
    { name: 'outline', args: [7] },
  ]);
});

test('sendText 当前会话已是目标时跳过搜索，直接点输入框', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '在吗' }),
      makeOutline({ header: '张三', messages: ['在吗'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '在吗',
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.deepEqual(pelorus.calls, [
    { name: 'listWindows', args: [] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: INPUT_AT }] },
    { name: 'outline', args: [7] },
    { name: 'type', args: ['在吗'] },
    { name: 'outline', args: [7] },
    { name: 'key', args: ['Return'] },
    { name: 'outline', args: [7] },
  ]);
});

test('sendText 会话列表没有可见目标时退回搜索并点击精确结果', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ conversations: [conversationItem('李四 你好 昨天 09:00')] }),
      makeOutline({ searchResults: ['张三'] }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '收到' }),
      makeOutline({ header: '张三', messages: ['收到'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.deepEqual(pelorus.calls, [
    { name: 'listWindows', args: [] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: SEARCH_AT }] },
    { name: 'type', args: ['张三'] },
    { name: 'listWindows', args: [] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: [1200, 380] }] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: INPUT_AT }] },
    { name: 'outline', args: [7] },
    { name: 'type', args: ['收到'] },
    { name: 'outline', args: [7] },
    { name: 'key', args: ['Return'] },
    { name: 'outline', args: [7] },
  ]);
});

test('sendText 搜索结果不是精确同名 → TARGET_NOT_FOUND 且不输入消息', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ conversations: [conversationItem('李四 你好 昨天 09:00')] }),
      makeOutline({ searchResults: ['张三丰'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'TARGET_NOT_FOUND');
  assert.match(result.error, /张三/);
  assert.equal(pelorus.calls.some((call) => call.name === 'key'), false);
});

test('sendText 会话项被 [covered] 覆盖时不可点击；没有搜索框 → TARGET_NOT_FOUND', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({
        conversations: [conversationItem('张三 你好 昨天', { flags: 'covered' })],
        search: false,
      }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'TARGET_NOT_FOUND');
  assert.match(result.error, /搜索框/);
  assert.deepEqual(pelorus.calls, [
    { name: 'listWindows', args: [] },
    { name: 'outline', args: [7] },
  ]);
});

test('sendText 点击会话后标题不匹配 → UI_ACTION_FAILED，不按回车', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ conversations: [conversationItem('张三 你好')] }),
      makeOutline({ header: '李四', conversations: [conversationItem('李四 你好')] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UI_ACTION_FAILED');
  assert.match(result.error, /聊天标题/);
  assert.equal(pelorus.calls.some((call) => call.name === 'key'), false);
});

test('sendText 输入框已有草稿 → INPUT_NOT_EMPTY 且不发送', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三', input: '旧草稿' }),
      makeOutline({ header: '张三', input: '旧草稿' }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'INPUT_NOT_EMPTY');
  assert.deepEqual(pelorus.calls, [
    { name: 'listWindows', args: [] },
    { name: 'outline', args: [7] },
    { name: 'invokeTool', args: ['click', { at: INPUT_AT }] },
    { name: 'outline', args: [7] },
  ]);
});

test('sendText 输入框只剩上次失败的图片对象 → 清理后继续，不再 INPUT_NOT_EMPTY', async () => {
  const placeholder = '￼';
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三', input: placeholder }),
      makeOutline({ header: '张三', input: placeholder }),
      makeOutline({ header: '张三', input: '' }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  const keys = pelorus.calls.filter((call) => call.name === 'key').map((call) => call.args[0]);
  assert.ok(keys.includes('ctrl+a'), '应选中残留图片对象');
  assert.ok(keys.includes('BackSpace'), '应清空残留图片对象');
  assert.notEqual(result.code, 'INPUT_NOT_EMPTY');
});

test('sendText 工具返回 failed → UI_ACTION_FAILED，retryable 且不按回车', async () => {
  const pelorus = createFakePelorus({
    outlines: [makeOutline({ conversations: [conversationItem('张三 你好')] })],
    overrides: {
      invokeTool: async () => ({ failed: '点击被拒绝' }),
    },
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UI_ACTION_FAILED');
  assert.equal(result.retryable, true);
  assert.match(result.error, /点击被拒绝/);
  assert.equal(pelorus.calls.some((call) => call.name === 'key'), false);
});

test('sendText outline 抛异常 → UI_ACTION_FAILED', async () => {
  const pelorus = createFakePelorus({
    overrides: {
      outline: async () => {
        throw new Error('Pelorus 超时');
      },
    },
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UI_ACTION_FAILED');
  assert.match(result.error, /Pelorus 超时/);
});

test('sendText 找不到微信主窗口 → UI_WINDOW_NOT_FOUND', async () => {
  const pelorus = createFakePelorus({
    windows: [
      { id: 9, title: '微信登录', rect: WINDOW_RECT },
      { id: 11, title: '微信', rect: [0, 0, 320, 200] },
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UI_WINDOW_NOT_FOUND');
  assert.deepEqual(pelorus.calls, [{ name: 'listWindows', args: [] }]);
});

test('sendText 同名会话按 isGroup 选择带成员数的群聊标题', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({
        header: '其他会话',
        conversations: [
          conversationItem('不瘦二十斤不改名 [草稿] 你好 09:35', { x: 1181, y: 437 }),
          conversationItem('不瘦二十斤不改名 向峰峰 09:41', { x: 1181, y: 502 }),
        ],
      }),
      // 第一个同名会话是单聊。
      makeOutline({
        header: '不瘦二十斤不改名',
        conversations: [
          conversationItem('不瘦二十斤不改名 [草稿] 你好 09:35', { x: 1181, y: 437 }),
          conversationItem('不瘦二十斤不改名 向峰峰 09:41', { x: 1181, y: 502 }),
        ],
      }),
      // 第二个同名会话是群聊（标题带成员数）。
      makeOutline({ header: '不瘦二十斤不改名(2)' }),
      makeOutline({ header: '不瘦二十斤不改名(2)' }),
      makeOutline({ header: '不瘦二十斤不改名(2)', input: '收到' }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: ['收到'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: '不瘦二十斤不改名', name: '不瘦二十斤不改名', isGroup: true },
    text: '收到',
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.deepEqual(
    pelorus.calls.filter((call) => call.name === 'invokeTool').slice(0, 2),
    [
      { name: 'invokeTool', args: ['click', { at: [1181, 437] }] },
      { name: 'invokeTool', args: ['click', { at: [1181, 502] }] },
    ],
  );
});

test('sendText 同名会话无法按类型区分 → AMBIGUOUS_TARGET，不输入不发送', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({
        header: '其他会话',
        conversations: [
          conversationItem('张三 你好 09:35', { x: 1181, y: 437 }),
          conversationItem('张三 在吗 09:41', { x: 1181, y: 502 }),
        ],
      }),
      // 两个候选标题都不带成员数（都像单聊），无法确认群聊目标。
      makeOutline({ header: '张三', conversations: [conversationItem('张三 你好 09:35', { x: 1181, y: 437 })] }),
      makeOutline({ header: '张三', conversations: [conversationItem('张三 在吗 09:41', { x: 1181, y: 502 })] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: '张三', name: '张三', isGroup: true },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'AMBIGUOUS_TARGET');
  assert.equal(pelorus.calls.some((call) => call.name === 'type'), false);
  assert.equal(pelorus.calls.some((call) => call.name === 'key'), false);
});

test('sendText 发送后对方立即回复，仍能确认己方消息已发出', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '收到' }),
      // 己方消息后面紧跟着对方的回复；最后一条不是己方消息。
      makeOutline({ header: '张三', messages: ['你好', '收到', '对方回复'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
});

test('sendText 发送后消息列表延迟刷新时轮询等待，不误判结果未知', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '收到' }),
      // 刚点击发送时界面还没刷新。
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['09:47', '你好', '收到'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 10,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.ok(pelorus.calls.filter((call) => call.name === 'outline').length >= 5);
});

test('sendText 群聊 @：输入 @ + 过滤词后点独立成员弹窗并确认发送', async () => {
  let mentionTyped = false;
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '测试群(3)' }),
      makeOutline({ header: '测试群(3)' }),
      makeOutline({ header: '测试群(3)' }),
      makeOutline({ header: '测试群(3)', input: `你好${String.fromCharCode(0xfffc)}` }),
      makeOutline({ header: '测试群(3)', messages: ['你好@张三'] }),
    ],
    overrides: {
      type(text) {
        if (text === '@') mentionTyped = true;
        return {};
      },
      listWindows() {
        const windows = [{ id: 7, title: '微信', rect: WINDOW_RECT }];
        // 成员选择器是输入 @ + 过滤词后新出现的独立小窗口。
        if (mentionTyped) windows.push({ id: 10, title: 'wechat', rect: [1080, 786, 170, 40] });
        return { windows };
      },
    },
  });

  const result = await sendText({
    pelorus,
    target: { id: '测试群', name: '测试群', isGroup: true },
    parts: [{ kind: 'text', text: '你好' }, { kind: 'mention', name: '张三' }],
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.deepEqual(
    pelorus.calls.filter((call) => call.name === 'type').map((call) => call.args[0]),
    ['你好', '@', '张三'],
  );
  assert.equal(pelorus.calls.some((call) => call.name === 'key' && call.args[0] === 'at'), false);
  assert.ok(pelorus.calls.some((call) => call.name === 'invokeTool'
    && call.args[0] === 'click'
    && call.args[1].at?.[0] === 1165
    && call.args[1].at?.[1] === 806));
  assert.ok(pelorus.calls.some((call) => call.name === 'key' && call.args[0] === 'Return'));
});

test('sendText 原生引用：右键消息 → 引用 → 输入发送并确认', async () => {
  const quoteBar = [
    'invalid "引用 张三 的消息 : 你好"',
    '  label "张三: 你好"',
  ];
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['你好'], extraLines: quoteBar }),
      makeOutline({ header: '张三', messages: ['你好'], input: '收到', extraLines: quoteBar }),
      makeOutline({ header: '张三', messages: ['你好', '引用 张三 的消息 : 收到'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    quote: { quotedText: '你好', senderIsSelf: false },
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.ok(pelorus.calls.some((call) => call.name === 'invokeTool'
    && call.args[0] === 'click'
    && call.args[1].button === 'right'
    && call.args[1].at?.[0] === 1387
    && call.args[1].at?.[1] === 593));
  assert.equal(
    pelorus.calls.filter((call) => call.name === 'key' && call.args[0] === 'Down').length,
    9,
  );
  assert.deepEqual(pelorus.calls.filter((call) => call.name === 'type').map((call) => call.args[0]), ['收到']);
});

test('sendText 引用图片消息：图片菜单 Down×7 进入引用', async () => {
  const quoteBar = [
    'invalid "引用 不瘦二十斤不改名 的消息 : 图片"',
    '  label "不瘦二十斤不改名: 图片"',
  ];
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: ['图片'] }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: ['图片'] }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: ['图片'], extraLines: quoteBar }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: ['图片'], input: '收到', extraLines: quoteBar }),
      makeOutline({
        header: '不瘦二十斤不改名(2)',
        messages: ['图片', '收到 引用 不瘦二十斤不改名 的消息 : 图片'],
      }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'groupId', name: '不瘦二十斤不改名', isGroup: true },
    text: '收到',
    quote: { quotedText: '[图片]', senderIsSelf: false },
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.equal(
    pelorus.calls.filter((call) => call.name === 'key' && call.args[0] === 'Down').length,
    7,
  );
});

test('sendText 引用一条引用消息：入库文本与大纲形式不同也能定位', async () => {
  const inline = '你弄好了吗？ 引用 氧气邮递员 的消息 : asdas';
  const quoteBar = [
    'invalid "引用 不瘦二十斤不改名 的消息 : 你弄好了吗？"',
    '  label "不瘦二十斤不改名: 你弄好了吗？"',
  ];
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: [inline] }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: [inline] }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: [inline], extraLines: quoteBar }),
      makeOutline({ header: '不瘦二十斤不改名(2)', messages: [inline], input: '收到', extraLines: quoteBar }),
      makeOutline({
        header: '不瘦二十斤不改名(2)',
        messages: [inline, '收到 引用 不瘦二十斤不改名 的消息 : 你弄好了吗？'],
      }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'groupId', name: '不瘦二十斤不改名', isGroup: true },
    text: '收到',
    // 服务端入库文本是 deriveText 形式，和微信大纲的「正文 引用 人 的消息 : 内容」不同。
    quote: { quotedText: '[引用 氧气邮递员] asdas你弄好了吗？', senderIsSelf: false },
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
});

test('sendText 原生引用目标不可见 → QUOTE_TARGET_NOT_FOUND，不输入', async () => {
  const pelorus = createFakePelorus({ outlines: [makeOutline({ header: '张三' })] });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    quote: { quotedText: '不存在', senderIsSelf: false },
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'QUOTE_TARGET_NOT_FOUND');
  assert.equal(pelorus.calls.some((call) => call.name === 'type'), false);
});

test('sendText 引用菜单未进入引用状态 → QUOTE_UNAVAILABLE，不输入', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['你好'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    quote: { quotedText: '你好', senderIsSelf: false },
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'QUOTE_UNAVAILABLE');
  assert.equal(pelorus.calls.some((call) => call.name === 'type'), false);
});

test('sendText 出站图片：剪贴板粘贴并确认图片气泡', async () => {
  const media = { kind: 'url', url: 'https://example.com/a.png' };
  const imageToken = String.fromCharCode(0xfffc);
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['你好'] }),
      makeOutline({ header: '张三', messages: ['你好'], input: imageToken }),
      makeOutline({ header: '张三', messages: ['你好'], input: imageToken }),
      makeOutline({ header: '张三', messages: ['你好', '图片'] }),
    ],
  });
  let pasted = null;

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    parts: [{ kind: 'image', media }],
    pasteImage: async (part) => {
      pasted = part;
      return { ok: true };
    },
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.deepEqual(pasted, { kind: 'image', media });
  assert.ok(pelorus.calls.some((call) => call.name === 'key'
    && call.args[0] === 'ctrl+v'));
});

test('sendText 图片准备失败 → MEDIA_UNRESOLVED，不发送', async () => {
  const media = { kind: 'url', url: 'https://example.com/a.png' };
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    parts: [{ kind: 'image', media }],
    pasteImage: async () => ({
      ok: false,
      code: 'MEDIA_UNRESOLVED',
      error: '下载失败',
    }),
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
  assert.equal(pelorus.calls.some((call) => call.name === 'key'), false);
});

test('sendText mention 在单聊目标上显式拒绝，不触发任何 UI 操作', async () => {
  const pelorus = createFakePelorus({ outlines: [makeOutline({ header: '张三' })] });

  const result = await sendText({
    pelorus,
    target: { id: '张三', name: '张三', isGroup: false },
    parts: [{ kind: 'mention', name: '张三' }],
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
  assert.deepEqual(pelorus.calls, []);
});

test('sendText @ 后没有成员选择器 → 保留「@名字」连字纯文本继续发送', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '测试群(3)' }),
      makeOutline({ header: '测试群(3)' }),
      // 输入框里已经是「@张三」；选择器不可用时按纯文本继续。
      makeOutline({ header: '测试群(3)', input: '@张三' }),
      makeOutline({ header: '测试群(3)', input: '@张三' }),
      makeOutline({ header: '测试群(3)', messages: ['@张三'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: '测试群', name: '测试群', isGroup: true },
    parts: [{ kind: 'mention', name: '张三' }],
    delayMs: 0,
  });

  assert.deepEqual(result, { ok: true, confirmed: true });
  const typed = pelorus.calls.filter((call) => call.name === 'type').map((call) => call.args[0]);
  assert.deepEqual(typed, ['@', '张三']);
  const keys = pelorus.calls.filter((call) => call.name === 'key').map((call) => call.args[0]);
  assert.equal(keys.includes('Return'), true, '应继续发送而不是清空放弃');
});

test('sendText 发送未触发且输入框仍是本次内容 → 清理草稿后返回可重试失败', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '收到' }),
      // 回车后输入框里仍是本次正文：消息没发出去，残留草稿会挡住下一次发送。
      makeOutline({ header: '张三', input: '收到', messages: ['你好'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SEND_NOT_TRIGGERED');
  assert.equal(result.retryable, true);
  assert.equal(result.outcomeKnown, true);
  const keys = pelorus.calls.filter((call) => call.name === 'key').map((call) => call.args[0]);
  assert.ok(keys.includes('ctrl+a'), '应选中残留草稿');
  assert.ok(keys.includes('BackSpace'), '应清空残留草稿');
});

test('sendText 发送后回读不到己方消息 → SEND_UNCONFIRMED，结果未知', async () => {
  const pelorus = createFakePelorus({
    outlines: [
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三' }),
      makeOutline({ header: '张三', input: '收到' }),
      // 回车之后仍只有入站消息，说明发送未生效或 UI 尚未刷新。
      makeOutline({ header: '张三', messages: ['你好'] }),
    ],
  });

  const result = await sendText({
    pelorus,
    target: { id: 'wxid_b', name: '张三', isGroup: false },
    text: '收到',
    delayMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SEND_UNCONFIRMED');
  assert.equal(result.retryable, false);
  assert.equal(result.outcomeKnown, false);
  assert.deepEqual(pelorus.calls.at(-1), { name: 'outline', args: [7] });
});
