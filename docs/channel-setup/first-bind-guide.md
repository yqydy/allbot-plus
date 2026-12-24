# 渠道首次绑定引导手册

> 面向第一次接入渠道的使用者：每个渠道需要准备什么、去哪个网址、按什么顺序操作、最后在 AllBot 页面填什么。
>
> **首次绑定**和**重新登录**不同：首次绑定通常需要在平台创建应用或扫码一次；之后再登录，扫码/浏览器渠道直接点一次，应用类渠道可以留空沿用已保存凭据（见 [channel-login-audit.md](../channel-login-audit.md)）。
>
> 真实密钥只写进本机 `allbot.config.json`（已 gitignore）；不要贴到聊天、文档或截图里。

## 0. 先选你的渠道

| 渠道 | 首次绑定方式 | 需要准备 | 公网 HTTPS 回调 |
|---|---|---|---|
| `qqbot` | 填 AppID + AppSecret | QQ 开放平台机器人应用 | 仅 Webhook 模式需要 |
| `dingtalk` | 填 Client ID + Client Secret | 钉钉企业内部应用 + 机器人 | 不需要（Stream） |
| `feishu` | 填 AppID + AppSecret | 飞书企业自建应用 + 机器人能力 | 不需要（长连接） |
| `wecom` | 填 5 项应用参数 | 企业微信自建应用 | 需要 |
| `wecom_kf` | 填 5 项应用参数 | 微信客服账号 + 自建应用 | 需要 |
| `weibo` | 私信 @微博龙虾助手拿 AppID/AppSecret | 微博账号 | 不需要 |
| `weibo_web` | 点「重新登录」，浏览器登录一次 | 本机 Chrome/Edge + 微博账号 | 不需要 |
| `onebot` | 启动 NapCat + QQ 扫码 | 官方 QQ + NapCat | 不需要 |
| `xhs` / `jd` / `xianyu` | 点「重新登录」扫码 | 对应 App 账号 + catbus | 不需要 |
| `taobao` | 点「重新登录」浏览器登录 | 淘宝账号 + catbus | 不需要 |
| `taobao_merchant` | 填 AppKey + AppSecret + SessionKey | 企业主体 + 淘宝开放平台应用（仅官方店铺/订单同步，无买家私信） | 不需要 |
| `douyin` | 点「重新登录」扫码 | 抖音 App + bridge + `accountsDir` | 不需要 |
| `bilibili` | 点「重新登录」扫码 | B站 App + `bili-agent` | 不需要 |
| `http` | 无平台账号，对接你自己的系统 | 一个能发 HTTP 的服务 | 由你决定 |

**一句话结论**：扫码/浏览器渠道首次绑定就是“点一次 + 平台确认”；企业应用类和微博官方必须在平台创建应用、拿密钥，无法做成纯一键。

---

## 1. QQ 官方机器人（`qqbot`）

**需要准备**：一个 QQ 开放平台账号；机器人应用；把它拉进测试群。

1. 打开 <https://q.qq.com/>，登录并完成开发者/主体认证。
2. 进入「应用管理」→ 创建机器人应用。
3. 在「应用详情 / 开发设置」拿到 **AppID** 和 **AppSecret**（Secret 通常只显示一次，丢了要重置）。
4. 按使用场景订阅事件：
   - 群聊 @ 机器人：`GROUP_AT_MESSAGE_CREATE`
   - 单聊：`C2C_MESSAGE_CREATE`
5. 把机器人拉进 QQ 群；群消息必须 **@机器人** 才会推送。
6. AllBot →「渠道账号」→ `qqbot` → 绑定新账号：
   - `AppID`、`AppSecret` 必填；
   - `BotSecret` 仅 Webhook 模式需要，WebSocket 模式留空。
7. 测试：在群里 @机器人发一条消息。

> 首次绑定必须填两项平台密钥；之后重新登录可以全部留空沿用。WebSocket 模式不需要公网回调。

## 2. 钉钉（`dingtalk`）

**需要准备**：钉钉企业/组织管理员权限；企业内部应用。

1. 打开 <https://open-dev.dingtalk.com/>，登录开发者后台。
2. 「应用开发」→「企业内部应用」→ 创建应用。
3. 添加「机器人」能力；在「凭证与基础信息」拿到 **Client ID**（AppKey）和 **Client Secret**（AppSecret）。
4. 发布应用，把机器人加到群里。
5. AllBot →「渠道账号」→ `dingtalk` → 绑定新账号，填 Client ID / Client Secret；Stream 模式不需要公网回调。
6. 测试：群里 @机器人，或直接单聊机器人。

