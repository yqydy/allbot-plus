// 引用消息渲染与后台引用投递备注（WP-UI-QUOTE）：
// - console_quote 归一化纯函数 + 独立引用块组件/气泡接线源码断言；
// - console_delivery_note 已知备注展示、未知备注忽略、七态 chip 语义不变；
// - 不依赖真实 runtime / 构建产物。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildRetrySendPayload,
  deliveryChipOf,
  deliveryNoteOf,
  mergeMessage,
} from '../ui/app/javascript/dashboard/store/modules/conversations/messageHelpers.js';
import {
  CONSOLE_QUOTE_TEXT_MAX_LENGTH,
  CONSOLE_QUOTE_USER_MAX_LENGTH,
  consoleQuoteOf,
  normalizeConsoleQuote,
} from '../ui/app/javascript/dashboard/components-next/message/helpers/consoleQuote.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MESSAGE_DIR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/components-next/message'
);
const TEXT_BUBBLE = readFileSync(
  path.join(MESSAGE_DIR, 'bubbles/Text/Index.vue'),
  'utf8'
);
const QUOTE_BLOCK = readFileSync(
  path.join(MESSAGE_DIR, 'MessageQuote.vue'),
  'utf8'
);
const MESSAGE = readFileSync(path.join(MESSAGE_DIR, 'Message.vue'), 'utf8');
const CONSOLE_SEGMENTS = readFileSync(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/routes/console/components/message/ConsoleSegments.vue'
  ),
  'utf8'
);

test('normalizeConsoleQuote：发送者/原文可辨认，兼容 fallback 与旧 payload', () => {
  assert.deepEqual(
    normalizeConsoleQuote({
      user: ' 示例用户 ',
      text: ' 示例引用原文 ',
      fallback: '[引用 示例用户] 示例引用原文',
    }),
    {
      user: '示例用户',
      text: '示例引用原文',
      isFallback: false,
    }
  );
  // 原文缺失时回退 fallback，仍能显示引用块。
  assert.deepEqual(
    normalizeConsoleQuote({
      fallback: '[引用 示例用户] 示例引用原文',
    }),
    {
      user: '引用消息',
      text: '[引用 示例用户] 示例引用原文',
      isFallback: true,
    }
  );
  // 旧 custom quote 段直接透传时用 payload.quoteUser/quoteText。
  assert.deepEqual(
    normalizeConsoleQuote({
      payload: { quoteUser: '示例用户', quoteText: '示例引用原文' },
    }),
    {
      user: '示例用户',
      text: '示例引用原文',
      isFallback: false,
    }
  );
  assert.equal(normalizeConsoleQuote({ text: 42 }).text, '42');
  assert.equal(normalizeConsoleQuote({ user: '示例用户' }).text, '');
  // 对象/数组值不能被渲染成 [object Object]，空数据不渲染空引用块。
  assert.equal(
    normalizeConsoleQuote({ user: { name: 'x' }, text: ['x'] }),
    null
  );
  assert.equal(normalizeConsoleQuote({}), null);
  assert.equal(normalizeConsoleQuote(null), null);
  assert.equal(normalizeConsoleQuote(undefined), null);
  assert.equal(normalizeConsoleQuote([]), null);
  assert.equal(normalizeConsoleQuote('text'), null);
});

test('normalizeConsoleQuote：长文本与长发送者名截断，不撑破布局', () => {
  const longText = '引用'.repeat(CONSOLE_QUOTE_TEXT_MAX_LENGTH);
  const longUser = '用户'.repeat(CONSOLE_QUOTE_USER_MAX_LENGTH);
  const normalized = normalizeConsoleQuote({ user: longUser, text: longText });
  assert.equal(normalized.text.length, CONSOLE_QUOTE_TEXT_MAX_LENGTH + 1);
  assert.ok(normalized.text.endsWith('…'));
  assert.equal(normalized.user.length, CONSOLE_QUOTE_USER_MAX_LENGTH + 1);
  assert.ok(normalized.user.endsWith('…'));
});

test('consoleQuoteOf：兼容 camelCase 与 snake_case 的 content_attributes', () => {
  const quote = { user: '示例用户', text: '示例引用原文' };
  assert.equal(consoleQuoteOf({ consoleQuote: quote }).text, '示例引用原文');
  assert.equal(consoleQuoteOf({ console_quote: quote }).user, '示例用户');
  assert.equal(consoleQuoteOf({}), null);
  assert.equal(consoleQuoteOf(null), null);
  // camelCase 优先（MessageList 深转后的实时字段）。
  assert.equal(
    consoleQuoteOf({
      consoleQuote: { text: 'camel' },
      console_quote: { text: 'snake' },
    }).text,
    'camel'
  );
});

