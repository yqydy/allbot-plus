# 渠道任务进度面板

> **作用**：记录每个渠道任务「做到哪一步、卡在哪、下一步做什么、证据是什么」。
> **事实源关系**：渠道清单与最终状态仍以 [channel-matrix.md](channel-matrix.md) 为准；验证等级 L0~L4 仍以 [verification.md](verification.md) 为准。本文件只负责**任务执行过程**，不替代两个事实源。
> **维护规则**：新建渠道任务、每推进一个阶段、出现阻塞、收口时都必须更新本文件。只在聊天或提交信息里说，不算记录。
> **同步要求**：`verification.md` 或 `channel-matrix.md` 的渠道状态变化时，必须在同一提交更新本面板；否则本面板视为过期。
> **实时视图**：运行 `node scripts/channel-progress.mjs`（或 `npm run progress`），打开 <http://127.0.0.1:8795/>；页面监听这三份文档，发生变化后自动刷新。
> **最后更新**：2026-12-10
> **逐渠道「创建什么机器人/账号、在哪配置、字段填到哪」见 [channel-setup/README.md](channel-setup/README.md)。**

---

## 0. 一页看板

### 0.1 阶段流水线

```text
G0 登记 → G1 协议取证 → G2 契约/假平台 → G3 实现 → G4 真进程 E2E → G5 真机 L4
```

| 阶段 | 名称 | 完成判据 | 对应验证等级 | 主要产出 |
|---|---|---|---|---|
| **G0** | 登记 | channel id、方式、来源、风险进入矩阵；未实现进入 `packages/planned/` | L0 | 矩阵行 + planned 登记 |
| **G1** | 协议取证 | 官方文档 / 真实报文 / 签名规则 / 频控窗口有出处 | — | `docs/research/` 或 AMS 映射 |
| **G2** | 契约与假平台 | `tests/fake-*.mjs` + provider 契约测试全绿 + conformance | L1 / L2 | 测试文件 |
| **G3** | 实现 | 入站、出站、能力声明、配置样例完成；代码可装配 | L1 / L2 | provider 代码 + 样例配置 |
| **G4** | 真进程 E2E | 真 CLI / 真 HTTP / 真 WS 子进程跑通，不接真实平台 | L3 | `packages/cli/tests/e2e.test.mjs` 或 provider E2E |
| **G5** | 真机 | 接真实账号完成收发，有可复核证据 | L4 | `output/artifacts/<批次>/` + 用户确认 |

> `http` 是通用 webhook，没有「真实平台账号」可接，**以 G4 / L3 收口**，不强行做 L4。
> 进度条按 6 个检查点计算：G0=1/6，G3=4/6，G4=5/6，G5=6/6。

### 0.2 当前分布

| 阶段 | 渠道数 | 渠道 |
|---|---|---|
| G5 真机 | 18 | `onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies` |
| G4 E2E | 2 | `http`（已收口）、`openim`（真实 OpenIM Server L3 收口） |
| G3 实现 | 1 | `taobao_merchant` |
| G0 登记 | 0 | — |

| 状态 | 数量 | 渠道 |
|---|---|---|
| ✅ 真机可用（L4） | 18 | `onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies` |
| 🟢 可用（L3 收口，无需 L4） | 2 | `http`、`openim`（真实 OpenIM Server 收发 + seq 回补） |
| 🟡 代码就绪、待真机 | 1 | `taobao_merchant` |
| ⏳ planned | 0 | — |
| ⛔ unavailable | 0 | — |

> ⛔ **运行阻塞（不影响 L4 结论）**：`wecom_kf` 与 `wecom` 已通过真机 L4，但长期运行缺固定公网地址（域名/服务器）；当前仅临时隧道，重启或换网络后回调 URL 会失效。
> **为什么只阻塞入站**：收消息需要公网回调（微信客户 → 企业微信服务器 → 公网回调 URL → 隧道 → AllBot `8790`/`8792`）；发消息是 AllBot 主动调用 `qyapi.weixin.qq.com` 的 `gettoken` / `send_msg`，不依赖隧道。隧道断开只影响入站，出站仍可发。
>
> ✅ **feishu 已于 2026-11-14 完成 L4**：企业自建应用 + 官方长连接，真实私聊「聊天打招呼」入站，`im/v1/messages` 出站成功并返回平台 `message_id`；证据见 [L4 summary](../output/artifacts/20261114-100331-feishu-l4/summary.md)。此前遇到的 `21001` 是个人版/豆包租户策略问题，换企业租户后解除。

**一句话结论**：21 个代码装配渠道里真正接真实账号跑通的是 18 个：`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`；`weibo` 已完成官方 Open IM 真实入站与出站 L4，但**只覆盖所有者本人 ↔ @微博龙虾助手，不接收第三方私信**；好友私信使用独立渠道 `weibo_web`（L4）；`http` 已 L3 收口，`openim` 真实 OpenIM Server L3 收口，`taobao_merchant` 为 L1 代码就绪（仅官方店铺/订单同步，不含买家私信）；`wechat_ipad` 与本机 iPad 网关完成 L4；`wechat_selkies`（Docker 官方微信 Linux + Selkies 桌面/Pelorus）2026-12-11 完成真机文本、原生引用、群聊 @、出站图片与入站图片联调，台账已升 L4。`xianyu` 的高风险项是滑块风控，代码已自动退避；`weibo_web` 的主要风险是 Cookie 过期与网页接口改版。

### 0.3 更新检查

提交渠道相关改动前必须满足：

- [ ] 本文件对应渠道行已更新阶段、进度、问题、下一步、证据
- [ ] 复用评估已完成：官方 SDK/开源项目已搜索，[reuse-registry.md](reuse-registry.md) 已登记采用项或自研理由
- [ ] `docs/channel-matrix.md` 的状态已同步
- [ ] 到 G5 时 `docs/verification.md` 已改为 L4
- [ ] `node --test` 通过；`packages/planned/tests/channel-task-progress.test.mjs` 会校验台账、矩阵与本面板一致
- [ ] 没有把「代码写完」写成 G5，没有用测试数代替真机验证

---

## 1. 逐渠道面板

> 图例：`■` 已完成，`□` 未完成；状态含义见 §0.2。
> 「当前问题」使用标签：`【凭据】` `【网络】` `【企业资质】` `【平台】` `【上游】` `【许可】` `【运行】` `【决策】`。
> **「来源/许可」列必须写清复用项目 URL、许可证和复用方式；自研必须在 [reuse-registry.md](reuse-registry.md) §3 写明搜索范围与自研原因。**

