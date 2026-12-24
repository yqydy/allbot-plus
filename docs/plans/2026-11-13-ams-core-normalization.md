# AMS v1 core 归一化实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 `packages/core` 内实现 AMS v1 的消息归一化与校验，让 provider 可以提交 AMS 形状的草稿，由 core 统一校验、推导 `text`、生成标准消息对象。

**Architecture:** 新增独立模块 `packages/core/ams.js`，只做纯函数与校验，不依赖 store/provider/HTTP。`packages/core/index.js` 负责再导出；现有 `normalizeInbound` 完全不动，保证 290 条基线不回归。后续 provider 迁移与页面绑定都复用这个模块。

**Tech Stack:** Node ≥ 22.18、ESM、`node:test`、`node:assert/strict`、`node:crypto`；零运行时依赖。

**Spec:** [docs/ams-v1-protocol.md](../ams-v1-protocol.md)

## Global Constraints

- 零运行时依赖；不引入校验库。
- 中文注释与文档，英文标识符。
- 测试放 `packages/core/tests/`，不碰网络、不需要凭据。
- `messageId` / `nativeId` 必填；拿不到就抛错，不许编造。
- 入站未知段转 `unsupported`；出站未知段拒绝。
- 扩展条目必须带命名空间键与非空 `description`。
- MediaRef 的 `kind` 必须与唯一来源字段一致。
- 现有 290 条测试必须继续全绿。

## Review Focus

- **入站只有 `messageStr` 没有 `segments`**：应合成为单文本段，不能拒收。
- **未知段类型**：应保留为 `unsupported`，不能整条丢弃。
- **媒体同时给 url 与 native**：应拒绝，不能任选一个。
- **扩展键没有命名空间或无 description**：应拒绝。
- **出站出现 `unsupported` 段**：应拒绝。

---

### Task 1: 常量与文本推导

**Files:**
- Create: `packages/core/ams.js`
- Create: `packages/core/tests/ams.test.mjs`

**Interfaces:**
- Produces: `AMS_VERSION`、`SEGMENT_TYPES`、`OUTBOUND_SEGMENT_TYPES`、`DIRECTIONS`、`FALLBACK_POLICIES`、`AmsValidationError`、`deriveText(segments)`。

- [ ] **Step 1: 写失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveText } from '../ams.js';

test('deriveText 按段顺序生成摘要', () => {
  assert.equal(deriveText([
    { type: 'mention', name: '王五' },
    { type: 'text', text: ' 看图' },
    { type: 'image', media: { kind: 'url', url: 'https://e.com/a.png', mime: 'image/png', size: 1, width: 1, height: 1 } },
  ]), '@王五 看图[图片]');
});

test('deriveText 覆盖所有段类型', () => {
  assert.equal(deriveText([{ type: 'mention_all' }]), '@所有人');
  assert.equal(deriveText([{ type: 'file', media: { kind: 'url', url: 'https://e.com/a.pdf', mime: 'application/pdf', size: 1, filename: 'a.pdf' } }]), '[文件: a.pdf]');
  assert.equal(deriveText([{ type: 'unsupported', nativeType: 'x', summary: '[暂不支持]' }]), '[暂不支持]');
});
```

- [ ] **Step 2: 运行测试，确认失败**

Run: `node --test packages/core/tests/ams.test.mjs`
Expected: FAIL，`Cannot find module '../ams.js'`

- [ ] **Step 3: 写最小实现**

```js
export const AMS_VERSION = '1.0';
export const SEGMENT_TYPES = Object.freeze([...]);
export const OUTBOUND_SEGMENT_TYPES = Object.freeze(SEGMENT_TYPES.filter((t) => t !== 'unsupported'));
export const DIRECTIONS = Object.freeze(['inbound', 'outbound', 'system', 'unknown']);
export const FALLBACK_POLICIES = Object.freeze(['reject', 'text', 'drop']);

