# 全渠道结构化引用实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 21 个渠道的引用在 AMS / HTTP API / 页面中始终以结构化字段存在（`replyTo` 或 `<provider>.quote.v1`），出站引用按平台能力编码，不再用文本兜底。

**Architecture:** 新增 `packages/shared/quote.js` 统一引用段形状与文本化函数；服务端在发送前解析被引用消息，目标不支持原生 `replyTo` 时把它转换为 `<provider>.quote.v1` custom 段；各 provider 在出站段转换里把引用段编码为平台可发送的引用块；页面识别任意 `*.quote.v1` 段并渲染为引用块。

**Tech Stack:** Node ≥ 22.18 / ESM / `node:test` / `node:assert/strict`；零运行时依赖。

**Spec:** [docs/ams-v1-quote-display-design.md](../ams-v1-quote-display-design.md)（含 §0.3 追加验收口径）、[docs/ams-v1-protocol.md](../ams-v1-protocol.md) §8/§9。

## Global Constraints

- 零运行时依赖；不引入第三方库。
- 引用在 AMS / HTTP API / 页面必须是结构化字段：`replyTo` 或 `<provider>.quote.v1` custom 段；禁止只以普通文本正文表示引用。
- 平台不支持原生引用时，服务端转换为 custom 段并记录 transformation；provider 不得静默丢弃引用段，也不得返回 `UNSUPPORTED_SEGMENT` 表示「不支持引用」。
- 平台只接受文本的渠道，线上编码为固定格式引用块（`「引用 张三」原文`），但 AMS 段仍是 `custom`，API 与页面仍是引用块。
- `messageId` / `nativeId` 拿不到就拒收，不编造。
- 测试放各包 `tests/`，不碰网络、不需要凭据；provider 用现有假平台。
- 中文注释与文档，英文标识符。
- 提交前跑受影响测试与 `node --test --test-force-exit` 全量门。
- 不修改协议 Schema 文件：`custom` schema 是既有机制，`<provider>.quote.v1` 满足现有命名规则。

## Review Focus

- **引用目标不在当前会话 / 已被删除**：发送必须返回 400，不能把内部 ID 当平台 ID 发出去（引到错误消息）。
- **引用我们自己发出的消息**：平台 ID 只在 attempts 里；必须用 `platformMessageId`，不能用 `messageId` 或 commandId。
- **引用 + 附件同时发送**：引用块必须在正文之前，媒体照常发送，顺序不能颠倒。
- **provider 未声明 quote schema 却收到引用**：发送前返回 422 `UNSUPPORTED_CAPABILITY`，不得静默发一条普通消息。
- **入站没有引用数据的渠道收到带 quote 字样的未知字段**：不得伪造 `replyTo`，按原有未知字段处理。

---

## 范围外（另立计划，不在本计划内）

设计文档 §7 的以下项不属于本次「引用」改造，保持现状：

- Q4 `extensions` 折叠区、Q5 降级提示、Q7 `card.blocks` / `custom.payload` 展开、Q8 缩略图与 caption；
- Q9 `native` 媒体按需取回（`openim` / `douyin` / catbus）；
- 设计文档 P5 的真机取证与平台接口补充。

本计划只关闭 Q1（qqbot 103）、Q2（wechat_ipad 引用块渲染）、Q3（fallbackText / 文本降级）、Q6（Web 引用入口）与 Q11（能力显式声明）。

---

## File Structure

- Create: `packages/shared/quote.js` — 引用段构造、schema 判断、引用块文本。
- Create: `packages/shared/tests/quote.test.mjs` — 共享函数契约。
- Create: `packages/cli/tests/quote-contract.test.mjs` — 21 渠道引用能力契约。
- Modify: `packages/store-sqlite/index.js` — `findQuotedMessage` 返回出站平台消息 ID。
- Modify: `packages/server/src/inbox.js` — 引用目标解析与 `replyTo → custom` 转换。
- Modify: `packages/server/public/index.html`、`app.js`、`style.css` — 引用入口与引用块渲染。
- Modify: `packages/provider-qqbot/index.js` + tests — 103 入站引用、出站引用编码。
- Modify: 其余 20 个 provider 的出站段转换与能力声明（按任务分组）。
- Modify: `packages/server/tests/inbox-api.test.mjs`、`static-ui.test.mjs`。
- Modify: `docs/ams-v1-channel-mapping.md` §2.1/§4；`docs/channel-task-progress.md`；设计文档状态。

---

### Task 1: 共享引用契约

**Files:**
- Create: `packages/shared/quote.js`
- Test: `packages/shared/tests/quote.test.mjs`

**Interfaces:**
- Produces:
  - `QUOTE_SCHEMA_SUFFIX = '.quote.v1'`
  - `quoteSchemaFor(providerId: string): string` — `wechat_ipad` → `wechat-ipad.quote.v1`
  - `isQuoteSchema(schema: string): boolean` — 匹配 `/\.quote\.v\d+$/`
  - `createQuoteSegment({ providerId, senderName, text }): CustomSegment`
  - `quoteSegmentsText(segments: Segment[]): string` — 按顺序拼接所有引用段的引用块文本
  - `quoteBlockText(segment: Segment, { max = 120 } = {}): string` — `「引用 张三」原文`

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuoteSegment, isQuoteSchema, quoteBlockText, quoteSchemaFor, quoteSegmentsText } from '../quote.js';

