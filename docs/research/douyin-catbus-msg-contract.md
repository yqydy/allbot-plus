# 抖音私信接入取证：官方状态与 catbus 消息契约

> **已被取代（2026-11-14）**：`douyin` 当前实现已迁移到 `@alemonjs/douyin` SDK + `scripts/douyin-bridge`，见 [douyin-sdk-integration.md](douyin-sdk-integration.md)。本文保留 catbus 入站契约、WebSocket bug 与出站不投递的真机取证，作为历史记录与升级参考。
>
> 用途：`douyin` 渠道的协议取证（G1）与升级依据。**不是**渠道状态事实源；状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 取证日期：2026-11-14。
> 实现位置：`packages/provider-catbus/index.js`（一个包注册 5 个平台，抖音只是其中一个）。

---

## 1. 官方路线结论

| 路线 | 结论 | 依据 |
|---|---|---|
| 企业号私信 `enterprise.im`（`douyin_im`） | ⛔ **新申请已关闭**，只能维持存量应用；本机无可用凭据 | 公告 300《移动/网站应用的私信群聊能力下线/回收公告》（2025-04-14） |
| 小程序主动私信（企业主体小程序） | 🟡 官方仍在维护，但要求「已上线企业主体小程序 + 同主体抖音企业机构账号」，不是普通抖音号的私信入口 | 「小程序主动私信能力」文档 |
| 抖音号私信（个人/企业号日常私信） | ❌ 没有对普通开发者的官方收发 API | 同上；私信 scope 新增已停止 |

公告 300 的要点（官方公告页）：

- 2025-04-14 起停止私信/群聊相关 scope 的新增申请与开放。
- 近 90 天无调用的存量应用当日起回收；有调用的自 2025-05-19 起分批回收。
- 涉及 `im.direct_message`、`im.customer.message`、`im.message_card`、`im.multimedia_message`、`im.recall_message`、`enterprise.im` 等。

因此本渠道不采用官方 API，改用开源 CLI **catbus**（MIT）作为进程外适配器。若将来官方重新开放、或接入方有企业主体小程序，另立 provider，不复用本实现。

---

## 2. 采用的上游

| 项 | 值 |
|---|---|
| 项目 | catbus |
| 地址 | <https://github.com/cv-cat/catbus> |
| npm 包 | `catbus-cli`（`bin: catbus`） |
| 已核对版本 | **0.3.0**（`npm view catbus-cli version license repository.url` → `0.3.0` / `MIT` / `git+https://github.com/cv-cat/catbus.git`） |
| Node 要求 | `^22.22.2 \|\| ^24.15.0 \|\| >=26.0.0`（本机 22.23.1 满足） |
| 许可 | MIT（以仓库 LICENSE 为准；升级前复核） |
| 抖音平台说明 | <https://github.com/cv-cat/catbus/blob/master/docs/platforms/douyin.md> |
| 输出契约 | <https://github.com/cv-cat/catbus/blob/master/AGENTS.md> §6 |
| 类型定义 | <https://github.com/cv-cat/catbus/blob/master/src/core/schemas.ts> |
| 本机登录态 | `~/.catbus/auth/douyin/<endpoint>/<account>.json`（含 bd-ticket-guard 私钥） |

不把 catbus 作为 npm 依赖：它自带约 115 MB 模型，且本项目要求 Core / Providers 零第三方运行时依赖。只以子进程调用。

---

## 3. 命令与参数（抖音）

```bash
catbus douyin msg listen -o jsonl -a <account>
catbus douyin msg send <text> --conversation <id> [--image <path|url>] [--video <path|url>] [--file <path|url>] [--share <id|url>] -o json -a <account>
```

- 收件人三选一：`--to <user>` / `--conversation <id>` / `--item <item>`；`--to` 与 `--item` 可同时用。
- 本实现固定用 `--conversation`：入站 `conversation_id` 原样回填，避免 `--to` 的 sec_uid 解析差异。
- 发视频必须同时给 `--image` 作封面。
- `--file` ≤ 10 MB。
- `--share` 支持作品、用户、任意 http(s) 链接（普通链接按网页卡片发送）。
- 会话 ID 形如 `0:1:<uid>:<uid>`，是平台私有串，不是用户 ID。
- 仅私聊；`msg list/history/read/revoke/delete` 仍为 `NOT_IMPLEMENTED`。