> 钉钉没有扫码登录；首次必须填两项密钥，重登可留空。单聊主动发送需要 `senderStaffId`，通常要等对方先发一条消息。

## 3. 飞书（`feishu`）

**需要准备**：飞书企业管理员权限；企业自建应用。

1. 打开 <https://open.feishu.cn/>，进入开发者后台。
2. 创建「企业自建应用」。
3. 「凭证与基础信息」拿到 **AppID** 和 **AppSecret**。
4. 开启「机器人」能力；事件订阅选择**长连接**，订阅 `im.message.receive_v1`。
5. 申请权限：至少 `im:message`、`im:chat:readonly`、`contact:contact.base:readonly`（后两项用于群名/昵称）。
6. 创建版本并发布，等管理员审核通过。
7. AllBot →「渠道账号」→ `feishu` → 绑定新账号，填 AppID / AppSecret。
8. 测试：私聊机器人发一条消息。

> 长连接模式不需要公网回调；首次必须填两项密钥，重登可留空。

## 4. 企业微信应用（`wecom`）

**需要准备**：企业微信管理员权限；自建应用；可被平台访问的 HTTPS 回调地址。

1. 打开 <https://work.weixin.qq.com/>，进入管理后台。
2. 「我的企业」→「企业信息」拿到 **CorpID**。
3. 「应用管理」→「自建应用」→ 创建应用，拿到 **AgentId** 和 **Secret**。
4. 应用 →「接收消息」→ 设置 API 接收：
   - 生成 **Token** 和 **EncodingAESKey**；
   - 回调 URL 填 `https://<你的域名>/wecom`（或配置里的 path）。
5. 在「企业可信 IP」里加入 AllBot 所在服务器的公网 IP。
6. AllBot →「渠道账号」→ `wecom` → 绑定新账号，填 5 项；`port`/`path` 可选（默认 8790 / `/wecom`）。
7. 测试：用企业成员给应用发一条消息。

> 回调必须公网 HTTPS；本机开发用 tunnel/反向代理。首次 5 项均必填，重登可留空。

## 5. 微信客服（`wecom_kf`）

**需要准备**：企业微信管理员权限；微信客服账号；可公网访问的 HTTPS 回调。

1. 打开 <https://work.weixin.qq.com/>，进入「微信客服」。
2. 创建/选择一个客服账号，拿到 **openKfId**。
3. 在「应用管理 → 微信客服 → API」拿到 **Secret**；CorpID 同企业信息。
4. 「API 接收消息」生成 **Token** 和 **EncodingAESKey**，配置回调 URL `https://<你的域名>/wecom-kf`。
5. AllBot →「渠道账号」→ `wecom_kf` → 绑定新账号，填 5 项。
6. 测试：用另一个微信给客服账号发消息。

> 平台只允许在客户消息后的 48 小时内回复；回调必须公网 HTTPS。首次 5 项必填，重登可留空。

## 6. 微博官方通道（`weibo`）

**需要准备**：一个微博账号；能私信 @微博龙虾助手。

1. 用你的微博账号私信 **@微博龙虾助手**，发送「连接龙虾」。
2. 按助手回复拿到 **AppID** 和 **AppSecret**。
3. AllBot →「渠道账号」→ `weibo` → 绑定新账号，填两项。
4. 测试：该通道只覆盖**所有者本人 ↔ @微博龙虾助手**，不接收第三方私信；第三方好友私信请用 `weibo_web`。

## 7. 微博网页版好友私信（`weibo_web`）

**需要准备**：本机 Chrome/Edge；一个已登录的微博账号。

1. AllBot →「渠道账号」→ `weibo_web` → 「重新登录」。
2. 页面会拉起浏览器；在浏览器里登录 `weibo.com`。
3. 登录成功后脚本自动抓 Cookie、写入 catbus/配置，无需手动复制。
4. 测试：用另一个微博号给登录账号发私信。

> 每次登录使用临时浏览器 profile，不会复用日常浏览器登录态；没有 Chrome/Edge 时回退到手填 Cookie。

## 8. OneBot / QQ 真实号（`onebot`）

**需要准备**：官方 QQ；NapCat（或 Lagrange）；管理员权限。

