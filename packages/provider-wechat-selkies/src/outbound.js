// wechat-selkies 出站：目标解析 + Pelorus UI 自动化发送文本。
//
// 设计约束（见 docs/plans/2026-12-10-wechat-selkies-channel.md §7）：
// - 目标必须是导出 /chats 里的 chat_id；同名会话必须在 chatNameOverrides 里人工指定，否则拒发。
// - 只支持文本与「文本引用块」；原生引用回复、图片、文件等一律显式拒绝，不做静默降级。
// - 真实 Pelorus 的 look 只返回 {text}，不返回控件树；出站改用 window/{id}/outline 纯文本大纲，
//   大纲每行一个控件，带 @x,y 坐标；所有交互都按坐标点击（click {at:[x,y]}），每次界面变化后重新 outline。
// - 点击 Return 之后任何无法确认的情况都返回 outcomeKnown:false，避免自动重发造成重复消息。
//
// pelorus 是注入依赖（createPelorusClient 或测试假实现），本模块不 import 真实客户端。

import { isQuoteSchema, quoteBlockText } from '../../shared/quote.js';

const UI_FAILED = 'UI_ACTION_FAILED';

// 输入框可能显示的占位文本（不是用户草稿）。
const INPUT_PLACEHOLDER = /输入|发消息|键入|type a message|message/i;

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

// 消息列表里混有时间分隔行（09:41 / 昨天 13:55 / 2026/12/10），它们不是消息正文。
export function isTimeOnlyText(value) {
  const text = normalizeText(value);
  if (text === '') return false;
  return /^(?:(?:昨天|今天|前天|星期[一二三四五六日天]|周[一二三四五六日天])(?:\s*\d{1,2}:\d{2})?|(?:上午|下午|晚上|凌晨)\s*\d{1,2}:\d{2}|\d{1,2}:\d{2}|\d{1,2}月\d{1,2}日(?:\s*星期[一二三四五六日天])?(?:\s*(?:上午|下午|晚上|凌晨)?\s*\d{1,2}:\d{2})?|\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s*\d{1,2}:\d{2})?)$/u
    .test(text);
}

// ---------------------------------------------------------------------------
// outline 解析
// ---------------------------------------------------------------------------

function unescapeName(value) {
  return value.replace(/\\(.)/g, '$1');
}

// 单行形如：
//   window 7 "微信"
//   label "文件传输助手"
//   button "发送" [disabled] @1835,886
//   text "搜索" [focused] @1173,335
//   list "会话"
//     list item "文件传输助手 啊实打实 昨天 13:55" @1181,391
// role 可含空格（list item / tool bar），name 在双引号里，flag 在方括号里，坐标是 @x,y。
function parseOutlineLine(trimmed, indent) {
  let role;
  let name;
  let rest;
  let id;

  const windowMatch = trimmed.match(/^window\s+(\d+)\s+"((?:\\.|[^"\\])*)"(.*)$/i);
  if (windowMatch) {
    role = 'window';
    id = Number(windowMatch[1]);
    name = unescapeName(windowMatch[2]);
    rest = windowMatch[3];
  } else {
    const match = trimmed.match(/^([A-Za-z][A-Za-z _-]*?)\s+"((?:\\.|[^"\\])*)"(.*)$/);
    if (!match) return null;
    role = match[1].trim().toLowerCase();
    name = unescapeName(match[2]);
    rest = match[3];
  }

  const flags = [];
  for (const flagMatch of rest.matchAll(/\[([^\]]*)\]/g)) {
    flags.push(flagMatch[1].trim().toLowerCase());
  }
  const at = rest.match(/@(-?\d+)\s*,\s*(-?\d+)/);
  // 可编辑文本的真实内容在 `="..."` 里（如 `text "张三" ="你好"`），
  // 引号中的 name 是控件名（常等于会话标题），不能当成草稿。
  const valueMatch = rest.match(/="((?:\\.|[^"\\])*)"/);

  const node = { role, name, flags, indent };
  if (id !== undefined) node.id = id;
  if (at) {
    node.x = Number(at[1]);
    node.y = Number(at[2]);
  }
  if (valueMatch) node.value = unescapeName(valueMatch[1]);
  return node;
}

/**
 * 把 Pelorus outline 纯文本解析成控件节点。
 *
 * @param {string} text outline 原文
 * @returns {Array<{ role: string, name: string, flags: string[], indent: number,
 *   x?: number, y?: number, id?: number }>}
 */
export function parseOutline(text) {
  if (typeof text !== 'string') return [];
  const nodes = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, '  ');
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const indent = line.length - line.trimStart().length;
    const node = parseOutlineLine(trimmed, indent);
    if (node) nodes.push(node);
  }
  return nodes;
}

function hasFlag(node, flag) {
  return (node?.flags ?? []).some((value) => value === flag || value.split(/\s+/).includes(flag));
}

function isUnusable(node) {
  if (node?.x === undefined || node?.y === undefined) return true;
  return (node.flags ?? []).some((flag) => /covered|no[ _-]?position/.test(flag));
}

function findList(nodes, pattern) {
  return nodes.find((node) => node.role === 'list' && pattern.test(node.name)) ?? null;
}

// 取列表下的子节点：优先按缩进判定；大纲没有缩进时以下一个 list/window 为界。
function listChildren(nodes, listNode) {
  const start = nodes.indexOf(listNode);
  if (start === -1) return [];
  const children = [];
  let sawIndented = false;
  for (let index = start + 1; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (node.indent > listNode.indent) {
      sawIndented = true;
      children.push(node);
      continue;
    }
    if (sawIndented) break;
    if (node.role === 'list' || node.role === 'window') break;
    children.push(node);
  }
  return children;
}

function namePrefixMatch(itemName, targetName) {
  const item = normalizeText(itemName);
  const target = normalizeText(targetName);
  if (item === '' || target === '') return false;
  return item === target || item.startsWith(`${target} `);
}

