# AllBot

> **统一控制台专用分支（`unified-console`）**：本分支不是 AllBot 上游主干，整合了 `unified-console/` 控制台子项目与内嵌的 `unified-console/langbot-kit/`（LangBot kit，Apache-2.0）。**不要合并回 AllBot `main`，不要随意改动**；目录结构与依赖约定见 [docs/unified-console-branch.md](docs/unified-console-branch.md)。

自用的「多渠道消息聚合底座」：把 QQ / 微信 / 飞书 / 钉钉、闲鱼 / 淘宝 / 小红书 / 抖音 / 京东等平台的私信收进一个统一入口。

- 零运行时依赖，Node ≥ 22.18，不需要 `npm install`（本分支内嵌的 LangBot kit 与控制台 UI 依赖除外）
- provider 只做平台翻译，去重 / 会话键 / 总线 / 串行都归 `core`
- MIT，不复制任何三方代码

## 产品形态与部署

不做桌面应用端，也**不做多租户**。当前形态是**个人单用户**：本机或单台服务器上运行一个 Node 服务 + 浏览器 Web UI（监听 `127.0.0.1`），一个实例所有者绑定自己的平台账号。官方渠道由服务进程直接连接，账号控制渠道在本机直接运行 onebot / catbus。

项目保持“不加运行时依赖；要加先写理由”的纪律。身份目标为受控 bootstrap 创建真实 `ownerUserId`，之后只有所有者登录；不提供普通注册。跨机器 connector、独立前端构建、凭据加密和备份按实际需求实施，详见 [产品形态与部署决策](docs/web-deployment-decisions.md)。

Web 页面「渠道账号」支持每个已接入渠道绑定新账号、重新登录、检测在线/失效状态与解绑；扫码、浏览器登录、凭据表单和外部登录步骤都由各 provider 自己实现，契约见 [渠道账号接入](docs/account-connection.md)。收件箱会优先显示对方昵称（即使最后一条是自己的回复），平台不提供名字时可在对话右上角手动重命名；图片、文件、语音和视频按渠道能力收发；没有上游字段的类型会明确标记为不支持，不做假映射。

持久化核心、认证底座与浏览器收件箱已进入代码：`packages/store-sqlite` 提供 Inbox / Event Log / Command / Outbox；`packages/auth` 提供首次注册、登录（含 4 位图形验证码）、会话、改密与重置；`packages/server` 提供认证 + 收件箱 + 统一发送 API、SSE 与静态页面。当前代码仍有“首个普通注册账号接管 `default`”的历史实现，待迁移为受控 bootstrap + 真实 ownerUserId，不应继续扩展该路径。2026-12-11 当前工作区实测 **1565 条全绿**（串行全量）；统一消息协议 [AMS v1](docs/ams-v1-protocol.md)、core 归一化、页面 AMS 收发 API、出站富媒体、三栏聊天收件箱与附件上传已落地。渠道口径：**真正已实现 18 个（`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`，L4 真机）**；其余 3 个是「代码就绪、待真机」（`http` L3、`openim` L3、`taobao_merchant` L1；`openim` 已用真实 OpenIM Server 联调、未接真实用户 SDK 客户端；`taobao_merchant` 走淘宝开放平台官方 API，仅同步店铺/订单经营事件，不含买家私信；`http`/`openim` 不在 Web 渠道列表展示）。接手请先读[当前状态交接](docs/handoff-current-state.md)；所有渠道的配置段、创建步骤、页面绑定与验证命令见[渠道总览与对接手册](docs/channel-integration-guide.md)。

