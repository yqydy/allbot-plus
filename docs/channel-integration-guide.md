# AllBot 渠道总览与对接手册

> **适用版本**：2026-12-16。当前 21 个代码装配渠道：18 个 L4 真机、2 个 L3（`http`、`openim`）、1 个 L1（`taobao_merchant`）。
> **本文定位**：给「要接一个渠道」的人一份统一入口，把渠道清单、配置段、创建步骤、页面绑定、回调要求、验证命令和限制集中在一页；逐渠道细节仍以 `docs/channel-setup/<channel>.md` 为准。
>
> **事实源**（有冲突时以这些为准）：
> - 渠道清单与状态：[channel-matrix.md](channel-matrix.md)
> - 验证等级：[verification.md](verification.md)
> - 任务阶段与阻塞：[channel-task-progress.md](channel-task-progress.md)
> - 字段契约：[allbot.config.example.json](../allbot.config.example.json)
> - 逐渠道创建/字段：[channel-setup/README.md](channel-setup/README.md)
> - 协议与逐渠道映射：[ams-v1-protocol.md](ams-v1-protocol.md)、[ams-v1-channel-mapping.md](ams-v1-channel-mapping.md)
>
> **纪律**：真实凭据只写进 `allbot.config.json`（已 gitignore）；本文只写字段名和占位符，不写真实 Secret / Token / Cookie。

---

## 0. 30 秒总览

| # | 渠道 id | 平台 | 方式 | 状态 | 风险 | 配置段 | 需要公网回调 |
|---|---|---|---|---|---|---|---|
| 1 | `qqbot` | QQ 官方机器人 | official | ✅ L4 | none | `qqbot` | 仅 Webhook 模式 |
| 2 | `wecom_kf` | 微信客服 | official | ✅ L4 | none | `wecomKf` | 是 |
| 3 | `wecom` | 企业微信应用 | official | ✅ L4 | none | `wecom` | 是 |
| 4 | `feishu` | 飞书 | official | ✅ L4 | none | `feishu` | 仅 Webhook 模式 |
| 5 | `dingtalk` | 钉钉 | official | ✅ L4 | none | `dingtalk` | 否（Stream） |
| 6 | `onebot` | QQ 真实号 | protocol | ✅ L4 | high | `onebot` | 否 |
| 7 | `xianyu` | 闲鱼 | cli | ✅ L4 | high | `catbus` | 否 |
| 8 | `taobao` | 淘宝千牛 | cli | ✅ L4 | high | `catbus` | 否 |
| 9 | `xhs` | 小红书 | cli | ✅ L4 | high | `catbus` | 否 |
| 10 | `douyin` | 抖音 | protocol | ✅ L4 | high | `douyin` | 否 |
| 11 | `jd` | 京东咚咚 | cli | ✅ L4 | high | `catbus` | 否 |
| 12 | `http` | 任意系统 | webhook | 🟡 L3 | none | `http` | 否（外部访问需反代） |
| 13 | `bilibili` | B 站私信 | cli | ✅ L4 | high | `bilibili` | 否 |
| 14 | `weibo` | 微博个人机器人 | official | ✅ L4（范围受限） | none | `weibo` | 否 |
| 15 | `weibo_web` | 微博好友私信 | automation | ✅ L4 | high | `weibo.web` | 否 |
| 16 | `wechat_ipad` | 微信 iPad 网关 | protocol | ✅ L4 | high | `wechatIpad` | 否 |
| 17 | `wecom_aibot` | 企业微信智能机器人 | official | ✅ L4 | none | `wecomAibot` | 否（WS） |
| 18 | `openim` | OpenIM Server | protocol | 🟡 L3 | low | `openim` | 否（同机/内网 webhook） |
| 19 | `kook` | KOOK | official | ✅ L4 | none | `kook` | 否（WS） |
| 20 | `wechat_selkies` | 微信桌面版（Selkies） | automation | ✅ L4 | high | `wechatSelkies` | 否 |
| 21 | `taobao_merchant` | 淘宝商家（官方开放平台） | official | 🟡 L1 | none | `taobaoMerchant` | 否 |

> `http` 与 `openim` 是通用接入能力，保留代码和 CLI/API 能力，但**不在 Web 渠道列表展示**。
> `weibo` 的官方 Open IM 只覆盖所有者本人 ↔ @微博龙虾助手，不接收第三方用户私信；好友/互关私信请用 `weibo_web`。
> `doctor` 的 `implemented 21` 是代码装配数；真实等级以 [verification.md](verification.md) 为准。

---

## 1. 通用接入流程

### 1.1 复制并裁剪配置

```bash
cp allbot.config.example.json allbot.config.json
```