test('quoteSchemaFor 把下划线换成连字符', () => {
  assert.equal(quoteSchemaFor('wechat_ipad'), 'wechat-ipad.quote.v1');
  assert.equal(quoteSchemaFor('wecom'), 'wecom.quote.v1');
});

test('isQuoteSchema 接受任意 .quote.vN', () => {
  assert.equal(isQuoteSchema('wechat-ipad.quote.v1'), true);
  assert.equal(isQuoteSchema('qqbot.quote.v2'), true);
  assert.equal(isQuoteSchema('qqbot.ark.v1'), false);
});

test('createQuoteSegment 生成合法 custom 段并截断正文', () => {
  const segment = createQuoteSegment({ providerId: 'wecom', senderName: '张三', text: 'x'.repeat(600) });
  assert.equal(segment.type, 'custom');
  assert.equal(segment.platform, 'wecom');
  assert.equal(segment.schema, 'wecom.quote.v1');
  assert.equal(segment.payload.senderName, '张三');
  assert.equal(segment.payload.text.length, 500);
  assert.ok(segment.payload.text.endsWith('…'));
  assert.match(segment.fallbackText, /^「引用 张三」/);
});

test('quoteBlockText 无昵称时只写引用标记', () => {
  const segment = createQuoteSegment({ providerId: 'xianyu', senderName: '', text: '原文' });
  assert.equal(quoteBlockText(segment), '「引用」原文');
  assert.equal(quoteBlockText(segment, { max: 4 }), '「引用」原文');
});

test('quoteSegmentsText 只拼接引用段并保持顺序', () => {
  const a = createQuoteSegment({ providerId: 'xianyu', senderName: 'A', text: '一' });
  const b = createQuoteSegment({ providerId: 'xianyu', senderName: 'B', text: '二' });
  assert.equal(quoteSegmentsText([a, { type: 'text', text: '正文' }, b]), '「引用 A」一「引用 B」二');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test packages/shared/tests/quote.test.mjs`
Expected: FAIL，`quote.js` 不存在或导出缺失。

- [ ] **Step 3: 实现 `packages/shared/quote.js`**

实现要求：
- `createQuoteSegment` 的 `description` 固定为 `引用消息：被引用消息的发送者与原文，用于在目标平台生成引用块`。
- `payload` 只放 `senderName` 与截断后的 `text`；不复制 segments/media，避免跨 connection 的 native 引用进入 payload。
- `fallbackText` 由 `quoteBlockText` 生成。
- `quoteSegmentsText` 只处理 `segment.type === 'custom' && isQuoteSchema(segment.schema)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test packages/shared/tests/quote.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/shared/quote.js packages/shared/tests/quote.test.mjs
git commit -m "feat: add shared structured quote helpers"
```

---

### Task 2: 服务端引用解析与 replyTo → custom 转换

**Files:**
- Modify: `packages/store-sqlite/index.js:869-890`（`findQuotedMessage`）
- Modify: `packages/server/src/inbox.js:167-325`（`send`）
- Test: `packages/server/tests/inbox-api.test.mjs`

**Interfaces:**
- Consumes: `createQuoteSegment`, `quoteSchemaFor`, `isQuoteSchema`（Task 1）。
- Produces:
  - `findQuotedMessage(...)` 额外返回 `platformMessageId`（出站消息为 attempts 里的平台 ID，入站为 `null`）。
  - `send` 行为：`replyTo` 缺 `nativeMessageId` 时自动解析；目标不支持 `replyTo.mode` 时转换为 `<provider>.quote.v1` 段，入队 payload 中 `replyTo` 为 `undefined`、`segments[0]` 是引用段。

- [ ] **Step 1: 写失败测试**

在 `packages/server/tests/inbox-api.test.mjs` 新增 5 条：

```js
test('AMS：Web 引用只传内部 ID 时补齐平台 ID 与 fallbackText', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: true, thread: true, passive: false };
  provider.outbound = {
    async send() { return { ok: true }; },
    async sendText() { return { ok: true }; },
  };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const inbox = await ctx.client.request('GET', '/api/inbox');
    const [conversation] = inbox.json.conversations;
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: 'msg-1', mode: 'quote' },
        idempotencyKey: 'quote-resolve-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.replyTo.nativeMessageId, 'msg-1');
    assert.match(command.payload.replyTo.fallbackText, /^> Peer: 你好/);
  } finally {
    await ctx.cleanup();
  }
});
```

说明：`seedInbound` 的 `messageId` 是平台 `nativeId`，store 内部 ID 需从 `GET /api/conversations/:id/messages` 取；测试里用 `messages.find((m) => m.nativeId === 'msg-1').messageId` 替换上面的 `'msg-1'`。

```js
test('AMS：引用自己发出的消息使用 attempts 的平台消息 ID', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: true, thread: true, passive: false };
  provider.outbound = { async send() { return { ok: true }; }, async sendText() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    const seeded = seedInbound(ctx, { userId: login.json.user.id });
    const conversation = ctx.store.getConversationById({ tenantId: 'default', conversationId: seeded.conversationId });
    const queued = ctx.store.enqueueCommand({
      tenantId: 'default',
      botAppId: 'test',
      idempotencyKey: 'out-quote-1',
      action: 'message.send',
      target: { connectionId: conversation.connectionId, conversationId: conversation.id },
      payload: { segments: [{ type: 'text', text: '我发出的消息' }] },
      outboundMessage: {
        text: '我发出的消息',
        segments: [{ type: 'text', text: '我发出的消息' }],
        senderId: login.json.user.id,
        senderName: '我',
      },
    });
    ctx.store.claimOutbox({ tenantId: 'default', limit: 10 });
    ctx.store.completeAttempt({ commandId: queued.commandId, ok: true, platformMessageId: 'platform-9001' });
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const outbound = messages.find((message) => message.direction === 'outbound');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: outbound.messageId, mode: 'quote' },
        idempotencyKey: 'quote-outbound-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.replyTo.nativeMessageId, 'platform-9001');
  } finally {
    await ctx.cleanup();
  }
});