export function deriveText(segments) {
  return segments.map((segment) => {
    switch (segment.type) {
      case 'text': return segment.text;
      case 'mention': return `@${segment.name ?? segment.userId}`;
      case 'mention_all': return '@所有人';
      case 'image': return '[图片]';
      case 'video': return '[视频]';
      case 'audio': return segment.audioKind === 'music' ? '[音乐]' : '[语音]';
      case 'file': return `[文件: ${segment.filename ?? segment.media?.filename ?? ''}]`;
      case 'sticker': return segment.alt || '[表情]';
      case 'location': return `[位置: ${segment.title ?? `${segment.latitude},${segment.longitude}`}]`;
      case 'link': return segment.title ?? segment.url;
      case 'card': return segment.fallbackText;
      case 'custom': return segment.fallbackText;
      case 'unsupported': return segment.summary;
      default: return '';
    }
  }).join('');
}
```

- [ ] **Step 4: 运行测试通过**

Run: `node --test packages/core/tests/ams.test.mjs`
Expected: PASS

---

### Task 2: 段归一化与校验

- [ ] 写测试：未知类型→`unsupported`；`text` 缺 `text` 抛 `INVALID_SEGMENT`；`mention` 缺 userId/name 抛错；`custom` 缺 `description` 抛错。
- [ ] 实现 `normalizeInboundSegments(segments)`：未知类型替换为 `unsupported`；已知类型校验必填字段；返回新数组。
- [ ] 实现 `validateOutboundSegments(segments)`：空数组或含 `unsupported` 抛 `UNSUPPORTED_SEGMENT`。

### Task 3: 媒体与扩展校验

- [ ] 写测试：
  - `media` 同时有 `url` 和 `native` → `INVALID_MEDIA`；
  - `kind=url` 但 `url` 为 `file:///a.png` → `INVALID_MEDIA`；
  - `native` 缺 `connectionId` → `INVALID_MEDIA`；
  - `image` 缺 `width`/`height` → `INVALID_MEDIA`；
  - 扩展键 `card`（无命名空间）→ `INVALID_EXTENSION`；
  - 扩展缺 `description` → `INVALID_EXTENSION`。
- [ ] 实现 `validateMediaRef(media, { segmentType })` 与 `validateExtensions(extensions)`。

### Task 4: 消息归一化

**Interfaces:**
- Produces: `normalizeAmsMessage({ provider, accountId, draft, conversation, now, createId })`。

- [ ] 写测试：
  - 完整文本消息得到 `protocolVersion/messageId/nativeId/direction/conversation/sender/segments/text/receivedAt`；
  - 缺 `nativeId` → `MISSING_NATIVE_ID`；
  - 只有 `messageStr` → 自动合成 text 段；
  - `isSelf=true` 且无 `direction` → `outbound`；
  - `conversation` 缺 `threadId` → `INVALID_CONVERSATION`。
- [ ] 实现：先归一化段，再校验媒体/扩展，最后按 §5.3 生成 `text`。
- [ ] `receivedAt` 用 `new Date(now()).toISOString()`；`occurredAt` 可缺省。
- [ ] `messageId` 默认 `msg_${randomUUID()}`，允许注入 `createId`。

### Task 5: 出站命令与能力声明

- [ ] 写测试：
  - 合法 `normalizeAmsOutgoing` 返回规范对象；
  - 缺 `idempotencyKey` → `INVALID_OUTGOING`；
  - `fallbackPolicy` 非法 → `INVALID_OUTGOING`；
  - 含 `unsupported` 段 → `UNSUPPORTED_SEGMENT`；
  - `validateAmsCapability` 对合法声明返回 `{ ok: true, problems: [] }`，对 `maxTextLength.unit` 缺失返回问题。
- [ ] 实现 `normalizeAmsOutgoing(input)` 与 `validateAmsCapability(capability)`。

### Task 6: 导出与集成测试

- [ ] `packages/core/index.js` 再导出 AMS 常量与函数。
- [ ] 集成测试：`normalizeAmsMessage` + 现有 `createHub().ingest` 可同时使用，互不影响。
- [ ] 跑 `node --test --test-force-exit`，确认 290 + 新增全绿。

### Task 7: 文档同步

- [ ] `docs/handoff-current-state.md` 包职责补 `core/ams.js`。
- [ ] 在 `packages/core/ams.js` 顶部注明规格路径。

---

## Self-Review

- 规格 §5–§7、§9–§12、§15 均有对应任务。
- 未实现页面绑定与 provider 迁移，属后续 P2/P3。
- 所有错误码在实现中集中定义，测试按错误码断言。