只保留要接的配置段，其余删掉。真实配置、数据库、媒体目录都不要入库。

### 1.2 填写凭据

- 字段名以 [allbot.config.example.json](../allbot.config.example.json) 为准。
- 真实值只写进 `allbot.config.json`。
- 不要提交、不要截图外发、不要贴到对话。

### 1.3 体检与启动

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --db ./allbot.db --port 8788
```

浏览器打开 `http://127.0.0.1:8788/`，完成首次初始化/登录后进入收件箱。

### 1.4 在页面绑定账号

左侧「渠道账号」支持四种登录流程：

| kind | 页面行为 | 典型渠道 |
|---|---|---|
| `qr` | 页面显示二维码并轮询扫码结果 | `onebot`、`xianyu`、`xhs`、`jd`、`douyin`、`bilibili`、`wechat_ipad`、`wechat_selkies` |
| `browser` | 页面拉起浏览器登录，自动读取登录态 | `taobao`、`weibo_web` |
| `form` | 表单填写密钥/字段，提交后校验并写回 | `qqbot`、`wecom_kf`、`wecom`、`feishu`、`dingtalk`、`weibo`、`wecom_aibot`、`kook`、`wechat_ipad`（无二维码时） |
| `external` | 只给步骤，用户在平台侧完成后点「检测」 | `openim`、`wechat_selkies`（容器恢复） |

登录成功后服务端会原子写回 `allbot.config.json` 并热加载该渠道，不需要重启 `serve`。重新登录时，已有账号的密钥字段留空表示沿用已保存值。

### 1.5 验证一条消息

```bash
# 查看渠道与账号
node packages/cli/index.js platforms --json
node packages/cli/index.js doctor --config ./allbot.config.json

# CLI 发一条
node packages/cli/index.js send <channel> <account> dm <peerId> "AllBot 对接测试"
```

更直接的验证：用真实平台账号给机器人/账号发一条消息，收件箱出现会话后回复，确认对方收到。

### 1.6 端口与回调地址

| 渠道 | 默认端口 | 默认路径 | 说明 |
|---|---|---|---|
| `wecom_kf` | 8790 | `/wecom-kf` | 需要公网 HTTPS |
| `feishu` | 8791 | `/feishu` | 仅 `mode=webhook` |
| `wecom` | 8792 | `/wecom` | 需要公网 HTTPS |
| `qqbot` | 0（不监听） | `/qqbot` | 仅 `transport=webhook` |
| `http` | 8787 | `/inbound` | 对端 POST；外部访问需反代 |
| `openim` | 8798 | `/openim` | OpenIM Server 能访问 AllBot 即可 |

---

## 2. 逐渠道对接

### 2.1 `qqbot` — QQ 官方机器人

- **状态**：✅ L4；风险 `none`。
- **创建什么**：QQ 开放平台机器人应用。
- **在哪创建**：<https://q.qq.com/> → 应用管理 → 创建机器人应用。
- **拿什么**：`appId`、`appSecret`；Webhook 模式另需 `botSecret`。
- **网络**：`transport=websocket` 主动连出，不需要公网；`transport=webhook` 需要公网 HTTPS。
- **配置**：

```json
{
  "qqbot": {
    "accounts": [{
      "id": "qqbot-main",
      "appId": "<QQ_APP_ID>",
      "appSecret": "<QQ_APP_SECRET>",
      "botSecret": "",
      "sandbox": false,
      "transport": "websocket",
      "allowActive": false,
      "intents": 33554432,
      "port": 0,
      "path": "/qqbot"
    }]
  }
}
```

- **页面绑定**：`form`，重新登录可留空沿用。
- **验证**：私聊机器人发消息 → 收件箱 → 页面回复；群聊需 @ 机器人。
- **限制**：被动回复必须带 `msg_id`；C2C 60 分钟/4 次、群 5 分钟/5 次；主动推送受限；频道删除事件可转撤回，群/C2C 无撤回事件。
- **详细文档**：[qqbot.md](channel-setup/qqbot.md)、[l4-qqbot-runbook.md](l4-qqbot-runbook.md)。

### 2.2 `wecom_kf` — 微信客服

- **状态**：✅ L4；风险 `none`。
- **创建什么**：企业微信企业 + 微信客服账号。
- **在哪创建**：<https://work.weixin.qq.com/> → 应用管理 → 微信客服 → 创建客服账号；<https://kf.weixin.qq.com/> → 开发配置 → 企业内部接入。
- **拿什么**：`corpId`、微信客服 `corpSecret`、回调 `token`、`encodingAesKey`、`openKfId`（`wk` 开头）。
- **网络**：需要公网 HTTPS 回调到 `127.0.0.1:8790`。
- **配置**：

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