test('Text/Index.vue：consoleQuote 走独立引用块，正文独立且 native 引用优先', () => {
  assert.match(
    TEXT_BUBBLE,
    /import MessageQuote from '\.\.\/\.\.\/MessageQuote\.vue'/
  );
  assert.match(
    TEXT_BUBBLE,
    /import \{ consoleQuoteOf \} from '\.\.\/\.\.\/helpers\/consoleQuote\.js'/
  );
  assert.doesNotMatch(TEXT_BUBBLE, /isRenderableQuote/);
  const quoteBlock = TEXT_BUBBLE.slice(
    TEXT_BUBBLE.indexOf('const consoleQuote = computed'),
    TEXT_BUBBLE.indexOf('const consoleSegments = computed')
  );
  assert.match(quoteBlock, /if \(inReplyTo\.value\) return null;/);
  assert.match(quoteBlock, /return consoleQuoteOf\(contentAttributes\.value\)/);

  const template = TEXT_BUBBLE.slice(TEXT_BUBBLE.indexOf('<template>'));
  // 引用块不再塞进 ConsoleSegments 的 quote 分支；富段仍走 ConsoleSegments。
  assert.match(template, /<MessageQuote v-if="consoleQuote" :quote="consoleQuote" \/>/);
  assert.doesNotMatch(template, /<ConsoleSegments[\s\S]{0,80}:quote=/);
  assert.match(
    template,
    /<ConsoleSegments\s+v-if="consoleSegments\.length"\s+:segments="consoleSegments"/
  );
  // 引用在正文之前单独成块，正文仍由 FormattedContent 渲染，二者不混。
  const quoteIndex = template.indexOf('<MessageQuote');
  const bodyIndex = template.indexOf('<FormattedContent');
  assert.ok(quoteIndex > -1, '缺少 MessageQuote 引用块');
  assert.ok(bodyIndex > quoteIndex, '引用块应与正文分开且位于正文前');
  // 已有 consoleQuote 时过滤 console_segments 里的重复 quote 段。
  assert.match(
    TEXT_BUBBLE,
    /type === 'custom' &&[\s\S]{0,160}inReplyTo\.value \|\| consoleQuote\.value/
  );
});

test('MessageQuote.vue：带「引用」标记/发送者/原文，长文本截断且安全插值', () => {
  assert.match(QUOTE_BLOCK, /data-console-quote="true"/);
  assert.match(QUOTE_BLOCK, /<figure/);
  assert.match(QUOTE_BLOCK, /<figcaption/);
  assert.match(QUOTE_BLOCK, />引用</);
  assert.match(QUOTE_BLOCK, /\{\{ normalizedQuote\.user \}\}/);
  assert.match(QUOTE_BLOCK, /<blockquote/);
  assert.match(QUOTE_BLOCK, /\{\{ normalizedQuote\.text \}\}/);
  // 布局约束：最小宽度 0、溢出隐藏、长词换行、3 行截断、保留换行。
  assert.match(QUOTE_BLOCK, /min-w-0/);
  assert.match(QUOTE_BLOCK, /overflow-hidden/);
  assert.match(QUOTE_BLOCK, /break-words/);
  assert.match(QUOTE_BLOCK, /whitespace-pre-wrap/);
  assert.match(QUOTE_BLOCK, /line-clamp-3/);
  // 完整原文放 title，供悬停查看被截断的内容。
  assert.match(QUOTE_BLOCK, /:title="normalizedQuote\.text"/);
  // 纯文本插值，不允许注入 HTML。
  assert.doesNotMatch(
    QUOTE_BLOCK.slice(QUOTE_BLOCK.indexOf('<template>')),
    /v-html/
  );
  assert.match(QUOTE_BLOCK, /v-if="normalizedQuote"/);
  // 兼容 e2e 现有选择器与 innerText（data-console-quote + 用户 + 原文）。
  assert.match(QUOTE_BLOCK, /data-console-quote="true"/);
  // 旧 ConsoleSegments 的兜底引用块未被改坏（其它调用方仍可用）。
  assert.match(CONSOLE_SEGMENTS, /data-console-quote="true"/);
});

test('deliveryNoteOf：accepted_unconfirmed 提示未确认送达，不冒充平台已确认', () => {
  for (const attributes of [
    { console_delivery_note: 'accepted_unconfirmed' },
    { consoleDeliveryNote: 'accepted_unconfirmed' },
    { console_delivery: 'submitted', console_delivery_note: 'accepted_unconfirmed' },
  ]) {
    const note = deliveryNoteOf(attributes);
    assert.ok(note, '已知 accepted_unconfirmed 备注必须可展示');
    assert.equal(note.key, 'accepted_unconfirmed');
    assert.equal(note.label, '未确认送达');
    assert.match(note.title, /尚无逐条送达回执/);
    assert.match(note.title, /异步发送不等于平台已确认/);
  }
});