test('AMS：目标不支持原生引用时转换为 custom 引用段', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text', 'custom'] });
  provider.capabilities.reply = { quote: false, thread: false, passive: false };
  provider.capabilities.custom = ['http.quote.v1'];
  provider.outbound = { async send() { return { ok: true }; }, async sendText() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-custom-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.replyTo, undefined);
    assert.equal(command.payload.segments[0].type, 'custom');
    assert.equal(command.payload.segments[0].schema, 'http.quote.v1');
    assert.equal(response.json.transformations[0].field, 'replyTo');
  } finally {
    await ctx.cleanup();
  }
});
```

```js
test('AMS：引用目标不在会话内返回 400', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: true, thread: true, passive: false };
  provider.outbound = { async send() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: 'no-such-message', mode: 'quote' },
        idempotencyKey: 'quote-missing-1',
      },
    });
    assert.equal(response.status, 400, response.text);
    assert.equal(response.json.code, 'INVALID_INPUT');
  } finally {
    await ctx.cleanup();
  }
});
```

```js
test('AMS：渠道未声明引用 schema 时返回 422', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text'] });
  provider.capabilities.reply = { quote: false, thread: false, passive: false };
  provider.outbound = { async send() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        text: '收到',
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-noschema-1',
      },
    });
    assert.equal(response.status, 422, response.text);
    assert.equal(response.json.code, 'UNSUPPORTED_CAPABILITY');
  } finally {
    await ctx.cleanup();
  }
});
```

```js
test('AMS：引用段排在附件之前', async () => {
  const provider = fakeProvider({ id: 'http', accounts: ['local'], sendSegments: ['text', 'custom', 'image'] });
  provider.capabilities.reply = { quote: false, thread: false, passive: false };
  provider.capabilities.custom = ['http.quote.v1'];
  provider.outbound = { async send() { return { ok: true }; } };
  const ctx = await startApp({ providers: [provider] });
  try {
    const login = await signIn(ctx);
    seedInbound(ctx, { userId: login.json.user.id });
    const [conversation] = (await ctx.client.request('GET', '/api/inbox')).json.conversations;
    const messages = (await ctx.client.request('GET', `/api/conversations/${conversation.id}/messages`)).json.messages;
    const target = messages.find((message) => message.nativeId === 'msg-1');
    const response = await ctx.client.request('POST', '/api/messages', {
      headers: csrfHeaders(ctx),
      body: {
        conversationId: conversation.id,
        segments: [
          { type: 'image', media: { kind: 'url', url: 'https://example.test/a.png', mime: 'image/png', size: 1024, width: 10, height: 10 } },
          { type: 'text', text: '看图' },
        ],
        replyTo: { messageId: target.messageId, mode: 'quote' },
        idempotencyKey: 'quote-order-1',
      },
    });
    assert.equal(response.status, 202, response.text);
    const { command } = ctx.store.getCommand({ tenantId: 'default', commandId: response.json.commandId });
    assert.equal(command.payload.segments[0].schema, 'http.quote.v1');
    assert.equal(command.payload.segments[1].type, 'image');
    assert.equal(command.payload.segments[2].text, '看图');
  } finally {
    await ctx.cleanup();
  }
});
```

同时修改现有测试 `AMS：replyTo 按目标能力保留、显式拒绝或降级为文本`：
- 第一段（`quote` 原生保留）保持不变；
- 第二、三段把目标改为 `seedInbound` 产生的真实消息（`msg-1`），provider 增加 `capabilities.custom = ['http.quote.v1']`；
- 原「thread 不支持 → 422」改为「thread 不支持 → 202 + custom 引用段」；
- 删除 `fallbackPolicy=text` 的文本前缀断言，替换为 `segments[0].schema === 'http.quote.v1'`。
- 提交说明写明覆盖变化：原断言覆盖「降级为文本」；新行为按 §0.3 改为「转换 custom 引用段」，由 Task 10 的矩阵测试补齐全渠道覆盖。

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/server/tests/inbox-api.test.mjs`
Expected: 新用例 FAIL（`nativeMessageId` 缺失 / 仍返回 422 或 text 前缀）。

- [ ] **Step 3: 实现**

`packages/store-sqlite/index.js` — `findQuotedMessage` 返回值增加：

```js
const platformMessageId = row.direction === 'outbound'
  ? (db.prepare(`
      SELECT json_extract(result_json, '$.platformMessageId') AS pid
      FROM attempts WHERE command_id = ? ORDER BY attempt_no DESC LIMIT 1
    `).get(row.native_id)?.pid ?? null)
  : null;
return { id, nativeId, direction, senderId, senderName, text, segments, receivedAt, platformMessageId };
```