- **页面绑定**：`form`。
- **验证**：真实微信客户发消息 → 收件箱 → 页面回复 → 客户微信收到。
- **限制**：只转 `origin=3` 客户消息；48 小时/5 条；`sync_msg` 可拉 3 天；语音只支持 AMR；link 必须带缩略图；撤回事件已接入。
- **详细文档**：[wecom-kf.md](channel-setup/wecom-kf.md)、[l4-wecom-kf-runbook.md](l4-wecom-kf-runbook.md)。

### 2.3 `wecom` — 企业微信自建应用

- **状态**：✅ L4；风险 `none`。
- **创建什么**：企业微信自建应用，开启「接收消息」。
- **在哪创建**：<https://work.weixin.qq.com/> → 应用管理 → 自建 → 创建应用。
- **拿什么**：`corpId`、`corpSecret`、`agentId`、回调 `token`、`encodingAesKey`。
- **网络**：需要公网 HTTPS 回调到 `127.0.0.1:8792`。
- **配置**：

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

- **页面绑定**：`form`。
- **验证**：企业成员发消息 → 收件箱 → 页面回复 → 成员收到。
- **限制**：只收 `MsgType≠event`；文本 2048 字节分片；`60020` 表示出口 IP 不在「企业可信 IP」；无入站撤回事件。
- **详细文档**：[wecom.md](channel-setup/wecom.md)、[l4-wecom-runbook.md](l4-wecom-runbook.md)。

### 2.4 `feishu` — 飞书

- **状态**：✅ L4；风险 `none`。
- **创建什么**：飞书企业自建应用 + 机器人能力 + 事件订阅。
- **在哪创建**：<https://open.feishu.cn/> → 开发者后台 → 创建企业自建应用 → 添加「机器人」→ 事件订阅。
- **拿什么**：`appId`、`appSecret`；加密/回调模式另需 `encryptKey`、`verificationToken`。
- **网络**：`mode=ws` 走官方长连接，不需要公网；`mode=webhook` 需要公网 HTTPS 到 `127.0.0.1:8791`。
- **配置**：

```json
{
  "feishu": {
    "accounts": [{
      "id": "feishu-main",
      "appId": "<FEISHU_APP_ID>",
      "appSecret": "<FEISHU_APP_SECRET>",
      "encryptKey": "",
      "verificationToken": "",
      "mode": "ws",
      "port": 8791,
      "path": "/feishu"
    }]
  }
}
```

- **页面绑定**：`form`。
- **验证**：真实私聊/群聊发消息 → 收件箱 → 页面回复。
- **撤回**：订阅 `im.message.recalled_v1` 后，撤回会显示“已撤回”。
- **限制**：只收 `sender_type=user`；`content` 是 JSON 字符串；文本 150 KB。
- **详细文档**：[feishu.md](channel-setup/feishu.md)、[l4-feishu-runbook.md](l4-feishu-runbook.md)。

### 2.5 `dingtalk` — 钉钉

- **状态**：✅ L4；风险 `none`。
- **创建什么**：钉钉企业内部应用 + 机器人，消息接收模式选 Stream。
- **在哪创建**：<https://open-dev.dingtalk.com/> → 应用开发 → 企业内部应用 → 添加机器人。
- **拿什么**：`clientId`、`clientSecret`、`robotCode`。
- **网络**：Stream 主动连出，不需要公网回调。
- **配置**：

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

- **页面绑定**：`form`。
- **验证**：单聊/群聊 @ 机器人 → 收件箱 → 页面回复。
- **限制**：`sessionWebhook` 会过期，代码会走 OpenAPI 兜底；出站机器人接口不支持原生引用；无入站撤回推送。
- **详细文档**：[dingtalk.md](channel-setup/dingtalk.md)、[l4-dingtalk-runbook.md](l4-dingtalk-runbook.md)。

### 2.6 `onebot` — QQ 真实号

- **状态**：✅ L4；风险 `high`（账号控制类，可能封号）。
- **创建什么**：本机 NapCat / Lagrange 等 OneBot 11 协议端 + QQ 小号。
- **在哪创建**：本机安装协议端；AllBot 只进程外调用，不复制其代码。
- **拿什么**：`wsUrl`、`httpUrl`、`accessToken`（如协议端开启鉴权）。
- **网络**：本机连接，不需要公网。
- **配置**：