已用 `catbus-cli@0.3.0` 的 `douyin msg send --help` / `douyin msg listen --help` 实测核对（2026-11-14）：

```text
catbus douyin msg send [text] [--to|--conversation|--item] [--image（可重复）] [--video] [--file（≤10MB）] [--share]
catbus douyin msg listen [--duration 600|10m|1h]   # 输出 Message，持续 jsonl
两个命令都标注：端 web ✓ / app planned / pc planned；登录：需要
```

> `--image` 可重复：一条消息多张图必须逐个传。实现用数组收集所有 image 段，不保留最后一张。

---

## 4. JSONL 输出契约

`msg listen` 每行是一个 `Message`（`-o json` 时外包 `{ ok, data, page, error }` 信封）。

```json
{
  "id": "消息 id",
  "conversation_id": "0:1:uid-a:uid-a",
  "from": {
    "id": "sec_uid",
    "name": "昵称",
    "url": "https://www.douyin.com/user/<sec_uid>",
    "avatar": "https://.../avatar.jpg"
  },
  "type": "text | image | video | card | other",
  "text": "文本或 null",
  "media": [
    {
      "id": "媒体 id 或 null",
      "type": "image | video | audio",
      "url": "https://... 或 null",
      "width": 720,
      "height": 1280,
      "duration": 12.5
    }
  ],
  "created_at": "2026-11-14T10:00:00.000Z"
}
```

字段要点：

- `duration` 单位是**秒**，入站映射时转 `durationMs`。
- `width` / `height` / `url` / `id` 可能为 `null`；不能把 `null` 塞进 AMS 的整数校验。
- `created_at` 可能是 `null`；本实现回退到当前时间（由 core 填）。
- `type=card` 没有独立卡片结构，本实现把整条消息放进 `payload`，`text` 作 `fallbackText`。
- `type=other` 映射为 AMS `unsupported` 段，仍入库，不吞消息。

`msg send` 成功时 `data` 同样是 `Message`；本实现取 `data.id` 作为 `platformMessageId`。

---

## 5. 退出码与错误分类

| code | 退出码 | 本实现 retryable |
|---|---|---|
| `USAGE` / `UNSUPPORTED` / `CONFIRM_REQUIRED` | 2 | 否 |
| `AUTH_REQUIRED` / `AUTH_EXPIRED` | 3 | 否 |
| `NOT_IMPLEMENTED` | 4 | 否 |
| `RISK_CONTROL` | 5 | **否**（连续重试会加重风控） |
| `NETWORK` | 6 | 是 |
| `UPSTREAM` | 7 | 否（要人工看 detail） |

---

## 6. 风险

- 写操作需要 cookie **同一次登录**的 bd-ticket-guard `ticket` / `ts_sign` / 私钥；只有 Cookie 的导入会被本地拦截为 `AUTH_REQUIRED`。
- 私信属于设备风控（`x-tt-session-dtrait`）端点。catbus 自己标注：点赞/收藏/评论/私信/直播发言**尚未真机验证**；失败可能导致登录态被踢。
- 建议用小号；不要把本渠道当成稳定官方 API。

---

## 7. 升级 catbus 时的检查清单

1. 复核 `src/core/schemas.ts` 的 `Message` / `Media` / `UserRef` 字段是否改名。
2. 复核 `msg send` 的 `--conversation` / `--image` / `--video` / `--file` / `--share` 是否仍在。
3. 复核退出码表；`RISK_CONTROL` 必须保持不可重试。
4. 跑 `node --test --test-force-exit packages/provider-catbus/tests/`；`fake-catbus-douyin.mjs` 是契约样本，升级后按新契约更新它。
5. 真机升级后把结果写回 [verification.md](../verification.md)，不要只改代码。

---

## 7.1 真机结果（2026-11-14）

账号：测试账号（uid `3430000000000000`），对方 uid `321000000000000`，会话 `0:1:321000000000000:3430000000000000`。

### 入站：成功

`msg listen` 首次运行因 0.3.0 的 WebSocket bug 无限重连：

```text
Do not set `Sec-WebSocket-Protocol` header manually; use the `protocols` option instead.
```

本地补丁（`temp/catbus-local` 副本）把该 header 转成 wreq-js 的 `protocols` 后连接成功，真实收到：

- 「您好」`messageId=7700000000000000001`
- 「BGM」`messageId=7707857549261850147`

### 出站：接口成功但不投递