`packages/server/src/inbox.js` — 在 `prepareAmsDelivery` 之前加入 `resolveQuote`：
1. `replyTo.nativeMessageId` 已给 → 保持不变（兼容现有 API 调用）。
2. 缺失 → 用 `[replyTo.nativeMessageId, replyTo.messageId]` 依次 `findQuotedMessage`；找不到返回 400 `INVALID_INPUT`。
3. `nativeMessageId = quoted.direction === 'outbound' ? quoted.platformMessageId : quoted.nativeId`；为空返回 400。
4. `fallbackText ??= \`> ${quoted.senderName ?? '对方'}: ${preview}\``，其中 `preview = (quoted.text || deriveText(quoted.segments || [])).slice(0, 80)`，非空才加省略号。
5. 若 `resolvedProvider.capabilities.reply?.[replyTo.mode] !== true`：
   - 需要 `quoted` 快照；若此时 `quoted` 为空，用 `[replyTo.nativeMessageId, replyTo.messageId]` 再查一次，仍找不到 → 422 `UNSUPPORTED_CAPABILITY`（无法构造引用段，不能发普通消息）；
   - `schema = quoteSchemaFor(resolvedProvider.id)`；
   - `capabilities.custom` 不含该 schema → 422 `UNSUPPORTED_CAPABILITY`；
   - `segments = [createQuoteSegment({ providerId: resolvedProvider.id, senderName: quoted.senderName, text: quoted.text }), ...segments]`；
   - `replyTo = null`；
   - `transformations.push({ field: 'replyTo', action: 'downgrade', to: 'custom', schema })`。
6. `fallbackPolicy` 不再负责 `replyTo` 的文本降级；`prepareAmsDelivery` 仍负责段级策略与 custom 校验。

- [ ] **Step 4: 运行确认通过**

