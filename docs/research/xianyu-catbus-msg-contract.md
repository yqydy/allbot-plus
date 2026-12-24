# 闲鱼私信接入取证：官方状态与 catbus 消息契约

> 用途：`xianyu` 渠道的协议取证（G1）与升级依据。**不是**渠道状态事实源；状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 取证日期：2026-11-14。
> 实现位置：`packages/provider-catbus/index.js`（一个包注册 5 个平台，闲鱼只是其中一个）。
> 契约测试：`packages/provider-catbus/tests/provider-catbus-xianyu.test.mjs`、假平台 `tests/fake-catbus-xianyu.mjs`。

---

## 1. 官方路线结论

| 路线 | 结论 | 依据 |
|---|---|---|
| 闲鱼普通私信开放 API | ❌ **没有**面向普通卖家的官方收发接口 | 闲鱼开放平台未提供 IM 私信 API；社区实现均基于 Web 端协议 |
| 淘宝开放平台 `alibaba.idle.local.message.send`（闲鱼同城 IM 消息发送） | ◐ **仅发送、仅同城类目、需 ISV 权限**；没有入站、历史、会话管理 | <https://doc.alidayu.com/docs/api.htm?apiId=73775>、<https://r.fuwu.taobao.com/docs/api.htm?apiId=73775> |
| 闲鱼 App / PC 端 | ○ 第三方逆向可做，但官方未开放 | catbus 平台文档：app / pc 端仍为 planned |

因此本渠道不采用官方 API（官方只有受限的发送接口，无法满足收件箱的入站需求），改用开源 CLI **catbus**（MIT）作为进程外适配器。若将来官方开放完整 IM API，另立 provider，不复用本实现。

参考的开源实现（只借鉴协议与设计，不复制代码）：

| 项目 | 许可 | 与 catbus 的关系 | 地址 |
|---|---|---|---|
| catbus | MIT | **本项目采用的上游**；闲鱼实现移植自 XianYuApis | <https://github.com/cv-cat/catbus> |
| XianYuApis | 仓库未声明 LICENSE | catbus 闲鱼的协议来源；只读取证，不复制 | <https://github.com/cv-cat/XianYuApis> |
| xianyu-auto-reply（zhinianboke） | AGPL-3.0 | 仅作行为对照，不可复制 | <https://github.com/zhinianboke/xianyu-auto-reply> |

> AGPL / 无 LICENSE 项目只做进程外调用或只借设计；本项目实际运行的是 MIT 的 catbus 可执行文件。

---

## 2. 采用的上游

| 项 | 值 |
|---|---|
| 项目 | catbus |
| npm 包 | `catbus-cli`（当前验证版本 `0.3.0`） |
| 地址 | <https://github.com/cv-cat/catbus> |
| 许可 | MIT（以仓库 LICENSE 为准；升级前复核） |
| 闲鱼平台说明 | <https://github.com/cv-cat/catbus/blob/master/docs/platforms/xianyu.md> |
| 输出契约 | <https://github.com/cv-cat/catbus/blob/master/AGENTS.md> |
| 类型定义 | <https://github.com/cv-cat/catbus/blob/master/src/core/schemas.ts> |
| 本机登录态 | `~/.catbus/auth/xianyu/<endpoint>/<account>.json`（可用 `CATBUS_HOME` 覆盖） |

不把 catbus 作为 npm 依赖：它自带模型与浏览器依赖，且本项目要求 Core / Providers 零第三方运行时依赖。只以子进程调用。

---

## 3. 安装与登录

```bash
# 1. 安装 CLI（Node >= 22.18；catbus-cli 0.3.0 要求 Node 22/24/26）
npm i -g catbus-cli

# 2. 扫码登录（默认方式）
catbus xianyu auth login -a default

# 或：从已登录的浏览器导入 cookie（需要 unb / _m_h5_tk / cookie2）
catbus xianyu auth login --method cookie --cookie @goofish-cookie.txt -a default

# 3. 确认登录态
catbus xianyu auth status -a default
```

- 登录态由 catbus 自己保存，AllBot 不保存 Cookie、密码或扫码结果。
- cookie 失效后需要重新登录；`auth status` 返回 `logged_in: false` 即失效。
- 风控（验证码、限流、封禁）会以退出码 5 / `RISK_CONTROL` 返回，**不要连续重试**。

---

## 4. 命令与参数（闲鱼）

```bash
catbus xianyu msg listen -o jsonl -a <account>
catbus xianyu msg send <text> --conversation <id> [--image <path|url>] -o json -a <account>
```

- `msg listen`：持续输出 JSONL，每行一条归一化 `Message`；AllBot 按行解析。
- `msg send` 收件人三选一：
  - `--conversation <id>`：发到已有会话；catbus 会在历史里找对方，找不到（对方从没回过）会报错，改用 `--to`。
  - `--to <user> [--item <商品>]`：主动建会话；不带 `--item` 时 catbus 用一个写死的默认商品。
  - `--item <商品>`：取商品详情里的卖家，就这件商品建会话。
- 只能发文字 + 图片；视频返回 `UNSUPPORTED`。
- 会话 ID 是平台私有串，不是用户 ID。
- 仅私聊；没有群聊概念。

---

## 5. JSONL 输出契约（catbus 0.3.0）

```json
{
  "id": "message-id",
  "conversation_id": "47983389096",
  "from": { "id": "2202640918079", "name": "闲鱼买家", "url": "https://www.goofish.com/personal?userId=..." },
  "type": "text | image | card | other",
  "text": "文字或卡片摘要，图片时是 null",
  "media": [{ "id": "img-1", "type": "image", "url": "https://...", "width": 800, "height": 600, "duration": null }],
  "created_at": "2026-11-14T10:00:00.000Z"
}
```