test('deliveryNoteOf：已知后台 RPA 引用备注展示「引用后台发送」', () => {
  const knownQuoteNotes = [
    'rpa_native_quote',
    'native_quote',
    'douyin_native_quote',
    'douyin_rpa_quote',
    'rpa_quote',
    'quote_rpa',
  ];
  for (const key of knownQuoteNotes) {
    const note = deliveryNoteOf({ console_delivery_note: key });
    assert.ok(note, `应识别已知引用备注：${key}`);
    assert.equal(note.key, key);
    assert.equal(note.label, '引用后台发送');
    assert.match(note.title, /后台 RPA 异步发送/);
    assert.match(note.title, /平台已接受不等于平台已确认/);
  }
  // 大小写/首尾空白归一化。
  assert.equal(
    deliveryNoteOf({ console_delivery_note: '  RPA_NATIVE_QUOTE  ' }).key,
    'rpa_native_quote'
  );
});

test('deliveryNoteOf：未知/空/非字符串 note 一律忽略，不误报', () => {
  for (const attributes of [
    { console_delivery_note: 'unknown_note' },
    { console_delivery_note: 'native_quote_success' },
    { console_delivery_note: 'failed' },
    { console_delivery_note: 'accepted_unconfirmed_v2' },
    { console_delivery_note: '' },
    { console_delivery_note: '   ' },
    { console_delivery_note: null },
    { console_delivery_note: 42 },
    { console_delivery_note: { value: 'rpa_native_quote' } },
    {},
  ]) {
    assert.equal(deliveryNoteOf(attributes), null, JSON.stringify(attributes));
  }
  assert.equal(deliveryNoteOf(null), null);
  assert.equal(deliveryNoteOf(undefined), null);
});

test('deliveryChipOf 七态语义不变：note 不改变 key/label/tone/title', () => {
  const expected = {
    queued: { label: '待发送', tone: 'neutral' },
    sending: { label: '发送中', tone: 'neutral' },
    submitted: { label: '平台已接受', tone: 'green' },
    failed: { label: '发送失败', tone: 'red' },
    unknown: { label: '结果未知', tone: 'amber' },
    retry_wait: { label: '等待重试', tone: 'amber' },
    expired: { label: '已过期', tone: 'red' },
  };
  for (const [status, { label, tone }] of Object.entries(expected)) {
    assert.deepEqual(
      deliveryChipOf({
        console_delivery: status,
        console_delivery_note: 'rpa_native_quote',
      }),
      { key: status, label, tone, title: label }
    );
  }
  // accepted → submitted 保持既有归一；note 不改写 title。
  assert.deepEqual(
    deliveryChipOf({
      console_delivery: 'accepted',
      console_delivery_note: 'accepted_unconfirmed',
    }),
    { key: 'submitted', label: '平台已接受', tone: 'green', title: '平台已接受' }
  );
  // 失败/已过期仍以真实错误为准，note 不能冒充成功。
  assert.deepEqual(
    deliveryChipOf({
      console_delivery: 'failed',
      console_delivery_error: 'RPA_TIMEOUT',
      console_delivery_note: 'rpa_native_quote',
    }),
    { key: 'failed', label: '发送失败', tone: 'red', title: 'RPA_TIMEOUT' }
  );
  // 未知 note 不影响既有 chip。
  assert.deepEqual(
    deliveryChipOf({
      console_delivery: 'unknown',
      console_delivery_error: 'fetch failed',
      console_delivery_note: 'mystery',
    }),
    { key: 'unknown', label: '结果未知', tone: 'amber', title: 'fetch failed' }
  );
});