Run: `node --test packages/server/tests/inbox-api.test.mjs packages/store-sqlite/tests`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/store-sqlite/index.js packages/server/src/inbox.js packages/server/tests/inbox-api.test.mjs
git commit -m "feat: resolve quote targets and convert unsupported replyTo to custom quote"
```

---

### Task 3: qqbot 入站 103 引用改为 custom 段

**Files:**
- Modify: `packages/provider-qqbot/index.js:119-185`
- Test: `packages/provider-qqbot/tests/provider-qqbot.test.mjs:229-257`

**Interfaces:**
- Consumes: `quoteSchemaFor`（Task 1）。
- Produces: `message_type=103` 且 `msg_elements` 非空时，入站 `segments[0]` 为 `{ type:'custom', platform:'qqbot', schema:'qqbot.quote.v1', payload:{ quotedMessageType, quoted }, fallbackText }`；正文段排在其后。

- [ ] **Step 1: 改写失败测试**

把现有 `qqbot：message_type=103 只引用不发言时读取 msg_elements` 改为断言 custom 段：

```js
assert.equal(messages[0].segments[0].type, 'custom');
assert.equal(messages[0].segments[0].schema, 'qqbot.quote.v1');
assert.deepEqual(messages[0].segments[0].payload.quoted[0], { type: 'text', text: '被引用的内容' });
assert.equal(messages[0].segments[0].payload.quoted[1].type, 'image');
assert.equal(messages[0].segments[0].fallbackText, '被引用的内容[图片]');
assert.equal(messages[0].text, '被引用的内容[图片]');
```

新增带正文用例：

```js
test('qqbot：103 带正文时引用内容与正文都保留', async () => {
  /* content:'收到', message_type:103, msg_elements:[{content:'原文'}] */
  assert.equal(messages[0].segments[0].type, 'custom');
  assert.equal(messages[0].segments[1].type, 'text');
  assert.equal(messages[0].segments[1].text, '收到');
  assert.equal(messages[0].text, '原文收到');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/provider-qqbot/tests/provider-qqbot.test.mjs`
Expected: FAIL（segments[0] 仍是 text）。

- [ ] **Step 3: 实现**

在 `provider-qqbot/index.js` 增加 `quoteSegment(data)`：
- 用 `elementSegments(data)` 得到 `quoted`（文本/图片/ark）；
- `text = deriveText(quoted)`；`payload = { senderName: '', text, quotedMessageType: Number(data?.message_type ?? 103), quoted }`（`text` 与共享契约一致，`quoted` 保留原始元素供以后展开）；
- `fallbackText = text || '[引用]'`；
- `schema: 'qqbot.quote.v1'`、`platform: 'qqbot'`、`description` 中文说明。

`toDraft` 改为：
- `message_type` 为 103 且 `msg_elements` 非空 → `segments = [quoteSegment(data), ...(content ? parseContent(content) : []), ...attachmentsToSegments(data)]`；
- 其它情况保持现状（content 为空时用 `elementSegments` 兜底正文，但 103 已被上面的分支覆盖）。

- [ ] **Step 4: 运行确认通过**

Run: `node --test packages/provider-qqbot/tests/provider-qqbot.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/provider-qqbot/index.js packages/provider-qqbot/tests/provider-qqbot.test.mjs
git commit -m "feat(qqbot): keep 103 quote messages as structured custom segments"
```

---

### Task 4: 页面把任意 `*.quote.v1` 段渲染为引用块

**Files:**
- Modify: `packages/server/public/app.js:1439-1608`（`segmentNode`）
- Modify: `packages/server/public/style.css:720-730`
- Test: `packages/server/tests/static-ui.test.mjs:52-60`

**Interfaces:**
- Consumes: 消息段（来自 Task 2/3/8）。
- Produces: `customQuote(segment): { name, text } | null`；引用段渲染为 `.quote` 块，非引用 custom 保持「平台内容」chip。

- [ ] **Step 1: 写失败测试**

在 `static-ui.test.mjs` 的脚本断言中新增：

```js
assert.ok(script.text.includes('customQuote('));
assert.ok(script.text.includes('quote.v1'));
assert.ok(script.text.includes('payload?.quoteText'));
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/server/tests/static-ui.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现**

`app.js`：
- 增加 `const QUOTE_SCHEMA = /\.quote\.v\d+$/;` 与 `function customQuote(segment)`：
  - `wechat-ipad.quote.v1` → `{ name: payload.quoteUser, text: payload.quoteText }`；
  - 其它 `*.quote.v1` → `{ name: payload.senderName, text: payload.text }`；
  - 缺失时回退 `fallbackText`，再回退 `'引用'`。
- `segmentNode` 的 `custom` 分支先调 `customQuote`：命中则生成 `<div class="quote">`（`quote-name` / `quote-body` 两个 span），不显示「平台内容」chip；未命中走原逻辑。
- 引用块不可点击（无 `dataset.target`），样式沿用 `.bubble .quote`；`style.css` 增加 `.bubble .quote.custom-quote{cursor:default}`。

- [ ] **Step 4: 运行确认通过**

Run: `node --test packages/server/tests/static-ui.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/server/public/app.js packages/server/public/style.css packages/server/tests/static-ui.test.mjs
git commit -m "feat(web): render structured quote segments as quote blocks"
```

---

### Task 5: Web 引用发送入口

**Files:**
- Modify: `packages/server/public/index.html:178-192`
- Modify: `packages/server/public/app.js`（`state`、`renderMessages`、`sendReply`、事件委托）
- Modify: `packages/server/public/style.css`
- Test: `packages/server/tests/static-ui.test.mjs`

**Interfaces:**
- Consumes: `POST /api/messages` 的 `replyTo`（Task 2）。
- Produces:
  - `state.replyTo: { messageId, senderName, text } | null`
  - DOM：`#quote-preview`（输入框上方引用条）、每条消息的 `.quote-action` 按钮。

- [ ] **Step 1: 写失败测试**

`static-ui.test.mjs` 收件箱结构断言增加 `quote-preview`；脚本断言增加：

```js
assert.ok(script.text.includes('quote-action'));
assert.ok(script.text.includes('state.replyTo'));
assert.ok(script.text.includes('replyTo:'));
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/server/tests/static-ui.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现**

- `index.html`：在 `<form id="reply-form">` 内、`attachment-preview` 之前加

```html
<div id="quote-preview" class="composer-quote" hidden>
  <span class="composer-quote-label">正在引用</span>
  <span id="quote-preview-body"></span>
  <button type="button" id="quote-cancel" class="icon-btn" aria-label="取消引用">×</button>
</div>
```

- `app.js`：
  - `state.replyTo = null`；
  - `renderMessages` 为每条消息加 `.quote-action`（点击设置 `state.replyTo`、显示 `#quote-preview`，内容为 `发送者 + messagePreview`）；
  - `#quote-cancel` 清空；
  - `sendReply` 的 body 增加 `...(state.replyTo ? { replyTo: { messageId: state.replyTo.messageId, mode: 'quote' } } : {})`；
  - 发送成功后清空 `state.replyTo`；
  - `openConversation` 切换会话时清空引用状态。
- 引用的 `mode` 固定 `'quote'`：不把 `passive` 当任意消息引用（`qqbot` 的 passive 只指向触发消息），也不在前端猜测平台能力；由服务端按 `capabilities.reply` 决定原生或 custom。

- [ ] **Step 4: 运行确认通过**

Run: `node --test packages/server/tests/static-ui.test.mjs packages/server/tests/inbox-api.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/server/public/index.html packages/server/public/app.js packages/server/public/style.css packages/server/tests/static-ui.test.mjs
git commit -m "feat(web): quote a message from the inbox composer"
```

---

### Task 6: 渠道引用能力契约测试

**Files:**
- Create: `packages/cli/tests/quote-contract.test.mjs`

**Interfaces:**
- Consumes: `assemble`（cli）、`quoteSchemaFor`（shared）。
- Produces: 21 渠道的 `reply` 显式布尔断言；无原生引用的渠道必须声明 `segments.send` 含 `custom` 且 `capabilities.custom` 含 `quoteSchemaFor(id)`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assemble } from '../index.js';
import { quoteSchemaFor } from '../../shared/quote.js';

const config = JSON.parse(readFileSync(new URL('../../../allbot.config.example.json', import.meta.url), 'utf8'));
const channels = () => assemble(config).hub.channels();

test('引用契约：每个渠道显式声明 reply', () => {
  for (const channel of channels()) {
    for (const mode of ['quote', 'thread', 'passive']) {
      assert.equal(typeof channel.capabilities?.reply?.[mode], 'boolean', `${channel.id}.${mode}`);
    }
  }
});

test('引用契约：无原生引用的渠道必须声明结构化引用段', () => {
  for (const channel of channels()) {
    const native = channel.capabilities.reply.quote || channel.capabilities.reply.thread;
    if (native) continue;
    assert.ok(channel.capabilities.segments.send.includes('custom'), `${channel.id} 未声明 custom 出站`);
    assert.ok(
      (channel.capabilities.custom ?? []).includes(quoteSchemaFor(channel.id)),
      `${channel.id} 缺 ${quoteSchemaFor(channel.id)}`,
    );
  }
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/cli/tests/quote-contract.test.mjs`
Expected: FAIL（多数渠道缺 `reply` / custom）。

- [ ] **Step 3: 为各 provider 补齐能力声明**

按下表在每个 provider 的 `capabilities` 增加/修改（`reply` 全为布尔；`custom` 与 `send` 同步）：

| 渠道 | `reply` | `segments.send` 增加 | `custom` 增加 |
| --- | --- | --- | --- |
| `onebot` | 保持 `quote:true` | 已有 `custom` | `onebot.quote.v1` |
| `feishu` | 保持 `quote/thread` | 已有 `custom` | `feishu.quote.v1` |
| `openim` | 保持 `quote:true` | 已有 `custom` | `openim.quote.v1` |
| `http` / `x-*` | 保持三 true | 已有 | 无需（原生） |
| `qqbot` | 保持 `passive:true`，其余 false | `custom` | `qqbot.quote.v1` |
| `wechat_ipad` | `{quote:false,thread:false,passive:false}` | `custom` | `wechat-ipad.quote.v1` |
| `wecom` | 三 false | `custom` | `wecom.quote.v1` |
| `wecom_kf` | 三 false | `custom` | `wecom-kf.quote.v1` |
| `wecom_aibot` | 三 false | `custom` | `wecom-aibot.quote.v1` |
| `dingtalk` | 三 false | `custom` | `dingtalk.quote.v1` |
| `mp` | 三 false | `custom` | `mp.quote.v1` |
| `xianyu` / `taobao` / `xhs` / `jd` | 三 false | `custom` | `<平台>.quote.v1`（catbus 按 meta 生成） |
| `douyin` | 三 false | `custom` | `douyin.quote.v1` |
| `bilibili` | 三 false | `custom` | `bilibili.quote.v1` |
| `kuaishou` | 三 false | `custom` | `kuaishou.quote.v1` |
| `weibo` | 三 false | `custom` | `weibo.quote.v1` |
| `weibo_web` | 三 false | `custom` | `weibo-web.quote.v1` |
| `pinduoduo` | 三 false | `custom` | `pinduoduo.quote.v1` |

- [ ] **Step 4: 运行确认通过**

Run: `node --test packages/cli/tests/quote-contract.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/cli/tests/quote-contract.test.mjs packages/provider-*/index.js
git commit -m "feat: declare explicit reply and quote capabilities for every channel"
```

---

### Task 7: 简单文本发送渠道编码引用块

**Files:**
- Modify: `packages/provider-catbus/index.js`（`outbound.send`）
- Modify: `packages/provider-kuaishou/index.js:238`
- Modify: `packages/provider-douyin/index.js:948`
- Modify: `packages/provider-bilibili/index.js:596`
- Modify: `packages/provider-weibo/src/mapper.js:197`
- Modify: `packages/provider-weibo-web/src/mapper.js:220`
- Modify: `packages/provider-pinduoduo/index.js:89`
- Modify: `packages/provider-wechat-ipad/src/outbound.js:5`
- Modify: `packages/provider-wecom-aibot/index.js:200`
- Test: 各包 `tests/`（沿用现有出站用例文件）

**Interfaces:**
- Consumes: `quoteSegmentsText`（Task 1）。
- Produces: 每个渠道的出站文本以 `quoteSegmentsText(segments)` 开头；媒体段位置不变。

- [ ] **Step 1: 写失败测试（每渠道一条）**

统一断言模板（以 wechat_ipad 为例）：

```js
test('出站：引用段编码为引用块文本', async () => {
  const quote = {
    type: 'custom', platform: 'wechat_ipad', schema: 'wechat-ipad.quote.v1',
    description: '引用消息', payload: { senderName: '张三', text: '原文' }, fallbackText: '「引用 张三」原文',
  };
  const plan = planOutbound({ segments: [quote, { type: 'text', text: '收到' }] });
  assert.equal(plan.text, '「引用 张三」原文收到');
  assert.equal(plan.error, undefined);
});
```

其余渠道按各自出站入口断言最终文本字段：
- catbus：CLI 参数里的消息正文以 `「引用 张三」原文` 开头；
- kuaishou / douyin：bridge `send` 的 `text`；
- bilibili：`bili dm send` 的 stdin 文本；
- weibo / weibo_web：`planOutbound(...).text`；
- pinduoduo：`send_message` 的 `content`；
- wecom_aibot：markdown `content`。
- 另在 `wechat_ipad` 加一条 quote-only 用例：`segments:[quote]` → `plan.text === '「引用 张三」原文'`，不返回 `EMPTY_MESSAGE`。

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/provider-catbus/tests packages/provider-kuaishou/tests packages/provider-douyin/tests packages/provider-bilibili/tests packages/provider-weibo/tests packages/provider-weibo-web/tests packages/provider-pinduoduo/tests packages/provider-wechat-ipad/tests packages/provider-wecom-aibot/tests`
Expected: 各新用例 FAIL（引用段被拒或文本缺引用块）。

- [ ] **Step 3: 实现**

每个出站转换在拼接正文前加：

```js
const quote = quoteSegmentsText(segments);
const text = `${quote}${bodyText}`;
```

- 有媒体时引用块跟着文本段发送；没有文本段时创建一个 `text` 段承载引用块。
- 其它未知 `custom` 段保持原有拒绝/`fallbackText` 行为，不在此任务扩张。
- `wechat_ipad` 的 `planOutbound` 增加 `case 'custom'`：命中 quote schema 时 `text += quoteBlockText(segment)`。

- [ ] **Step 4: 运行确认通过**

Run: 同 Step 2 命令
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/provider-catbus packages/provider-kuaishou packages/provider-douyin packages/provider-bilibili packages/provider-weibo packages/provider-weibo-web packages/provider-pinduoduo packages/provider-wechat-ipad packages/provider-wecom-aibot
git commit -m "feat: encode structured quotes for text-based channels"
```

---

### Task 8: 多段构造渠道编码引用块

**Files:**
- Modify: `packages/provider-qqbot/index.js:576-644`（`sendOutgoing`）
- Modify: `packages/provider-wecom/index.js:843`（出站段转换）
- Modify: `packages/provider-wecom-kf/index.js:942`（出站段转换）
- Modify: `packages/provider-mp/index.js:499`（出站段转换）
- Modify: `packages/provider-dingtalk/index.js:114`（`planTasks`）
- Test: 各包 `tests/`

**Interfaces:**
- Consumes: `quoteSegmentsText`（Task 1）。
- Produces: 引用块进入平台文本字段（qqbot `content`、wecom/kf/mp 文本消息、dingtalk markdown），媒体段与被动回复参数不变。

- [ ] **Step 1: 写失败测试（每渠道一条）**

- qqbot：先发一条入站 C2C 事件建立被动上下文，再 `provider.outbound.send` 带 `[quote, text]`；断言 fetch body `content === '「引用 张三」原文收到'`、`msg_id` 存在、`msg_type === 0`。
- wecom：断言 `msgtype === 'text'` 且 `text.content` 以引用块开头。
- wecom_kf：断言 `msgtype === 'text'` 且 `text.content` 以引用块开头。
- mp：断言客服消息 `text.content` 以引用块开头。
- dingtalk：断言 `planTasks` 的第一个任务 `kind === 'text'`，`text` 以引用块开头并包含正文。
- wecom：新增一条入站测试，回调 XML 里带未知 `<Quote>` 字段时，`messages[0].replyTo === null`（不得伪造引用）。

- [ ] **Step 2: 运行确认失败**

Run: 对应包测试命令
Expected: FAIL（`UNSUPPORTED_SEGMENT` 或缺引用块）。

- [ ] **Step 3: 实现**

- 各渠道把 `custom` quote 段从「未知段」判断中排除，用 `quoteSegmentsText` 生成前缀并拼到文本字段。
- qqbot：`text = quoteSegmentsText(segments) + textFromSegments(非自定义段)`；媒体路径不变。
- dingtalk：`planTasks` 对文本任务使用 markdown 时把引用块放到 `markdown.text` 首行。
- 不要改动各渠道的被动回复/窗口逻辑。

- [ ] **Step 4: 运行确认通过**

Run: `node --test packages/provider-qqbot/tests packages/provider-wecom/tests packages/provider-wecom-kf/tests packages/provider-mp/tests packages/provider-dingtalk/tests`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/provider-qqbot packages/provider-wecom packages/provider-wecom-kf packages/provider-mp packages/provider-dingtalk
git commit -m "feat: encode structured quotes for multi-segment channels"
```

---

### Task 9: 原生引用渠道保持 replyTo 并防御 custom 引用

**Files:**
- Modify: `packages/provider-onebot/index.js:912-1050`（`toOnebotMessage` / `toOnebot12Message`）
- Modify: `packages/provider-feishu/index.js:780-930`（出站段转换）
- Modify: `packages/provider-openim/index.js:388-430`（`buildOutbound`）
- Test: 各包 `tests/`

**Interfaces:**
- Consumes: `quoteSegmentsText`（Task 1）。
- Produces: `replyTo` 路径不变；若显式收到 `<id>.quote.v1` 段，编码为文本引用块而不是拒绝。

- [ ] **Step 1: 写失败测试**

每渠道一条：`outgoing.segments` 只含 quote 段（无 `replyTo`）时，出站结果不返回 `UNSUPPORTED_SEGMENT`，且平台文本/消息包含引用块。onebot 断言生成的段数组里文本以引用块开头；feishu 断言 `content`；openim 断言 `contentType === 101`。

- [ ] **Step 2: 运行确认失败**

Run: `node --test packages/provider-onebot/tests packages/provider-feishu/tests packages/provider-openim/tests`
Expected: FAIL。

- [ ] **Step 3: 实现**

在各自段转换里把 `custom` + `isQuoteSchema` 段转成文本前缀；`replyTo` 分支保持现状（引用段优先由 server 决定，防御路径不影响正常流程）。

- [ ] **Step 4: 运行确认通过**

Run: 同 Step 2
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/provider-onebot packages/provider-feishu packages/provider-openim
git commit -m "feat: keep native replyTo and accept structured quote segments"
```

---

### Task 10: 验收矩阵测试

**Files:**
- Create: `packages/cli/tests/quote-matrix.test.mjs`

**Interfaces:**
- Consumes: 全部 provider（经 `assemble`）、`isQuoteSchema`。
- Produces: 一张 21 渠道验收表，断言每个渠道的出站路径至少满足一种引用形式：原生 `reply.quote/thread`，或 `custom` 含 quote schema；入站引用来源与设计文档 §4 一致（`replyTo`/`custom`/`none`）。

- [ ] **Step 1: 写测试**

```js
const INBOUND = {
  onebot: 'replyTo', feishu: 'replyTo', openim: 'replyTo', http: 'replyTo',
  qqbot: 'custom', wechat_ipad: 'custom',
  dingtalk: 'none', wecom: 'none', wecom_kf: 'none', mp: 'none',
  xianyu: 'none', taobao: 'none', xhs: 'none', jd: 'none',
  douyin: 'none', bilibili: 'none', kuaishou: 'none',
  weibo: 'none', weibo_web: 'none', pinduoduo: 'none', wecom_aibot: 'none',
};
test('引用验收：21 渠道的出站引用形式与入站来源', () => {
  const all = channels();
  assert.equal(all.length, 21);
  for (const channel of all) {
    const native = channel.capabilities.reply.quote || channel.capabilities.reply.thread;
    const structured = (channel.capabilities.custom ?? []).some(isQuoteSchema);
    assert.ok(native || structured, `${channel.id} 既无原生引用也无结构化引用`);
    assert.ok(INBOUND[channel.id] !== undefined, `${channel.id} 未登记入站引用来源`);
  }
});
```

- [ ] **Step 2: 运行确认通过（此时能力已全部声明）**

Run: `node --test packages/cli/tests/quote-matrix.test.mjs`
Expected: PASS。

- [ ] **Step 3: 提交**

```bash
git add packages/cli/tests/quote-matrix.test.mjs
git commit -m "test: pin quote capability matrix for all channels"
```

---

### Task 11: 文档与全量门

**Files:**
- Modify: `docs/ams-v1-channel-mapping.md` §2.1、§4
- Modify: `docs/ams-v1-quote-display-design.md` 状态与「现状」列
- Modify: `docs/channel-task-progress.md`
- Create: `docs/ams-v1/examples/message-custom-quote.json`

- [ ] **Step 1: 更新映射表**

§2.1 回复能力增加「自定义引用段」列：原生 `replyTo` 渠道填 `—`，其余填 `<provider>.quote.v1`；§4 每个渠道补「入站引用来源」与「出站引用编码」。

- [ ] **Step 2: 更新设计文档**

把 §0.1/§4/§7 中已修复项标注「2026-11-26 实现」；`Q1/Q2/Q3/Q6` 改为已关闭或部分关闭；补充出站引用编码口径。

- [ ] **Step 3: 新增黄金样本**

`docs/ams-v1/examples/message-custom-quote.json`：一条含 `custom` 引用段与正文的 AMS 消息，字段与 `packages/shared/quote.js` 输出一致。

- [ ] **Step 4: 更新任务面板**

`docs/channel-task-progress.md` 增加「全渠道结构化引用」行：阶段、证据（测试文件）、下一步（真机验证）。

- [ ] **Step 5: 跑全量测试**

Run: `node --test --test-force-exit`
Expected: 全绿；记录 pass 数到提交说明。

- [ ] **Step 6: 提交**

```bash
git add docs/
git commit -m "docs: record universal structured quote contract and matrix"
```

---

## 验收矩阵（实现完成后逐行核对）

| 渠道 | 入站引用 | 出站引用 | 出站线上形态 |
| --- | --- | --- | --- |
| `onebot` | `replyTo` | `reply.quote` | `reply` 段（11 `id` / 12 `message_id`） |
| `feishu` | `replyTo` | `reply.quote/thread` | `/reply` 端点 |
| `openim` | `replyTo` | `reply.quote` | contentType 114（仅文本正文） |
| `http` / `x-*` | `replyTo` 透传 | 三模式 | `replyUrl` 透传 |
| `qqbot` | `custom qqbot.quote.v1` | `custom` | 被动回复 `content` 引用块 |
| `wechat_ipad` | `custom wechat-ipad.quote.v1` | `custom` | 文本引用块 |
| `wecom` / `wecom_kf` / `mp` / `dingtalk` | 无 | `custom` | 文本/markdown 引用块 |
| `wecom_aibot` | 无 | `custom` | markdown 引用块 |
| `xianyu` / `taobao` / `xhs` / `jd` | 无 | `custom` | 文本引用块 |
| `douyin` / `bilibili` / `kuaishou` | 无 | `custom` | 文本引用块 |
| `weibo` / `weibo_web` / `pinduoduo` | 无 | `custom` | 文本引用块 |

**验收口径**：入站引用只要求平台提供数据时落结构化字段；出站引用要求 21 个渠道全部落到 `replyTo` 或 `<provider>.quote.v1`，API 与页面返回引用块，不以普通文本替代。