```json
{
  "onebot": {
    "launch": {
      "command": "cmd.exe",
      "args": ["/c", "C:\\path\\to\\NapCatShell\\launcher.bat"],
      "cwd": "C:\\path\\to\\NapCatShell",
      "elevate": true,
      "logFile": "temp/napcat/napcat.log"
    },
    "accounts": [{
      "id": "qq-main",
      "version": 11,
      "wsUrl": "ws://127.0.0.1:3001",
      "httpUrl": "http://127.0.0.1:3000",
      "accessToken": "",
      "inbound": { "mode": "ws" }
    }]
  }
}
```

- **页面绑定**：`qr` / 自动启动协议端；NapCat 注入 QQ 需要管理员权限。
- **验证**：QQ 私聊/群聊发消息 → 收件箱 → 页面回复。
- **撤回**：OneBot 11 `group_recall` / `friend_recall` 已映射为 `message.deleted`，真实群撤回 L4。
- **限制**：协议端登录态会过期；建议用小号；`message_sent` 自环已按 `self_id` 过滤。
- **详细文档**：[onebot.md](channel-setup/onebot.md)、[l4-onebot-runbook.md](l4-onebot-runbook.md)。

### 2.7 catbus 四平台：`xianyu` / `taobao` / `xhs` / `jd`

- **状态**：四个渠道均 ✅ L4；风险 `high`。
- **创建什么**：本机安装 [catbus](https://github.com/cv-cat/catbus)（MIT，外部 CLI），逐个平台登录。
- **在哪创建**：catbus 自己的登录流程；登录态保存在 catbus 目录，AllBot 不存 Cookie/密码。
- **安装**：

```bash
npm i -g catbus-cli
catbus --help
```

- **登录**（以 `catbus <platform> --help` 为准）：

```bash
catbus xianyu auth login -a default
catbus xhs auth login -a default
catbus jd auth login -a default
catbus taobao auth login --cookie @taobao-cookie.txt -a default
```

- **配置**（四个平台共用一段）：

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "xianyu-main", "platform": "xianyu", "account": "default" },
      { "id": "taobao-main", "platform": "taobao", "account": "default" },
      { "id": "xhs-main", "platform": "xhs", "account": "default", "selfId": "" },
      { "id": "jd-main", "platform": "jd", "account": "default", "selfId": "" }
    ]
  }
}
```

- **页面绑定**：`xianyu` / `xhs` / `jd` 为 `qr`；`taobao` 为 `browser`。
- **验证**：平台侧发消息 → 收件箱 → 回复。
- **各平台限制**：
  - `xianyu`：私聊，文字/图片；catbus 会跳过会话唤醒，AllBot 用自研唤醒 + `msg history` 补齐；高频拉取会触发滑块，代码自动退避 5 分钟。
  - `taobao`：仅私聊；不支持按用户 `--to` 主动发起；文字/图片。
  - `xhs`：单聊文字；`group:` 群聊只读；图片/视频无 URL 时降级。
  - `jd`：买家侧咚咚；只发文本；不支持 `--to`；完整商家客服链路需 ISV 凭证。
- **撤回**：catbus `type=other` 系统事件不带被撤回消息 ID，暂不支持。
- **详细文档**：[catbus.md](channel-setup/catbus.md)、[xianyu.md](channel-setup/xianyu.md)、[taobao.md](channel-setup/taobao.md)、[xhs.md](channel-setup/xhs.md)、[jd.md](channel-setup/jd.md)。

### 2.8 `douyin` — 抖音

- **状态**：✅ L4；风险 `high`。
- **创建什么**：抖音账号（建议小号）+ `@alemonjs/douyin` bridge 登录态。
- **在哪创建**：本机 `scripts/douyin-bridge`；登录态默认在 `~/.allbot/douyin/accounts`。
- **安装与登录**：

```bash
npm install --prefix scripts/douyin-bridge
node scripts/douyin-bridge/index.mjs login
```

- **配置**：

```json
{
  "douyin": {
    "accounts": [{
      "id": "douyin-main",
      "selfId": "",
      "accountsDir": ""
    }]
  }
}
```

- **页面绑定**：`qr`（bridge `login --force`）。
- **验证**：另一个抖音号发私信 → 收件箱 → 页面回复。
- **限制**：仅私聊；出站文本/图片/文件，视频出站未接入；高频主动发送触发风控。
- **详细文档**：[douyin.md](channel-setup/douyin.md)。

### 2.9 `http` — 任意系统（Web 不展示）

- **状态**：🟡 L3；风险 `none`。保留 CLI/API 能力，但不在 Web 渠道列表显示。
- **创建什么**：不需要平台账号；由对端系统 POST JSON。
- **配置**：

```json
{
  "http": {
    "accounts": [{
      "id": "local",
      "port": 8787,
      "path": "/inbound",
      "token": "",
      "replyUrl": "http://127.0.0.1:8788/reply",
      "directoryUrl": ""
    }]
  }
}
```

- **入站**：`POST http://127.0.0.1:8787/inbound`，字段可用 `id/messageId`、`conversationId/sessionId/chatId`、`from/sender`、`content/text`、`attachments`。
- **出站**：POST 到 `replyUrl`。
- **事件**：body 带 `eventType: "message.deleted"` + `messageRef` 时走事件通道，可标记原消息已撤回。
- **扩展渠道**：`http.channels[]` 可注册独立 `x-*` 渠道并声明自定义能力。
- **详细文档**：[http.md](channel-setup/http.md)。