test('Message.vue：已知 note 作为 chip 旁附注展示，失败行保持原样', () => {
  assert.match(
    MESSAGE,
    /import \{[\s\S]*deliveryNoteOf[\s\S]*\} from 'dashboard\/store\/modules\/conversations\/messageHelpers'/
  );
  const noteBlock = MESSAGE.slice(
    MESSAGE.indexOf('const deliveryNote = computed'),
    MESSAGE.indexOf('const deliveryFailureReason = computed')
  );
  assert.match(noteBlock, /props\.messageType !== MESSAGE_TYPES\.OUTGOING/);
  assert.match(noteBlock, /return deliveryNoteOf\(props\.contentAttributes\)/);
  assert.match(noteBlock, /return null/);

  // 非失败态的 chip 行追加附注（title 解释异步语义）。
  const chipRow = MESSAGE.match(
    /<div\s+v-if="\s*deliveryChip &&\s*!isDeliveryFailed &&[\s\S]*?<\/div>/
  );
  assert.ok(chipRow, '找不到非失败态投递 chip 行');
  assert.match(chipRow[0], /v-if="deliveryNote"/);
  assert.match(chipRow[0], /:title="deliveryNote\.title"/);
  assert.match(chipRow[0], /· \{\{ deliveryNote\.label \}\}/);
  assert.match(chipRow[0], /\{\{ deliveryChip\.label \}\}/);

  // 失败行：红色感叹号 + 失败 chip + 原因 + 重发，不显示附注、不改变语义。
  const failedStart = MESSAGE.indexOf(
    'v-if="isDeliveryFailed && !contentAttributes.externalError"'
  );
  assert.ok(failedStart > -1, '找不到失败态行');
  const failedEnd = MESSAGE.indexOf('</div>', failedStart);
  const failedRow = MESSAGE.slice(failedStart, failedEnd);
  assert.doesNotMatch(failedRow, /deliveryNote/);
  assert.match(failedRow, /deliveryFailureReason/);
  assert.match(failedRow, /emit\('retry'\)/);
  assert.match(failedRow, /deliveryChip/);
});

test('重发不带入旧的 console_delivery_note（snake/camel）', () => {
  const payload = buildRetrySendPayload(
    {
      id: 'tmp-quote',
      conversation_id: 7,
      content: '引用回复',
      content_attributes: {
        in_reply_to: 9,
        console_quote: { user: '示例用户', text: '示例引用原文' },
        console_delivery: 'submitted',
        console_delivery_note: 'rpa_native_quote',
        console_delivery_error: 'x',
        consoleDeliveryNote: 'accepted_unconfirmed',
      },
    },
    { echoId: 'echo-quote-retry' }
  );
  assert.deepEqual(payload.contentAttributes, {
    in_reply_to: 9,
    console_quote: { user: '示例用户', text: '示例引用原文' },
  });
  assert.equal(payload.echo_id, 'echo-quote-retry');
});

test('mergeMessage：后续 SSE 只带 console_delivery 时保留已有 note；未知 note 不误报', () => {
  const optimistic = {
    id: 9,
    echo_id: 'echo-quote',
    content: '引用回复',
    message_type: 1,
    status: 'sent',
    content_attributes: {
      console_delivery: 'submitted',
      console_delivery_note: 'rpa_native_quote',
      console_quote: { user: '示例用户', text: '示例引用原文' },
    },
  };
  const fromSse = {
    id: 9,
    echo_id: 'echo-quote',
    content_attributes: { console_delivery: 'submitted' },
  };
  const merged = mergeMessage(optimistic, fromSse);
  assert.equal(merged.content_attributes.console_delivery_note, 'rpa_native_quote');
  assert.deepEqual(merged.content_attributes.console_quote, {
    user: '示例用户',
    text: '示例引用原文',
  });
  assert.equal(deliveryNoteOf(merged.content_attributes).label, '引用后台发送');

  // 明确收到未知 note 时 UI 忽略它，不把它当成任何已知发送结果。
  const unknown = mergeMessage(merged, {
    id: 9,
    content_attributes: { console_delivery_note: 'mystery' },
  });
  assert.equal(deliveryNoteOf(unknown.content_attributes), null);
});

test('改动的 SFC 可被 @vue/compiler-sfc 编译（Message / MessageQuote / Text）', () => {
  const require = createRequire(import.meta.url);
  const compiler = require(
    '../ui/node_modules/@vue/compiler-sfc/dist/compiler-sfc.cjs.js'
  );
  for (const relative of [
    'Message.vue',
    'MessageQuote.vue',
    'bubbles/Text/Index.vue',
  ]) {
    const filename = path.join(MESSAGE_DIR, relative);
    const source = readFileSync(filename, 'utf8');
    const { descriptor, errors } = compiler.parse(source, { filename });
    assert.equal(errors.length, 0, `${relative} parse errors: ${errors.join(', ')}`);
    const script = compiler.compileScript(descriptor, { id: filename });
    assert.ok(script.content.length > 0, `${relative} compileScript 为空`);
    const template = compiler.compileTemplate({
      source: descriptor.template.content,
      filename,
      id: filename,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.equal(
      template.errors.length,
      0,
      `${relative} template errors: ${template.errors.join(', ')}`
    );
  }
});
