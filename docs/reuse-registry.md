# 复用项目与来源登记表

> **作用**：记录 AllBot 采用的外部项目、官方接口/文档、仅设计参考的开源实现，以及当前自研能力的复用评估状态。
> **规则**：开发任何渠道/集成前先搜索官方 SDK、维护中的开源项目和其他公开实现；优先复用，不默认自研。采用项必须登记 URL、许可证、版本/提交和复用方式；决定自研必须写明原因。
> **事实源关系**：渠道状态仍以 [channel-matrix.md](channel-matrix.md) 与 [verification.md](verification.md) 为准；本文件只负责「用了谁、为什么、在哪用」。
> **维护**：新增/替换/移除复用项目时更新本文件；渠道任务 G0 必须完成复用评估。

---

## 1. 已采用 / 在用

| 名称 | 地址 | 许可证 | 版本 / 提交 | 复用方式 | 使用位置 | 核对日期 | 备注 |
|---|---|---|---|---|---|---|---|
| LangBot kit | <https://github.com/langbot-app/LangBot> | Apache-2.0 | LangBot v4.12.1；kit 提交 `de56319` | 源码内嵌副本（用户明确要求） | `unified-console/skybot-kit/`（内嵌在控制台子项目内；原名 `langbot-kit`，2026-12-24 改名为 SkyBot） | 2026-12-16 | 保留上游 `LICENSE`、`NOTICE`；这是本分支对「不复制三方代码」的明确例外，不得复制到 AllBot 其他目录或合回 AllBot `main` |
| Chatwoot UI | <https://github.com/chatwoot/chatwoot> | MIT | 4.20.3 | UI 源码副本（独立 UI） | `unified-console/ui/` | 2026-12-16 | 控制台前端来自 Chatwoot 独立 UI 副本；保留上游许可证信息；不得合回 AllBot `main` |
| catbus | <https://github.com/cv-cat/catbus> | MIT | `catbus-cli` 0.3.0；master `dc078b2`（2026-10-06） | 外部 CLI 子进程 + JSONL | `provider-catbus`：`xianyu`、`taobao`、`xhs`、`jd` | 2026-11-14 | 不复制源码；登录态由 catbus 自己保存。master 仍跳过 `sessionArouse`，闲鱼入站唤醒由 AllBot 自研补齐 |
| catbus 内部模块（HttpClient / decrypt） | <https://github.com/cv-cat/catbus> | MIT | `catbus-cli` 0.3.0 | 内部模块导入（非公开 Node API） | `provider-catbus/src/taobao-im.js`：token 换取、推送解密 | 2026-11-14 | 仅两处：`core/http.js` 浏览器指纹 HttpClient、`platforms/taobao/web/sign.js` 的 `decrypt`；升级 catbus 前复核导出；与「只作外部可执行文件」的边界冲突，属于用户明确授权的一次例外，需在后续 ADR 决定是否保留 |
| @alemonjs/douyin | <https://github.com/lemonade-lab/alemonjs> | MIT | 2.1.1 | 外部 SDK 子进程 | `provider-douyin` | 2026-11-14 | 抖音从 catbus 迁到该 SDK；版本锁定在 `scripts/douyin-bridge/package.json` |
| Playwright（playwright-core） | <https://github.com/microsoft/playwright> | Apache-2.0 | 1.65.1 | 外部 Node 包 + 系统 Chrome | `scripts/douyin-rpa`：抖音官方网页版出站兜底 | 2026-11-19 | 不复制源码；`channel: 'chrome'` 使用本机 Chrome，登录态在 `~/.allbot/douyin/browser-profile`；仅在 SDK 桌面端点被 10509 拒绝时使用文本兜底 |
| douyin-im | <https://github.com/zhinjs/douyin-im> | MIT | 1.1.0（2026-11-20 核对） | 设计参考，未复制代码 | 抖音 Frontier WS 试验（已回退，未保留代码） | 2026-11-20 | 只核对 Frontier 地址、`access_key` 算法与 `Frame{service=1,method=1}`；实测 WS 对真实对端同样 10509，结论见 [research](research/douyin-sdk-integration.md) §6.1；其 HTTP 发送受 10509 签名限制，见 issue #7 |
| NapCat | <https://github.com/NapNeko/NapCatQQ> | 自定义许可 | 4.18.42（本机） | 外部协议端进程 | `provider-onebot` | 2026-11-14 | 只做进程外协议端，不复制/内嵌代码 |
| OneBot 11 规范 | <https://github.com/botuniverse/onebot-11> | 见仓库 LICENSE（仅协议参考） | — | 协议规范 | `provider-onebot` | 2026-11-14 | 只按协议实现，不复制 SDK 代码 |
| OpenIM Server | <https://github.com/openimsdk/open-im-server> | AGPL-3.0 / 商业双许可 | 未固定（仅协议，不入库） | 外部进程 / REST + webhook | `provider-openim` | 2026-11-24 | AGPL，禁止复制；只走 Server API 与 webhook，不引入 SDK |
| 飞书 pbbp2 长连接协议 | <https://github.com/larksuite/oapi-sdk-python> · <https://github.com/larksuite/oapi-sdk-go> | Apache-2.0 / MIT | Python SDK 1.7.5；Go SDK v3 | 协议参考（帧字段/心跳/ACK/分片） | `provider-feishu/src/protobuf.js`、`src/ws.js` | 2026-11-14 | 只按协议字段自行实现，未复制 SDK 代码 |
| bili-cli | <https://github.com/kukemc/bili-cli> | MIT | PyPI `bili-agent` 1.4.0（2026-11-14） | 外部 CLI 子进程 + JSONL | `provider-bilibili`：`bilibili` | 2026-11-14 | 复用 `bili dm watch` / `bili dm send`；扫码登录、限流、风控即停由 bili-cli 负责；不复制源码；2026-11-14 真实账号 L4 已通过 |
| koishi-plugin-adapter-bilibili-dm | <https://github.com/bilibili-plugins/koishi-plugin-adapter-bilibili-dm> | MIT | 仅设计参考 | 设计参考，未复制代码 | `provider-bilibili` 历史评估 | 2026-11-14 | 插件形态、依赖 Koishi 运行时，未作为主实现；B站改为复用 bili-cli 后仅保留为行为参考 |
| @wecode-ai/weibo-openclaw-plugin | <https://www.npmjs.com/package/@wecode-ai/weibo-openclaw-plugin> | MIT | 2.2.13 | 设计参考，未复制代码 | `provider-weibo` | 2026-11-14 | 官方 wiki 指向的 OpenClaw 插件；只核对 token/WS/帧字段，不引入其 `ws`/`zod` 依赖 |
| weibo-ai-bridge | <https://github.com/kangjinshan/weibo-ai-bridge> | MIT | 仅设计参考 | 设计参考，未复制代码 | `provider-weibo` | 2026-11-14 | Go 实现；核对 `send_message`、分块与重连；不引入 Go 二进制 |
| cc-connect（微博部分） | <https://github.com/chenhg5/cc-connect> | 仓库未声明 LICENSE | 仅协议旁证 | 仅协议事实，未复制代码 | `provider-weibo` | 2026-11-14 | 无 LICENSE，不能复用/复制；只核对 2000 字符分块与媒体帧 |
| bili-weibo-dm-backup | <https://github.com/Tsingyun/bili-weibo-dm-backup> | MIT | main（2026-11-05 推送） | 协议参考，未复制代码 | `provider-weibo-web` | 2026-11-16 | 当前仍在维护的微博 PC WebIM 备份工具；核对 `contacts.json` / `conversation.json`、`source=209678993`、消息与图片字段、`max_id` 翻页 |
| weibo-chat-auto | <https://github.com/alloevil/weibo-chat-auto> | MIT | main（2026-11-01 推送） | 协议参考，未复制代码 | `provider-weibo-web` | 2026-11-16 | 当前仍在维护的微博群聊归档工具；核对发送端点、`annotations` / `return_detail`、`21301` 鉴权语义、`contacts.json` 真实形态、`weibo.com` 滚动会话续期 |
| MerlinCN/WeiboBot | <https://github.com/MerlinCN/WeiboBot> | AGPL-3.0 | main（2025-06 推送） | 设计参考，未复制代码 | `provider-weibo-web` 评估 | 2026-11-16 | AGPL，禁止复制；其 `m.weibo.cn/api/chat/*` 移动端路线未采用（发送端点可能已停用） |
| 简书《微博私信协议》 | <https://www.jianshu.com/p/5230fa92adc4> | 未声明 | — | 仅协议旁证 | `provider-weibo-web` | 2026-11-16 | 只核对 `new.json` 参数与 `handshake`；不复制代码 |
| wechat-selkies | <https://github.com/nickrunning/wechat-selkies> | MIT | 本地源码构建 `allbot-wechat-selkies:local`；Docker Hub 1.0.6/latest/edge 不含导出 API | 外部 Docker 镜像 / 容器（本地构建） | `provider-wechat-selkies` runtime | 2026-12-10 | 提供容器、Selkies 桌面与只读导出 API；不复制源码 |
| Selkies / Pelorus | <https://github.com/selkies-project/selkies> | MPL-2.0 | 随基础镜像 | 外部 HTTP API | `provider-wechat-selkies` pelorus | 2026-12-10 | 只调桌面窗口/控件树 API，不改源码 |
| 微信 Linux 客户端 | 官方 `.deb`，随 wechat-selkies 镜像 | 腾讯专有 | 随镜像 | 外部进程 | container | 2026-12-10 | 仅个人使用；UI 自动化属条款灰区，风险 high |