function isChatLabel(node, targetName) {
  if (node?.role !== 'label') return false;
  const value = normalizeText(node.name);
  const target = normalizeText(targetName);
  if (value === '' || target === '') return false;
  if (value === target) return true;
  // 群聊标题常见「群名 (5)」形态，允许显示名后跟成员数后缀。
  return value.startsWith(target) && /^[(（\s]/.test(value.slice(target.length));
}

function findChatLabel(nodes, targetName) {
  return nodes.find((node) => isChatLabel(node, targetName)) ?? null;
}

// 标题形态区分会话类型：单聊标题就是显示名；群聊标题是「群名 (成员数)」。
// 返回 null 表示标题形态无法判断（部分主题不暴露成员数）。
function labelKind(node, targetName) {
  if (node?.role !== 'label') return null;
  const value = normalizeText(node.name);
  const target = normalizeText(targetName);
  if (value === target) return 'dm';
  if (value.startsWith(target)) {
    const suffix = value.slice(target.length).trim();
    if (/^[(（]\s*\d+\s*[)）]$/.test(suffix) || /^(?:群聊|group chat)$/i.test(suffix)) return 'group';
  }
  return null;
}

function findConversationItems(nodes, targetName) {
  const list = findList(nodes, /会话|聊天|conversations?|chats?/i);
  if (!list) return [];
  return listChildren(nodes, list).filter((node) => node.role === 'list item'
    && !isUnusable(node)
    && namePrefixMatch(node.name, targetName));
}

function findSearchNode(nodes) {
  const usable = nodes.filter((node) => node.x !== undefined && node.y !== undefined);
  return usable.find((node) => node.role === 'text'
    && /^(搜索|search)$/i.test(normalizeText(node.name)))
    ?? usable.find((node) => /搜索|search/i.test(node.name))
    ?? null;
}

// 搜索结果里只认精确同名节点；如果存在搜索/结果列表则只在该列表内匹配。
function findExactResult(nodes, targetName) {
  const scoped = [];
  for (const list of nodes.filter((node) => node.role === 'list' && /搜索|search|结果|result/i.test(node.name))) {
    scoped.push(...listChildren(nodes, list));
  }
  const pool = scoped.length > 0 ? scoped : nodes;
  const target = normalizeText(targetName);
  return pool.find((node) => (node.role === 'list item' || node.role === 'option')
    && !isUnusable(node)
    && normalizeText(node.name) === target) ?? null;
}

function windowWidth(window) {
  const rect = window?.rect;
  if (Array.isArray(rect) && rect.length >= 3) {
    const width = Number(rect[2]);
    return Number.isFinite(width) ? width : null;
  }
  if (rect && typeof rect === 'object') {
    const width = Number(rect.width ?? rect.w);
    return Number.isFinite(width) ? width : null;
  }
  const width = Number(window?.width);
  return Number.isFinite(width) ? width : null;
}

function windowRect(window) {
  const rect = window?.rect;
  if (Array.isArray(rect) && rect.length >= 4) {
    const numbers = rect.map(Number);
    return numbers.every((value) => Number.isFinite(value)) ? numbers : null;
  }
  if (rect && typeof rect === 'object') {
    const numbers = [rect.x ?? rect.left, rect.y ?? rect.top, rect.width ?? rect.w, rect.height ?? rect.h]
      .map(Number);
    return numbers.every((value) => Number.isFinite(value)) ? numbers : null;
  }
  return null;
}

// 主窗口：标题是微信/wechat、不是登录窗口，且宽度 > 500（排除小弹窗/提示条）。
function pickWechatWindow(listed) {
  const windows = Array.isArray(listed)
    ? listed
    : (Array.isArray(listed?.windows) ? listed.windows : []);
  const titleOf = (window) => String(window?.title ?? window?.name ?? '');
  const isLogin = (window) => /登录|login/i.test(titleOf(window));
  const isWechat = (window) => /微信|wechat/i.test(titleOf(window));
  return windows.find((window) => {
    if (!isWechat(window) || isLogin(window)) return false;
    const width = windowWidth(window);
    return width === null || width > 500;
  }) ?? null;
}

function windowIdOf(window) {
  if (window && typeof window === 'object') {
    return window.id ?? window.windowId ?? window.window ?? null;
  }
  return window ?? null;
}

function listOfWindows(listed) {
  return Array.isArray(listed) ? listed : (Array.isArray(listed?.windows) ? listed.windows : []);
}

// 聊天输入框：底部聚焦的 text 节点（排除搜索框），或名字等于目标/占位文本的 text 节点。
function findInputNode(nodes, { targetName, rect } = {}) {
  const candidates = nodes.filter((node) => node.role === 'text'
    && node.x !== undefined && node.y !== undefined
    && !/^(搜索|search)$/i.test(normalizeText(node.name)));
  const target = normalizeText(targetName);
  const bottom = rect ? rect[1] + rect[3] * 0.7 : null;

  const focused = candidates.find((node) => hasFlag(node, 'focused')
    && (bottom === null || node.y > bottom));
  if (focused) return focused;

  const named = candidates.find((node) => normalizeText(node.name) === target);
  if (named) return named;

  return candidates.find((node) => INPUT_PLACEHOLDER.test(node.name)) ?? null;
}

// 发送按钮：底部可点击的「发送」按钮；禁用/无坐标时返回 null，交给回车兜底。
function findSendButton(nodes, { rect } = {}) {
  const candidates = nodes.filter((node) => node.role === 'button'
    && /^(发送|send)$/i.test(normalizeText(node.name))
    && !isUnusable(node)
    && !hasFlag(node, 'disabled'));
  const bottom = rect ? rect[1] + rect[3] * 0.75 : null;
  return candidates.find((node) => bottom === null || node.y > bottom)
    ?? candidates[0]
    ?? null;
}

// 比较消息正文时忽略空格：微信给 @成员 自动补的空格/窄空格与协议文本不一致。
export function compactText(value) {
  return normalizeText(value).replace(/[\s   ]+/gu, '');
}

function nodeKey(node) {
  return `${node.role}|${normalizeText(node.name)}|${node.x ?? ''},${node.y ?? ''}`;
}

// 在「按下 @ 之后新出现」的控件里找成员项，避免误点会话列表里的同名会话。
function findMentionCandidate(nodes, label, beforeKeys) {
  const target = normalizeText(label);
  const pool = nodes.filter((node) => ['list item', 'option', 'menu item', 'listcell']
    .includes(node.role)
    && !isUnusable(node)
    && !beforeKeys.has(nodeKey(node)));
  return pool.find((node) => normalizeText(node.name) === target)
    ?? pool.find((node) => normalizeText(node.name).startsWith(target))
    ?? null;
}

// 输入框当前内容：优先读 `="..."` 的真实值；没有 value 注解时退回控件名（兼容旧大纲）。
function inputContent(node) {
  if (!node) return '';
  return typeof node.value === 'string' ? normalizeText(node.value) : normalizeText(node.name);
}

// 输入框里已有的草稿；空、占位文本、刚打开会话时的标题都不算草稿。
function inputDraft(node, targetName) {
  const value = inputContent(node);
  if (value === '') return '';
  if (value === normalizeText(targetName)) return '';
  if (INPUT_PLACEHOLDER.test(value)) return '';
  return value;
}

// 会话消息列表里所有非时间分隔行。
function messageTexts(nodes) {
  const list = findList(nodes, /消息|messages?/i);
  if (!list) return [];
  return listChildren(nodes, list)
    .filter((node) => node.role === 'list item' && !isTimeOnlyText(node.name))
    .map((node) => normalizeText(node.name));
}

// 图片消息在大纲里可能是 image 控件，也可能显示成「图片」/「[图片]」列表项。
function imageMessageCount(nodes) {
  const list = findList(nodes, /消息|messages?/i);
  if (!list) return 0;
  return listChildren(nodes, list).filter((node) => {
    if (node.role === 'image') return true;
    return node.role === 'list item' && /^(?:\[图片\]|图片)$/.test(normalizeText(node.name));
  }).length;
}

// 确认己方消息是否出现在界面上。
// - 同文消息计数增加：最可靠。
// - 否则要求它出现在发送前最后一条之后；对方在同一轮立即回复时，最后一条可能不是我们的消息。
// - 发送前列表为空/找不到锚点时，只看最后三条，但不会凭旧消息误判。
function sendConfirmationSeen(beforeMessages, beforeLast, afterMessages, expected, { quote = null } = {}) {
  const exp = compactText(expected);
  if (exp === '') return false;
  // 原生引用发送后是一条「引用 … 的消息 : 正文」的新气泡，不能只比最后一条正文。
  if (quote) {
    const beforeSet = new Set(beforeMessages);
    return afterMessages.some((message) => {
      const compact = compactText(message);
      return !beforeSet.has(message) && compact.includes(exp) && compact.includes('引用');
    });
  }
  const beforeCount = beforeMessages.filter((message) => compactText(message) === exp).length;
  const afterCount = afterMessages.filter((message) => compactText(message) === exp).length;
  if (afterCount > beforeCount) return true;

  const before = compactText(beforeLast);
  if (before !== '') {
    const anchor = afterMessages.findLastIndex((message) => compactText(message) === before);
    if (anchor >= 0 && afterMessages.slice(anchor + 1).some((message) => compactText(message) === exp)) {
      return true;
    }
  }
  // 锚点缺失且发送前没有同文消息时，刚发出的消息通常在最后三条内。
  return beforeCount === 0
    && afterMessages.slice(-3).some((message) => compactText(message) === exp);
}

// 发送后等待界面刷新；这是被 await 的等待，不能 unref，否则事件循环可能提前结束。
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const CLICK_SETTLE_MS = 600;
const MENTION_POPUP_WAIT_MS = 700;
// 微信把已选中的 @ 成员存成对象替换符（U+FFFC），不是 "@名字" 文本。
const MENTION_TOKEN = String.fromCharCode(0xfffc);

// @ 成员选择器是主窗口之外的独立小弹窗；按「新出现、微信进程、尺寸小」定位。
function findMentionPopupWindow(windows, mainWindowId, knownIds) {
  return windows.find((window) => {
    const id = windowIdOf(window);
    if (id === null || id === undefined || id === mainWindowId || knownIds.has(id)) return false;
    const title = String(window?.title ?? window?.name ?? '');
    if (!/wechat|微信/i.test(title)) return false;
    const rect = windowRect(window);
    if (!rect) return false;
    const [, , width, height] = rect;
    return width > 0 && height > 0 && width <= 500 && height <= 300;
  }) ?? null;
}

function popupCenter(rect) {
  return [rect[0] + Math.floor(rect[2] / 2), rect[1] + Math.floor(rect[3] / 2)];
}


function unescapeOutlineName(value) {
  return value.replace(/\\(.)/g, '$1');
}

// Pelorus 工具的 HTTP 200 响应也可能带 failed / ok:false，点击后必须检查。
function toolFailure(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.failed === true) return 'UI 操作失败';
  if (typeof result.failed === 'string' && result.failed !== '') return result.failed;
  if (result.ok === false) {
    return typeof result.text === 'string' && result.text !== '' ? result.text : 'UI 操作失败';
  }
  return null;
}

