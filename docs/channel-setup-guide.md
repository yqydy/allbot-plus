# 渠道接入配置手册：创建什么、在哪创建、填到哪里

> **本文件是合并版参考；一渠道一页的正式文档以 [channel-setup/README.md](channel-setup/README.md) 为准。** 新增/修改渠道时请只改 `channel-setup/<channel>.md`，避免两处漂移。
>
> **统一总览与逐渠道对接**：[channel-integration-guide.md](channel-integration-guide.md)（21 个渠道、配置段、创建步骤、页面绑定与验证命令）。

> 用途：每个渠道一页，回答三件事：**要创建一个什么机器人/账号**、**去哪个后台创建**、**把哪些值填到 `allbot.config.json` 的哪一段**。
>
> 事实源：渠道状态以 [channel-matrix.md](channel-matrix.md) 为准，验证等级以 [verification.md](verification.md) 为准，任务阻塞以 [channel-task-progress.md](channel-task-progress.md) 为准。
>
> 纪律：凭据只进 `allbot.config.json`（已 gitignore）；本文只写字段名和占位符，不写真实 Secret / Token / Cookie。
>
> 单渠道单页（每渠道一份，适合按渠道转发/照做）见 [逐渠道接入索引](channel-setup/README.md)。本文是合并版，内容冲突时以 `docs/channel-setup/<channel>.md` 和对应事实源为准。

---

## 0. 先看通用步骤

### 0.1 两套名字

| channel id（代码/页面/CLI） | 配置段名（`allbot.config.json`） | 说明 |
|---|---|---|
| `qqbot` | `qqbot` | 一致 |
| `wecom_kf` | **`wecomKf`** | 下划线变驼峰 |
| `wecom` | `wecom` | 一致 |
| `wecom_aibot` | **`wecomAibot`** | 下划线变驼峰 |
| `feishu` | `feishu` | 一致 |
| `dingtalk` | `dingtalk` | 一致 |
| `onebot` | `onebot` | 一致 |
| `xianyu` / `taobao` / `xhs` / `douyin` / `jd` | **`catbus`** | 五个平台共用一段，用 `accounts[].platform` 区分 |
| `http` | `http` | 一致 |
| `taobao_merchant` | **`taobaoMerchant`** | 淘宝商家（官方开放平台），与 `catbus` 的 `taobao` 并存 |

### 0.2 固定流程

```bash
cp allbot.config.example.json allbot.config.json
# 编辑 allbot.config.json，只保留要接的段，填凭据
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

- `doctor` 的 `implemented 21` 只是**代码装配数**，不代表真机可用；真正 L4 以 [verification.md](verification.md) 为准。
- 需要公网回调的渠道，把平台回调地址指到本机对应端口（见下表）。
- 真实配置、数据库、媒体目录都不入库；换机器时三者一起备份。

### 0.3 本机回调端口

| 渠道 | 默认端口 | 默认路径 | 公网 URL 示例 |
|---|---|---|---|
| `wecom_kf` | 8790 | `/wecom-kf` | `https://你的域名/wecom-kf` |
| `feishu` | 8791 | `/feishu` | `https://你的域名/feishu`（仅 `mode=webhook`） |
| `wecom` | 8792 | `/wecom` | `https://你的域名/wecom` |
| `qqbot` | 0（不监听） | `/qqbot` | 仅 `transport=webhook` 时需要公网 |
| `http` | 8787 | `/inbound` | 对端系统 POST 到本机或反代地址 |

### 0.4 当前状态口径（以事实源为准）

- 已 L4：`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`（以 [verification.md](verification.md) 为准）。
- 代码就绪、待真机：`http`、`openim`、`taobao_merchant`（仅官方店铺/订单同步，不含买家私信）。
- planned / unavailable 的渠道没有配置段，填了也不会启动。

---

## 1. 官方渠道

### 1.1 `qqbot` — QQ 官方机器人

- **状态**：已实现（L4）。风险 `none`。
- **要创建什么**：QQ 开放平台机器人应用。
- **在哪创建**：<https://q.qq.com/> → 应用管理 → 创建机器人应用。
- **需要拿到**：
  - `appId`、`appSecret`：应用详情。
  - `botSecret`：仅 Webhook 模式需要，用于 Ed25519 验签。
- **填到 `allbot.config.json`**：