1. 按腾讯官方安装包安装 QQ（<https://im.qq.com/pcqq/index.shtml>）。
2. 在项目根目录运行：

   ```bash
   npm run setup:onebot
   ```

   脚本会检测 QQ、下载并校验 NapCat 到仓库外、写入 `launch` 配置。
3. AllBot →「渠道账号」→ `onebot` →「绑定第一个账号」；脚本已配置顶层 `launch` 时会自动请求启动 NapCat，也可以返回列表点「启动协议端」。
4. 在 UAC 弹窗点「是」，页面会显示 NapCat 写出的二维码；用手机 QQ 扫码确认。
5. 状态变为在线后，用另一个 QQ 给机器人发消息测试。

> NapCat 注入 QQ 需要管理员权限；协议端是外部进程，不随仓库分发。首次必须扫码/确认登录，之后可快速登录。提权启动默认隐藏控制台黑框；QQ 主窗口可最小化到托盘，但 QQ/NapCat 进程必须保持运行才能收发。

## 9. B站私信（`bilibili`）

**需要准备**：B站账号；`bili-agent`。

1. 安装 CLI：`uv tool install bili-agent`（或按 [bilibili.md](bilibili.md)）。
2. AllBot →「渠道账号」→ `bilibili` → 「重新登录」。
3. 页面显示二维码，用 B站 App 扫码确认。
4. 测试：用另一个 B站号给登录账号发私信。

> 非官方 Web IM，账号风控风险较高；必须扫码，无法免手机。

## 10. 抖音私信（`douyin`）

**需要准备**：抖音账号；本机 `scripts/douyin-bridge`。`accountsDir` 未配置时会自动使用 `~/.allbot/douyin`。

1. AllBot →「渠道账号」→ `douyin` → 「绑定第一个账号」。
2. 页面显示二维码，用抖音 App 扫码确认。
3. 测试：用另一个抖音号发私信。

> 二次验证（MFA）在非交互 bridge 中会失败；同一时间只允许一个登录流程。需要自定义登录态目录时再填 `douyin.accountsDir`。

## 11. 闲鱼 / 小红书 / 京东 / 淘宝（catbus）

**需要准备**：对应平台账号；本机 `catbus`；`catbus.accounts` 里的种子条目。

1. 安装并确认 `catbus` 可执行（参考 [catbus.md](catbus.md)）。
2. 在 `allbot.config.json` 保留对应平台的种子条目（参考 `allbot.config.example.json`）：

   ```json
   {
     "catbus": {
       "binPath": "catbus",
       "accounts": [
         { "id": "xhs-main", "platform": "xhs", "account": "default" },
         { "id": "jd-main", "platform": "jd", "account": "default" },
         { "id": "xianyu-main", "platform": "xianyu", "account": "default" },
         { "id": "taobao-main", "platform": "taobao", "account": "default" }
       ]
     }
   }
   ```

3. `xhs` / `jd` / `xianyu`：AllBot →「渠道账号」→ 对应渠道 →「重新登录」→ 扫码。
4. `taobao`：点「重新登录」会打开浏览器；登录淘宝后自动抓 Cookie 并导入 catbus。
5. 测试：用买家/另一个账号发消息。

> catbus 四个平台共享一份 CLI 登录态；绑定第二个身份会替换第一个。京东/小红书二维码读取失败时会退化为手动终端登录。

## 12. 通用排查

| 现象 | 先检查 |
|---|---|
| 绑定后状态「未检测」 | 点「检测」；确认密钥没复制错、应用已发布 |
| 出站失败 | 看页面消息气泡的发送状态和错误；确认平台窗口/权限 |
| 入站收不到 | Webhook 渠道检查公网 HTTPS 和回调地址；长连接渠道检查应用事件订阅与权限 |
| 群消息收不到 | QQ 群必须 @机器人；钉钉/企微确认机器人已进群 |
| 企业微信/微信客服收不到 | 本机是否有公网 tunnel；回调 URL 是否与平台一致 |
| 扫码后仍离线 | 确认 AllBot 与协议端在同一台机器，端口 3000/3001 可访问 |

## 13. 相关文档

- 逐渠道配置索引：[README.md](README.md)
- 登录方式审计：[channel-login-audit.md](../channel-login-audit.md)
- 账号接入契约：[account-connection.md](../account-connection.md)
- 渠道进度与验证：[channel-matrix.md](../channel-matrix.md)、[verification.md](../verification.md)