/**
 * 点击会话列表项。
 * 真实微信里点击「已选中」的会话会把聊天面板收起来，所以调用方应先判断是否已打开。
 * 有 `look` 时优先用控件引用（比坐标稳定）；没有引用再点会话行左侧（点文字/时间区域
 * 经常只切换焦点或收起面板）。
 */
export async function clickConversationItem(pelorus, windowId, item) {
  // 入站解析出的是 { text: 整行 }，出站解析出的是 { name: 整行 }。
  const itemText = typeof item.text === 'string' ? item.text : item.name;
  const hasLook = typeof pelorus.look === 'function';
  if (hasLook && typeof itemText === 'string') {
    try {
      const looked = await pelorus.look(windowId);
      if (looked && typeof looked.text === 'string') {
        for (const line of looked.text.split(/\r?\n/)) {
          const match = line.match(/\[(e\d+)\]\s+list item\s+"((?:\\.|[^"\\])*)"/);
          if (!match) continue;
          if (unescapeOutlineName(match[2]) !== itemText) continue;
          const failure = toolFailure(await pelorus.invokeTool('click', { ref: match[1] }));
          return failure ? { ok: false, error: failure } : { ok: true };
        }
      }
    } catch {
      // look 不可用时退回坐标点击。
    }
  }
  const x = hasLook ? Math.max(0, item.x - 100) : item.x;
  try {
    const failure = toolFailure(await pelorus.invokeTool('click', { at: [x, item.y] }));
    return failure ? { ok: false, error: failure } : { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

// replyTo.fallbackText 由服务端生成：标准模式是 "> 昵称: 原文"，旧版是 "「引用 昵称」原文"。
function quotePartsOf(replyTo) {
  const fallback = String(replyTo?.fallbackText ?? '').trim();
  const standard = /^>\s*([^:：\n]{1,80})[:：]\s*([\s\S]*)$/u.exec(fallback);
  if (standard) return { name: standard[1].trim(), text: standard[2].trim() };
  const legacy = /^[「\[]引用\s*([^」\]]*)[」\]]\s*([\s\S]*)$/u.exec(fallback);
  if (legacy) return { name: legacy[1].trim(), text: legacy[2].trim() };
  return { name: '', text: fallback };
}

// 在当前可见消息列表里找被引用消息；同名消息取最后一条（最近）。
// 目标在消息列表中的位置：用于决定向上还是向下滚动把它带进可读区。
function quoteTargetInfo(nodes, replyTo) {
  const quote = quotePartsOf(replyTo);
  const quotedText = compactText(replyTo?.quotedText ?? quote.text);
  const list = findList(nodes, /消息|messages?/i);
  if (!list || quotedText === '') {
    return { targetIndex: -1, firstVisible: -1, lastVisible: -1 };
  }
  const items = listChildren(nodes, list)
    .filter((node) => node.role === 'list item' && !isTimeOnlyText(node.name));
  let targetIndex = -1;
  const visible = [];
  for (const [index, item] of items.entries()) {
    const text = compactText(item.name);
    if (text === quotedText || text.endsWith(quotedText) || text.includes(quotedText)) {
      targetIndex = index;
    }
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) visible.push(index);
  }
  return {
    targetIndex,
    firstVisible: visible[0] ?? -1,
    lastVisible: visible[visible.length - 1] ?? -1,
  };
}

// UI 大纲里的引用气泡是「正文 引用 人 的消息 : 被引用内容」；入库文本却是
// 「[引用 人] 被引用内容正文」（AMS deriveText 的结果）。引用一条引用消息时，
// replyTo.quotedText 是后者，要还原成大纲形式才能匹配。
const INLINE_QUOTE_SHAPE = /^(?<body>[\s\S]*?)\s+引用\s+(?<user>.+?)\s+的消息\s*[:：]\s*(?<quoted>[\s\S]*)$/u;

function storedQuoteForm(name) {
  const match = String(name ?? '').match(INLINE_QUOTE_SHAPE);
  if (!match) return '';
  return compactText(`[引用 ${match.groups.user}] ${match.groups.quoted}${match.groups.body}`);
}

function findQuoteTarget(nodes, replyTo) {
  const quote = quotePartsOf(replyTo);
  // 微信会给 @ 提及补空格/窄空格，比较时忽略空白；
  // 图片消息入库为「[图片]」，UI 大纲里是「图片」，统一后再匹配。
  const quotedText = compactText(replyTo?.quotedText ?? quote.text)
    .replace(/^\[(图片)\]$/u, '$1');
  if (quotedText === '') return null;
  const list = findList(nodes, /消息|messages?/i);
  if (!list) return null;
  const items = listChildren(nodes, list)
    .filter((node) => node.role === 'list item'
      && !isTimeOnlyText(node.name)
      && Number.isFinite(node.x)
      && Number.isFinite(node.y));
  let exact = null;
  let ended = null;
  let contained = null;
  for (const item of items) {
    const text = compactText(item.name);
    const stored = storedQuoteForm(item.name);
    if (text === quotedText || stored === quotedText) exact = item;
    else if (text.endsWith(quotedText) || (stored !== '' && stored.endsWith(quotedText))) ended = item;
    else if (text.includes(quotedText) || (stored !== '' && stored.includes(quotedText))) contained = item;
    // 大纲里的被引用内容可能被截断，入库文本会以大纲还原形式开头。
    else if (stored.length >= 6 && quotedText.startsWith(stored)) contained = item;
  }
  return exact ?? ended ?? contained;
}

// ---------------------------------------------------------------------------
// 目标解析 / 内容规划（与 UI 无关，保持稳定契约）
// ---------------------------------------------------------------------------

/**
 * 从导出 /chats 构造会话映射。
 * 同名（显示名完全一致）的会话标记 ambiguous，发送前必须人工 override。
 *
 * @param {Array<object>} chats
 * @returns {Map<string, { name: string, isGroup: boolean, ambiguous: boolean }>}
 */