AMS 发送受理返回稳定的消息 ID。客户端可用 SSE 跟踪该消息的排队、平台接受和结果未知等状态。外部系统可通过配置型 `x-*` HTTP 渠道接入。 [外部 HTTP 接入](docs/channel-setup/http.md#7-用配置接入独立外部渠道) · [AMS 实施说明](docs/plans/2026-11-27-ams-v1-contract-stabilization.md)

## 快速开始

自己的系统可通过 `http.channels` 配置为独立渠道，使用标准消息段、自描述扩展和 `replyUrl` 双向接入。见[通用 HTTP 接入](docs/channel-setup/http.md#7-用配置接入独立外部渠道)及[动态架构图](docs/ams-v1-runtime-architecture.html)。

```bash
# 1. 准备配置（含密钥，已被 .gitignore 忽略）
cp allbot.config.example.json allbot.config.json

# 2. 看渠道清单
node packages/cli/index.js platforms

# 3. 体检
node packages/cli/index.js doctor

# 4. 启动全部已实现渠道，入站消息打到 stdout（JSONL）
#    默认写入 ./allbot.db，可用 --db <path> 覆盖
node packages/cli/index.js listen --jsonl

# 5. 出站
node packages/cli/index.js send xianyu xianyu-main dm peer-id "你好"

# 6. 启动 Web 收件箱：渠道 + Outbox worker + 认证/收发 API + 页面
#    默认 http://127.0.0.1:8788。注册后用密码和图形验证码直接登录，重置密码链接打印到控制台
#    不要与 listen 同时运行（端口与 SQLite 单写者）
node packages/cli/index.js serve --db ./allbot.db

# 7. 跑测试（无凭据、不碰网络）
node --test --test-force-exit
```

> `wechat_ipad` 渠道的网关已内置在 `vendor/wxipad`（许可边界见该目录 README）。首次使用运行 `npm run wxipad-gateway` 启动网关，再按 [channel-setup/wechat-ipad.md](docs/channel-setup/wechat-ipad.md) 完成扫码与配置。

## 进度

| 轮次 | 内容 | 测试数 | 状态 |
| --- | --- | --- | --- |
| 1 | core + catbus/onebot/http + CLI 骨架 | 46 | ✅ |
| 2 | QQ 官方机器人 + planned 登记表 | 61 | ✅ |
| 3 | 微信客服 `wecom_kf` | 75 | ✅ |
| 4 | 飞书 `feishu` | 87 | ✅ |
| 5 | 企业微信应用 `wecom` + 共享加解密 | 97 | ✅ |
| 6 | 微信公众号 `mp` | 108 | ✅ |
| 7 | CLI 真进程 E2E | 110 | ✅ |
| 8 | 钉钉 Stream `dingtalk` | 121 | ✅ |
| 9 | conformance 套件 + 验证台账 | 127 | ✅ |
| 10 | 持久化核心：SQLite / Hub store / Outbox / CLI 入队 | 165 | ✅ |
| 11 | 认证底座：注册 / 邮箱验证 / 登录 / 会话 / 图形验证码 / 最小 HTTP | 247 | ✅ |
| 12 | 浏览器统一收发：收件箱 API / SSE / 静态页面 / `serve` 一体化 | 290 | ✅ |
| 13 | AMS v1 core 归一化：消息/段/媒体/扩展校验与 text 推导 | 319 | ✅ |
| 14 | provider 迁移：13 个渠道（代码就绪）入站转 AMS 段、能力声明、修正企微 origin 与 catbus 重试 | 331 | ✅ |
| 15 | 页面 API：segments 收发、AMS 消息形状、SSE 完整信封、能力校验 | 336 | ✅ |
| 16 | 出站富媒体：provider send、媒体上传、降级策略、qqbot/catbus 修复 | 348 | ✅ |
| 17 | 单用户实例历史实现：首个账号接管 `default` 后关闭注册（待迁移 bootstrap + ownerUserId） | 350 | ⚠️ |
| 18 | 三栏聊天收件箱：渠道栏 / 会话列表 / 对话与富媒体渲染 | 352 | ✅ |
| 19 | 附件上传：`/api/uploads`、媒体目录、页面选择器与 uploadId 出站 | 360 | ✅ |
| 20 | QQ 官方机器人：群 @/C2C、被动回复 `msg_id + msg_seq`、Webhook Ed25519、L4 真机 | 456 | ✅ |
| 21 | 渠道账号接入：绑定/重登/在线检测/解绑，扫码·浏览器·表单·外部四种流程 + 配置热加载 | 927 | ✅ |
| 22 | OneBot 运行时：页面启动协议端、UAC 提权、断线重连与一键准备脚本（QQ 检测 + NapCat 下载校验） | 949 | ✅ |
| 23 | 渠道目录与登录一键化：零账号也展示 14 个渠道、重登免手填、首次绑定引导 | 1063 | ✅ |
| 24 | 监听/状态/AMS 收尾：`listen` 库锁、登录超时与配置串行、状态探测单飞、监听未启动可见、SSE 合并、schema v4 持久化 replyTo/extensions 与完整 AMS 事件 | 1064 | ✅ |
| 25 | OpenIM Server：webhook 入站 + `send_msg` 出站、AMS 内容类型映射、seq 回补、真实 OpenIM Server L3 联调 | 1102 | ✅ |

> 飞书 `feishu` 已补官方长连接（`/callback/ws/endpoint` + pbbp2 帧，心跳/分片/3 秒 ACK），免公网回调；Webhook 验签改用官方请求头，provider 测试 26 条。2026-11-14 用真实企业自建应用完成 **L4**：私聊「聊天打招呼」入站 → `im/v1/messages` 出站成功并返回平台 `message_id`，证据见 [feishu L4](output/artifacts/20261114-100331-feishu-l4/summary.md)，步骤见 [l4-feishu-runbook.md](docs/l4-feishu-runbook.md)。
> 钉钉 `dingtalk` 已按官方 Stream 协议加固：SYSTEM ping/disconnect ACK、ticket 单次有效重连、richText/文件字段、`sessionWebhook` 过期后 OpenAPI 主动发送；provider 测试 26 条。2026-11-13 已用真实企业内部应用机器人完成 **L4 私聊收发**，证据见 [verification.md](output/artifacts/20261113-181100-dingtalk-l4/verification.md)，接入与 L4 步骤见 [l4-dingtalk-runbook.md](docs/l4-dingtalk-runbook.md)。
> 真机验证：`onebot` 已达 **L4**（2026-11-12，NapCat + 真实 QQ 小号私聊收发）。`npm run setup:onebot` 可自动检测本机官方 QQ、下载并校验固定 NapCat 到仓库外、写入 launch 配置；QQ/NapCat 二进制不随仓库分发，详见 [channel-setup/onebot.md](docs/channel-setup/onebot.md) §3.1。OneBot 11 入站另支持 CQ 码字符串、`message_sent`、HTTP POST 与反向 WebSocket；账号 `version: 12` 提供 OneBot 12 兼容模式（仅假平台契约测试，未真机），媒体出站只支持 native `file_id`。
> QQ 官方机器人 `qqbot` 已达 **L4**（2026-11-13，生产环境真实单聊 + 群 @「您好」→ 自动回复成功），证据见 [verification.md](output/artifacts/20261113-182045-qqbot-l4/verification.md)，接入步骤见 [l4-qqbot-runbook.md](docs/l4-qqbot-runbook.md)。
> **渠道状态口径**：真正已实现 **18（`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`）**；代码就绪 3（`http` L3、`openim` L3、`taobao_merchant` L1）。`doctor` 的 `implemented 21` 是代码装配数，不等于真机可用；`http`/`openim` 保留代码与 CLI 能力，但不在 Web 渠道列表展示；`taobao_merchant` 仅同步官方店铺/订单经营事件，不含买家私信。
> 新增 `openim`（OpenIM Server）：webhook 收单聊/群聊消息 + REST `msg/send_msg` 出站；契约 16 条（假 webhook + 假 REST，含 seq 回补），真实 OpenIM Server v3.8.3 联调 **L3 收口**；已实现 seq 回补，撤回/已读尚未映射，媒体出站只支持 url；证据见 [L3 summary](output/artifacts/20261124-052147-openim-live/summary.md)，配置见 [channel-setup/openim.md](docs/channel-setup/openim.md)。
> `wecom_aibot`（企业微信智能机器人）：官方 WebSocket 长连接，免公网回调；`aibot_subscribe` 鉴权、30 秒心跳、断线自动重连；文本收发已实现，图片/文件/视频入站暂降级 `unsupported`；契约 17 条 + 自研零依赖 WS 客户端 6 条 + 账号绑定 9 条，账号页支持表单绑定/重登/解绑；2026-11-20 真实私聊「不会」`77727547c1b4588c1cc7d59fcd2453d6` → 出站 `ok:true`，证据 [L4 summary](output/artifacts/20261120-163348-wecom-aibot-l4/summary.md)。官方无入站 ACK、断线不重放，断线期间消息可能丢失；配置见 [channel-setup/wecom-aibot.md](docs/channel-setup/wecom-aibot.md)。
> 微博个人机器人 `weibo` 的官方 Open IM 仅覆盖**所有者本人 ↔ @微博龙虾助手**的会话，不接收第三方用户私信；证据见 [L4 summary](output/artifacts/20261116-071758-weibo-l4/summary.md)。好友/互关私信使用独立渠道 `weibo_web`（PC 网页版 WebIM + Cookie，契约 14 条 + 真 CLI E2E，L4：真实好友「测试好友」入站「消息」→ AllBot 回复平台消息 `5310000000000001`，证据 [summary](output/artifacts/20261116-161612-weibo-web-l4/summary.md)）；运行 `npm run weibo-login` 会打开浏览器登录并自动写入 Cookie，配置见 [channel-setup/weibo-web.md](docs/channel-setup/weibo-web.md)。
> 新增 `wechat_ipad`（微信ipad）：连接本机 iPad 协议网关（`stay-windows-amd64.exe`），WS 收消息 + 纯 HTTP 发送，零依赖实现；零配置也会出现在渠道目录，账号页扫码绑定/重登（失败退表单）；契约 37 条（假网关）；入站图片落盘 `uploadId`、联系人名回填；2026-11-20 真实网关 L4：入站「您好」`1740000000000000001`（WS + Redis 拉取双路径） → 回复发送者 `ret=0` 平台 ID `2200000000000000001`，证据 [summary](output/artifacts/20261120-133254-wechat-ipad-l4/summary.md)；配置见 [channel-setup/wechat-ipad.md](docs/channel-setup/wechat-ipad.md)，取证见 [research/wechat-ipad-gateway.md](docs/research/wechat-ipad-gateway.md)。
> 新增 `wechat_selkies`（微信桌面版，Selkies）：外部 Docker 容器运行官方微信 Linux + Selkies 桌面，纯 UI 轮询入站（文本、引用、图片、群聊 @）与 Pelorus 出站（文本、原生引用、群聊 @、图片）；图片入站优先读 ImageTemp 并转 PNG；Docker Hub 的 `1.0.6`/`latest`/`edge` **不含导出 API**，需从 wechat-selkies 源码本地构建默认镜像 `allbot-wechat-selkies:local`（`npm run wechat-selkies-setup -- --build-context <源码目录>`）或使用含导出 API 的镜像；配置见 [channel-setup/wechat-selkies.md](docs/channel-setup/wechat-selkies.md)；2026-12-11 文本、原生引用、群聊 @、出站图片与入站图片已真机通过，台账 L4，证据见 [handoff-2026-12-11-wechat-selkies.md](docs/handoff-2026-12-11-wechat-selkies.md)。
> 微信客服 `wecom_kf` 已于 2026-11-13 完成 L4 真机收发；接入与验证记录见 [l4-wecom-kf-runbook.md](docs/l4-wecom-kf-runbook.md)。
> 小红书 `xhs` 已于 2026-11-14 通过 catbus 完成真实账号入站与出站 L4；证据见 [summary](output/artifacts/20261114-112223-xhs-l4/summary.md)。
> 闲鱼 `xianyu` 已于 2026-11-14 完成真实账号 L4：catbus 负责登录/出站，入站由自研 IMPaaS 唤醒监听捕获 `contentType:8 sessionArouse` 后经 `msg history` 拉正文；证据与风控说明见 [notes](output/artifacts/20261114-141500-xianyu-l4/notes.md)，上游 catbus <https://github.com/cv-cat/catbus>。
> 企业微信应用 `wecom` 已按官方 API 加固（内外层 `AgentID` 校验、2048 字节分片、token 刷新、媒体格式降级、`link→news` / `card→textcard`）；2026-11-14 真实成员收发 L4 通过，证据见 [wecom L4](output/artifacts/20261114-092649-wecom-l4/verification.md)，步骤见 [l4-wecom-runbook.md](docs/l4-wecom-runbook.md)。
> B站私信 `bilibili` 已完成 **L4**：官方开放平台没有私信能力，当前**复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT，PyPI `bili-agent`）**，由它负责扫码登录、`dm watch` 推送/轮询与 `dm send`；AllBot 只做子进程封装与 AMS 映射。2026-11-14 真实账号「测试账号」扫码登录，UID 350000001 入站「我们已互相关注，开始聊天吧~」「[星星眼]」→ AllBot 回复「收到，B站接入测试成功」，平台历史 `seqno=2666804636012566`；契约测试 15 条 + 真 CLI 子进程 E2E 已通过。非官方接口，账号风控与合规风险高。证据见 [L4 summary](output/artifacts/20261114-175223-bilibili-l4/summary.md)，协议与风险见 [bilibili-web-im-contract.md](docs/research/bilibili-web-im-contract.md)，配置见 [channel-setup/bilibili.md](docs/channel-setup/bilibili.md)。

## 目录

- `packages/` — 全部源码，一个包一个职责
- `docs/` — 规格、架构、代码规范、渠道矩阵、验证台账
- [逐渠道接入配置](docs/channel-setup/README.md) — 每个渠道创建什么机器人/账号、在哪创建、字段填到哪
- [首次绑定引导手册](docs/channel-setup/first-bind-guide.md) — 第一次接入按步骤操作：网址、需要的材料、填什么
- [代码组织与模块边界规范](docs/code-organization.md) — provider 划分、依赖白名单、文件与测试归属
- `allbot.config.example.json` — 配置字段契约（不含密钥）
- `AGENTS.md` — 项目工作规范

## 许可

MIT。本项目不包含任何三方代码；catbus 只作为外部可执行文件调用，OneBot / Milky 只走协议，官方平台只走 HTTP / WS API。