| # | 渠道 | 接入方式 | 来源 / 许可 | 进度 | 状态 | 当前问题 / 阻塞 | 下一步 | 证据 |
|---|---|---|---|---|---|---|---|---|
| 1 | `qqbot` | official · WS 网关 / Webhook（Ed25519） | QQ 开放平台；官方 [qqbot-nodejs](https://github.com/tencent-connect/qqbot-nodejs)（MIT，仅对照） | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机；【网络】Webhook 模式仍需公网 HTTPS；【平台】群 @/C2C 被动回复依赖 `msg_id`/`msg_seq`；【复用】官方 Node SDK 覆盖 WS/Webhook 但会引入运行时依赖，保留自研（[reuse-registry](reuse-registry.md) §3） | 维持运行；可选补媒体/Webhook 真机；复用结论见 [reuse-registry.md](reuse-registry.md) §3 | [provider 测试](../packages/provider-qqbot/tests/provider-qqbot.test.mjs) · [L4 证据](../output/artifacts/20261113-182045-qqbot-l4/verification.md) |
| 2 | `wecom_kf` | official · HTTP 回调 + `sync_msg` | 企业微信开放平台 <https://developer.work.weixin.qq.com/document/>；自研 raw API（复用评估见 [reuse-registry](reuse-registry.md) §3.1） | `■■■■■■` 6/6 | ✅ 真机可用 · ⛔ 运行阻塞 | ⛔ **长期运行阻塞：需要域名/服务器**；当前只有 localtunnel 临时地址，重启会变；**入站需隧道，出站 `send_msg` 不依赖隧道**；已真机；【平台】48h/5 条窗口、`sync_msg` 游标、只转 `origin=3`；【复用】官方无 Node 服务端 SDK，`@wecom/crypto` 1.0.1 MIT 未引入（零依赖），保持自研 | 先临时用（每次重启更新回调 URL）；有域名/服务器后换固定 HTTPS；可选补图片/语音/文件真机 | [provider 测试](../packages/provider-wecom-kf/tests/provider-wecom-kf.test.mjs) · [L4 证据](../output/artifacts/20261113-190315-wecom-kf-l4/verification.md) |
| 3 | `wecom` | official · HTTP 回调 + `message/send` | 企业微信开放平台 <https://developer.work.weixin.qq.com/document/>；自研 raw API（复用评估见 [reuse-registry](reuse-registry.md) §3.1） | `■■■■■■` 6/6 | ✅ 真机可用 · ⛔ 运行阻塞（缺固定公网 HTTPS） | ⛔ **需要域名/服务器**：当前用 cloudflared 临时隧道，隧道重启、换网络或进程退出后回调 URL 失效，入站中断；**出站不受影响**（AllBot 主动调 `qyapi.weixin.qq.com`）。其他：`60020` 企业可信 IP 已加 `39.91.85.188`；2048 字节分片、媒体降级；【复用】官方无 Node 服务端 SDK，`@wecom/crypto` 1.0.1 MIT 未引入（零依赖），保持自研 | 准备**域名 + Cloudflare Tunnel**，或**服务器 + nginx/frp** 反代到本机 `127.0.0.1:8792`；换固定地址后到企业微信后台更新回调 URL；可选补图片/语音/文件真机 | [provider 测试](../packages/provider-wecom/tests/provider-wecom.test.mjs) · [L4 证据](../output/artifacts/20261114-092649-wecom-l4/verification.md) |
| 4 | `feishu` | official · 长连接 pbbp2 WS / 事件订阅 v2 | 飞书开放平台 | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-14）：真实私聊入站 → `im/v1/messages` 出站成功；【平台】只收 `sender_type=user`；长连接免公网，回调模式需公网；**复用评估：自研 raw WS/HTTP，官方 Node SDK 依赖过重，不采用** | 维持运行；可选补群聊/富媒体真机；复用结论见 [reuse-registry.md](reuse-registry.md) §3.1 飞书 | [provider 测试](../packages/provider-feishu/tests/provider-feishu.test.mjs) · [L4 证据](../output/artifacts/20261114-100331-feishu-l4/summary.md) · [runbook](l4-feishu-runbook.md) · [复用评估](reuse-registry.md) |
| 5 | `dingtalk` | official · Stream 主动连出 | 钉钉开放平台 | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机；【平台】`sessionWebhook` 会过期，需要 OpenAPI 兜底；Stream 长连接需要保持在线 | 维持运行；可选补群聊与富媒体真机 | [provider 测试](../packages/provider-dingtalk/tests/provider-dingtalk.test.mjs) · [L4 证据](../output/artifacts/20261113-181100-dingtalk-l4/verification.md) |
| 6 | `onebot` | protocol · WS 入站 + HTTP 出站 | OneBot 11 规范（NapCat / Lagrange 进程外）；候选 [NapLink](https://github.com/naplink/naplink) / [node-napcat-ts](https://github.com/huankong-team/node-napcat-ts) / [napcat-sdk](https://www.npmjs.com/package/napcat-sdk)（MIT，仅对照） | `■■■■■■` 6/6 | ✅ 真机可用 | 【运行】依赖 NapCat 登录态（管理员启动/扫码）；账号控制类，封号风险 high；【复用】候选 SDK 偏 NapCat 扩展且引入依赖，保留自研（[reuse-registry](reuse-registry.md) §3） | 维持运行；撤回事件真机已通过，可选补群聊与富媒体真机；复用结论见 [reuse-registry.md](reuse-registry.md) §3 | [CLI L4](../output/artifacts/20261112-182244-onebot-l4/summary.md) · [Web L4](../output/artifacts/20261113-114159-onebot-web-l4/summary.md) · [Event L4](../output/artifacts/20261210-144329-onebot-event-l4/summary.md) |
| 7 | `xianyu` | cli · catbus 子进程 + 自研唤醒/历史兜底 | [catbus / MIT](https://github.com/cv-cat/catbus)（`catbus-cli` 0.3.0）+ 自研 IMPaaS 唤醒监听 | `■■■■■■` 6/6 | ✅ 真机可用 · ⚠ 风控退避 | 【平台】高风险；catbus `msg listen` 会跳过 `contentType:8 sessionArouse`，已用自研唤醒监听捕获 sessionId，再经 `msg history` 拉正文；【复用】2026-11-14 复核 catbus master / @earthchen-xianyu-sdk / pyxianyu / XianYuApis / xianyu-auto-reply，无许可清晰且覆盖唤醒的 Node 实现，保留自研（[登记表 §3.2](reuse-registry.md)）；【运行】高频拉取会触发滑块风控，代码自动退避 5 分钟 | 维持运行；上游支持 `sessionArouse` 或出现许可清晰的 Node 闲鱼 IM SDK 时重评 | [真机证据](../output/artifacts/20261114-141500-xianyu-l4/notes.md) · [xianyu 契约测试](../packages/provider-catbus/tests/provider-catbus-xianyu.test.mjs) · [上游取证](research/xianyu-catbus-msg-contract.md) |
| 8 | `taobao` | cli · catbus 子进程 JSONL + 自研 IMPaaS 唤醒 | catbus / MIT · [上游](https://github.com/cv-cat/catbus) | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-14）：真实荣耀官方旗舰店客服入站「感激不尽」→ AllBot 回复「淘宝 AllBot 出站测试」，平台 `platformMessageId=4404465280199.PNM`；【平台】仅私聊、无 `--to`、商品页有滑块，入站需自研唤醒 + `msg history` | 维持运行；复用评估已完成（[reuse-registry](reuse-registry.md) §3.1：无 MIT 替代，保留自研）；保持单一登录会话，避免滑块连续重试 | [L4 summary](../output/artifacts/20261114-153350-taobao-l4/summary.md) · [唤醒单测](../packages/provider-catbus/tests/provider-catbus-taobao-wake.test.mjs) · [契约 15 条](../packages/provider-catbus/tests/provider-catbus-taobao.test.mjs) · [E2E](../packages/provider-catbus/tests/provider-catbus-taobao-e2e.test.mjs) |
| 9 | `xhs` | cli · catbus 子进程 JSONL | [catbus / MIT](https://github.com/cv-cat/catbus) | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-14）：真实小红书账号入站「老慢了」→ AllBot 入库 → CLI 回复「收到，小红书真机测试成功」，平台历史确认出站、对方账号确认收到；【平台】仅单聊文本、群聊只读、自发消息识别 | 维持运行；可选补群聊只读与 Web 收件箱真机 | [L4 证据](../output/artifacts/20261114-112223-xhs-l4/summary.md) · [xhs 契约测试](../packages/provider-catbus/tests/provider-catbus-xhs.test.mjs) · [上游取证](research/xhs-catbus-msg-contract.md) |
| 10 | `douyin` | protocol · @alemonjs/douyin SDK 子进程 + 网页版 RPA daemon 兜底 | [@alemonjs/douyin / MIT](https://github.com/lemonade-lab/alemonjs) · [Playwright / Apache-2.0](https://github.com/microsoft/playwright) | `■■■■■■` 6/6 | ✅ 真机可用 | 【平台】桌面 HTTP **文本**发送被 `statusCode=3/checkCode=10509` 拒绝；已加官方网页版 RPA 兜底（常驻 daemon，文本热发送约 2–4s，Outbox 端到端约 4–5s）；纯媒体优先 SDK（实测文件成功），文本+媒体或 SDK 失败时走 daemon；视频出站仍不支持；入站正常 | 保持 daemon 与网页版登录态；冷却后重试 SDK；可选补视频 | [provider 测试](../packages/provider-douyin/tests/provider-douyin.test.mjs) · [L4 证据](../output/artifacts/20261114-112500-douyin-sdk-l4/summary.md) · [RPA 兜底](../output/artifacts/20261119-145100-douyin-rpa-send/summary.md) |
| 11 | `jd` | cli · catbus 子进程 JSONL | [catbus / MIT](https://github.com/cv-cat/catbus) | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-14）：真实商家客服入站 → AllBot `direction=inbound`；AllBot provider 回复「收到，谢谢」→ `platformMessageId=3212ca2d772540b5be5f3f4cfa1812a0`，平台历史确认出站、商家继续回复；【平台】买家侧咚咚、只发文本、不支持 `--to`；【官方】完整收发需咚咚 ISV 凭证 | 维持运行；官方 ISV 路线另立 provider | [JD 契约测试](../packages/provider-catbus/tests/provider-jd.test.mjs) · [L4 证据](../output/artifacts/20261114-114253-jd-l4/summary.md) · [取证](research/jd-catbus-msg-contract.md) |
| 12 | `http` | webhook · 本地 HTTP + `replyUrl` | 自研（通用兜底） | `■■■■■·` 5/6 | 🟢 可用（L3 收口） | 独立 `x-*` 渠道要求账号 token，可声明出站扩展和 `custom` 能力 | 按 [HTTP 接入](channel-setup/http.md) 配置 | [CLI E2E](../packages/cli/tests/e2e.test.mjs) · [外部渠道往返](../packages/server/tests/inbox-api.test.mjs) |
| 13 | `bilibili` | cli · bili-cli（扫码登录 + dm watch/send） | [bili-cli / MIT](https://github.com/kukemc/bili-cli)（PyPI `bili-agent`） | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-14）：真实账号「测试账号」UID 10000001 扫码登录；UID 350000001「测试对端」入站「我们已互相关注，开始聊天吧~」「[星星眼]」→ AllBot 回复「收到，B站接入测试成功」，平台历史 `from:"me"`、`seqno=2666804636012566`；【平台】官方无开放私信 API；【限制】500 字、最多 3 图、默认只能回复联系过你/互关的人 | 维持运行；可选补图片入站/出站真机与 `allowNew` 主动私信验证 | [契约 15 条](../packages/provider-bilibili/tests/provider-bilibili.test.mjs) · [真 CLI E2E](../packages/provider-bilibili/tests/provider-bilibili-e2e.test.mjs) · [L4 证据](../output/artifacts/20261114-175223-bilibili-l4/summary.md) · [取证](research/bilibili-web-im-contract.md) |
| 14 | `weibo` | official · 官方 Open IM WebSocket（仅所有者 ↔ 龙虾助手） | 微博开放平台（`open-im.api.weibo.com`）；协议参考 weibo-ai-bridge / 官方 OpenClaw 插件（MIT） | `■■■■■■` 6/6 | ✅ 真机可用 | 【范围】官方 Open IM 只转发所有者本人与 @微博龙虾助手 的会话，**不接收第三方用户私信**；【凭据】`appId`/`appSecret` 由私信 @微博龙虾助手 获取；【平台】官方未公开帧级文档；无发送 ACK；入站 base64 媒体降级 `unsupported` | 维持运行；好友/互关私信已由独立渠道 [`weibo_web`](channel-setup/weibo-web.md) 接续（L4，真实好友入站 + 出站通过） | [L4 证据](../output/artifacts/20261116-071758-weibo-l4/summary.md) · [契约 14 条](../packages/provider-weibo/tests/provider-weibo.test.mjs) · [真实 HTTP/WS 集成](../packages/provider-weibo/tests/provider-weibo-integration.test.mjs) · [真 CLI E2E](../packages/provider-weibo/tests/provider-weibo-cli-e2e.test.mjs) · [协议取证](research/weibo-open-im.md) |
| 15 | `weibo_web` | automation · 微博 PC 网页版 WebIM（Cookie 鉴权） | 微博网页版 `api.weibo.com/webim/`；协议参考 [bili-weibo-dm-backup / MIT](https://github.com/Tsingyun/bili-weibo-dm-backup)、[weibo-chat-auto / MIT](https://github.com/alloevil/weibo-chat-auto)（仅借协议，未复制代码） | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-16）：互关好友「测试好友」（uid `1000000001`）入站「消息」`5310000000000002` → AllBot 回复「收到，微博好友私信测试成功（AllBot L4）」平台消息 ID `5310000000000001`；【平台】非官方接口，Cookie 会过期，网页改版可能变更 `source` / 端点；【限制】只收单聊、好友/互关可发、2000 字符分块、图片入站仅公开 URL | 维持运行；Cookie 失效时重新运行 `npm run weibo-login`；可选补图片出站真机 | [L4 证据](../output/artifacts/20261116-161612-weibo-web-l4/summary.md) · [契约 14 条](../packages/provider-weibo-web/tests/provider-weibo-web.test.mjs) · [真 CLI E2E](../packages/provider-weibo-web/tests/provider-weibo-web-cli-e2e.test.mjs) · [登录脚本](../scripts/weibo-web-login.mjs) · [登录辅助测试 7 条](../packages/provider-weibo-web/tests/provider-weibo-web-login.test.mjs) · [协议取证](research/weibo-web-dm.md) |
| 16 | `wechat_ipad` | protocol · 本机 iPad 协议网关（WS 收 + HTTP 发） | 自研 · 网关 `stay-windows-amd64.exe`（用户自有实现参考，未复制第三方代码） | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-20）：真实网关 + 已登录 iPad；入站「您好」`msg_id=1598000001` / `new_msg_id=1740000000000000001`（WS 推送与 `GetRedisSyncMsg` 兜底双路径），回复发送者 `ret=0` 平台 ID `2200000000000000001`；零配置也注册，渠道名「微信ipad」，账号页扫码绑定/重登（网关没跑会自动拉起，失败退表单）；【平台】每设备 key 只允许一条 WS（`wsSingle`），探活必须走 HTTP；网关不推送自己发出的 `msg_type=1/3/49` 消息（仅见 `msg_type=51` 状态帧）；【媒体】入站图片落盘为 `uploadId`（base64 不入库），出站图片按 `imageId` 视为已接收；【名称】单聊用 `push_content`，历史会话读 `mod_contact_db` 回填（备注 > 昵称）；【未核实】文本上限与频控 | 维持运行；群成员目录 + 出站 @ 已补（假平台 L1）；网关成员接口返回 0 时回退最近发言成员 | [L4 证据](../output/artifacts/20261120-133254-wechat-ipad-l4/summary.md) · [契约 52 条](../packages/provider-wechat-ipad/tests/provider-wechat-ipad.test.mjs) · [@成员测试](../packages/provider-wechat-ipad/tests/provider-wechat-ipad-mentions.test.mjs) · [假网关](../packages/provider-wechat-ipad/tests/fake-gateway.mjs) · [协议取证](research/wechat-ipad-gateway.md) |
| 17 | `wecom_aibot` | official · 官方 WebSocket 长连接 | 企业微信智能机器人官方 WS（[aibot-node-sdk](https://github.com/WecomTeam/aibot-node-sdk) / MIT；仅参考协议，未复制代码） | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-11-20）：真实智能机器人 WS 鉴权通过，私聊入站「不会」`messageId=77727547c1b4588c1cc7d59fcd2453d6`、发送者 `测试用户` → `aibot_send_msg` 回复 `ok:true`；【平台】官方无入站 ACK、断线不重放，断线期间消息可能丢失；群聊只有被 @ 时平台才推送，未 @ 的消息不会到达；【限制】文本收发已实现，图片/文件/视频入站降级 `unsupported`、媒体出站未实现；【复用】未引入 SDK 依赖，按协议自研 | 维持运行；可选补媒体与断线重放实测；Secret 已在对话中出现，建议轮换后写回配置 | [L4 证据](../output/artifacts/20261120-163348-wecom-aibot-l4/summary.md) · [契约 17 条](../packages/provider-wecom-aibot/tests/provider-wecom-aibot.test.mjs) · [WS 客户端 6 条](../packages/provider-wecom-aibot/tests/node-websocket.test.mjs) · [账号绑定 9 条](../packages/provider-wecom-aibot/tests/provider-wecom-aibot-accounts.test.mjs) |

---

| 18 | `openim` | protocol · OpenIM Server webhook + REST | 自研 · OpenIM Server API（AGPL-3.0 / 商业双许可，仅进程外调用） | `■■■■■□` 5/6 | 🟢 可用（L3 收口） | 真实 OpenIM Server v3.8.3 联调通过（2026-11-24）：入站 `callbackAfterSendSingleMsgCommand`、出站 `send_msg`、after-send 回显、`pullNow` 回补 `pulled:2`；修复真实差异 `operationID`、`pull_msg_by_seq` 的 `num/order/Msgs/base64`；【限制】未接真实用户 SDK 客户端（不宣称 L4），撤回/已读未映射，出站媒体只支持 url；【证据】`output/artifacts/20261124-052147-openim-live/` | [契约测试 18 条](../packages/provider-openim/tests/provider-openim.test.mjs) · [L3 summary](../output/artifacts/20261124-052147-openim-live/summary.md) · [接入文档](channel-setup/openim.md) |
| 19 | `kook` | official · Bot Token + WebSocket 网关 | KOOK 开放平台 <https://developer.kookapp.cn/>；自研 HTTP API v3 + WS（未引入 SDK） | `■■■■■■` 6/6 | ✅ 真机可用 | 已真机（2026-12-10）：真实用户 `867079479` 入站「@阿斯顿撒 你好」`06814f08-05ee-41c2-b761-c24efe2f682c` → AllBot 回复「你好」命令 `3134d99f-6868-4af1-823d-807daddd0caa`，平台消息 `6c402c27-3f5b-47de-a2e5-a42dafde161f`；KMarkdown 用户/角色/频道/@全体归一化为 `mention.kind`、Web 收件箱 chip、Web @ 选择器（成员/角色/全体/在线）、自身回显与本地出站合并为一条；【平台】每日 10000 条配额、单条 8000 字符；断线重连带 resume（session_id + sn）；出站文本/图片/mention；【复用】官方 JS SDK 会引入运行时依赖且许可证未核实，保持零依赖自研 | 维持运行；可选补图片/文件出站真机 | [L4 summary](../output/artifacts/20261210-111500-kook-l4/summary.md) · [契约测试 39 条](../packages/provider-kook/tests/provider-kook.test.mjs) · [协议取证](research/kook-protocol.md) |

| 20 | `wechat_selkies` | automation · 外部 Docker 容器（Selkies 桌面 + 导出 API + Pelorus） | [wechat-selkies / MIT](https://github.com/nickrunning/wechat-selkies) + Selkies/Pelorus（MPL-2.0，仅调 API）+ 官方微信 Linux 客户端（专有，随镜像，仅个人使用；未复制源码） | `■■■■■■` 6/6 | ✅ 真机可用 | 【运行】需要本机 Docker Desktop/Engine，`SYS_PTRACE` 仅导出启用时添加；首次登录需在浏览器桌面扫码，导出密钥仅 x86_64；【平台】只轮询导出 API 收文本，UI 只能按显示名定位（同名会话需 `chatNameOverrides`，否则拒绝发送）；【限制】文本/原生引用/群聊 @/图片；文件、语音、视频显式拒绝；服务停机期间入站无自动补录；【风险】high，UI 自动化与平台条款灰区；【复用】无官方私信 API，仅以外部镜像/HTTP 复用 | 按 [channel-setup/wechat-selkies.md](channel-setup/wechat-selkies.md) 运行 `npm run wechat-selkies-setup` → 扫码 → 绑定账号 → 真实文本单聊/群聊收发（已升 L4） | [契约测试](../packages/provider-wechat-selkies/tests/provider-wechat-selkies.test.mjs) · [运行时](../scripts/wechat-selkies-runtime.mjs) · [接入文档](channel-setup/wechat-selkies.md) |
| 21 | `taobao_merchant` | official · TOP HTTP API 轮询 | 淘宝开放平台 <https://open.taobao.com/> 官方 API；自研 raw HTTP（复用评估见 [reuse-registry.md](reuse-registry.md) §3） | `■■■■□□` 4/6 | 🟡 代码就绪、待真机 | 【平台】官方开放平台不开放买家私信/客服消息收发接口，本渠道仅同步店铺信息与订单增量，出站拒绝；【凭据/资质】需企业主体与 AppKey/AppSecret/SessionKey，敏感接口可能要求在聚石塔内调用；【未核实】真实店铺字段、增量窗口与权限需用真实凭据复核 | 用真实淘宝商家开放平台应用绑定账号并验证 `taobao.shop.get` / 订单增量同步（L4 仅指订单事件同步，不含买家私信） | [契约测试 12 条](../packages/provider-taobao-merchant/tests/provider-taobao-merchant.test.mjs) · [取证](research/taobao-tmall-official-api.md) |

## 2. 阻塞清单

| 阻塞类型 | 影响渠道 | 现象 / 原因 | 解除条件 | 下一步 |
|---|---|---|---|---|
| 缺真实凭据/账号 | 4×catbus | 代码与契约测试已完成，没有可用账号或应用 | 拿到对应平台账号/应用凭据 | 按各渠道 L4 runbook 接入 |
| 需要公网 HTTPS 回调 | `qqbot`（Webhook 模式）、`wecom_kf`、`wecom` | 平台必须能访问到 AllBot 的回调地址；`wecom_kf` 与 `wecom` 已用临时隧道通过 L4 | 公网域名 + HTTPS + 反向代理/隧道 | 优先做免公网的 `dingtalk`、`feishu`；`wecom_kf` / `wecom` 换稳定回调地址 |
| ⛔ **缺固定公网地址（域名/服务器）** | `wecom_kf`、`wecom` | **当前只有临时隧道地址**，隧道重启、换网络或进程退出后 URL 变化，企业微信回调会失效；消息本身不丢，但新消息不会自动进来。**注意：只影响入站；发消息是 AllBot 主动调 `qyapi.weixin.qq.com` 的 `gettoken` / `send_msg`，不依赖隧道，出站仍可发** | 准备一个**域名 + Cloudflare Tunnel**，或**服务器 + nginx/frp** 反代到本机 `127.0.0.1:8790`（客服）/ `8792`（应用） | 临时先用：每次重启隧道后，到企业微信后台更新回调 URL；有域名/服务器后再改成固定地址 |
| 本机登录态/CLI | 4×catbus | 需要本机 catbus 与平台登录态 | 本机登录 catbus，保持在线 | 登录后逐平台做 L4 |
| ⚠ **闲鱼滑块风控** | `xianyu` | 连续高频调用 `login.token` / `msg history` 会触发 `FAIL_SYS_USER_VALIDATE`（RGV587 滑块）。入站唤醒与历史拉取本身已验证可用 | 在闲鱼 App/网页完成滑块验证；代码侧已改为唤醒即拉一次、风控自动退避 5 分钟，禁止连续重试 | 等待风控解除后维持低频运行；证据 `output/artifacts/20261114-141500-xianyu-l4/` |
| ⛔ **淘宝推送未达 + 商品页滑块** | `taobao` | Cookie 登录与 `auth status` 正常，catbus `msg listen` 连接 `ok:true`，但真实卖家回复在多次重启监听、关闭浏览器后仍未进入 JSONL；`--item` 主动发起报「淘宝要求滑块验证」；短链 `e.tb.cn` 无法被 catbus 解析。期间受控浏览器还登录成过另一个账号（`unb` 不匹配） | 上游修复淘宝 listen，或按闲鱼方案实现淘宝 IMPaaS 唤醒 + `msg history`，并保持单一登录会话 | 参考 `packages/provider-catbus/src/xianyu-im.js` / `xianyu-poll.js` 实现淘宝版本；证据 `output/artifacts/20261114-143604-taobao-l4-attempt/` |
| 运行环境 | `onebot` | NapCat 需管理员启动，登录态会过期 | 页面「渠道账号」可一键启动协议端，入站断线自动重连 | 已有 L4；按需重扫码 |
| 缺真实 Open IM 凭证 | `weibo` | 代码与 14 条契约测试完成，没有微博分配的 `appId`/`appSecret`；2026-11-16 预检官方 token 端点可达（HTTP 200 / `code 40003 invalid credentials`），网络与请求体格式正常 | 私信 @微博龙虾助手 发送「连接龙虾」取得凭证 | 填 `weibo.accounts[0]` 后按 L4 步骤验证 |

---

## 3. 新建渠道任务时必须做什么

### 3.1 建任务（G0）

1. **先做复用评估**：搜索官方 API/SDK、维护中的开源项目和其他公开实现；采用项登记到 [reuse-registry.md](reuse-registry.md)（URL、许可证、版本、复用方式），决定自研的写明原因。没有评估结论不要进入 G1。
2. 在 §1 表格新增一行，填：channel id、接入方式、来源/许可、进度 `■□□□□□ 1/6`、状态、当前问题、下一步、证据。
3. 同步 `docs/channel-matrix.md`；未实现的渠道同步登记到 `packages/planned/`。
4. 在 `docs/ams-v1-channel-mapping.md` 补充或标注该渠道的消息段映射（如适用）。
5. 不允许只在聊天、提交信息或 issue 里记录任务。

### 3.2 推进阶段

| 完成的事 | 必须更新 |
|---|---|
| 找到官方文档 / 真实报文 / 签名规则 | G1 → 进度 2/6；证据写入 `docs/research/` 或 AMS 映射 |
| 假平台与契约测试全绿 | G2 → 3/6；附测试路径 |
| 入站/出站/能力/配置样例完成 | G3 → 4/6；矩阵改为「代码就绪」 |
| 真进程 E2E 通过 | G4 → 5/6；附 E2E 测试路径 |
| 真实账号收发成功 | G5 → 6/6；矩阵改为「已实现」，`docs/verification.md` 改 L4，证据放 `output/artifacts/<批次>/` |

### 3.3 遇到阻塞

1. 在 §2 新增一行：阻塞类型、影响渠道、现象/原因、解除条件、下一步。
2. 在 §1 对应渠道的「当前问题/阻塞」写同一问题的简版。
3. 阻塞超过 1 天仍未解除时，必须在 §1 的「下一步」写清当前等待谁/什么条件，不能静默挂起。

### 3.4 禁止事项

- 把「代码写完」写成 G5 / L4。
- 用测试数量代替真实账号验证。
- 没有证据链接就宣称完成。
- 把 planned 渠道写成「已实现」。
- 在矩阵、台账、面板三处写互相矛盾的状态。
- 只改台账/矩阵、不改本面板：`packages/planned/tests/channel-task-progress.test.mjs` 会让全量测试红灯。
- 没做复用评估就默认自研；没登记 URL/许可证就声称「复用」。

---

## 4. 新任务卡片模板

新建渠道任务时，先复制这段到任务记录或提交说明，再同步到 §1：

```md
### <channel id>（<中文名>）

- 复用评估：<官方 SDK / 开源项目 URL + 许可证 / 自研原因>
- 来源 / 许可：
- 接入方式：
- 当前阶段：G0
- 进度：■□□□□□ 1/6
- 当前状态：⏳ 未开始
- 目标验收：G4（L3）/ G5（L4）
- 当前问题：
- 下一步：
- 证据：
```

---

## 5. 维护记录

| 日期 | 变更 |
|---|---|
| 2026-11-13 | 建立面板：`onebot` G5；`http` G4 收口；`mp` G4；10 个代码就绪渠道 G3；6 个 planned + 1 个 unavailable G0 |
| 2026-11-13 | 同步 `dingtalk` 真机 L4：G5 增至 2；代码就绪降为 11；面板、矩阵与台账顶部口径已对齐 |
| 2026-11-13 | 同步 `qqbot` 生产环境单聊 L4：G5 增至 3；代码就绪降为 10；面板、矩阵与台账顶部口径已对齐 |
| 2026-11-13 | 同步 `wecom_kf` 真机 L4：G5 增至 4；代码就绪降为 8；真实微信客户入站 + 出站证据见 `output/artifacts/20261113-190315-wecom-kf-l4/verification.md` |
| 2026-11-14 | 标记 `wecom_kf` 长期运行阻塞：**需要域名/服务器**做固定公网 HTTPS；当前 localtunnel 临时地址重启会变 |
| 2026-11-14 | 同步 `wecom` 真机 L4：G5 增至 5；代码就绪降为 7；真实成员入站「您好」+ 出站回复证据见 `output/artifacts/20261114-092649-wecom-l4/verification.md`；标记临时隧道长期运行阻塞 |
| 2026-11-14 | 标记 `mp` 账号阻塞：当前“二斤计划”为个人订阅号/未认证，后台没有「设置与开发」入口，无法配置服务器回调；客服消息仅认证服务号可用。代码与 L3 E2E 已完成，阻塞不在代码；证据 `output/artifacts/20261114-mp-account-blocked/screenshot.png` |
| 2026-11-14 | 同步 `feishu` 真机 L4：企业自建应用长连接入站 + Web 收件箱回复「你也好」→ 平台 `message_id`；G5 增至 6；证据 `output/artifacts/20261114-100331-feishu-l4/summary.md`；逐渠道配置见 `docs/channel-setup/feishu.md` |
| 2026-11-14 | `xianyu` 契约对齐 catbus-cli 0.3.0：新增 `provider-catbus-xianyu.test.mjs` 与假平台，覆盖 `conversation_id/from/created_at/media`、文字/图片/交易卡片、缺 id 拒收、出站 `--conversation`/`--image` 与风控不可重试；补取证 `docs/research/xianyu-catbus-msg-contract.md` 与 `auth login` 安装步骤。仍为 L1，待真机 |
| 2026-11-14 | `xianyu` 真机：扫码登录账号 `1000000002`；历史读到入站「能打折吗」14:08:11，出站「收到，闲鱼接入测试成功」14:11:34（`4390000000001.PNM`）。发现 catbus 0.3.0 `msg listen` 把 `contentType:8 sessionArouse` 当状态推送跳过，实时入站为空；证据 `output/artifacts/20261114-141500-xianyu-l4/`；修复前不标 L4 |
| 2026-11-14 | `xianyu` L4：新增自研 IMPaaS 唤醒监听（`src/xianyu-im.js`、`src/ws.js`），捕获 catbus 跳过的 `sessionArouse` 后按 `sessionId` 调 `msg history`，已真实输出入站「能打折吗」；轮询改为唤醒即拉一次，风控自动退避 5 分钟；出站真实成功；G5 增至 10 |
| 2026-11-14 | `xianyu` 复用评估：catbus master（`dc078b2`）仍跳过 `sessionArouse`；`@earthchen/xianyu-sdk` npm 标 MIT 但仓库无 LICENSE、无唤醒/历史；`pyxianyu` MIT Python 未证明唤醒；`XianYuApis` 无 LICENSE、`xianyu-auto-reply` AGPL 仅参考。结论保留自研唤醒 + catbus 登录/出站/历史，无新增依赖；见 [reuse-registry.md](reuse-registry.md) §3.2 |
| 2026-11-14 | `taobao` 契约对齐 catbus-cli 0.3.0：新增 `src/taobao.js`、`provider-catbus-taobao.test.mjs`（10 条）、`taobao-helpers.test.mjs`（5 条）与 `provider-catbus-taobao-e2e.test.mjs`（真 CLI + 假 catbus 子进程入站 → SQLite → Outbox → `--conversation` / `--item` 出站）；Cookie 登录、`--item` 商品发起、多图、无 `--to`/视频的拒绝与取证 `docs/research/taobao-catbus-msg-contract.md` 已落地；G4，仍待真机 Cookie 做 L4 |
| 2026-11-14 | `taobao` 真机尝试未达 L4：Cookie 自动导入成功（`tb3120248354`，`logged_in:true`），`catbus taobao msg listen` 连接 `ok:true`；短链 `e.tb.cn` 无法解析、直连商品页触发滑块；浏览器/手机 App 的卖家真实回复在多次重启监听后仍未进入 catbus 推送；期间受控浏览器登录成另一账号（`unb` 不匹配）。证据 `output/artifacts/20261114-143604-taobao-l4-attempt/`；维持 L3，下一步按闲鱼方案补淘宝 IMPaaS 唤醒 + `msg history` |
| 2026-11-14 | `taobao` 自研 IMPaaS 唤醒（`src/taobao-im.js`）落地：WSS `/reg` + `/r/SyncStatus/ackDiff` + 心跳 + 推送帧会话 ID 提取 + `catbus msg history` 补拉，新增 `provider-catbus-taobao-wake.test.mjs` 5 条单测；真实运行时 token 接口改用 catbus 内部浏览器指纹 `HttpClient`，推送用 catbus `decrypt` 解码；出站前暂停唤醒 15 秒并让出连接。真实荣耀客服入站「感激不尽」`4407499621815.PNM` → AllBot 出站「淘宝 AllBot 出站测试」`4404465280199.PNM`；G5 增至 11；证据 `output/artifacts/20261114-153350-taobao-l4/`；全量 536 pass / 0 fail |
| 2026-11-14 | `weibo` 从 planned 推进到 G3/L1：改走微博官方 Open IM（`open-im.api.weibo.com`，token `open/auth/ws_token`、WebSocket `ws/stream`），不依赖 catbus；新增 `packages/provider-weibo/` 与 14 条契约测试，覆盖 token/WS、入站文本与 input 媒体、2000 字符分块、心跳、4002 重连、401 鉴权失败；协议取证 `docs/research/weibo-open-im.md`；当前缺真实 `appId`/`appSecret`，L4 待办 |
| 2026-11-14 | `weibo` 补到 G4/L3：新增真实 HTTP token + Node WebSocket 集成测试、真 `allbot listen` 子进程 E2E（本地 Open IM 桩 → SQLite → JSONL）；台账/矩阵/面板改为 L3；L4 仍待真实 `appId`/`appSecret` |
| 2026-11-16 | `weibo` L4 预检：官方 token 端点可达，假凭证返回 HTTP 200 / `code 40003 invalid credentials`，说明网络与请求体格式正确；本机 `allbot.config.json` 尚无 `weibo` 段，L4 待用户私信 @微博龙虾助手 取得真实 `appId`/`appSecret` |
| 2026-11-16 | `weibo` **L4**：真实凭证换取 token（uid 1000000007）；所有者账号私信 @微博龙虾助手「您好」→ AllBot 入库 `5310000000000003` → CLI 入队回复「收到，微博 L4 测试成功」→ Outbox `submitted`（无 ACK）→ 用户确认收到；证据 `output/artifacts/20261116-071758-weibo-l4/`。**范围限制**：平台只转发所有者本人 ↔ @微博龙虾助手 的会话，另一个微博号发给龙虾助手/个人账号的私信未到达，不接收第三方用户私信 |
| 2026-11-14 | `pinduoduo` 从 planned 推进到 G3/L1：确认官方 Open API 只有 PMC 消息推送、无客服 IM；改走商家后台 `mms.pinduoduo.com` + `wss://m-ws.pinduoduo.com/`；新增 `packages/provider-pinduoduo/`、21 条 provider 契约测试 + 8 条 HTTP 客户端测试，覆盖 WS 握手/客服上线、文本/图片/视频/商品/订单/撤回、自发消息、缺 `msg_id` 拒收、文本/图片出站、轮询基线/补历史；协议取证 `docs/research/pinduoduo-merchant-web-protocol.md`，L4 步骤 `docs/l4-pinduoduo-runbook.md`；当前缺真实商家 Cookie，L4 待办 |
| 2026-11-14 | `pinduoduo` L4 验证阻塞：用户确认**没有可用的拼多多商家账号/客服工作台**，无法完成真实登录与收发；停止验证尝试，渠道保持 L1 代码就绪并标记 ⛔ 阻塞。等有真实商家账号后按 `docs/l4-pinduoduo-runbook.md` 继续 |
| 2026-11-14 | `pinduoduo` 复用复核：官方只有 PMC 消息推送，无客服 IM；复核 MIT/Apache 候选后无可用实现（`pdd-cs-gateway` 网关/接口未核实、`JC0v0` 无 LICENSE、`mf-yang` NOASSERTION、`ChatGPT-On-CS` AGPL、npm SDK 仅开放平台），继续自研；登记见 [reuse-registry.md](reuse-registry.md) §3.1 |
| 2026-11-14 | `kuaishou` 从 planned 推进到 G3/L1：确认官方无公开私信收发 API（小程序客服仅工作台，电商客服 API 未公开，catbus 明确不支持 `msg`）；改走自研 CDP 浏览器 RPA，驱动已登录的 `im.kwaixiaodian.com/workbench`，轮询会话/消息并输入发送；新增 `packages/provider-kuaishou/` 与 15 条契约测试、`scripts/kuaishou-bridge/`（零运行时依赖）；RPA 参考 [dxl-commerce-agent / MIT](https://github.com/whichmen/dxl-commerce-agent)，选择器已用当前前端 bundle 核对；当前缺真实小店客服账号 + Chrome 登录态，L4 待办 |
| 2026-11-14 | `bilibili` 从 planned 推进到 G4/L3，并改为**复用 bili-cli**（MIT，PyPI `bili-agent`）而非自研 HTTP：`packages/provider-bilibili/` 只做 `bili dm watch`/`dm send` 子进程封装、AMS 映射与错误分类；15 条契约测试 + 真 CLI 子进程 E2E（`allbot listen` → 假 bili-cli → SQLite → Outbox → `dm send`）；扫码登录、限流与风控由 bili-cli 负责；协议与风险取证 `docs/research/bilibili-web-im-contract.md`，配置 `docs/channel-setup/bilibili.md` |
| 2026-11-14 | `bilibili` **真机 L4**：真实账号「测试账号」UID 10000001 扫码登录；UID 350000001「测试对端」入站「我们已互相关注，开始聊天吧~」「[星星眼]」→ AllBot 回复「收到，B站接入测试成功」，平台历史 `from:"me"`、`seqno=2666804636012566`；真机同时暴露 B站 type=18 系统提示被误标 outbound，已修正为 `direction=system` / `[系统提示]` 并补测试；证据 `output/artifacts/20261114-175223-bilibili-l4/`；G5 增至 12 |
| 2026-11-14 | `bilibili` **主库验证**：把 bilibili 加入真实 `allbot.config.json` 并重启 8788；主库 `./allbot.db` 收到 UID 350000001 入站「 1」→ AllBot 出站「收到，B站主库入站已确认」`seqno=2666829130727428`；修复 `includeSelf` 默认 true 导致 watch 与 Outbox 重复记录自发消息，改为默认 false；证据 `output/artifacts/20261114-175223-bilibili-l4/main-db-rows.json` |
| 2026-11-14 | 新增**复用优先**规则：渠道 G0 先搜索官方 SDK/维护中的开源实现；采用项登记 `docs/reuse-registry.md`（URL/许可证/版本/方式），自研写明原因；新增登记表与自研待评估清单 |
| 2026-11-14 | `wecom` / `wecom_kf` 复用评估完成：官方无面向自建应用的 Node 服务端 SDK；`@wecom/crypto` 1.0.1（MIT）是最接近的官方加解密库，但为保持零运行时依赖未引入；社区 `@agentor/chat-wecom` 0.1.3 / `@onebots/adapter-wecom` 3.0.19（均 MIT）不采用。保持自研 raw HTTP + `shared/wecom-crypto.js`；详见 [reuse-registry.md](reuse-registry.md) §3.1 |
| 2026-11-14 | `kuaishou` 标记 L4 阻塞：没有可用的小店商家账号/客服工作台，登录态无法稳定保持；停止本次 L4 尝试，代码保持 L1。个人网页版确认无「消息/私信」入口；安卓 App RPA 不在当前范围。 |
| 2026-11-16 | 新增 `weibo_web`（微博好友私信，automation）：官方 Open IM 只覆盖所有者 ↔ 龙虾助手，官方 v2 私信接口需高级权限；改走 PC 网页版 WebIM（`api.weibo.com/webim/`）Cookie 鉴权，`contacts.json` 发现单聊、`conversation.json` 补消息、`new.json` 发送；新增 `packages/provider-weibo-web/`、14 条契约测试与真 CLI 子进程 E2E；协议取证 `docs/research/weibo-web-dm.md`，配置 `docs/channel-setup/weibo-web.md`；G3/L1，待真实 Cookie 做 L4 |
| 2026-11-16 | `weibo_web` 新增自动登录：`scripts/weibo-web-login.mjs` 用 Chrome/Edge CDP 打开 `weibo.com`，登录后自动抓取 `api.weibo.com` 可用 Cookie、验证 `query_primary_info.json` 并写入 `allbot.config.json`；零第三方依赖，不打印 Cookie，默认清理临时 profile；新增 `src/login.js` 与 7 条 Cookie 过滤/配置合并测试；`npm run weibo-login` 可直接运行 |
| 2026-11-16 | `weibo_web` 真机登录与读取：自动登录脚本真实登录成功（uid `1000000007`），真实 `contacts.json` 读取 30 个单聊会话、`conversation.json` 返回 5 条消息；真实 `allbot listen` 可启动并轮询。等级从 L1 校正为 **L3**；真实出站发送被权限分类器拦截，待用户批准或好友发消息后补 L4 |
| 2026-11-16 | `weibo_web` **真实好友入站 L4 半边通过**：互关好友「测试好友」（uid `1000000001`）发来「消息」，真实监听捕获 `messageId=5310000000000002`、`sessionId=1000000001`、`direction=inbound`，写入 AMS/SQLite/JSONL；证据 `output/artifacts/20261116-161405-weibo-web-l4-inbound/`；出站回复仍需用户授权 |
| 2026-11-16 | `weibo_web` **L4**：用户明确授权后向互关好友「测试好友」发送「收到，微博好友私信测试成功（AllBot L4）」，Outbox `submitted`（attempts 1），平台消息 ID `5310000000000001`，created_at 16:15:53；真实入站 + 出站闭环完成；证据 `output/artifacts/20261116-161612-weibo-web-l4/`；G5 增至 14 |
| 2026-11-17 | 14 个已接入渠道补齐**页面内账号接入与在线状态**：provider 实现 `accounts.status/describe/configPath/logout/login`，页面「渠道账号」支持扫码/浏览器/表单/外部四种流程、重新登录、检测与解绑；配置写回 + 热加载由 `packages/server/src/accounts.js` 统一负责。`mp`、`pinduoduo`、`kuaishou` 暂未接入；契约见 [account-connection.md](account-connection.md)。渠道等级 L0~L4 不变 |
| 2026-11-17 | 会话显示名与 AMS 媒体核对：store 会话摘要新增持久 `peerName`（最近一条带昵称的入站消息），最后一条是出站回复也不会退回平台 ID；`bilibili`、`douyin`、`feishu`、`wecom`、`wecom_kf`、`weibo`、`xhs`、`catbus` 四平台补入站昵称映射。媒体按平台能力补齐：`wecom`/`wecom_kf` 图片/语音/视频/文件收发，`feishu`/`dingtalk` 图片/文件/音视频，`douyin` 图片/文件，`weibo` 图片/文件，`bilibili`/`weibo_web` 图片；没有上游字段的类型保持 `unsupported`，不伪造 |
| 2026-11-17 | 历史会话补名：schema v3 新增 `conversations.peer_name`，`serve` 启动后台调用 provider 的 `accounts.resolvePeerName` 并写回。真机实测补全 6/12：抖音、小红书、企业微信、微信客服、京东、QQ 群已得到真实名字；飞书缺 `im:chat:readonly` / `contact:contact.base:readonly`，钉钉群缺 `open_app_api_base`，开通权限后重启会自动重试。契约见 [account-connection.md](account-connection.md) §5.1 |
| 2026-11-17 | 补名兜底：`weibo` 官方通道固定显示「微博龙虾助手」；B站 `84442493013*` 官方通知号用通知正文作会话名（如「UP主荣誉周报」）；对话右上角新增手动重命名（`POST /api/conversations/:id/name`），平台不提供名字的会话可直接改名。飞书/钉钉仍需各自开放平台权限 |
| 2026-11-20 | 新增 `wechat_ipad`（微信 iPad 协议，protocol）：本机网关 WS `/ws/GetSyncMsg`（Origin/UA/Referer 三件套、`wsSingle` 单连接）+ `/other/GetRedisSyncMsg` 拉取兜底；发送纯 HTTP `SendTextMessage` / `SendImageMessage`，逐条 `ret=0` 判定；零依赖 RFC6455 客户端；新增 `packages/provider-wechat-ipad/` 与 22 条假网关契约测试；协议取证 `docs/research/wechat-ipad-gateway.md`，配置 `docs/channel-setup/wechat-ipad.md`；G3/L1，待真实网关 + 已登录 iPad 做 L4 |
| 2026-11-20 | `wechat_ipad` **真机 L4**：真实网关重启后设备会话过期，扫码重新登录；入站「您好」`msg_id=1598000001` / `new_msg_id=1740000000000000001`（WS 推送 + `GetRedisSyncMsg` 兜底双路径），回复发送者 `ret=0` 平台 ID `2200000000000000001`；发现并修复 19 位 `new_msg_id` 的 JSON 精度丢失（新增 2 条契约测试，总数 24）；证据 `output/artifacts/20261120-133254-wechat-ipad-l4/`；G5 增至 15 |
| 2026-11-20 | `wechat_ipad` 接入渠道目录：零配置也注册，渠道名改为「微信ipad」；账号页改为扫码优先（网关在线自动 `GenAuthKey3` + `GetLoginQrCodeNew`，网关没跑尝试拉起内置网关，失败才退回设备 key 表单）；`replyTo`/`mention` 显式拒绝；入站图片落盘为 `uploadId`、出站图片按 `imageId` 判定；单聊用 `push_content`、历史会话读 `mod_contact_db` 回填名称；未扫码 key 默认复用 10 分钟并支持 `autoGenKey:false`；契约测试 37 条 |
| 2026-11-24 | OneBot 11 入站补齐：`message` 为 CQ 码字符串时解析为 AMS 段（支持转义、`at all`，未闭合 CQ 按文本保留），`message_sent` 按 outbound 入库，私聊会话取 `target_id`；新增 6 条契约测试；全量 1080 pass / 0 fail（串行） |
| 2026-11-24 | OneBot 传输与版本扩展：新增账号级 `inbound.mode`=`http`/`ws-server`（HTTP POST/反向 WS 入站，token 校验、CQ 字符串复用）；新增 OneBot 12 兼容模式（`type`/`detail_type` 事件、`send_message` 动作、`get_self_info`、`file_id` 媒体，URL/data 媒体出站拒绝）；新增 6 条契约测试；全量 1086 pass / 0 fail（串行）；OneBot 12 仅假平台，未真机 |
| 2026-11-24 | 新增 `openim`（OpenIM Server，protocol）：webhook 收 `callbackAfterSendSingleMsgCommand` / `callbackAfterSendGroupMsgCommand`，REST `/msg/send_msg` 出站；映射 101/102/103/104/105/106/107/108/109/110/114/115/117；`/msg/newest_seq` + `/msg/pull_msg_by_seq` 按会话 seq 回补；契约测试 16 条（假 webhook + 假 REST）；撤回/已读尚未映射；出站媒体只支持 url，多段/卡片/链接/贴纸不支持；G3/L1，待真实 OpenIM Server 做 L3/L4 |
| 2026-11-24 | `openim` **真实 OpenIM Server L3**：启动 OpenIM v3.8.3 容器；admin token 创建 `allbot`/`tester` 并导入双向好友；真实入站 webhook 到达、出站 `send_msg` 返回 serverMsgID、after-send 回显、`pullNow` 回补 `pulled:2`；修复 `operationID` 缺失、`pull_msg_by_seq` 的 `num/order/Msgs/base64` 差异；证据 `output/artifacts/20261124-052147-openim-live/`；未接真实用户 SDK 客户端，不宣称 L4 |
| 2026-11-26 | 全渠道结构化引用：新增 `packages/shared/quote.js`（`<provider>.quote.v1` 引用段、`quoteBlockText`、`quoteSegmentsText`）；服务端解析 `replyTo` 目标（内部 ID / 平台 ID / 出站 attempts 回执 ID），目标不支持原生引用时转换为 custom 引用段并记录 `transformations`；21 个渠道显式声明 `reply` 三布尔与自定义引用段；qqbot 103 入站改为 `qqbot.quote.v1`；Web 收件箱新增「引用」入口与 `*.quote.v1` 引用块渲染；新增契约/矩阵测试 `packages/cli/tests/quote-contract.test.mjs`、`quote-matrix.test.mjs` 与各 provider 出站引用用例。设计 [ams-v1-quote-display-design.md](ams-v1-quote-display-design.md) §0.3；未做真机回归（字段级实现） |
| 2026-11-26 | 全渠道媒体段收发验证：21 个渠道按 `segments.receive` / `segments.send` 逐类型补契约测试（图片/视频/语音/文件/表情/链接/位置），新增 74 条测试；修复 OneBot 12 文件出站丢失 `segment.filename`、微博未知 `input` 段被静默丢弃、淘宝 custom 引用段被出站校验误拒、段级 `durationMs` 未归一化到 `media.durationMs`。已知降级：`mp` link 走文本 URL；legacy `http` 的任意 custom 需改用声明 schema 的 `x-*`；OneBot 12 不支持 sticker/link/非引用 custom 出站。全量 1220 pass / 0 fail（串行） |
| 2026-11-26 | 入站展示保真：微博超大 base64 媒体落盘 `uploadId`（不再显示 `[图片]`）；飞书表情支持原样转发（`sticker` + 入站 `file_key`）；页面补齐链接缩略图/描述、位置 OSM 链接与媒体 caption；新增共享入站落盘 helper；`wecom` / `wecom_kf` / `mp` 的 native 媒体支持按需 `media/get` 取回。全量 1229 pass / 0 fail（串行） |
| 2026-11-27 | 入站媒体持久化与剩余可行出站：10 个渠道的临时公网 URL 在接收时落盘 `uploadId`（qqbot/dingtalk/mp/openim/catbus/douyin/bilibili/kuaishou/pinduoduo/weibo_web）；`wecom_aibot` 支持图片/文件/视频入站解密与图片/视频/语音/文件出站分片上传；`dingtalk` 视频出站支持 `sampleVideo`（需封面）。全量 1249 pass / 0 fail（串行） |
| 2026-12-10 | 新增 `wechat_selkies`（微信桌面版，automation）：外部 Docker 容器（官方微信 Linux + Selkies 桌面）+ 只读导出 API 轮询入站 + Pelorus 桌面 API 出站；`packages/provider-wechat-selkies/` 假 Docker/导出/Pelorus 契约测试，`scripts/wechat-selkies-runtime.mjs` 提供 setup/status/start/stop；G3/L1，待真机 L4 |
| 2026-12-10 | 新增 `kook`（KOOK 官方 Bot Token + WebSocket 网关，official）：`GET /api/v3/gateway/index?compress=0` 取网关，处理 HELLO / ping-pong / `s=0` 消息事件；群聊 `message/create`、私聊 `direct-message/create`，文本 8000 字符分块、原生 `quote`、图片先 `asset/create` 上传；KMarkdown 用户/角色/频道/@全体归一化为 `mention.kind`、自身回显与出站合并；系统消息与其他机器人消息过滤；新增 `packages/provider-kook/` 与 39 条假 HTTP/WS 契约测试；协议取证 `docs/research/kook-protocol.md`，配置 `docs/channel-setup/kook.md`；真实入站「@阿斯顿撒 你好」`06814f08-05ee-41c2-b761-c24efe2f682c` → 出站平台消息 `6c402c27-3f5b-47de-a2e5-a42dafde161f`，**G5/L4**；证据 `output/artifacts/20261210-111500-kook-l4/` |
| 2026-12-10 | 通用群聊 @ 目录与选择器：provider 新增可选 `directory.list`，服务端 `GET /api/conversations/:id/directory`，Web 群聊输入框新增 @ 菜单（成员/角色/全体/在线）；KOOK 真实取到 2 成员 + 4 角色，OneBot/飞书/OpenIM 已接入，钉钉接入官方成员接口（需 `qyapi_chat_manage`），QQ 官方接入白名单成员接口（11253 回退 @全体），HTTP 通过 `directoryUrl` 由外部提供；私聊不显示 @ 菜单 |
| 2026-12-11 | `wechat_selkies` 稳定化：纯 UI 入站支持文本/引用/图片/群聊 @；图片优先读 ImageTemp 解密副本并按副本数补齐，`wxgf`（HEVC）用容器 ffmpeg 转 PNG；图片顶出视窗时向上补扫；页面 @ 接入结构化成员目录与搜索菜单，mention 段带 nativeId/kind，入站 @ 解析为 mention 段并渲染蓝色 chip；原生引用按控件树 bounds 定位气泡并自动清理失败残留草稿；真机文本/引用/图片/@ 已联调，台账已升 L4 |
| 2026-12-11 | 渠道收缩：删除 `mp`、`pinduoduo`、`kuaishou` 的 provider 包、测试、CLI 装配、配置样例与接入/取证文档；`http`、`openim` 保留代码与 CLI 能力，但从 Web 渠道列表隐藏（API 仍可用）。当前 20 个代码装配渠道：18 个 L4、2 个 L3 |
| 2026-12-16 | 新增 `taobao_merchant`（淘宝商家官方开放平台，official）：`taobao.shop.get` 鉴权/店铺探测 + `taobao.trades.sold.increment.get` 订单增量轮询，映射为 AMS `card` 系统消息（`messageId=tid:modified`）；官方明确不开放买家私信/客服消息收发接口，出站返回 `UNSUPPORTED_CAPABILITY`；新增 `packages/provider-taobao-merchant/` 与 12 条假平台契约测试，表单绑定/状态检测/配置样例/文档已同步；G3/L1，待真实开放平台凭据做订单同步 L4 |