export function buildChatMap(chats) {
  const list = Array.isArray(chats) ? chats : [];
  const entries = [];
  for (const chat of list) {
    const id = String(chat?.chat_id ?? chat?.chatId ?? chat?.id ?? '').trim();
    if (id === '') continue;
    const name = String(chat?.name ?? chat?.nickname ?? chat?.chat_name ?? chat?.title ?? '').trim();
    const isGroup = chat?.is_group ?? chat?.isGroup ?? id.endsWith('@chatroom');
    entries.push({ id, name, isGroup: Boolean(isGroup) });
  }

  const nameCounts = new Map();
  for (const entry of entries) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }

  const map = new Map();
  for (const entry of entries) {
    map.set(entry.id, {
      name: entry.name,
      isGroup: entry.isGroup,
      ambiguous: (nameCounts.get(entry.name) ?? 0) > 1,
    });
  }
  return map;
}

/**
 * 把 AMS 的 chatId 解析成 UI 可用的发送目标。
 * overrides[chatId] 优先，用于消除同名歧义或人工改名。
 *
 * @returns {{ ok: true, target: { id: string, name: string, isGroup: boolean } }
 *   | { ok: false, code: string, error: string }}
 */
export function resolveTarget({ chatId, chatMap, overrides = {} } = {}) {
  const id = typeof chatId === 'string' ? chatId.trim() : String(chatId ?? '').trim();
  if (id === '') {
    return fail('TARGET_NOT_FOUND', '发送目标缺少会话 ID');
  }

  const entry = chatMap instanceof Map
    ? chatMap.get(id)
    : (chatMap && typeof chatMap === 'object' ? chatMap[id] : undefined);

  const rawOverride = overrides instanceof Map
    ? overrides.get(id)
    : (overrides && typeof overrides === 'object' ? overrides[id] : undefined);
  const overrideName = typeof rawOverride === 'string'
    ? rawOverride.trim()
    : (typeof rawOverride?.name === 'string' ? rawOverride.name.trim() : '');

  if (overrideName !== '') {
    return {
      ok: true,
      target: {
        id,
        name: overrideName,
        isGroup: entry?.isGroup ?? id.endsWith('@chatroom'),
      },
    };
  }

  if (!entry) {
    return fail('TARGET_NOT_FOUND', `导出会话列表里找不到 ${id}`);
  }
  if (entry.ambiguous) {
    return fail('AMBIGUOUS_TARGET', `会话名“${entry.name}”对应多个会话，请在 chatNameOverrides 中指定`);
  }
  return {
    ok: true,
    target: { id, name: entry.name, isGroup: Boolean(entry.isGroup) },
  };
}

// mention 段在 UI 里必须先有可点击的成员名；userId/nativeId 无法映射到微信成员列表。
function mentionName(segment) {
  const name = typeof segment?.name === 'string' ? segment.name.trim() : '';
  return name;
}

// 按 AMS §5.3 生成纯文本（mention → @name，mention_all → @所有人），用于确认与出站记录。
export function displayTextOfParts(parts) {
  let text = '';
  for (const part of Array.isArray(parts) ? parts : []) {
    if (part.kind === 'text') text += part.text;
    else if (part.kind === 'mention') text += `@${part.name}`;
    else if (part.kind === 'mention_all') text += '@所有人';
  }
  return text;
}

/**
 * 出站内容规划：文本 / 引用块 / mention / mention_all。
 * - 引用块渲染为文本（原生引用回复仍不支持）。
 * - mention 只接受 name；只有 name 才能映射到微信成员选择列表。
 *
 * @returns {{ ok: true, text: string, parts: Array<object> }
 *   | { ok: false, code: string, error: string }}
 */
export function planOutbound(outgoing) {
  // 原生引用通过 UI 右键「引用」完成；quote 只携带定位信息，正文仍来自 segments/text。
  const quote = outgoing?.replyTo ?? null;
  const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
  if (segments.length > 0) {
    const parts = [];
    for (const [index, segment] of segments.entries()) {
      if (segment?.type === 'text') {
        const text = typeof segment.text === 'string' ? segment.text : '';
        if (text !== '') parts.push({ kind: 'text', text });
        continue;
      }
      if (segment?.type === 'image') {
        if (!segment.media || typeof segment.media !== 'object') {
          return fail('MEDIA_UNRESOLVED', `image 段缺少 media（segments[${index}]）`);
        }
        parts.push({ kind: 'image', media: segment.media, alt: segment.alt });
        continue;
      }
      // 结构化引用没有原生出站能力，按共享契约渲染成文本引用块（同 wechat_ipad）。
      if (segment?.type === 'custom' && isQuoteSchema(segment.schema)) {
        const text = quoteBlockText(segment);
        if (text !== '') parts.push({ kind: 'text', text });
        continue;
      }
      if (segment?.type === 'mention') {
        const name = mentionName(segment);
        if (name === '') {
          return fail(
            'UNSUPPORTED_SEGMENT',
            `mention 段缺少 name，无法在微信成员列表里定位（segments[${index}]）`,
          );
        }
        parts.push({ kind: 'mention', name });
        continue;
      }
      if (segment?.type === 'mention_all') {
        parts.push({ kind: 'mention_all' });
        continue;
      }
      return fail(
        'UNSUPPORTED_SEGMENT',
        `微信 automation 只支持文本、引用块与 @，不支持 ${segment?.type ?? '未知'} 段（segments[${index}]）`,
      );
    }
    const text = displayTextOfParts(parts);
    if (text === '' && !parts.some((part) => part.kind === 'image')) {
      return quote
        ? fail('UNSUPPORTED_REPLY', '原生引用需要同时发送文本或图片内容')
        : fail('EMPTY_MESSAGE', '空消息');
    }
    return { ok: true, text, parts, quote };
  }

  // 兼容 core 在无 segments 时给出的纯文本载荷。
  const text = typeof outgoing?.text === 'string' ? outgoing.text : '';
  if (text === '') {
    return quote
      ? fail('UNSUPPORTED_REPLY', '原生引用需要同时发送文本内容')
      : fail('EMPTY_MESSAGE', '空消息');
  }
  return { ok: true, text, parts: [{ kind: 'text', text }], quote };
}

/**
 * 通过 Pelorus UI 自动化发送一条消息（文本 + 群聊 @）。
 *
 * 调用顺序（每一步都基于最新一次 outline；界面变化后坐标可能失效）：
 *   listWindows → outline →（会话未打开时按坐标点会话项，或搜索后点结果）
 *   → outline 核对聊天标题 → 按坐标点输入框 → outline 确认无草稿
 *   → 逐段输入（mention 用键盘 @ 触发成员列表并点击）→ outline 回读
 *   → 点「发送」/回车 → 轮询确认末条为己方消息
 *
 * @param {{ pelorus: object, target: { id: string, name: string, isGroup?: boolean },
 *   text?: string, parts?: Array<{ kind: 'text', text: string }
 *     | { kind: 'mention', name: string } | { kind: 'mention_all' }>,
 *   signal?: AbortSignal, delayMs?: number }} params
 * @returns {Promise<{ ok: true, confirmed: true, platformMessageId?: string }
 *   | { ok: false, code: string, error: string, retryable?: boolean, outcomeKnown?: boolean }>}
 */