```json
{
  "qqbot": {
    "accounts": [{
      "id": "qqbot-main",
      "appId": "<QQ_APP_ID>",
      "appSecret": "<QQ_APP_SECRET>",
      "botSecret": "<WEBHOOK_BOT_SECRET 或留空>",
      "sandbox": false,
      "transport": "websocket",
      "allowActive": false,
      "intents": 33554432,
      "port": 0,
      "path": "/qqbot",
      "paths": {
        "group": "/v2/groups/{group_openid}/messages",
        "c2c": "/v2/users/{openid}/messages",
        "guildChannel": "/channels/{channel_id}/messages",
        "guildDm": "/dms/{guild_id}/messages"
      }
    }]
  }
}
```

- **网络**：`transport=websocket` 主动连出，不需要公网；`transport=webhook` 需要公网 HTTPS。
- **限制**：被动回复必须带 `msg_id`；C2C 60 分钟/4 次、群 5 分钟/5 次；主动推送受限。
- **文档**：<https://bot.q.qq.com/wiki/develop/api-v2/>；本机步骤见 [l4-qqbot-runbook.md](l4-qqbot-runbook.md)。

### 1.2 `wecom_kf` — 微信客服

- **状态**：已实现（L4）。风险 `none`。
- **要创建什么**：企业微信企业 + 微信客服账号。
- **在哪创建**：
  1. <https://work.weixin.qq.com/> → 应用管理 → 微信客服 → 创建客服账号。
  2. <https://kf.weixin.qq.com/> → 开发配置 → 企业内部接入 → 开始使用，配置回调。
  3. 客服账号 ID 可在 `kf/account/list` 接口或客服账号详情里查。
- **需要拿到**：
  - `corpId`：企业微信后台 → 我的企业 → 企业信息 → 企业ID（`ww` 开头）。
  - `corpSecret`：微信客服「开发信息」里的 Secret（不是通讯录 Secret）。
  - `token`、`encodingAesKey`：回调配置页自己生成/随机获取。
  - `openKfId`：**API 的 `open_kfid`，`wk` 开头**；客服链接里的 `kfc...` 不是它。
- **填到 `allbot.config.json`**：

```json
{
  "wecomKf": {
    "accounts": [{
      "id": "wecom-kf-main",
      "corpId": "<CORP_ID>",
      "corpSecret": "<微信客服 SECRET>",
      "token": "<回调 TOKEN>",
      "encodingAesKey": "<43 位 ENCODING_AES_KEY>",
      "openKfId": "<wk 开头的 OPEN_KF_ID>",
      "port": 8790,
      "path": "/wecom-kf"
    }]
  }
}
```

- **网络**：需要公网 HTTPS 回调；本地可用 Cloudflare Tunnel / frp / nginx 反代到 `127.0.0.1:8790`。
- **限制**：只转 `origin=3` 客户消息；48 小时/5 条；回调 Token 10 分钟有效；`sync_msg` 可拉 3 天；语音只支持 AMR；link 必须带缩略图。
- **文档**：<https://developer.work.weixin.qq.com/document/path/94670>、<https://developer.work.weixin.qq.com/document/path/96427>；本机步骤见 [l4-wecom-kf-runbook.md](l4-wecom-kf-runbook.md)。

### 1.3 `wecom` — 企业微信自建应用

- **状态**：已实现（L4）。风险 `none`。
- **要创建什么**：企业微信自建应用，并开启接收消息。
- **在哪创建**：<https://work.weixin.qq.com/> → 应用管理 → 自建 → 创建应用；应用详情里拿 `AgentId` 和 `Secret`；在「接收消息 → 设置API接收」里配置 URL/Token/EncodingAESKey。
- **需要拿到**：`corpId`、`corpSecret`、`agentId`、`token`、`encodingAesKey`。
- **填到 `allbot.config.json`**：

```json
{
  "wecom": {
    "accounts": [{
      "id": "wecom-main",
      "corpId": "<CORP_ID>",
      "corpSecret": "<自建应用 SECRET>",
      "agentId": "<AGENT_ID>",
      "token": "<回调 TOKEN>",
      "encodingAesKey": "<43 位 ENCODING_AES_KEY>",
      "port": 8792,
      "path": "/wecom"
    }]
  }
}
```