### 2.10 `bilibili` — B 站私信

- **状态**：✅ L4；风险 `high`。
- **创建什么**：B 站账号 + [bili-cli](https://github.com/kukemc/bili-cli)（MIT，PyPI `bili-agent`）。
- **安装与登录**：

```bash
uv tool install bili-agent
bili auth login
bili auth status --wait 120
```

- **配置**：

```json
{
  "bilibili": {
    "binPath": "bili",
    "env": {},
    "accounts": [{
      "id": "bilibili-main",
      "pollSeconds": 20,
      "backlog": false,
      "markRead": true,
      "includeSelf": false,
      "allowNew": false
    }]
  }
}
```

- **页面绑定**：`qr`。
- **验证**：真实账号发私信 → 收件箱 → 页面回复。
- **限制**：非官方 Web IM，账号与合规风险高；文本 500 字、最多 3 图；默认只能回复联系过你/互关的人；撤回事件不带目标消息 ID，只能显示占位。
- **详细文档**：[bilibili.md](channel-setup/bilibili.md)。

### 2.11 `weibo` — 微博个人机器人（官方 Open IM）

- **状态**：✅ L4，但**仅所有者本人 ↔ @微博龙虾助手**，不接收第三方用户私信；风险 `none`。
- **创建什么**：微博账号私信 **@微博龙虾助手**，发送「连接龙虾」，按回复获取 Open IM `appId` / `appSecret`。
- **配置**：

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

- **页面绑定**：`form`。
- **验证**：所有者本人给 @微博龙虾助手 发消息 → 收件箱 → 回复。
- **限制**：范围仅上述会话；无发送 ACK；入站媒体降级。
- **详细文档**：[weibo.md](channel-setup/weibo.md)。

### 2.12 `weibo_web` — 微博好友私信（网页 Cookie）

- **状态**：✅ L4；风险 `high`。
- **创建什么**：已登录 `weibo.com` 的浏览器 Cookie（含 `SUB` / `SUBP` / `SCF`）。
- **获取**：推荐运行 `npm run weibo-login`（自动拉起浏览器并写 Cookie）；也可手动从开发者工具复制。
- **配置**：

```json
{
  "weibo": {
    "web": {
      "accounts": [{
        "id": "weibo-friends",
        "cookie": "<WEIBO_COOKIE>",
        "uid": "",
        "pollSeconds": 20,
        "includeSelf": false,
        "source": "209678993"
      }]
    }
  }
}
```

- **页面绑定**：`browser`。
- **验证**：好友/互关单聊发消息 → 收件箱 → 页面回复。
- **限制**：仅好友/互关单聊；群聊跳过；2000 字符/块；Cookie 会过期；无官方发送 ACK；`recall_status=1` 会尽量转撤回事件。
- **详细文档**：[weibo-web.md](channel-setup/weibo-web.md)。

### 2.13 `wechat_ipad` — 微信 iPad 网关

- **状态**：✅ L4；风险 `high`。
- **创建什么**：Windows 本机 iPad 协议网关（`vendor/wxipad/stay-windows-amd64.exe`）+ Redis + 已扫码登录的 iPad 微信 + 设备 key。
- **启动**：

```powershell
npm run wxipad-status
npm run wxipad-gateway
```

- **配置**：

```json
{
  "wechatIpad": {
    "autoGenKey": true,
    "keyReuseMs": 600000,
    "accounts": [{
      "id": "wechat-ipad-main",
      "deviceKey": "<设备 KEY>",
      "gatewayBase": "http://127.0.0.1:8099",
      "selfWxid": "",
      "includeSelf": false,
      "reconnectDelaysMs": [15000, 30000, 45000, 60000],
      "pullFallbackMs": 15000
    }]
  }
}
```

- **页面绑定**：`qr`（网关在线自动出二维码）或 `form`（手填设备 key）。
- **验证**：真实微信发消息 → 收件箱 → 页面回复（平台 `ret=0`）。
- **限制**：同一设备 key 只允许一个 WS 消费者；网关与 Redis 必须常驻；无撤回/已读事件；文本上限与频控未核实。
- **详细文档**：[wechat-ipad.md](channel-setup/wechat-ipad.md)、[research/wechat-ipad-gateway.md](research/wechat-ipad-gateway.md)。

### 2.14 `wecom_aibot` — 企业微信智能机器人

- **状态**：✅ L4；风险 `none`。
- **创建什么**：企业微信智能机器人，API 模式 + **使用长连接**。
- **在哪创建**：企业微信客户端 → 工作台 → 智能机器人 → 创建机器人；或管理后台 → 管理工具 → 智能机器人。
- **拿什么**：`botId`、`secret`；`wsUrl` 默认 `wss://openws.work.weixin.qq.com`。
- **配置**：

```json
{
  "wecomAibot": {
    "accounts": [{
      "id": "wecom-aibot-main",
      "botId": "<BOT_ID>",
      "secret": "<SECRET>",
      "wsUrl": "wss://openws.work.weixin.qq.com"
    }]
  }
}
```

- **页面绑定**：`form`，提交时会先建一次 WS 鉴权，成功才写回。
- **验证**：企业成员私聊机器人 → 收件箱 → 页面回复。
- **限制**：群聊只有被 @ 才推送；出站仅文本；官方无入站 ACK / 断线重放；同一机器人只应有一个长连接。
- **详细文档**：[wecom-aibot.md](channel-setup/wecom-aibot.md)。

### 2.15 `openim` — OpenIM Server（Web 不展示）

- **状态**：🟡 L3；风险 `low`。保留 CLI/API 能力，但不在 Web 渠道列表显示。
- **创建什么**：OpenIM Server 实例 + `allbot` 用户 + 管理员 token + webhook 回调。
- **在哪创建**：自建 OpenIM Server（Docker / 二进制）。
- **配置**：

```json
{
  "openim": {
    "apiUrl": "http://127.0.0.1:10002",
    "seqPollMs": 5000,
    "seqInitialLookback": 20,
    "webhook": {
      "host": "127.0.0.1",
      "port": 8798,
      "path": "/openim",
      "token": ""
    },
    "accounts": [{
      "id": "openim-main",
      "userId": "allbot",
      "token": "<ADMIN_TOKEN>",
      "nickname": "AllBot"
    }]
  }
}
```

- **OpenIM 侧**：`config/webhooks.yml` 打开 `afterSendSingleMsg` / `afterSendGroupMsg`，URL 指向 `http://<allbot-host>:8798/openim`。
- **页面绑定**：`external`（在 OpenIM Server 建用户/填 token）。
- **验证**：另一个 OpenIM 用户私聊 `allbot` → 收件箱 → 回复；群聊把 `dm` 换成 `group`。
- **限制**：webhook 可能丢，靠 seq 回补；撤回/已读未映射；出站媒体只支持 URL；OpenIM 是 AGPL-3.0 / 商业双许可，只能进程外调用。
- **详细文档**：[openim.md](channel-setup/openim.md)。

### 2.16 `kook` — KOOK

- **状态**：✅ L4；风险 `none`。
- **创建什么**：KOOK 机器人 + Bot Token。
- **在哪创建**：<https://developer.kookapp.cn/> → 应用 → 机器人；开启频道/私聊消息事件，生成邀请链接把机器人加入服务器。
- **配置**：

```json
{
  "kook": {
    "accounts": [{
      "id": "kook-main",
      "token": "<KOOK_BOT_TOKEN>",
      "baseUrl": "https://www.kookapp.cn"
    }]
  }
}
```

- **页面绑定**：`form`。
- **验证**：私聊机器人或频道发消息 → 收件箱 → 页面回复。
- **限制**：每天 10,000 条/开发者账号；单条 8000 字符；系统/其他机器人消息过滤；出站图片需先上传；无入站撤回事件。
- **详细文档**：[kook.md](channel-setup/kook.md)。

### 2.17 `wechat_selkies` — 微信桌面版（Selkies）

- **状态**：✅ L4；风险 `high`。
- **创建什么**：Docker 容器运行官方微信 Linux + Selkies 桌面 + Pelorus；AllBot 通过只读导出 API 或 UI 大纲入站，通过 Pelorus 出站。
- **准备**：

```bash
npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>
npm run wechat-selkies-status
```

- **配置**：

```json
{
  "wechatSelkies": {
    "runtime": {
      "image": "allbot-wechat-selkies:local",
      "containerName": "allbot-wechat-selkies",
      "httpPort": 39000,
      "httpsPort": 39001,
      "exportPort": 39002,
      "enableExport": true,
      "username": "abc",
      "password": "",
      "shmSize": "1g",
      "restartPolicy": "unless-stopped"
    },
    "accounts": [{
      "id": "wechat-selkies-main",
      "label": "微信桌面版（Selkies）",
      "baseUrl": "http://127.0.0.1:39000",
      "exportUrl": "http://127.0.0.1:39002",
      "pollIntervalMs": 5000,
      "includeSelf": false,
      "chatNameOverrides": {}
    }]
  }
}
```

- **页面绑定**：正常路径无需绑定，`prepare` 后容器在线且微信已登录会自动出账号；容器未登录/换号时页面出二维码或打开容器桌面扫码。
- **验证**：真实微信发消息 → 收件箱 → 页面回复；文本、原生引用、群聊 @、图片均已真机通过。
- **限制**：文件/语音/视频显式拒绝；轮询不是实时；`export` 入站需要容器内数据库密钥，`ui` 模式不需要；同名会话必须用 `chatNameOverrides`；发布镜像不含导出 API，需本地构建或使用含导出 API 的镜像。
- **详细文档**：[wechat-selkies.md](channel-setup/wechat-selkies.md)、[handoff-2026-12-11-wechat-selkies.md](handoff-2026-12-11-wechat-selkies.md)。

### 2.18 `taobao_merchant` — 淘宝商家（官方开放平台）

- **状态**：🟡 L1（代码就绪、待真机）；风险 `none`。
- **定位**：淘宝开放平台官方 API 的只读经营数据渠道：`taobao.shop.get` 店铺探测 + `taobao.trades.sold.increment.get` 订单增量轮询，订单变化映射为 AMS `card` 系统消息。
- **明确限制**：官方不开放买家私信/客服消息收发接口；本渠道出站直接返回 `UNSUPPORTED_CAPABILITY`，不能回复买家。买家私信请继续使用 `taobao`（catbus）。
- **创建什么**：企业主体入驻 [淘宝开放平台](https://open.taobao.com/) → 自研商家（仅天猫）或 ISV 应用 → 申请店铺/订单权限 → OAuth 取得 `sessionKey`。
- **配置**：

```json
{
  "taobaoMerchant": {
    "accounts": [{
      "id": "taobao-merchant-main",
      "appKey": "<TAOBAO_APP_KEY>",
      "appSecret": "<TAOBAO_APP_SECRET>",
      "sessionKey": "<OAUTH_SESSION_KEY>",
      "sellerNick": "",
      "gateway": "https://eco.taobao.com/router/rest",
      "signMethod": "md5",
      "pollIntervalMs": 30000,
      "lookbackMinutes": 60,
      "overlapSeconds": 120
    }]
  }
}
```

- **页面绑定**：`form`（AppKey / AppSecret / SessionKey / 可选店铺昵称与网关）。
- **验证**：契约测试 `node --test --test-force-exit packages/provider-taobao-merchant/tests/provider-taobao-merchant.test.mjs`；真机需真实商家应用验证店铺探测与订单增量同步。
- **限制**：仅订单事件同步；媒体为空；敏感接口可能要求聚石塔内调用；`fields` 与权限以淘宝开放平台控制台为准。
- **详细文档**：[taobao-merchant.md](channel-setup/taobao-merchant.md)、[research/taobao-tmall-official-api.md](research/taobao-tmall-official-api.md)。

---

## 3. 登录方式速查

| 渠道 | 页面登录 kind | 首次绑定必须提供 | 重新登录可否留空 |
|---|---|---|---|
| `onebot` | `qr` / `launch` | 协议端 + QQ 扫码 | 可沿用账号配置 |
| `qqbot` | `form` | AppID + AppSecret | 可留空沿用 |
| `wecom_kf` | `form` | corpId + 客服 Secret + Token + AESKey + openKfId | 可留空沿用 |
| `wecom` | `form` | corpId + Secret + AgentId + Token + AESKey | 可留空沿用 |
| `feishu` | `form` | AppID + AppSecret | 可留空沿用 |
| `dingtalk` | `form` | ClientID + ClientSecret + robotCode | 可留空沿用 |
| `weibo` | `form` | AppID + AppSecret | 可留空沿用 |
| `weibo_web` | `browser` | 微博网页登录 | 重新拉起浏览器 |
| `xianyu` / `xhs` / `jd` | `qr` | catbus 种子配置 + 扫码 | 重新扫码 |
| `taobao` | `browser` | 淘宝网页登录 | 重新拉起浏览器 |
| `douyin` | `qr` | bridge 账号占位 + 扫码 | 重新扫码 |
| `bilibili` | `qr` | bili-cli + 扫码 | 重新扫码 |
| `wechat_ipad` | `qr` / `form` | 网关 + Redis + 设备 key / 扫码 | 重新扫码或沿用 key |
| `wecom_aibot` | `form` | Bot ID + Secret | 可留空沿用 |
| `kook` | `form` | Bot Token | 可留空沿用 |
| `openim` | `external` | OpenIM Server + admin token | 手工改配置 |
| `http` | — | 无账号 | — |
| `wechat_selkies` | 自动 / `qr` / `external` | Docker + 微信登录 | 容器恢复扫码 |
| `taobao_merchant` | `form` | AppKey + AppSecret + SessionKey | 可留空沿用 |

---

## 4. 能力与限制摘要

### 4.1 会话类型

- **私聊 + 群聊**：`qqbot`、`feishu`、`dingtalk`、`onebot`、`http`、`wecom_aibot`（群聊仅被 @ 时推送）、`openim`、`kook`。
- **仅私聊**：`wecom_kf`、`wecom`、`xianyu`、`taobao`、`xhs`（群聊只读）、`douyin`、`jd`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`（单聊/群聊取决于网关）、`wechat_selkies`（单聊/群聊）。
- **只读系统通知**：`taobao_merchant` 以买家为会话展示订单 `card` 系统消息，无出站能力（官方不开放买家私信）。

### 4.2 撤回（`message.deleted`）

| 渠道 | 支持情况 |
|---|---|
| `onebot` | ✅ 真实群撤回 L4 |
| `feishu` | ✅ `im.message.recalled_v1`（假平台 L1） |
| `wecom_kf` | ✅ `user_recall_msg` / `servicer_recall_msg`（假平台 L1） |
| `qqbot` | ◐ 仅频道删除事件（假平台 L1） |
| `weibo_web` | ◐ 轮询到 `recall_status=1` 时投递（L1） |
| `http` / `x-*` | ✅ 入站 `eventType: "message.deleted"` 透传 |
| 其余渠道 | ✗ 平台没有可关联原始消息的入站撤回信号，详见 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §4.15 |

### 4.3 媒体与引用

- 全渠道结构化引用：见 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §2.1。
- 媒体入站/出站能力：见 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §3、§5。
- 页面支持图片、视频、音频、文件、链接、位置、表情、卡片与引用块渲染；平台不支持的段会明确降级或返回 `UNSUPPORTED_SEGMENT`，不静默吞掉。

---

## 5. 运行与排查

### 5.1 常用命令

```bash
node packages/cli/index.js platforms --json
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --db ./allbot.db --port 8788
node packages/cli/index.js send <channel> <account> dm <peerId> "text"
npm run progress    # 渠道进度面板 http://127.0.0.1:8795/
```

### 5.2 常见问题

| 现象 | 优先检查 |
|---|---|
| `doctor` 渠道数少 | 是否复制了配置、是否只保留了需要的段 |
| `wecom_kf` 收不到 | 回调 URL/Token/AESKey、`openKfId` 是否 `wk` 开头、公网 HTTPS |
| `wecom` 报 `60020` | 出口 IP 是否加入「企业可信 IP」 |
| 飞书收不到 | `mode` 与事件订阅方式是否一致（`ws` / `webhook`） |
| 钉钉回复失败 | `sessionWebhook` 是否过期，应用权限是否足够 |
| QQ 群/C2C 发不出去 | 是否在被动回复窗口内，是否带 `msg_id` |
| catbus 风控 | 停止连续重试，等待风控解除 |
| 页面能收不能回 | 渠道是否声明出站能力、段类型是否支持、Outbox 失败原因 |
| 微信 iPad 收不到 | 网关 8099、Redis 6379、设备 key、单 WS 消费者 |
| wechat_selkies 无入站 | Docker 容器、导出 API、数据库密钥或改用 `ui` 模式 |
| `http`/`openim` 页面看不到 | 这是预期行为：Web 列表隐藏，CLI/API 仍可用 |

---

## 6. 文档索引

- 逐渠道创建/字段：[channel-setup/README.md](channel-setup/README.md)
- 首次绑定引导：[channel-setup/first-bind-guide.md](channel-setup/first-bind-guide.md)
- 渠道账号接入契约：[account-connection.md](account-connection.md)
- 渠道矩阵（唯一事实源）：[channel-matrix.md](channel-matrix.md)
- 验证台账：[verification.md](verification.md)
- 任务面板与阻塞：[channel-task-progress.md](channel-task-progress.md)
- AMS 协议：[ams-v1-protocol.md](ams-v1-protocol.md)
- 逐渠道映射：[ams-v1-channel-mapping.md](ams-v1-channel-mapping.md)
- 复用与许可登记：[reuse-registry.md](reuse-registry.md)