- `type` 只有 `text` / `image` / `card` / `other`；交易卡片归为 `card`，`text` 是摘要。
- `duration` 单位是秒；视频/图片的 `width`/`height` 可能为 `null`。
- 推送里自己发出的消息由 catbus 过滤，不会进入 `msg listen`。

---

## 6. 本项目的映射

| catbus | AllBot / AMS | 说明 |
|---|---|---|
| `conversation_id` | `sessionId` / `sessionKey` | 会话 ID，不是用户 ID |
| `from` | `sender` | `id` 是闲鱼用户 ID，`name` 是提醒标题 |
| `type=text` | `text` 段 | `messageStr` 同文本 |
| `type=image` | `image` 段 | `media.kind=url`，带 `width`/`height` |
| `type=card` | `custom` 段 | `schema=xianyu.card.v1`，`fallbackText` 用摘要 |
| `type=other` | `unsupported` 段 | 仍然入库，页面显示未知类型 |
| `created_at` | `timestamp` | ISO 时间 |
| 出站 `--conversation` | 会话 ID 原样回填 | 避免 `--to` 的用户解析差异 |

---

## 7. 风险与限制

- **高风险**：账号控制类渠道，风控/封号风险自担。
- **实时入站（2026-11-14 真机解决）**：catbus 0.3.0 `msg listen` 只处理带正文的推送；闲鱼新消息先到的是
  `contentType: 8` 的 `sessionArouse`（base64 JSON，含 `sessionId`，不含正文），catbus 的
  `pushedPayloads` 把它当状态推送跳过。AllBot 侧已新增自研 IMPaaS 唤醒监听
  （`packages/provider-catbus/src/xianyu-im.js` + `src/ws.js`）：捕获唤醒里的 `sessionId` 后，再调
  `catbus xianyu msg history <sessionId>` 拉正文并交给 AMS。真实会话 `68900000001` 已验证
  （入站「能打折吗」14:08:11，出站「收到，闲鱼接入测试成功」14:11:34）。
- **⚠ 风控**：连续高频调用 `login.token` / `msg history` 会触发 `FAIL_SYS_USER_VALIDATE`（RGV587 滑块）。
  代码已改为唤醒即拉一次、轮询默认低频、触发风控自动暂停 5 分钟；不要连续重试。需要用户在闲鱼 App/网页
  完成滑块验证后才能恢复。
- **⚠ 唤醒连接**：真机观察到接收账号的闲鱼 App 在线时，服务端会在补发一批历史唤醒后关闭 WebSocket；
  此时实时唤醒不可用。已加 `catbus.accounts[].watchConversations` 配置：对固定会话 ID 按 30 秒
  低频拉历史兜底；会话 ID 来自 `msg history` / 发送结果 / 唤醒日志。`lookbackMs` 可在首次接入时
  回看一小段时间。
- `msg send` 已真机验证一次（`--conversation` 回复成功，平台返回 `4390000000001.PNM`）；风控仍可能随时触发。
- 平台会改版，cookie、签名、WebSocket 帧都可能变；升级 catbus 后必须重新跑 `provider-catbus-xianyu.test.mjs`，并复核 `conversation_id` / `from` / `created_at` / `media` 字段。
- catbus 需要 Node 22+，安装体积较大（含模型/浏览器依赖），但不进入本项目依赖树。

## 8. 复用评估（2026-11-14）

> 结论同步在 [docs/reuse-registry.md](../reuse-registry.md) §3.2；这里记录评估依据。

| 候选 | 许可 / 形态 | 是否覆盖 `sessionArouse` / 历史 | 结论 |
|---|---|---|---|
| [catbus](https://github.com/cv-cat/catbus)（`catbus-cli` 0.3.0；master `dc078b2`，2026-10-06） | MIT，Node CLI，外部进程 | **否**：`pushedPayloads` 仍把 base64 JSON / `sessionArouse` 当状态推送跳过；无 history-on-wake；未找到上游 issue/PR | 继续用于登录/出站/`msg history`；唤醒自研 |
| [@earthchen/xianyu-sdk](https://github.com/EarthChen/xianyu-sdk-ts) 0.4.0 | npm 标 MIT，但 **GitHub 仓库无 LICENSE**；TS SDK，依赖 `ws`/`undici` | 有 `onMessage`/发送；不提 `sessionArouse`/历史；无自动重连 | **不采用**：许可不完整、能力不匹配、引入依赖 |
| [pyxianyu](https://github.com/DoLovya/pyxianyu) | MIT，Python 3.9+ | 有 `XianyuLive` WS、历史/发送；未证明处理 `sessionArouse` | **不采用**：Python runtime + 第二套协议栈，能力与 catbus 重叠 |
| [cv-cat/XianYuApis](https://github.com/cv-cat/XianYuApis) | 仓库无 LICENSE | 有 WS/历史参考 | **仅设计参考，不复制** |
| [zhinianboke/xianyu-auto-reply](https://github.com/zhinianboke/xianyu-auto-reply) | AGPL-3.0 | 有 `sessionArouse` 相关处理参考 | **仅设计参考，不复制** |

**决定**：保留自研 IMPaaS 唤醒（`xianyu-im.js` + `ws.js`）+ catbus `msg history`/出站；无新增依赖、无代码复制。上游 catbus 支持 `sessionArouse`，或出现许可清晰、维护中的 Node 闲鱼 IM SDK 时重新评估。
