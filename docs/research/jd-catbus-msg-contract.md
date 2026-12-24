# 京东咚咚（jd）接入取证：官方 API 与 catbus 消息契约

> 用途：`jd` 渠道的协议取证（G1）、实现依据与升级清单。**不是**渠道状态事实源；状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 取证日期：2026-11-14。
> 实现位置：`packages/provider-catbus/src/jd.js` + `packages/provider-catbus/index.js`（一个包注册 5 个平台，京东只是其中一个）。

---

## 1. 结论

1. **官方有京东咚咚/客服 API，但没有对个人自用实例开放的“完整收发”路径。**
   - 商家侧能查到会话与聊天记录（`jingdong.im.out.merchant.*`，仅 POP 商家），但发消息接口 `jingdong.pushChatMessage` / `MessagePushService` 的认证参数是咚咚给 ISV 颁发的 `aspid` / `source` / `accessToken`，不是普通商家开放平台的 `appKey` / `appSecret`。
   - 公开的 `jingdong.dd.chatgroup.sendTextMessage` 是群组消息（错误码里有“用户不是群内成员”），不能当 1:1 客服回复使用。
   - 结论：没有 ISV 资质时，官方只能做“读”，不能做“回”；不实现半条链路。
2. **本渠道采用开源 CLI [catbus](https://github.com/cv-cat/catbus)（MIT）作为进程外适配器。**
   - 它是**买家侧咚咚**：登录账号是买家，`conversation_id` 是商家 `venderId`（京东自营为 `1`），不是买家 pin。
   - 入站 `msg listen`、出站 `msg send --conversation` 都已在上游实现；本项目只做 JSONL ↔ AMS 的翻译。
3. **状态仍是 L1（契约测试）**：没有真实 catbus 登录态与京东账号，未做 L4 真机。官方路线要等 ISV 资质或京东重新开放商家自回复接口。

---

## 2. 官方 API 取证

### 2.1 官方文档入口

| 文档 | 地址 |
|---|---|
| 咚咚消息协议 `chat_message` 4.2 | <https://jos.jd.com/platformdetail?listId=0&itemId=2222> |
| 咚咚 API 分组（宙斯开发者中心） | <https://jos.jd.com/apilist?apiGroupId=53> |
| 京东开放平台 API 调用指南 | <https://help.jd.com/oapihelp/question-460.html> |
| 客服类 API 分类（商家开放平台） | <https://open.jd.com/home/home#/doc/api?apiCateId=32> |

### 2.2 官方接口与可用性

| 接口 | 用途 | 认证/准入 | 对本项目的结论 |
|---|---|---|---|
| `jingdong.im.out.merchant.chatsession.openapi.get` | 查询指定时段会话列表；`appId=im.waiter`、`merchantId=venderId` | 商家开放平台应用；文档写明“仅支持 POP 商家” | 只能读；缺出站，不单独使用 |
| `jingdong.im.out.merchant.chatmessage.openapi.get` | 按 `sid` 查询会话聊天记录 | 同上 | 可读入站；返回 `mid` / `uuid` / `type` / `content` / `url` / `created` / `waiterSend` / `sid` / `xid_buyer` 等字段 |
| `jingdong.pushChatMessage` | ISV 发送咚咚消息 | `aspid`、`source`、`accessToken`、`accessid`，由咚咚颁发 | 普通商家/个人拿不到；不采用 |
| `jingdong.dongdong.packet.josChatMessage.push2` | 同上（push2） | 同上 | 同上 |
| `jingdong.com.jd.dd.open.gw.api.MessagePushService` | 对外发送咚咚协议消息 | 同上 | 同上 |
| `jingdong.dd.chatgroup.sendTextMessage` / `sendImageMessage` / `sendProductMessage` | 群组消息 | JOS 应用 + 群组/商家参数 | 群聊语义，错误码明确“用户不是群内成员”；不能当客服 1:1 回复 |

`chat_message` 4.2 的消息体（官方原文要点）：

```json
{
  "from": { "app": "im.waiter", "pin": "客服 pin", "clientType": "gw" },
  "id": "消息 uuid，非必填",
  "type": "chat_message",
  "to": { "app": "im.customer", "pin": "客户 pin" },
  "ver": "4.2",
  "body": {
    "type": "text | image | voice | template2",
    "chatinfo": { "venderId": "商家 ID" }
  }
}
```

- `text` body：`{ type: "text", content: "..." }`；C 端用户发消息时 `chatinfo.venderId` 必填。
- `image` / `voice` 需要京东云 CDN 地址；`template2` 需要和产品确认模板 `nativeId`。
- 这个协议是**发送端消息体**，不是公开的商家自助发送接口；它必须配合 ISV 的 `MessagePushService` / `pushChatMessage` 使用。

### 2.3 为什么不用官方实现

- 官方完整链路 = 商家开放平台应用（读）+ 咚咚 ISV 凭证（写）。后者需要和咚咚签约/注册应用，不是 `allbot.config.json` 能自助填出来的。
- 只做官方读、不做官方写，会让渠道变成“只能收不能回”，违反统一渠道的出站契约，也会让页面出现必然失败的发送按钮。
- 因此本渠道沿用 catbus；如果将来拿到 ISV 凭证，另立 `provider-jd`（官方模式），不要在本适配器里预埋半成品开关。

---

## 3. 采用的上游

| 项 | 值 |
|---|---|
| 项目 | catbus |
| 地址 | <https://github.com/cv-cat/catbus> |
| 许可 | MIT（以仓库 LICENSE 为准；升级前复核） |
| 京东平台说明 | <https://github.com/cv-cat/catbus/blob/master/docs/platforms/jd.md> |
| 京东上游移植基线 | <https://github.com/cv-cat/JdApis>（catbus `src/platforms/jd/UPSTREAM` 记录 commit） |
| 输出契约 | <https://github.com/cv-cat/catbus/blob/master/AGENTS.md> §6 |
| 类型定义 | <https://github.com/cv-cat/catbus/blob/master/src/core/schemas.ts> |
| 京东归一化 | <https://github.com/cv-cat/catbus/blob/master/src/platforms/jd/web/normalize.ts> |
| 本机登录态 | `~/.catbus/auth/jd/<endpoint>/<account>.json` |

不把 catbus 作为 npm 依赖：Core / Providers 要求零第三方运行时依赖，且 catbus 自带较大的验证码模型。只以子进程调用。

---

## 4. 命令与参数（京东）

```bash
catbus jd msg listen -o jsonl -a <account>
catbus jd msg send <text> --conversation <商家 venderId> -o json -a <account>
catbus jd msg send <text> --item <SKU> -o json -a <account>
catbus jd msg send <text> --order <订单号> -o json -a <account>
```

- **不支持 `--to`**：京东没有按用户 id 发起私信的接口。
- **只支持文本**：`--image` / `--video` 会被上游拒绝（`UNSUPPORTED`，退出码 2）；本适配器在 spawn 前就返回 `UNSUPPORTED_SEGMENT`。
- 回复已有会话固定用 `--conversation <conversation_id>`；`conversation_id` 是商家 `venderId`（自营为 `1`），不是买家 id。
- `--item` 按商品找商家、`--order` 按订单找客服；本适配器当前只回填 `conversation_id`，不接受 UI 侧凭空指定商品/订单。
- `msg send` 会等回执 5 秒；超时只在 stderr 警告“消息可能没有送达”，不抛错。**命令成功 ≠ 对方收到**。

---

## 5. JSONL 输出契约

`msg listen` 每行是一个 `Message`（`-o json` 时外包 `{ ok, data, page, error }` 信封）。

```json
{
  "id": "jd-1",
  "conversation_id": "10086",
  "from": { "id": "shop-waiter-pin", "name": "京东客服", "url": null, "avatar": null },
  "type": "text",
  "text": "请问什么时候发货？",
  "media": [],
  "created_at": "2026-11-14T10:00:00.000Z"
}
```

系统消息/撤回/会话建立与结束也会输出成 `type=other`：

```json
{
  "id": "jd-2",
  "conversation_id": "10086",
  "from": null,
  "type": "other",
  "text": "会话建立：商家 10086，客服 -",
  "media": [],
  "created_at": "2026-11-14T10:00:01.000Z"
}
```

字段要点：

- `conversation_id` 是商家 `venderId`；京东自营是 `1`。
- `from.id` 是咚咚 pin；`from.name` 是昵称。系统消息 `from` 可能为 `null`。
- `type=other` 是系统事件，不是客户消息；本实现把 `direction` 标成 `system`，不触发自动回复。
- `id` 可能为 `null`；缺失时由 core 拒收，不编造 `messageId`。
- `created_at` 是 ISO 8601，可能为空；为空时由 core 回退到当前时间。
- 入站若出现 `image` / `video` / `card`，本实现仍按 AMS 段解析；**出站能力仍然只有文本**。
- catbus 不带 `is_self`；要识别登录账号自己发出的 echoed 消息，需要在账号配置里填 `selfId`（pin）。不填时按 inbound 处理，不能凭空猜测。

---

## 6. 退出码与错误分类

| code | 退出码 | 本实现 retryable |
|---|---|---|
| `USAGE` / `UNSUPPORTED` / `CONFIRM_REQUIRED` | 2 | 否 |
| `AUTH_REQUIRED` / `AUTH_EXPIRED` | 3 | 否（重新登录 catbus） |
| `NOT_IMPLEMENTED` | 4 | 否 |
| `RISK_CONTROL` | 5 | **否**（连续重试会加重风控） |
| `NETWORK` | 6 | 是 |
| `UPSTREAM` | 7 | 否（要人工看 detail） |

---

## 7. 风险

- 京东风控较严，catbus 上游记录测试账号被封过；`item get` / 评价接口曾被 605 / 403 拦住。
- 私信监听/发送依赖浏览器登录态，登录失效会报 `AUTH_EXPIRED`；不能当成稳定官方 API。
- `msg send` 的回执与“已送达”不等价；不要把命令成功写成 L4 证据。
- 买家侧咚咚只能联系商家客服，不能接收商家后台的买家咨询；需要商家客服工作台请走官方 ISV 路线。

---

## 8. 升级 catbus 时的检查清单

1. 复核 `src/core/schemas.ts` 的 `Message` / `Media` / `UserRef` 字段是否改名。
2. 复核 `src/platforms/jd/web/normalize.ts` 的 `MSG_TYPES`、`chatEvent`、会话 id 来源。
3. 复核 `msg send` 是否仍只支持 `--conversation` / `--item` / `--order`，是否仍拒绝 `--to` 与图片/视频。
4. 复核退出码表；`RISK_CONTROL` 必须保持不可重试。
5. 跑 `node --test --test-force-exit packages/provider-catbus/tests/provider-jd.test.mjs packages/provider-catbus/tests/provider-catbus.test.mjs`。
6. 升级后把真机结果写回 [verification.md](../verification.md)，不要只改代码。
