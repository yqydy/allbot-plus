# 逐渠道接入配置索引

> 每个渠道一份：**要创建什么、在哪里创建、要拿到哪些值、AllBot 怎么填、怎么验证**。
> **统一总览与逐渠道对接**：[channel-integration-guide.md](../channel-integration-guide.md)（21 个渠道、配置段、创建步骤、页面绑定与验证命令）。
> 渠道状态以 [channel-matrix.md](../channel-matrix.md) 为准；验证等级以 [verification.md](../verification.md) 为准。
> 字段契约以根目录 `allbot.config.example.json` 为准；真实凭据只写进 `allbot.config.json`（已 gitignore，绝不入库、不贴到对话）。
>
> **第一次接入先看**：[首次绑定引导手册](first-bind-guide.md)——按渠道列出需要准备什么、去哪个网址、第 1/2/3 步怎么操作。

| # | 渠道 | 状态 | 要创建什么 | 在哪创建 | 文档 |
|---|---|---|---|---|---|
| 1 | `qqbot` | ✅ L4 真机 | QQ 官方机器人 | [QQ 开放平台](https://q.qq.com/) | [qqbot.md](qqbot.md) |
| 2 | `wecom_kf` | ✅ L4 真机 | 企业微信客服账号 + 自建应用 | [企业微信管理后台](https://work.weixin.qq.com/) | [wecom-kf.md](wecom-kf.md) |
| 3 | `wecom` | ✅ L4 真机 | 企业微信自建应用 | [企业微信管理后台](https://work.weixin.qq.com/) | [wecom.md](wecom.md) |
| 4 | `feishu` | ✅ L4 真机 | 飞书企业自建应用 + 机器人能力 | [飞书开放平台](https://open.feishu.cn/) | [feishu.md](feishu.md) |
| 5 | `dingtalk` | ✅ L4 真机 | 钉钉企业内部应用 + 机器人（Stream） | [钉钉开放平台](https://open-dev.dingtalk.com/) | [dingtalk.md](dingtalk.md) |
| 6 | `onebot` | ✅ L4 真机 | QQ 小号 + NapCat / Lagrange 协议端 | 本机安装协议端 | [onebot.md](onebot.md) |
| 7 | `xianyu` | ✅ L4 真机 | 闲鱼账号 + catbus 登录态 | 本机 catbus | [xianyu.md](xianyu.md) |
| 8 | `taobao` | ✅ L4 真机 | 淘宝账号 + 浏览器 Cookie（catbus Cookie 登录） | 本机 catbus | [taobao.md](taobao.md) |
| 9 | `xhs` | ✅ L4 真机 | 小红书账号 + catbus 登录态 | 本机 catbus | [xhs.md](xhs.md) |
| 10 | `douyin` | ✅ 真机可用（L4） | 抖音账号 + `@alemonjs/douyin` 登录态 | 本机 `scripts/douyin-bridge` | [douyin.md](douyin.md) |
| 11 | `jd` | ✅ L4 真机 | 京东买家账号 + catbus 登录态 | 本机 catbus | [jd.md](jd.md) |
| 12 | `http` | 🟢 可用（L3 收口） | 无平台账号；由任意系统 POST 进来 | 你自己的系统 | [http.md](http.md) |
| 13 | `bilibili` | ✅ L4 真机 | bili-cli（扫码登录，非官方 Web IM，风险高） | `uv tool install bili-agent` | [bilibili.md](bilibili.md) |
| 14 | `weibo` | ✅ L4 真机（仅所有者 ↔ 龙虾助手） | 微博账号 + 私信 @微博龙虾助手 获取 Open IM `appId`/`appSecret` | 微博开放平台 Open IM | [weibo.md](weibo.md) |
| 15 | `weibo_web` | ✅ L4 真机（好友入站 + 出站） | 已登录 `weibo.com` 的浏览器 Cookie（含 `SUB`/`SUBP`/`SCF`）；可用 `npm run weibo-login` 自动获取 | 浏览器自动登录或开发者工具 → Network → Request Headers | [weibo-web.md](weibo-web.md) |
| 16 | `wechat_ipad` | ✅ L4 真机 | 本机 iPad 协议网关 + Redis + 已扫码登录的 iPad 微信 + 设备 key | 本机 `stay-windows-amd64.exe`（默认 `127.0.0.1:8099`） | [wechat-ipad.md](wechat-ipad.md) |
| 17 | `wecom_aibot` | ✅ L4 真机 · 页面可绑定 | 企业微信智能机器人（API 模式 + 使用长连接；Bot ID / Secret） | 企业微信客户端 → 工作台 → 智能机器人 → 创建机器人；或管理后台 → 管理工具 → 智能机器人 | [wecom-aibot.md](wecom-aibot.md) |
| 18 | `openim` | 🟢 可用（L3 收口） | OpenIM Server + 用户 token + webhook 回调 | 自建 OpenIM Server（Docker / 二进制） | [openim.md](openim.md) |
| 19 | `kook` | ✅ L4 真机 | KOOK 机器人 + Bot Token | [KOOK 开发者中心](https://developer.kookapp.cn/) | [kook.md](kook.md) |
| 20 | `wechat_selkies` | ✅ L4 真机 · 文本/引用/图片/群 @ | Docker + 官方微信 Linux 容器 + 镜像 | 本机 Docker Desktop/Engine | [wechat-selkies.md](wechat-selkies.md) |
| 21 | `taobao_merchant` | 🟡 代码就绪（L1） | 淘宝开放平台应用（企业主体 + AppKey / AppSecret / SessionKey；官方不开放买家私信） | [淘宝开放平台](https://open.taobao.com/) | [taobao-merchant.md](taobao-merchant.md) |

> catbus 四平台（`xianyu` / `taobao` / `xhs` / `jd`）共用安装、登录与风控说明见 [catbus.md](catbus.md)；`douyin` 已迁到 `@alemonjs/douyin` SDK。
>
> ⛔ **当前运行阻塞**：`wecom_kf` / `wecom` 已通过 L4，但长期运行需要固定公网 HTTPS（当前为临时隧道）。阻塞详情见 [channel-task-progress.md](../channel-task-progress.md)。

## 通用步骤

1. 复制配置：`cp allbot.config.example.json allbot.config.json`。
2. 只保留要接的配置段，按对应渠道文档填值。
3. 运行体检：`node packages/cli/index.js doctor --config ./allbot.config.json`。
4. 启动：`node packages/cli/index.js serve --config ./allbot.config.json --port 8788`。
5. 浏览器打开 `http://127.0.0.1:8788/`，完成首次初始化/登录后进收件箱。

> 需要公网 HTTPS 回调的渠道：`qqbot`（Webhook 模式）、`wecom_kf`、`wecom`。`dingtalk`、`feishu`（长连接）、`wecom_aibot`（长连接）、`kook`（WebSocket 网关）、`onebot`、catbus、`http`、`wechat_ipad` 不需要公网回调；`openim` 的 webhook 需要 OpenIM Server 能访问 AllBot（同机或内网即可，不要求公网）。
> 回调地址必须能被平台访问；本机开发用 tunnel / 反向代理，长期使用建议固定域名或服务器。
> `wechat_ipad` 走本机 iPad 协议网关，不需要公网，但要求 Windows 本机常驻网关进程与 Redis，并保持 iPad 微信在线。
> `wechat_selkies` 走本机 Docker 容器（Selkies 桌面 + 导出 API + Pelorus），不需要公网，但要求 Docker daemon 常驻，且首次登录需在浏览器桌面扫码。