export async function sendText({
  pelorus, target, text, parts, quote = null, pasteImage, signal, delayMs = 1200,
} = {}) {
  if (!pelorus || typeof pelorus !== 'object') {
    return fail(UI_FAILED, '缺少 Pelorus 客户端');
  }
  if (!target?.id || !target?.name) {
    return fail('TARGET_NOT_FOUND', '发送目标缺少会话 ID 或显示名');
  }
  const plan = Array.isArray(parts) && parts.length > 0
    ? parts
    : [{ kind: 'text', text: typeof text === 'string' ? text : '' }];
  const displayText = displayTextOfParts(plan);
  const hasImage = plan.some((part) => part.kind === 'image');
  if (displayText === '' && !hasImage) {
    return fail('EMPTY_MESSAGE', '空消息');
  }
  const hasMention = plan.some((part) => part.kind === 'mention' || part.kind === 'mention_all');
  if (hasMention && target.isGroup !== true) {
    return fail('UNSUPPORTED_SEGMENT', '@ 只支持群聊；当前目标不是群聊或无法确认类型');
  }

  let sent = false;
  const uiError = (error) => (sent
    ? fail(UI_FAILED, error, { retryable: false, outcomeKnown: false })
    : fail(UI_FAILED, error, { retryable: true }));

  const aborted = () => Boolean(signal?.aborted);

  // 统一处理 Pelorus 的两种失败：抛异常，或 HTTP 200 但带 failed / ok:false。
  const invoke = async (fn) => {
    try {
      const result = await fn();
      const failed = result && typeof result === 'object'
        && (result.failed === true
          || (typeof result.failed === 'string' && result.failed !== '')
          || result.ok === false);
      if (failed) {
        return {
          ok: false,
          error: typeof result.failed === 'string' && result.failed !== ''
            ? result.failed
            : (typeof result.text === 'string' && result.text !== '' ? result.text : 'UI 操作失败'),
        };
      }
      return { ok: true, value: result };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  };

  const readOutline = async (id) => {
    const result = await invoke(() => pelorus.outline(id));
    if (!result.ok) return { ok: false, error: result.error };
    if (typeof result.value !== 'string') {
      return { ok: false, error: 'Pelorus outline 未返回文本' };
    }
    return { ok: true, text: result.value, nodes: parseOutline(result.value) };
  };

  const clickAt = async (node) => invoke(() => pelorus.invokeTool('click', { at: [node.x, node.y] }));

  // 1. 找到微信主窗口。
  const listed = await invoke(() => pelorus.listWindows());
  if (!listed.ok) return uiError(`列出窗口失败：${listed.error}`);
  const window = pickWechatWindow(listed.value);
  if (!window) {
    return fail('UI_WINDOW_NOT_FOUND', '找不到微信主窗口，请确认微信已登录且窗口可见');
  }
  let windowId = windowIdOf(window);
  const mainWindowId = windowId;
  const initialWindows = listOfWindows(listed.value);
  // 先把微信窗口带到前台；未聚焦时按坐标点击可能被窗口管理器忽略。
  await invoke(() => (typeof pelorus.look === 'function' ? pelorus.look(windowId) : null));

  // 2. 读取当前窗口的控件大纲。
  let viewed = await readOutline(windowId);
  if (!viewed.ok) return uiError(`读取主窗口大纲失败：${viewed.error}`);

  const expectedKind = target.isGroup === true ? 'group' : (target.isGroup === false ? 'dm' : null);
  const headerKind = (nodes) => {
    const label = findChatLabel(nodes, target.name);
    return label ? labelKind(label, target.name) : null;
  };

  // 3. 目标会话已打开（标题等于目标名）则直接进入输入框；标题类型不符时还要切换。
  const conversationItems = findConversationItems(viewed.nodes, target.name);
  let openKind = headerKind(viewed.nodes);
  let chatOpen = openKind !== null && (expectedKind === null || openKind === expectedKind);
  let selectedOutline = null;
  let navigated = false;

  if (!chatOpen && conversationItems.length > 1) {
    // 同名会话：标题带成员数的是群聊，标题等于显示名的是单聊。
    // 类型未知时拒绝猜测，避免把消息发进另一个同名会话。
    if (expectedKind === null) {
      return fail(
        'AMBIGUOUS_TARGET',
        `会话名“${target.name}”对应 ${conversationItems.length} 个同名会话，请明确是单聊还是群聊`,
      );
    }
    for (const item of conversationItems.slice(0, 5)) {
      if (aborted()) return fail(UI_FAILED, '发送已取消', { retryable: true });
      const clicked = await clickConversationItem(pelorus, windowId, item);
      if (!clicked.ok) return uiError(`点击会话失败：${clicked.error}`);
      // 微信切会话不是同步的；立刻读大纲会读到上一个会话的旧标题。
      await sleep(CLICK_SETTLE_MS);
      const probe = await readOutline(windowId);
      if (!probe.ok) continue;
      if (headerKind(probe.nodes) === expectedKind) {
        selectedOutline = probe;
        navigated = true;
        break;
      }
    }
    if (!selectedOutline) {
      return fail(
        'AMBIGUOUS_TARGET',
        `会话名“${target.name}”有 ${conversationItems.length} 个同名会话，但没有一个能确认是${expectedKind === 'group' ? '群聊' : '单聊'}`,
      );
    }
  } else if (!chatOpen && conversationItems.length === 1) {
    // 4. 会话列表里可见目标：按会话项坐标点击。
    const clicked = await clickConversationItem(pelorus, windowId, conversationItems[0]);
    if (!clicked.ok) return uiError(`点击会话失败：${clicked.error}`);
    await sleep(CLICK_SETTLE_MS);
    navigated = true;
  } else if (!chatOpen) {
    // 5. 会话列表里没有可见目标：退回搜索。
    const searchBox = findSearchNode(viewed.nodes);
    if (!searchBox) {
      return fail('TARGET_NOT_FOUND', `当前界面没有“${target.name}”会话，也找不到会话搜索框`);
    }

    const searched = await invoke(() => pelorus.invokeTool('click', { at: [searchBox.x, searchBox.y] }));
    if (!searched.ok) return uiError(`点击搜索框失败：${searched.error}`);

    const typedName = await invoke(() => pelorus.type(target.name));
    if (!typedName.ok) return uiError(`输入会话名失败：${typedName.error}`);

    // 5.1 重新列窗口，逐个读取微信窗口/新弹窗的大纲，只点精确同名结果。
    const relisted = await invoke(() => pelorus.listWindows());
    if (!relisted.ok) return uiError(`重新列出窗口失败：${relisted.error}`);
    const afterWindows = listOfWindows(relisted.value);
    const knownIds = new Set(initialWindows.map(windowIdOf));

    const ordered = [];
    const mainAgain = afterWindows.find((item) => windowIdOf(item) === windowId);
    if (mainAgain) ordered.push(mainAgain);
    for (const item of afterWindows) {
      const id = windowIdOf(item);
      if (id === windowId) continue;
      const isWechat = /微信|wechat/i.test(String(item?.title ?? item?.name ?? ''));
      if (isWechat || !knownIds.has(id)) ordered.push(item);
    }

    let result = null;
    for (const item of ordered) {
      const id = windowIdOf(item);
      const outline = await readOutline(id);
      if (!outline.ok) continue; // 弹窗可能在读取时消失，继续找下一个。
      const found = findExactResult(outline.nodes, target.name);
      if (found) {
        result = found;
        windowId = id;
        break;
      }
    }

    if (!result) {
      return fail('TARGET_NOT_FOUND', `搜索“${target.name}”后没有精确匹配的会话`);
    }

    const switched = await clickAt(result);
    if (!switched.ok) return uiError(`点击搜索结果失败：${switched.error}`);
    await sleep(CLICK_SETTLE_MS);
    navigated = true;

    // 结果若在弹窗里，点开后聊天通常回到主窗口、弹窗关闭；重新定位主窗口继续。
    if (windowId !== mainWindowId) {
      const refreshed = await invoke(() => pelorus.listWindows());
      if (refreshed.ok) {
        const windowsNow = listOfWindows(refreshed.value);
        const main = windowsNow.find((item) => windowIdOf(item) === mainWindowId)
          ?? pickWechatWindow(refreshed.value);
        if (main) windowId = windowIdOf(main);
      }
    }
  }

  if (aborted()) {
    return fail(UI_FAILED, '发送已取消', { retryable: true });
  }

  // 6. 切换过会话后核对聊天标题；同名会话还要核对单聊/群聊类型。
  if (navigated) {
    if (selectedOutline) {
      viewed = selectedOutline;
    } else {
      viewed = await readOutline(windowId);
      if (!viewed.ok) {
        return fail('UI_WINDOW_NOT_FOUND', `核对会话标题失败：${viewed.error}`, { retryable: true });
      }
    }
    const kind = headerKind(viewed.nodes);
    chatOpen = kind !== null && (expectedKind === null || kind === expectedKind);
    if (!chatOpen) {
      return uiError(`已点击会话，但聊天标题不是“${target.name}”`);
    }
  }

  // 7. 按坐标点击输入框。
  const rect = windowRect(window);
  const inputNode = findInputNode(viewed.nodes, { targetName: target.name, rect });
  if (!inputNode) return uiError('找不到聊天输入框');

  const focused = await clickAt(inputNode);
  if (!focused.ok) return uiError(`点击输入框失败：${focused.error}`);

  viewed = await readOutline(windowId);
  if (!viewed.ok) return uiError(`读取输入框失败：${viewed.error}`);
  let freshInput = findInputNode(viewed.nodes, { targetName: target.name, rect });
  if (!freshInput) return uiError('点击后找不到聊天输入框');
  const draft = inputDraft(freshInput, target.name);
  if (draft !== '') {
    // 上一次发送失败可能把本次正文/图片对象留在输入框里，导致后续所有发送被挡住。
    // 只有内容与本次要发送的一致时才清理；用户自己的其它草稿仍然拒绝覆盖。
    const planned = compactText(displayText);
    // 只剩图片对象（U+FFFC）而没有用户文字：几乎一定是上一次发送失败留下的，直接清掉。
    const residualImage = draft.split('')
      .every((char) => char === MENTION_TOKEN || /\s/.test(char));
    const residualText = planned !== '' && compactText(draft).includes(planned);
    if (!residualImage && !residualText) {
      return fail('INPUT_NOT_EMPTY', '输入框已有草稿，未覆盖；请先人工处理');
    }
    await invoke(() => pelorus.key('ctrl+a'));
    await invoke(() => pelorus.key('BackSpace'));
    await sleep(150);
    viewed = await readOutline(windowId);
    if (!viewed.ok) return uiError(`清理残留草稿后回读失败：${viewed.error}`);
    freshInput = findInputNode(viewed.nodes, { targetName: target.name, rect });
    if (!freshInput || inputDraft(freshInput, target.name) !== '') {
      return fail('INPUT_NOT_EMPTY', '输入框已有草稿，未覆盖；请先人工处理');
    }
  }

  // 7.1 原生引用：右键被引用消息 → 菜单「引用」→ 输入框上方出现引用条。
  // 消息列表没有稳定 ID，只能按 quotedText 在可见消息里匹配；找不到就明确失败，不降级。
  let quoteAttached = false;
  if (quote) {
    let targetNode = findQuoteTarget(viewed.nodes, quote);
    let direction = 'up';
    // 目标在可视区上方/下方时按列表位置决定方向。消息列表大纲只暴露可视区几条，
    // 目标可能相隔几十条消息；每次滚 8 格并在 40 次内搜索（约 40 条消息）。
    for (let attempt = 0; !targetNode && attempt < 40; attempt += 1) {
      const info = quoteTargetInfo(viewed.nodes, quote);
      if (info.targetIndex >= 0 && info.firstVisible >= 0) {
        direction = info.targetIndex < info.firstVisible ? 'up' : 'down';
      } else if (info.targetIndex < 0 && attempt >= 4) {
        direction = direction === 'up' ? 'down' : 'up';
      }
      const scrolled = await invoke(() => pelorus.invokeTool('scroll', {
        direction,
        amount: 8,
        at: [
          Math.round(rect[0] + rect[2] * 0.7),
          Math.round(rect[1] + rect[3] * 0.45),
        ],
      }));
      if (!scrolled.ok) break;
      await sleep(350);
      viewed = await readOutline(windowId);
      if (!viewed.ok) break;
      targetNode = findQuoteTarget(viewed.nodes, quote);
    }
    if (!targetNode) {
      return fail('QUOTE_TARGET_NOT_FOUND', '当前可见消息里找不到被引用的消息，无法原生引用', {
        retryable: false,
      });
    }
    // 图片消息的右键菜单项与文本不同：「引用」是第 7 项（文本是第 9 项），
    // 用文本菜单的 Down×9 会点到别的项。图片要右键在图片本体上。
    const imageTarget = /^(?:\[图片\]|图片)$/u.test(normalizeText(targetNode.name));
    // 大纲里的 y 是整行（含昵称/时间）的顶部，x=0.43 可能落在头像边缘；
    // 优先用控件树里这一行的真实 bounds，再取气泡内部的点。
    let clickX = Math.round(
      rect[0] + rect[2] * (quote?.senderIsSelf === true ? 0.89 : 0.43),
    );
    let clickY = targetNode.y;
    let imageBounds = null;
    const tree = await invoke(() => pelorus.readTree(windowId));
    const parsed = tree.ok
      ? (typeof tree.value === 'string' ? (() => { try { return JSON.parse(tree.value); } catch { return null; } })() : tree.value)
      : null;
    const imageBoundsList = [];
    const rows = [];
    const walk = (node) => {
      if (!node) return;
      if (node.role === 'list item' && node.bounds) {
        const name = normalizeText(node.name);
        if (/^(?:\[图片\]|图片)$/u.test(name)
          && Number(node.bounds.w) > 50
          && Number(node.bounds.h) > 50) {
          imageBoundsList.push(node.bounds);
        }
        rows.push({ name, bounds: node.bounds });
      }
      for (const child of node.children ?? []) walk(child);
    };
    walk(parsed?.tree);

    const targetText = normalizeText(targetNode.name);
    const row = rows.find((item) => item.name === targetText)
      ?? rows.find((item) => item.name.includes(targetText));
    if (row) {
      const { bounds } = row;
      clickX = Math.round(
        quote?.senderIsSelf === true
          ? bounds.x + bounds.w - Math.min(120, bounds.w / 3)
          : bounds.x + Math.min(120, bounds.w / 3),
      );
      clickY = Math.round(bounds.y + Math.min(60, Math.max(30, bounds.h * 0.45)));
    }
    if (imageTarget) {
      imageBounds = imageBoundsList.at(-1) ?? null;
      if (imageBounds) {
        clickX = Math.round(imageBounds.x + Math.min(100, imageBounds.w / 2));
        clickY = Math.round(imageBounds.y + Math.min(140, Math.max(40, imageBounds.h * 0.65)));
      }
    }

    // 图片行 bounds 含头像/昵称，图片本体的横向起点随收发方向不同；单点可能落空。
    // 依次尝试几个横向偏移，进入引用状态即停止。文本行用行内上下几个点兜底。
    const candidatePoints = imageBounds
      ? [120, 200, 280, Math.round(imageBounds.w / 2)].map((offset) => [
        Math.round(imageBounds.x + Math.min(offset, Math.max(1, imageBounds.w - 30))),
        clickY,
      ])
      : [0, 14, 28].map((offset) => [clickX, clickY + offset]);
    const downCount = imageTarget ? 7 : 9;
    for (const point of candidatePoints) {
      const opened = await invoke(() => pelorus.invokeTool('click', {
        at: point,
        button: 'right',
      }));
      if (!opened.ok) continue;
      await sleep(400);
      for (let index = 0; index < downCount; index += 1) {
        const moved = await invoke(() => pelorus.key('Down'));
        if (!moved.ok) break;
        await sleep(80);
      }
      const chosen = await invoke(() => pelorus.key('Return'));
      if (!chosen.ok) continue;
      await sleep(500);

      viewed = await readOutline(windowId);
      if (!viewed.ok) continue;
      quoteAttached = viewed.nodes.some((node) => node.role === 'invalid'
        && /^引用/.test(normalizeText(node.name)));
      if (quoteAttached) break;
      // 可能点到别的菜单项弹了对话框；有「取消」就关掉，再试下一个点。
      const cancel = await invoke(() => (typeof pelorus.look === 'function'
        ? pelorus.look(windowId)
        : null));
      if (cancel.ok && typeof cancel.value?.text === 'string') {
        const line = cancel.value.text.split(/\r?\n/)
          .find((item) => /\[(e\d+)\]\s+button "取消"/.test(item));
        const ref = line?.match(/\[(e\d+)\]/)?.[1];
        if (ref) await invoke(() => pelorus.invokeTool('click', { ref }));
        await sleep(200);
      }
    }
    if (!quoteAttached) {
      return fail('QUOTE_UNAVAILABLE', '右键菜单没有进入引用状态；未发送消息', {
        retryable: false,
      });
    }
    freshInput = findInputNode(viewed.nodes, { targetName: target.name, rect });
  }

  // 8. 按段输入：普通文本直接 type；@ 必须先输入 @ 和过滤词，
  // 等微信弹出独立成员选择器窗口，再点弹窗中心插入提及对象。
  const mentionCount = plan.filter((part) => part.kind === 'mention' || part.kind === 'mention_all').length;
  let typedAny = false;
  // 成员选择器不可用时，mention 会退化成纯文本「@名字」，按普通文本校验输入框。
  let mentionPlain = false;
  // 发送前记录消息列表：图片在文件选择器确认时就会发出，必须在这之前取基线。
  const beforeMessages = messageTexts(viewed.nodes);
  const beforeLast = beforeMessages[beforeMessages.length - 1] ?? '';
  const beforeImageCount = imageMessageCount(viewed.nodes);

  // 发送前失败时清掉本次输入和引用条，避免半成品挡住下一次发送。
  // 输入框在输入前已确认是空的，所以这里清掉的只可能是本次写入的内容。
  const clearQuoteBar = async (force = false) => {
    if (!quoteAttached || (sent && !force) || typeof pelorus.look !== 'function') return;
    const looked = await invoke(() => pelorus.look(windowId));
    if (!looked.ok) return;
    const line = String(looked.value?.text ?? '')
      .split(/\r?\n/)
      .find((item) => /\[(e\d+)\]\s+button "删除引用消息"/.test(item));
    const ref = line?.match(/\[(e\d+)\]/)?.[1];
    if (ref) await invoke(() => pelorus.invokeTool('click', { ref }));
    quoteAttached = false;
  };
  const clearTypedInput = async () => {
    if (sent) return;
    if (typedAny) {
      await invoke(() => pelorus.key('ctrl+a'));
      await invoke(() => pelorus.key('BackSpace'));
      typedAny = false;
    }
    await clearQuoteBar();
  };
  const stopBeforeSend = async (result) => {
    await clearTypedInput();
    return result;
  };

  for (const part of plan) {
    if (aborted()) return stopBeforeSend(fail(UI_FAILED, '发送已取消', { retryable: true }));
    if (part.kind === 'text') {
      const typedText = await invoke(() => pelorus.type(part.text));
      if (!typedText.ok) return stopBeforeSend(uiError(`输入消息失败：${typedText.error}`));
      typedAny = true;
      continue;
    }

    if (part.kind === 'image') {
      if (typeof pasteImage !== 'function') {
        return stopBeforeSend(fail('UNSUPPORTED_SEGMENT', '图片发送需要 Docker 运行时，当前未配置'));
      }
      const prepared = await pasteImage(part);
      if (!prepared?.ok) {
        return stopBeforeSend(fail(
          prepared?.code ?? 'MEDIA_UNRESOLVED',
          prepared?.error ?? '图片准备失败',
        ));
      }
      // xclip 需要约 1 秒接管剪贴板；粘贴后用输入框里的 U+FFFC 图片对象确认。
      await sleep(1000);
      let pasted = await invoke(() => pelorus.key('ctrl+v'));
      if (!pasted.ok) return stopBeforeSend(uiError(`粘贴图片失败：${pasted.error}`));
      typedAny = true;
      await sleep(1200);
      let pastedOutline = await readOutline(windowId);
      let pastedInput = pastedOutline.ok
        ? findInputNode(pastedOutline.nodes, { targetName: target.name, rect })
        : null;
      let pastedValue = pastedInput ? inputContent(pastedInput) : '';
      if (!pastedValue.includes(MENTION_TOKEN)) {
        // 剪贴板没有被接管：重新准备一次再粘贴。
        const reprepared = await pasteImage(part);
        if (!reprepared?.ok) {
          return stopBeforeSend(fail(
            reprepared?.code ?? 'MEDIA_UNRESOLVED',
            reprepared?.error ?? '图片准备失败',
          ));
        }
        await sleep(1000);
        pasted = await invoke(() => pelorus.key('ctrl+v'));
        if (!pasted.ok) return stopBeforeSend(uiError(`粘贴图片失败：${pasted.error}`));
        await sleep(1200);
        pastedOutline = await readOutline(windowId);
        pastedInput = pastedOutline.ok
          ? findInputNode(pastedOutline.nodes, { targetName: target.name, rect })
          : null;
        pastedValue = pastedInput ? inputContent(pastedInput) : '';
      }
      if (!pastedValue.includes(MENTION_TOKEN)) {
        return stopBeforeSend(fail('IMAGE_PASTE_FAILED', '图片没有进入输入框，未发送', {
          retryable: true,
        }));
      }
      continue;
    }

    const label = part.kind === 'mention_all' ? '所有人' : part.name;
    // 弹窗是新出现的窗口：先记下当前窗口集合。
    const beforeWindows = await invoke(() => pelorus.listWindows());
    if (!beforeWindows.ok) {
      return stopBeforeSend(uiError(`列出窗口失败：${beforeWindows.error}`));
    }
    const knownWindows = new Set(listOfWindows(beforeWindows.value).map(windowIdOf));

    const beforeOutline = await readOutline(windowId);
    if (!beforeOutline.ok) {
      return stopBeforeSend(uiError(`读取输入框失败：${beforeOutline.error}`));
    }
    const beforeKeys = new Set(beforeOutline.nodes.map(nodeKey));

    const typedAt = await invoke(() => pelorus.type('@'));
    if (!typedAt.ok) {
      return stopBeforeSend(fail('UI_ACTION_FAILED', `输入 @ 失败：${typedAt.error}`, {
        retryable: true,
      }));
    }
    typedAny = true;

    const typedFilter = await invoke(() => pelorus.type(label));
    if (!typedFilter.ok) {
      return stopBeforeSend(uiError(`输入 @ 名称失败：${typedFilter.error}`));
    }
    await sleep(MENTION_POPUP_WAIT_MS);

    // 真实微信的成员选择器是主窗口之外的独立小窗口（不是主窗口大纲里的列表）。
    const listedNow = await invoke(() => pelorus.listWindows());
    const popup = listedNow.ok
      ? findMentionPopupWindow(listOfWindows(listedNow.value), mainWindowId, knownWindows)
      : null;
    if (popup) {
      const center = popupCenter(windowRect(popup));
      const chosen = await invoke(() => pelorus.invokeTool('click', { at: center }));
      if (!chosen.ok) {
        return stopBeforeSend(uiError(`选择 @ 成员失败：${chosen.error}`));
      }
      await sleep(200);
      continue;
    }

    // 兼容成员列表直接渲染在主窗口大纲里的实现。
    const picker = await readOutline(windowId);
    if (!picker.ok) return stopBeforeSend(uiError(`读取成员列表失败：${picker.error}`));
    const member = findMentionCandidate(picker.nodes, label, beforeKeys);
    if (!member) {
      // 部分微信客户端的成员选择器渲染为空白/不可访问。此时输入框里已经是
      // 「@名字」连字文本，保留为纯文本继续发送，不降级成「@ 名字」也不吞掉内容。
      mentionPlain = true;
      // 点聊天区（输入框上方、避开标题栏）让空白选择器失焦关闭；再两次点击输入框恢复焦点。
      await invoke(() => pelorus.invokeTool('click', {
        at: [
          Math.round(rect[0] + rect[2] * 0.5),
          Math.round(rect[1] + rect[3] * 0.6),
        ],
      }));
      await sleep(200);
      await invoke(() => pelorus.invokeTool('click', { at: [inputNode.x, inputNode.y] }));
      await sleep(120);
      await invoke(() => pelorus.invokeTool('click', { at: [inputNode.x, inputNode.y] }));
      continue;
    }
    const chosen = await clickAt(member);
    if (!chosen.ok) return stopBeforeSend(uiError(`选择 @ 成员失败：${chosen.error}`));
    await sleep(200);
  }

  viewed = await readOutline(windowId);
  if (!viewed.ok) return stopBeforeSend(uiError(`回读输入框失败：${viewed.error}`));
  freshInput = findInputNode(viewed.nodes, { targetName: target.name, rect });
  if (freshInput) {
    const raw = typeof freshInput.value === 'string' ? freshInput.value : freshInput.name;
    const shown = compactText(raw);
    if (hasMention && !mentionPlain) {
      const tokens = [...raw].filter((char) => char === MENTION_TOKEN).length;
      if (tokens < mentionCount) {
        return stopBeforeSend(uiError('输入框里没有出现 @ 提及标记'));
      }
      const plainShown = compactText(raw.split(MENTION_TOKEN).join(''));
      const plainExpected = compactText(
        plan.filter((part) => part.kind === 'text').map((part) => part.text).join(''),
      );
      if (plainExpected !== '' && !plainShown.includes(plainExpected)) {
        return stopBeforeSend(uiError('输入框内容与待发送文本不一致'));
      }
    } else if (!hasImage) {
      const expected = compactText(displayText);
      const echoed = shown !== ''
        && shown !== compactText(target.name)
        && !INPUT_PLACEHOLDER.test(shown);
      if (echoed && !shown.includes(expected)) {
        return stopBeforeSend(uiError('输入框内容与待发送文本不一致'));
      }
    }
  }

  if (aborted()) {
    return stopBeforeSend(fail(UI_FAILED, '发送已取消', { retryable: true }));
  }

  // 9. 优先点击已启用的「发送」按钮；按钮不可用时用回车兜底。
  // 回车在部分微信版本/焦点状态下不会触发发送，文字会留在输入框里。
  const sendButton = findSendButton(viewed.nodes, { rect });
  if (sendButton) {
    const clicked = await invoke(() => pelorus.invokeTool('click', {
      at: [sendButton.x, sendButton.y],
    }));
    if (!clicked.ok) {
      return stopBeforeSend(fail(UI_FAILED, `点击发送按钮失败：${clicked.error}`, {
        retryable: true,
      }));
    }
  } else if (hasImage) {
    // 图片粘贴后发送按钮在无障碍树里通常是 disabled/no position，但界面上位于输入区右下角。
    const point = [
      Math.round(rect[0] + rect[2] - 42),
      Math.round(rect[1] + rect[3] - 43),
    ];
    const clicked = await invoke(() => pelorus.invokeTool('click', { at: point }));
    if (!clicked.ok) {
      return stopBeforeSend(fail(UI_FAILED, `点击发送按钮失败：${clicked.error}`, {
        retryable: true,
      }));
    }
  } else {
    const pressed = await invoke(() => pelorus.key('Return'));
    if (!pressed.ok) {
      return stopBeforeSend(fail(UI_FAILED, `按回车发送失败：${pressed.error}`, {
        retryable: false,
        outcomeKnown: false,
      }));
    }
  }
  sent = true;

  // 10. 回读会话确认己方消息；微信刷新消息列表有延迟，轮询一段时间再判定。
  // 单次读取会把“刚发出但界面还没刷新”误判成结果未知，进而触发重发风险/回显误入库。
  const confirmTimeoutMs = 6000;
  const confirmPollMs = 400;
  const confirmDeadline = Date.now() + confirmTimeoutMs;
  let confirmed = false;
  let firstRead = true;
  let imageRetried = false;
  const sentAt = Date.now();
  for (;;) {
    if (delayMs > 0) {
      await sleep(firstRead ? delayMs : confirmPollMs);
    }
    firstRead = false;
    viewed = await readOutline(windowId);
    if (!viewed.ok) return uiError(`发送后回读会话失败：${viewed.error}`);
    if (hasImage) {
      // 发送成功后微信会清空输入框；图片对象（U+FFFC）消失是比列表计数更可靠的信号。
      const input = findInputNode(viewed.nodes, { targetName: target.name, rect });
      const rawInput = input ? inputContent(input) : '';
      if (!rawInput.includes(MENTION_TOKEN)) {
        confirmed = true;
        break;
      }
      // 坐标点击可能落空：输入框里图片还在时补按一次回车（已发送则输入框为空，无副作用）。
      if (!imageRetried && Date.now() - sentAt >= 2500) {
        imageRetried = true;
        const pressed = await invoke(() => pelorus.key('Return'));
        if (!pressed.ok) {
          return fail(UI_FAILED, `补按回车发送图片失败：${pressed.error}`, {
            retryable: true,
            outcomeKnown: true,
          });
        }
      }
      const afterMessages = messageTexts(viewed.nodes);
      const afterLast = afterMessages[afterMessages.length - 1] ?? '';
      const imageLast = /^(?:\[图片\]|图片)$/.test(afterLast);
      if (imageMessageCount(viewed.nodes) > beforeImageCount
        || (imageLast && afterLast !== beforeLast)) {
        confirmed = true;
        break;
      }
    }
    if (sendConfirmationSeen(beforeMessages, beforeLast, messageTexts(viewed.nodes), displayText, { quote })) {
      confirmed = true;
      break;
    }
    if (delayMs <= 0 || Date.now() >= confirmDeadline) break;
  }
  if (!confirmed) {
    // 输入框仍是本次内容 => 消息没有发出去。清掉草稿，否则下一次发送会被 INPUT_NOT_EMPTY 挡住。
    const finalInput = findInputNode(viewed.nodes, { targetName: target.name, rect });
    const finalRaw = finalInput ? inputContent(finalInput) : '';
    const stillOurs = hasImage
      ? finalRaw.includes(MENTION_TOKEN)
      : hasMention
        ? [...finalRaw].filter((char) => char === MENTION_TOKEN).length >= mentionCount
        : compactText(finalRaw).includes(compactText(displayText));
    if (stillOurs) {
      await invoke(() => pelorus.key('ctrl+a'));
      await invoke(() => pelorus.key('BackSpace'));
      await clearQuoteBar(true);
      return fail('SEND_NOT_TRIGGERED', '发送未触发，输入框内容已清理，可安全重试', {
        retryable: true,
        outcomeKnown: true,
      });
    }
    return fail('SEND_UNCONFIRMED', '发送后未能在会话里确认己方消息，结果未知', {
      retryable: false,
      outcomeKnown: false,
    });
  }

  return { ok: true, confirmed: true };
}