## 2. 官方接口 / 官方文档

> 官方接口不是「开源复用」，但同样必须记录来源，方便后续维护和排查平台变更。

| 渠道 | 官方入口 | 说明 | 核对日期 |
|---|---|---|---|
| `qqbot` | <https://q.qq.com/> · <https://bot.q.qq.com/wiki/> · [qqbot-nodejs](https://github.com/tencent-connect/qqbot-nodejs)（MIT，仅参考） | QQ 开放平台机器人应用与 API 文档；官方 Node SDK 用于字段/行为对照，未引入依赖 | 2026-11-14 |
| `wecom_kf` / `wecom` | <https://developer.work.weixin.qq.com/document/> | 企业微信客服 / 应用消息 API | 2026-11-14 |
| `feishu` | <https://open.feishu.cn/document/> | 飞书开放平台事件订阅 / 消息 API | 2026-11-14 |
| `dingtalk` | <https://open.dingtalk.com/document/> | 钉钉 Stream / 机器人消息 | 2026-11-14 |
| `weibo` | <https://open.weibo.com/> | 微博开放平台 Open IM | 2026-11-14 |
| `openim` | <https://docs.openim.io/> | OpenIM Server API / webhook | 2026-11-24 |
| `kook` | <https://developer.kookapp.cn/> · <https://developer.kookapp.cn/doc/websocket> · <https://developer.kookapp.cn/doc/http/message> | KOOK 开放平台 HTTP API v3 与 WebSocket 网关；官方文档作为唯一协议依据 | 2026-12-10 |
| `onebot` | <https://github.com/botuniverse/onebot-11> | OneBot 11 协议规范 | 2026-11-14 |
| `taobao` | <https://open.taobao.com/> · <https://github.com/cv-cat/catbus> | 官方无面向个人账号的私信收发 API；采用 catbus 外部 CLI + 自研 IMPaaS 唤醒 | 2026-11-14 |
| `taobao_merchant` | <https://open.taobao.com/> · <https://developer.alibaba.com/docs/api.htm?apiId=68> | 淘宝开放平台官方 API（店铺信息 / 已卖出订单增量）；官方不开放买家私信/客服消息收发接口 | 2026-12-16 |