- **网络**：需要公网 HTTPS 回调；企业微信 5 秒内要响应。
- **限制**：只收 `MsgType≠event`；文本 2048 字节分片；`60020` 表示服务器出口 IP 不在「企业可信 IP」；媒体发送有格式/大小限制。
- **文档**：<https://developer.work.weixin.qq.com/document/path/90236>、<https://developer.work.weixin.qq.com/document/path/90930>；本机步骤见 [l4-wecom-runbook.md](l4-wecom-runbook.md)。

### 1.4 `feishu` — 飞书

- **状态**：已实现（L4）。风险 `none`。
- **要创建什么**：飞书企业自建应用，添加机器人并订阅消息事件。
- **在哪创建**：<https://open.feishu.cn/> → 开发者后台 → 创建企业自建应用 → 添加应用能力「机器人」→ 事件订阅。
- **需要拿到**：`appId`、`appSecret`；`encryptKey`、`verificationToken`（如开启加密/回调）。
- **填到 `allbot.config.json`**：

```json
{
  "feishu": {
    "accounts": [{
      "id": "feishu-main",
      "appId": "<FEISHU_APP_ID>",
      "appSecret": "<FEISHU_APP_SECRET>",
      "encryptKey": "<ENCRYPT_KEY 或留空>",
      "verificationToken": "<VERIFICATION_TOKEN 或留空>",
      "mode": "ws",
      "port": 8791,
      "path": "/feishu"
    }]
  }
}
```

- **网络**：`mode=ws` 走官方长连接，不需要公网；`mode=webhook` 需要公网 HTTPS。
- **限制**：只收 `sender_type=user`；消息 `content` 是 JSON 字符串；文本 150 KB、卡片/富文本 30 KB。
- **文档**：<https://open.feishu.cn/document/>；本机步骤见 [l4-feishu-runbook.md](l4-feishu-runbook.md)。

### 1.5 `dingtalk` — 钉钉

- **状态**：已实现（L4）。风险 `none`。
- **要创建什么**：钉钉开放平台企业内部应用 + 机器人，开启 Stream 模式。
- **在哪创建**：<https://open.dingtalk.com/> → 应用开发 → 企业内部应用 → 创建应用 → 添加机器人 → 消息接收模式选 Stream。
- **需要拿到**：`clientId`（AppKey）、`clientSecret`（AppSecret）、`robotCode`。
- **填到 `allbot.config.json`**：

```json
{
  "dingtalk": {
    "accounts": [{
      "id": "dingtalk-main",
      "clientId": "<DINGTALK_CLIENT_ID>",
      "clientSecret": "<DINGTALK_CLIENT_SECRET>",
      "robotCode": "<ROBOT_CODE>",
      "apiBase": ""
    }]
  }
}
```

- **网络**：Stream 主动连出，不需要公网回调。
- **限制**：回复优先 `sessionWebhook`，过期后走 OpenAPI；Stream 连接要保持在线。
- **文档**：<https://open.dingtalk.com/document/>；本机步骤见 [l4-dingtalk-runbook.md](l4-dingtalk-runbook.md)。

### 1.6 `weibo` — 微博个人机器人

- **状态**：✅ L4 真机（范围受限：仅所有者本人 ↔ @微博龙虾助手，不接收第三方用户私信）。风险 `none`。
- **要创建什么**：用微博账号私信 **@微博龙虾助手**，发送「连接龙虾」，按回复取得 Open IM 的 `appId` / `appSecret`。
- **在哪创建**：微博客户端私信；不需要开放平台应用后台。
- **填到 `allbot.config.json`**：

```json
{
  "weibo": {
    "accounts": [{
      "id": "weibo-main",
      "appId": "<WEIBO_APP_ID>",
      "appSecret": "<WEIBO_APP_SECRET>",
      "tokenUrl": "https://open-im.api.weibo.com/open/auth/ws_token",
      "wsUrl": "wss://open-im.api.weibo.com/ws/stream"
    }]
  }
}
```

- **网络**：WebSocket 主动连出，不需要公网回调。
- **限制**：仅所有者本人 ↔ @微博龙虾助手，不接收第三方用户私信；文本 2000 字符/块；图片/文件出站支持 base64，入站媒体降级 `unsupported`；无发送 ACK。
- **文档**：[channel-setup/weibo.md](channel-setup/weibo.md)、[协议取证](research/weibo-open-im.md)。