以下全部返回 `200 OK` 并生成消息 ID，对方（互相关注）**均未收到**：

| 内容 | 方式 | 平台消息 ID |
|---|---|---|
| 收到，抖音接入测试成功 | AllBot Outbox | `122fae53-0ae8-4353-9ebf-e17c3b469041` |
| 抖音回复测试2 | catbus | `ae270652-ec07-411e-9079-f29b898b8fcf` |
| 1 | catbus | `eb434e82-b18f-4d31-a668-ff8c096ce15d` |
| 测试3 | `--to` | `e687f018-00b0-4c61-9111-1bba332418aa` |
| 测试4 | `-v` | `a729ffff-ae5f-4b4c-8986-7552cfc133c6` |
| 链接卡片 | `--share` | `a4e120a9-9a2f-424d-922f-35a201bc2d14` |

对照：同一账号在官方 App 手动发送，对方能收到。`-v` 显示建会话、取 cert、取 identity token、`/v1/message/send` 全部 200。

### 结论

- 入站真机可用；出站被平台静默丢弃，**不满足 L4**。
- 这是 catbus 0.3.0 的两处上游问题：WebSocket header 写法、网页端发送不投递。
- 证据：[output/artifacts/20261114-110900-douyin-l4-attempt/summary.md](../../output/artifacts/20261114-110900-douyin-l4-attempt/summary.md)。
- 运行用的补丁副本：`<用户目录>\catbus-local\node_modules\catbus-cli\dist\core\stream.js`；`allbot.config.json` 可指向这份副本。全局安装保持未修改。上方第 4 节的问题修复后应改回官方包。

### 自消息识别

catbus 会把自己发出的消息回推到 `msg listen`。配置 `accounts[].selfId`（自己的数字 uid）后，provider 会把它标成 `direction: outbound` / `isSelf: true`，避免被当成客户消息触发自动回复。数字 uid 可用 `catbus douyin msg send --to me` 返回的 `0:1:<uid>:<uid>` 确认。

---

## 8. 备选上游（未采用）

本项目要求 Provider 零第三方运行时依赖，且不复制三方代码；因此只考虑「可进程外调用、许可清晰」的上游。

| 项目 | 形态 | 许可 | 未采用原因 |
|---|---|---|---|
| `@alemonjs/douyin` | Node SDK（抖音桌面 IM） | 搜索结果标注 MIT，**需自行复核仓库 LICENSE** | 库形态，需作为运行时依赖或自写子进程包装；本项目不加依赖 |
| `douyin-im`（npm） | Node/TS SDK | 搜索结果未给出明确许可 | 许可不明 |
| `cvv-cat/Douyin_Spider` | Python 逆向 | 仓库未见明确许可；历史文档将其列为不可引用 | 许可与语言栈都不合适 |
| `sanye891/douyin-private-message-tool` | Python | 源码收费，仓库只是销售页 | 不是开源实现 |
| Playwright / MCP 类 | 浏览器自动化 | 各自不同 | 需常驻浏览器，稳定性与资源开销不适合本机底座 |

> 如果将来要换上游，先按 [AGENTS.md](../../AGENTS.md) §7 讨论，再改 provider；不要直接把库塞进依赖。

---

## 9. 来源

- 公告 300：<https://developer.open-douyin.com/announcement/300>
- 企业私信接入方案：<https://open.douyin.com/platform/resource/docs/ability/enterprise-account-open-ability/message-solution/>
- 发私信给用户（`enterprise.im`）：<https://open.douyin.com/platform/resource/docs/openapi/enterprise-open-ability/message-management-enterprise/message-to-user/>
- 线索能力开放（私信不支持新增准入）：<https://partner.open-douyin.com/docs/resource/zh-CN/dop/ability/enterprise-account-open-ability/leads-b2c-im-ability/clue-component-open>
- 小程序主动私信能力：<https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/tutorial/open-capabilities/management/private-domain/auth-private-im>
- 接入 IM 消息收发能力（小程序）：<https://partner.open-douyin.com/docs/resource/zh-CN/mini-app/develop/tutorial/open-capabilities/management/im-messaging-access>
- catbus 能力矩阵：<https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md>
- catbus `Message` / `Media` 类型：<https://github.com/cv-cat/catbus/blob/master/src/core/schemas.ts>
- `@alemonjs/douyin`（备选，许可需复核）：<https://github.com/lemonade-lab/alemonjs>