---

## 3. 当前自研 / 待复用评估

> 这些是实现中确实由本项目编写的部分。每次继续开发前先搜索是否有维护中的官方 SDK 或开源实现；评估结论写回本表，并在 [channel-task-progress.md](channel-task-progress.md) 对应渠道行补一句。

| 能力 / 模块 | 代码位置 | 当前实现 | 候选复用方向 | 状态 | 负责会话 / 负责人 | 下一步 |
|---|---|---|---|---|---|---|
| catbus IMPaaS 唤醒 + 历史补拉 | `packages/provider-catbus/src/xianyu-im.js`、`taobao-im.js` | 自研 WSS 唤醒、sessionId 提取、`msg history` 补拉 | 闲鱼：catbus 0.3.0/master、@earthchen/xianyu-sdk、pyxianyu、XianYuApis、xianyu-auto-reply；淘宝：WSDK、qianniu-agent、openbot、ChatGPT-On-CS、AI-Customer-Service、chatGPT_auto_msg_multiPlat | 已评估：保留自研（闲鱼 §3.3 / 淘宝 §3.2） | 闲鱼 / 淘宝渠道会话 | 上游支持 `sessionArouse`，或出现许可清晰、维护中的 MIT 闲鱼/淘宝 IM SDK 时重评 |
| OneBot 客户端 | `packages/provider-onebot/` | 自研 OneBot 11 WS/HTTP 客户端 | [NapLink](https://github.com/naplink/naplink)（MIT）· [node-napcat-ts](https://github.com/huankong-team/node-napcat-ts)（MIT，0.4.25）· [napcat-sdk](https://www.npmjs.com/package/napcat-sdk)（MIT，0.16.2）· OneBot 11 规范 | 已评估：保留自研（本轮不引入依赖） | OneBot 渠道会话 | 候选 SDK 均偏 NapCat 扩展且会引入运行时依赖；当前客户端已过 L4、覆盖 WS/HTTP 与假平台测试。若上游协议变化导致维护成本上升，再评估以外部依赖接入 |
| QQ 官方 API 客户端（`qqbot`） | `packages/provider-qqbot/` | 自研 HTTP/WS + Ed25519 | [tencent-connect/qqbot-nodejs](https://github.com/tencent-connect/qqbot-nodejs)（MIT）· [botpy](https://github.com/tencent-connect/botpy) · [botgo](https://github.com/tencent-connect/botgo) | 已评估：保留自研（本轮不引入依赖） | QQ 机器人渠道会话 | 官方 Node SDK 覆盖 WS/Webhook，但会引入运行时依赖；当前 provider 已 L4、零依赖。官方 SDK 仅作字段/行为对照；若维护成本上升再评估 |
| 官方渠道 raw HTTP/WS | `provider-dingtalk` | 自研 HTTP/WS 客户端 | 各平台官方 SDK、维护中的 MIT 适配器 | 待评估 | 各渠道会话 | 逐渠道评估官方 SDK 是否减少维护成本；`qqbot` 已单独评估；`feishu` 见 §3.1 飞书；`weibo` 见下一行 |
| 企业微信自建应用 raw HTTP | `packages/provider-wecom/` | 自研 `gettoken` / `message/send` / `media/upload` 客户端 | 官方：无 Node 服务端 SDK；官方加解密库 `@wecom/crypto` 1.0.1（MIT）。社区：`@agentor/chat-wecom` 0.1.3（MIT）、`@onebots/adapter-wecom` 3.0.19（MIT） | 不采用（保持自研） | 企微渠道会话 | 2026-11-14 评估：API 面小、项目零运行时依赖、现有 29 条测试 + L4；社区 SDK 引入依赖与抽象成本。若 provider 扩展到审批/通讯录或官方出 Node 服务端 SDK，再重新评估 |
| 微信客服 raw HTTP | `packages/provider-wecom-kf/` | 自研 `sync_msg` / `send_msg` / `media/upload` 客户端 | 官方：无 Node 服务端 SDK；官方加解密库 `@wecom/crypto` 1.0.1（MIT）。社区适配器未覆盖客服完整链路 | 不采用（保持自研） | 企微渠道会话 | 2026-11-14 评估：`sync_msg` 游标 + 48h 窗口是客服专有逻辑，社区 SDK 多为自建应用；保持自研并复用同一套 crypto 结论 |
| 微博 Open IM 客户端 | `packages/provider-weibo/` | 自研 token + WebSocket + AMS mapper | 官方独立 Node SDK（未找到）；[@wecode-ai/weibo-openclaw-plugin](https://www.npmjs.com/package/@wecode-ai/weibo-openclaw-plugin)（MIT，插件形态，依赖 `ws`/`zod`）；[weibo-ai-bridge](https://github.com/kangjinshan/weibo-ai-bridge)（MIT，Go）；[cc-connect](https://github.com/chenhg5/cc-connect)（无 LICENSE）；catbus（微博 `msg` 未实现） | **已决定自研** | 微博渠道会话 | 官方若发布独立 Node SDK，或 MIT 插件提供可依赖的库形态时重评；当前协议仅 token + WS + JSON 帧，零依赖目标优先 |
| 微博好友私信客户端 | `packages/provider-weibo-web/` | 自研 Cookie + WebIM HTTP 轮询 + AMS mapper | 官方 Open IM 只覆盖所有者 ↔ 龙虾助手；官方 v2 `direct_messages/*` 需高级权限；[bili-weibo-dm-backup](https://github.com/Tsingyun/bili-weibo-dm-backup)（MIT，独立 Node 备份 CLI）；[weibo-chat-auto](https://github.com/alloevil/weibo-chat-auto)（MIT，Tauri 应用）；[MerlinCN/WeiboBot](https://github.com/MerlinCN/WeiboBot)（AGPL，移动端路线）；[wbmsg](https://github.com/tclh123/wbmsg)（无 LICENSE，2012 年停更） | **已决定自研** | 微博好友私信渠道会话 | 两个 MIT 项目均为独立应用、没有可依赖的库形态；AGPL/无许可项目只能进程外或设计参考；当前协议是普通 HTTP + Cookie，零依赖自研成本最低 |
| 微信 iPad 协议网关客户端 | `packages/provider-wechat-ipad/` | 自研：带自定义握手头的 RFC6455 客户端 + 网关 HTTP + AMS 映射 | 官方无 iPad 协议网关公开资料；用户自有项目 guxiaozhi 的 `ipad-channel.cjs` / `ipad-ai-host.cjs` / `ipad-native-send.cjs`（协议参考，未复制代码）；WS 帧编解码比照本仓库 `provider-catbus/src/ws.js`（同项目自有实现） | **已决定自研（零依赖）** | 微信 iPad 渠道会话 | 2026-11-20 核对：没有可复用的官方 SDK；自研可保持零运行时依赖，并复用本仓库已验证的最小 WS 客户端形态。若上游网关提供官方 HTTP/WS SDK 再评估 |
| 淘宝商家开放平台客户端 | `packages/provider-taobao-merchant/` | 自研：TOP MD5/HMAC 签名 + `taobao.shop.get` + `taobao.trades.sold.increment.get` 增量轮询 + AMS card 映射 | 官方 SDK：淘宝开放平台官方推荐 Python/Java/PHP/Node SDK 均未在本项目引入；官方文档 [淘宝开放平台](https://open.taobao.com/) 与 `developer.alibaba.com` 为协议依据；第三方 SDK 需额外依赖且无零依赖轻量实现 | **已决定自研（零依赖）** | 淘宝商家渠道会话 | 2026-12-16 核对：官方 API 仅有经营数据接口（店铺/订单/退款/物流），且官方 FAQ 明确不开放客服聊天；客户端面很小（TOP 表单签名 + 两个方法），保持 Core/Providers 零依赖。若后续官方开放聊天接口或提供零依赖 SDK 再重评 |
| KOOK 客户端 | `packages/provider-kook/` | 自研：HTTP API v3（Bot 鉴权）+ WebSocket 网关 + AMS 映射 | 官方 `@kookapp/js-sdk`（npm 0.1.4，会引入运行时依赖；许可证未核实）；社区 `kook-sdk`（MIT，独立 SDK）；官方 OAS 文档 `kaiheila/api-docs` | **已决定自研（零依赖）** | KOOK 渠道会话 | 2026-12-10 核对：官方文档字段完整（gateway、HELLO、ping、消息事件、`message/create`、`direct-message/create`、`asset/create`），客户端面很小；引入 SDK 违背 Core/Providers 零依赖目标，且官方 JS SDK 许可证未核实。未复制任何代码；真实 Bot Token 接入后按维护成本再评估 |
| 微信 iPad 协议网关（wxipad 二进制） | 自有插件 `@shukeyun/dsh-feature-tuoke-service`（无公开地址；npm 元数据 `UNLICENSED`） | 自有 / 授权分发：项目所有者确认可随 AllBot 源码分发；**不在 MIT 覆盖范围** | 1.3.4（插件版本）/ build 588 | 外部进程（HTTP + WS `127.0.0.1:8099`） | `vendor/wxipad/`；`wechat_ipad` provider 连接 | 2026-11-20 | 二进制内置；`data/`、`log/`、`ws/ipadWs.jar`（可选）与调试符号不随仓库；`redis/` 二进制附 BSD-3-Clause 说明；授权文件 `assets/sae.dat` 原样保留，跨机器能否启动需按插件授权确认 |
| Bilibili 私信 | `packages/provider-bilibili/` | 外部 bili-cli 子进程 + AMS 映射 | [bili-cli](https://github.com/kukemc/bili-cli)（MIT，1.4.0） | **已改为复用 bili-cli** | Bilibili 渠道会话 | 不再自研协议；升级前复核 `dm watch/send` 输出契约与 `ERROR_TABLE` |
| 企微加解密 | `packages/shared/wecom-crypto.js` | 自研 AES-CBC + SHA-1 签名 | `@wecom/crypto` 1.0.1（MIT，官方团队发布） | 不采用（保持自研） | 企微渠道会话 | 2026-11-14 评估：算法小且稳定，现有官方文档 + 回环测试覆盖；引入依赖违背零依赖基线。若放宽依赖策略或需要 JS-SDK/文件解密，优先换用 `@wecom/crypto` |
| 通用 HTTP webhook | `packages/provider-http/` | 自研本地 HTTP + `replyUrl` | 无直接可复用项目（通用兜底） | 已决定自研 | — | 保持通用协议；出现标准 webhook 适配库时再评估 |
| 飞书长连接 + HTTP 客户端 | `packages/provider-feishu/` | 自研 raw `WebSocket` + 手写 pbbp2 protobuf 编解码；出站 `im/v1/messages` | 官方 `@larksuiteoapi/node-sdk`（MIT 1.76.0）、官方 Python/Go/Java SDK、`lark-websocket-protobuf` / `feishu-ws`（Rust，MIT OR Apache-2.0）、`ankole`（Apache-2.0）、`@xmanrui/dsh-im`（MIT，封装官方 Node SDK） | **已决定自研（零运行时依赖）** | 飞书渠道会话 | 官方 Node SDK 依赖 `axios`、`ws`、`protobufjs`、`lodash.*`、`qs`，引入会破坏 Core/Providers 零依赖目标；Node ≥22 自带 WebSocket，帧协议很小，假平台测试 + 真实 L4 已覆盖。后续若官方提供零依赖 WS-only 包再评估 |
| 微信桌面版（Selkies）渠道连接层 | `packages/provider-wechat-selkies/` | 自研 Docker 生命周期/健康检查、导出 API 轮询、Pelorus 桌面自动化与 AMS 映射 | 官方无微信私信收发 API；[wechat-selkies](https://github.com/nickrunning/wechat-selkies)（MIT）作为外部镜像/容器，[Selkies/Pelorus](https://github.com/selkies-project/selkies)（MPL-2.0）只作为外部 HTTP 服务；无可用、可依赖的 Node 微信桌面私信库 | **已决定自研（外部镜像 + HTTP）** | 微信 Selkies 渠道会话 | 2026-12-10 评估：复用边界限定为外部 Docker 镜像与 HTTP API，不引入运行时代码、不复制源码；若上游发布可依赖 SDK 或稳定导出契约再评估 |
| 非渠道基础能力（AMS / Outbox / Auth / Web） | `packages/core`、`store-sqlite`、`auth`、`server/public` | 自研 | 成熟框架/组件库 | 暂不在渠道复用范围 | 架构负责人 | 如要替换，单独立项评估依赖、迁移和许可证；当前零依赖目标下继续自研 |

### 3.1 飞书（`feishu`）复用评估结论（2026-11-14）

- **已搜索**：飞书官方长连接文档与官方 Node/Python/Go/Java SDK；独立适配器 `lark-websocket-protobuf` 0.1.2、`feishu-ws` 0.1.0、`ankole`、`@xmanrui/dsh-im` 5.10.0。
- **候选版本**：官方 `@larksuiteoapi/node-sdk` 1.76.0（MIT）、Python SDK 1.7.5（Apache-2.0）、Go SDK（MIT）、Java SDK（Apache-2.0）。
- **采用**：官方开放平台 HTTP API + `pbbp2` 长连接协议定义，仅作协议参考；未复制 SDK 源码。
- **不采用**：官方 Node SDK（MIT）功能完整，但会引入 `axios`/`ws`/`protobufjs`/`lodash`/`qs` 等运行时依赖，与「Core / Providers 零第三方运行时依赖」冲突；Python/Go/Java SDK 运行时不匹配；Rust/Elixir/封装型适配器同样不适用于当前 Node 单进程形态。
- **自研范围**：`src/protobuf.js`（最小 `pbbp2.Frame` 编解码）与 `src/ws.js`（取端点、心跳、分片、ACK、重连）；出站继续用官方 `im/v1/messages`。
- **重新评估条件**：官方 Node SDK 提供零依赖的 WS-only 入口，或出现维护中的 MIT/Apache-2.0、零依赖、仅长连接的小型 Node 库。

### 3.2 淘宝 IMPaaS 唤醒评估结论（2026-11-14）

- **官方**：淘宝开放平台没有面向个人账号的私信收发 API；千牛消息是 ISV 系统通知，旺旺旧接口只有历史只读记录。
- **catbus 0.3.0**：MIT，外部 CLI；真机实测 `msg listen` 不投递 `sessionArouse`，也没有公开的淘宝 `session.sync` / 会话列表命令；未找到上游 issue/PR 修复。
- **其他候选**：
  - [WSDK](https://github.com/jingziren-GG/WSDK)：千牛网页版聊天 WSDK，仓库无许可证，逆向性质，**仅设计参考**；
  - [qianniu-agent](https://github.com/tai769/qianniu-agent)：CDP 自动回复，无 LICENSE，Python，**仅设计参考**；
  - [openbot](https://github.com/renchengxiaoqiang/openbot)：.NET 千牛无障碍模式，无 LICENSE，**仅设计参考**；
  - [ChatGPT-On-CS](https://github.com/cs-lazy-tools/ChatGPT-On-CS)、[AI-Customer-Service](https://github.com/AIjiaKeFu/AI-Customer-Service)：AGPL-3.0，禁止复制，**仅设计参考**；
  - `chatGPT_auto_msg_multiPlat`（MIT）：MITM/JS 注入 + UI 自动化，Windows/Python，不适合作为库复用。
- **结论**：没有维护中的 MIT 淘宝 IM SDK 可直接复用；保留自研 IMPaaS 唤醒 + catbus `msg history`，并登记 catbus 内部 `HttpClient`/`decrypt` 的例外借用。若上游 catbus 增加 `sessionArouse` 处理，或出现合规、维护中的淘宝 IM SDK，重新评估并替换自研轮询。
- **许可证**：以上候选均未复制代码；AGPL/无许可项目只作设计参考。

### 3.3 闲鱼 IMPaaS 唤醒评估结论（2026-11-14）

- **官方**：闲鱼没有面向普通卖家的完整私信 API；淘宝开放平台只有 `alibaba.idle.local.message.send`（同城 ISV、仅发送、无入站），不能满足收件箱。
- **catbus**：MIT，`catbus-cli` 0.3.0；master `dc078b2`（2026-10-06）的 `pushedPayloads` 仍把 base64 JSON / `sessionArouse` 当状态推送跳过，没有「唤醒后拉历史」；未找到上游 issue/PR。catbus 继续负责登录、出站和 `msg history`。
- **其他候选**：
  - [`@earthchen/xianyu-sdk`](https://github.com/EarthChen/xianyu-sdk-ts) 0.4.0：npm 标 MIT，但 **GitHub 仓库无 LICENSE**；TypeScript SDK，依赖 `ws`/`undici`；有 `onMessage`/发送，但不提 `sessionArouse`/历史补拉，且无自动重连。按许可红线不采用（不复制、不引入依赖）。
  - [`pyxianyu`](https://github.com/DoLovya/pyxianyu)：MIT，Python 3.9+；有 `XianyuLive` WS、历史与发送；未证明处理 `sessionArouse`，引入 Python runtime 和第二套协议栈，能力与 catbus 重叠，**未采用**。
  - [`cv-cat/XianYuApis`](https://github.com/cv-cat/XianYuApis)：仓库无 LICENSE；**仅设计参考，不复制**。
  - [`zhinianboke/xianyu-auto-reply`](https://github.com/zhinianboke/xianyu-auto-reply)：AGPL-3.0；**仅设计参考，不复制**。
- **结论**：保留自研 IMPaaS 唤醒（`xianyu-im.js` / `ws.js`）+ catbus `msg history`/出站；无新增依赖、无代码复制。上游 catbus 若支持 `sessionArouse`，或出现许可清晰、维护中的 Node 闲鱼 IM SDK 时重评。

### 3.3 Bilibili 复用评估结论（2026-11-14）

**结论：复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT，PyPI `bili-agent` 1.4.0），外部 CLI 子进程；不再自研 HTTP 协议。**

| 候选 | 许可证 / 形态 | 能力 | 结论 |
|---|---|---|---|
| [bili-cli](https://github.com/kukemc/bili-cli) | MIT / Python CLI（PyPI `bili-agent` 1.4.0） | `bili auth login` 扫码；`bili dm watch` 推送+20s 轮询+对账；`bili dm send` 文字+3 图；本地限流、风控即停、稳定错误码 | **采用**：外部 CLI 子进程，AllBot 只做 JSONL→AMS 和错误分类 |
| [koishi-plugin-adapter-bilibili-dm](https://github.com/bilibili-plugins/koishi-plugin-adapter-bilibili-dm) | MIT / Koishi 插件 | 收发私信，但依赖 Koishi 运行时，不是独立 CLI/库 | 仅设计参考，不引入 |
| [Nemo2011/bilibili-api](https://github.com/Nemo2011/bilibili-api) | 仓库已 archived；Python 库 | 有 session 模块，但不是 CLI，且需要 Python 项目内导入 | 不采用（bili-cli 已封装） |
| [XiaoMiku01/go-biliclient](https://github.com/XiaoMiku01/go-biliclient) | GPL-3.0 / Go 库 | gRPC 私信协议 | 不采用；GPL 且非 CLI，只作协议旁证 |
| [@yukariyukaro/bilibili-cli](https://www.npmjs.com/package/@yukariyukaro/bilibili-cli) | npm CLI；上游 `bilibili-api-ts` 为 GPL-3.0 | Node 22+，`dm status/read/send` + bridge | 不采用；上游 GPL-3.0，且需引入 npm 运行时链；保留为后续候选 |

- **采用方式**：`spawn('bili', ['dm','watch'...])` / `spawn('bili', ['dm','send'...])`；不复制 bili-cli 源码，不新增 npm 依赖。
- **安装**：`uv tool install bili-agent`（或 `pipx install bili-agent`）；`bili auth login` 扫码。
- **限制**：500 字、最多 3 图、单图 ≤20MB；默认只能回复主人/联系过你/互关的人；`allowNew` 才允许主动私信陌生人。
- **重新评估条件**：bili-cli 失维护、输出契约大改、或平台开放官方私信 API 时，优先迁移官方接口或更换维护中的 MIT CLI。

### 3.5 微博好友私信复用评估结论（2026-11-16）

负责渠道：`weibo_web`。目标：个人号好友/互关私信，而不是官方 Open IM 的所有者 ↔ @微博龙虾助手。

| 候选 | 许可证 / 形态 | 能力 | 结论 |
|---|---|---|---|
| 官方 Open IM | 官方 | 仅所有者本人 ↔ @微博龙虾助手 | 已由 `provider-weibo` 实现；不覆盖好友私信 |
| 官方 v2 `direct_messages/*` | 官方 OpenAPI | 读取/发送私信，但属「高级接口」，需要授权/企业资质 | 个人账号不可用，不采用 |
| [bili-weibo-dm-backup](https://github.com/Tsingyun/bili-weibo-dm-backup) | MIT / 独立 Node CLI | PC WebIM 会话/历史、`source=209678993`、消息与图片字段；只读备份 | 仅协议参考；不是可依赖库，未复制代码 |
| [weibo-chat-auto](https://github.com/alloevil/weibo-chat-auto) | MIT / Tauri 桌面应用 | 群聊归档 + 群聊发送、`annotations`/`return_detail`、`21301`、Cookie 续期 | 仅协议参考；私信发送端点需自行补齐，未复制代码 |
| [MerlinCN/WeiboBot](https://github.com/MerlinCN/WeiboBot) | AGPL-3.0 / Python 库 | `m.weibo.cn/api/chat/*` 移动端读取/发送 | 不采用；AGPL 只能进程外/设计参考，且移动端发送可能已停用 |
| [tclh123/wbmsg](https://github.com/tclh123/wbmsg) | 无 LICENSE / 2012 停更 | 旧版私信 API 封装 | 不采用；无许可、过时 |
| [jliushi/weibo_bot](https://github.com/jliushi/weibo_bot) | 待核 / Playwright | 浏览器 UI 自动化登录/私信 | 不采用；UI 自动化脆弱，且需要常驻浏览器 |

- **结论**：保持零依赖自研 `packages/provider-weibo-web/`，只按上述 MIT 项目的协议事实实现 Cookie + WebIM HTTP 轮询；不新增运行时依赖、不复制源码。
- **重新评估条件**：官方开放个人号私信 API；两个 MIT 项目出现可依赖的库形态；或网页 WebIM 端点改版导致自研维护成本过高。

### 3.6 企业微信复用评估记录（2026-11-14）

负责渠道：`wecom` / `wecom_kf`。评估对象：自研 raw HTTP 客户端与 `packages/shared/wecom-crypto.js`。

| 候选 | 地址 | 许可证 / 版本 | 能力 | 结论 |
|---|---|---|---|---|
| 官方加解密库 `@wecom/crypto` | <https://www.npmjs.com/package/@wecom/crypto> | MIT / 1.0.1 | `getSignature` / `decrypt` / `encrypt` / `getJsApiSignature` | 最接近的官方 Node 库；因零运行时依赖基线**不引入**，保留为替换候选 |
| 官方智能机器人 SDK `@wecom/aibot-node-sdk` | <https://github.com/WecomTeam/aibot-node-sdk> | MIT | 智能机器人 WebSocket；不支持自建应用 URL 回调或 `/cgi-bin/message/send` | **不适用** |
| 社区自建应用适配器 `@agentor/chat-wecom` | <https://www.npmjs.com/package/@agentor/chat-wecom> | MIT / 0.1.3 | 自建应用回调、发消息、token 管理 | **不采用**：引入依赖与抽象成本；现有实现已有 29 条测试 + L4 |
| 社区自建应用适配器 `@onebots/adapter-wecom` | <https://www.npmjs.com/package/@onebots/adapter-wecom> | MIT / 3.0.19 | 自建应用回调、`message/send`、`appchat/send` | **不采用**：同上；不覆盖微信客服 `sync_msg` 链路 |
| 企业微信官方文档 | <https://developer.work.weixin.qq.com/document/> | — | 回调、`message/send`、`media/upload`、`sync_msg` | **唯一协议依据** |

**结论**：

- 自建应用与微信客服都保持**自研 raw HTTP 客户端**。官方没有面向自建应用的 Node 服务端 SDK；API 面只有 token、发送、素材、客服同步几组端点，社区 SDK 的抽象与依赖成本大于收益。
- `shared/wecom-crypto.js` 保持**自研零依赖实现**。`@wecom/crypto` 1.0.1（MIT）是官方团队发布的同算法库，是最优替换候选；若后续放宽零依赖基线，或需要 JS-SDK 签名/文件解密，优先换用它，并保留现有回环测试。
- 重新评估条件：provider 扩展到审批/通讯录/客户联系，或官方发布 Node 服务端 SDK。

### 3.7 企业微信智能机器人复用评估（2026-11-20）

负责渠道：`wecom_aibot`。评估对象：官方 WebSocket 长连接实现。

| 候选 | 地址 | 许可证 / 版本 | 能力 | 结论 |
|---|---|---|---|---|
| 官方智能机器人 SDK `@wecom/aibot-node-sdk` | <https://github.com/WecomTeam/aibot-node-sdk> | MIT | WebSocket 订阅、心跳、重连、回调、回复/主动发送、媒体上传下载 | **仅参考协议，不引入依赖**；帧字段与重连语义按官方实现核对，`packages/provider-wecom-aibot` 为自研零依赖 WS 客户端 |
| 官方 CLI `@wecom/cli` | <https://www.npmjs.com/package/@wecom/cli> | MIT / 1.3.4 | HTTP + 会话历史查询，无事件推送 | **不采用**：入站只能轮询最近 7 天，且历史消息不带 `msgid`，与 `messageId` 必填规则冲突 |
| 企业微信智能机器人官方资料 | <https://developer.work.weixin.qq.com/document/> | — | 长连接、回调、回复/发送 | 协议依据；管理后台入口与频控仍需真机核实 |

**结论**：

- 按官方 SDK 的帧字段自研 WebSocket 客户端，保持 Core / Providers 零第三方运行时依赖；未复制 SDK 代码，仅核对 `aibot_subscribe`、`ping`、`aibot_msg_callback`、`aibot_send_msg` 等协议字段。
- `@wecom/cli` 可作为本机调试工具（已安装 1.3.4），不作为渠道运行时。
- 重新评估条件：官方发布明确的入站 ACK / 断线重放语义，或本项目放宽零依赖基线。

## 4. 登记模板与许可证规则

### 4.1 新采用项目

```md
| 名称 | 地址 | 许可证 | 版本/提交 | 复用方式 | 使用位置 | 核对日期 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| <项目名> | <URL> | <MIT / Apache-2.0 / ...> | <版本号或 commit> | <依赖 / 外部进程 / 协议 / 设计参考> | <包或渠道> | <YYYY-MM-DD> | <限制/替代方案> |
```

### 4.2 决定自研

在 §3 增加一行，写清：

- 搜索过哪些官方 SDK / 开源项目；
- 为什么不能复用（许可证、失维护、能力不匹配、引入依赖代价、安全/合规）；
- 后续若上游出现可用实现，何时重新评估。

### 4.3 许可证底线

- MIT / Apache-2.0 / BSD 等宽松许可：可按许可证保留版权与许可声明后复用；仍优先通过依赖或外部进程，不直接拷贝大段源码。
- AGPL / GPL / 自定义许可 / 无许可证：**只能进程外调用或只借设计**，不得复制代码；登记时写明「仅设计参考」。
- 新增运行时依赖仍需按 [AGENTS.md](../AGENTS.md) §6.1 与 [code-organization.md](code-organization.md) 讨论并记录理由；不得因为「复用」绕过依赖审查。