### 1.6.1 `weibo_web` — 微博好友私信（网页 Cookie）

- **状态**：✅ L4 真机：自动登录、真实好友入站与出站均已通过。风险 `high`。
- **要创建什么**：不需要创建应用；用已登录 `weibo.com` 的浏览器 Cookie（含 `SUB` / `SUBP` / `SCF`）。
- **获取方式**：运行 `npm run weibo-login`（`scripts/weibo-web-login.mjs`），在打开的 Chrome/Edge 里登录后自动读取并写入 Cookie；也可手动从开发者工具 → Network → Request Headers → `Cookie` 复制。
- **填到 `allbot.config.json`**：

```json
{
  "weibo": {
    "web": {
      "accounts": [{
        "id": "weibo-friends",
        "cookie": "<WEIBO_COOKIE>",
        "pollSeconds": 20,
        "source": "209678993"
      }]
    }
  }
}
```

- **网络**：主动轮询 `api.weibo.com/webim/`，不需要公网回调。
- **限制**：只收好友/互关单聊；群聊跳过；2000 字符/块；图片出站上传后发送，入站仅公开 `pic_infos` URL；无官方发送 ACK；Cookie 会过期。
- **文档**：[channel-setup/weibo-web.md](channel-setup/weibo-web.md)、[协议取证](research/weibo-web-dm.md)。

---

## 2. 协议端

### 2.1 `onebot` — QQ 真实号

- **状态**：已实现（L4）。风险 **high**（账号控制类，可能封号）。
- **要创建什么**：本机运行 NapCat / Lagrange 等 OneBot 11 协议端，并登录 QQ 小号。
- **在哪创建**：本机安装协议端；按其文档启动 WS/HTTP 服务。协议端只作为外部进程调用，不复制其代码。
- **需要拿到**：`wsUrl`（正向 WS）、`httpUrl`（HTTP API）、`accessToken`（如协议端开启鉴权）。
- **填到 `allbot.config.json`**：

```json
{
  "onebot": {
    "accounts": [{
      "id": "qq-main",
      "wsUrl": "ws://127.0.0.1:3001",
      "httpUrl": "http://127.0.0.1:3000",
      "accessToken": "<可选>"
    }]
  }
}
```

- **网络**：本机连接，不需要公网。
- **限制**：协议端登录态会过期；建议用小号；`message_sent` 会收到自己发的消息，已按 `self_id` 过滤。
- **文档**：OneBot 11 规范 <https://github.com/botuniverse/onebot-11>；本机步骤见 [l4-onebot-runbook.md](l4-onebot-runbook.md)。

---

## 3. CLI 逆向：catbus 五平台

> 五个 channel id 共用 `catbus` 配置段。它们不是官方 API，风险 **high**；只作为外部 CLI 调用，不复制 catbus 代码。

### 3.0 catbus 总配置

- **要创建什么**：本机安装 [catbus](https://github.com/cv-cat/catbus)（MIT），并完成各平台登录。
- **在哪创建**：catbus 自己的安装/登录流程，登录态保存在 catbus 目录，不归 AllBot 管。
- **公共配置**：

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "xianyu-main", "platform": "xianyu", "account": "default" },
      { "id": "taobao-main", "platform": "taobao", "account": "default" },
      { "id": "xhs-main", "platform": "xhs", "account": "default", "selfId": "" },
      { "id": "douyin-main", "platform": "douyin", "account": "default" },
      { "id": "jd-main", "platform": "jd", "account": "default", "selfId": "" }
    ]
  }
}
```

可选字段：单个账号可覆盖 `binPath`、`script`。

### 3.1 `xianyu` — 闲鱼

- **要创建什么**：闲鱼账号登录态（catbus）。
- **配置**：`catbus.accounts[]` 中 `platform: "xianyu"`。
- **限制**：私聊；支持文字/图片；catbus 0.3.0 `msg listen` 会跳过会话唤醒，AllBot 用自研唤醒监听 + `msg history` 拉正文；高频拉取触发滑块，代码自动退避 5 分钟。
- **状态**：✅ L4 真机（2026-11-14）。

### 3.2 `taobao` — 淘宝千牛

- **要创建什么**：淘宝/千牛账号登录态（catbus）。
- **配置**：`platform: "taobao"`。
- **限制**：仅私聊；不支持按用户 `--to` 主动发起；只能回复已有会话。
- **状态**：代码就绪（待真机）。

### 3.3 `xhs` — 小红书

- **要创建什么**：小红书账号登录态（catbus）。
- **配置**：`platform: "xhs"`；可选 `selfId` 用于识别群聊里自己发出的消息。
- **限制**：单聊可发文本；`group:` 群聊只读；图片/视频入站无 URL 时降级 `unsupported`。
- **状态**：✅ 已实现（L4，2026-11-14）。证据见 [L4 summary](../output/artifacts/20261114-112223-xhs-l4/summary.md)。

### 3.4 `douyin` — 抖音

- **要创建什么**：抖音账号登录态（catbus）。
- **配置**：`platform: "douyin"`。
- **限制**：仅私聊；支持图片/视频/文件/卡片。
- **状态**：代码就绪（待真机）。

### 3.5 `jd` — 京东咚咚

- **要创建什么**：京东买家账号 + catbus 登录态（买家侧咚咚）。
- **配置**：`platform: "jd"`。
- **限制**：买家侧商家客服私聊；不支持 `--to`；只发文本；完整商家客服收发需京东 ISV 资质。
- **状态**：已实现（L4）。2026-11-14 真实入站 + AllBot 出站往返通过，证据见 [L4 summary](../output/artifacts/20261114-114253-jd-l4/summary.md)。

---

## 4. 通用 webhook

### 4.1 `http` — 任意系统

- **状态**：代码就绪（L3 真进程 E2E）。风险 `none`。
- **要创建什么**：不需要机器人/账号；由对端系统向 AllBot POST JSON。
- **在哪配置**：本机 `allbot.config.json`。
- **配置**：

```json
{
  "http": {
    "accounts": [{
      "id": "local",
      "port": 8787,
      "path": "/inbound",
      "token": "<可选>",
      "replyUrl": "http://127.0.0.1:8788/reply"
    }]
  }
}
```

- **入站**：`POST http://127.0.0.1:8787/inbound`，字段可用 `id/messageId`、`conversationId/sessionId/chatId`、`from/sender`、`content/text`、`attachments`。
- **出站**：POST 到 `replyUrl`，body 带 `conversationId/text/segments`。
- **网络**：本机监听；如对端在外部，需要反代或隧道。

---

## 5. planned / unavailable：现在没有配置段

> `bilibili` 已从 planned 迁出并完成 **L4**：复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT，扫码登录 + `dm watch/send`），真实账号「测试账号」完成私信入站与出站，配置见 [channel-setup/bilibili.md](channel-setup/bilibili.md)，证据见 [L4 summary](../output/artifacts/20261114-175223-bilibili-l4/summary.md)，风险见 [research/bilibili-web-im-contract.md](research/bilibili-web-im-contract.md)。

以下渠道**填了也不会启动**，因为 `packages/planned/` 只登记、不实现。它们没有 `allbot.config.json` 配置段。

| channel id | 状态 | 现在缺什么 / 为什么不能接 | 将来要准备什么 |
|---|---|---|---|

---

## 6. 常见坑（先看这里再排查）

| 现象 | 原因 | 处理 |
|---|---|---|
| `doctor` 只显示 7 个渠道 | 没有 `allbot.config.json` | 复制示例配置 |
| 配置了 `wecom_kf` 却没启动 | 配置段名写成 `wecom_kf` | 改成 `wecomKf` |
| `wecom_kf` 收不到消息 | 回调 URL/Token/AES 不对，或没有公网 HTTPS | 用 `GET` 验证回调；确认 `open_kfid` 是 `wk...` |
| `wecom` 报 `60020` | 服务器出口 IP 不在企业可信 IP | 在自建应用详情里加 IP |
| 飞书收不到 | `mode` 与平台事件订阅方式不一致 | 长连接用 `ws`，回调用 `webhook` |
| 钉钉回复失败 | `sessionWebhook` 过期 | 实现会走 OpenAPI 兜底；检查应用权限 |
| catbus 只启动一部分 | 五个平台都写在 `catbus.accounts` | 检查 `platform` |
| 页面能收不能回 | 渠道未实现出站/段类型不支持 | 看页面 422 或 Outbox 失败原因 |

更多坑与验证等级见 [channel-onboarding-guide.md](channel-onboarding-guide.md) 和 [verification.md](verification.md)。
