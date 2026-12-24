# Planned 渠道协议取证与通用兜底通道设计参照

> 日期：2026-11-13
> 范围：6 个 planned / unavailable 渠道（bilibili、kuaishou、weibo、pinduoduo、wechat_auto、douyin_im）的官方 IM 能力取证；Chatwoot / Apprise / 通用 webhook 最佳实践对照；AllBot `http` 通用兜底通道的最小契约建议。
>
> **2026-12-11 说明**：`mp`、`pinduoduo`、`kuaishou` 已从产品移除（provider、测试与接入文档已删除）；本文件保留为历史取证快照。
>
> **2026-11-16 说明**：本文件是取证快照。`bilibili` 已改为复用 [bili-cli](https://github.com/kukemc/bili-cli) 并完成 L4；`weibo` 已走官方 Open IM 并完成所有者本人 ↔ @微博龙虾助手 的 L4（不接收第三方私信）；`kuaishou`、`pinduoduo` 已进入代码（L1，待真机）；最新状态以 [channel-matrix.md](../channel-matrix.md) 与 [verification.md](../verification.md) 为准。拼多多最新协议取证见 [pinduoduo-merchant-web-protocol.md](pinduoduo-merchant-web-protocol.md)。
> 纪律：本文只做调研，不改代码、不装依赖。每条结论尽量指到官方文档 URL 或仓库 `文件:行号`；拿不到官方证据的写「未核实」，不用记忆补。涉及许可证的项目只记录结论，不复制代码。
> 证据抓取时间：2026-11-13。部分厂商文档站是 SPA（单页应用），正文无法直接抓取，此类结论会标注「页面正文未直接抓取」。
>
> **2026-11-14 更新**：`kuaishou` 已从 planned 推进到 L1，改走自研 CDP 浏览器 RPA（驱动快手小店客服工作台），不再等待 catbus；本文中「继续 planned」的判断是 2026-11-13 的历史结论，当前以 [kuaishou-access-research.md](kuaishou-access-research.md) 为准。

---

## 0. 结论速览

| id | 平台 | 官方 IM 能力结论 | 可用协议 | 消息格式 | 建议状态 |
|---|---|---|---|---|---|
| `bilibili` | B站私信 | 开放平台公开能力清单没有私信/IM；只有直播间消息长连 | 无官方 IM API；社区逆向路线已被律师函打击 | 无官方字段；社区曾记录 `msg_type=1/2/5` 等，不能作为依据 | **继续 planned** |
| `kuaishou` | 快手私信 | 小程序只有客服工作台 + `button` 入口，无开放收发 API；电商开放平台有「客服管理」菜单但参数需登录，未核实 | 无公开官方 IM API；电商侧可能有客服消息接口（未核实） | 官方小程序文档未给字段；电商客服接口未核实 | **继续 planned** |
| `weibo` | 微博私信 | 官方 wiki 仍有「获取私信」读接口；发送接口文档页 404；私信互动归入「微服务」，仅企业开发者可申请 | 官方 OAuth 2.0 + 高级接口权限；企业微服务 | 读接口字段可查（id/text/sender_id/recipient_id 等）；发送字段未核实 | **继续 planned** |
| `pinduoduo` | 拼多多客服 | 可公开访问的官方文档未找到客服 IM 会话收发 API；相关文档需登录 | 无可用官方 IM API（公开证据）；社区走 `mms.pinduoduo.com` 内部接口和 WebSocket | 无官方字段；社区逆向接口不可引用 | **继续 planned** |
| `wechat_auto` | 微信个人号 | 微信个人号没有官方服务端 IM API；官方禁止未授权自动化 | 无协议；主流方案是 UI 自动化 + 本地数据库解密 | 无稳定消息协议；字段随微信版本变化 | **继续 planned（主动不做）** |
| `douyin_im` | 抖音企业号 IM | `enterprise.im` 发私信接口明确「内测名额已满，已暂停申请」；2025-04 公告停止新增并回收存量权限 | 官方 `POST /enterprise/im/message/send/`，scope `enterprise.im` | text/image(`media_id`)/video(`item_id`)/card(`card_id`) | **保持 unavailable** |

一句话：这 6 个渠道都不是「补个 provider 就能接」的状态；其中 `douyin_im` 应从 unavailable 继续维持，另外 5 个保持 planned。真正值得先做的是把 `http` 通用兜底通道的契约补完整，让任意系统可以先接进来。

---

## 1. 六个 planned / unavailable 渠道

### 1.1 `bilibili` B站私信

**结论：没有公开的官方 IM API；社区逆向路线在 2026-01 已收到律师函并关停仓库。继续 planned，不自写逆向。**

官方能力：

- 哔哩哔哩开放平台文档目录列出的公开能力是：账号授权、用户管理、视频管理、数据开放、专栏管理、直播能力。直播能力里包含「直播间消息长连接」，但这是直播弹幕/直播间消息，不是私信。
  - 依据：<https://openhome.bilibili.com/doc>（2026-11-13 抓取；目录分类原文如上）
- 在开放平台公开文档中未找到「私信」「IM」「消息」独立能力分类。`site:open.bilibili.com 私信` 搜索无结果。
  - 依据：搜索 `site:open.bilibili.com 私信` 返回 0 条（2026-11-13）。
- 开发者入驻需要企业资质、营业执照、盖章公函，且「暂未开放个人开发者入驻」；高权限接口需要逐项申请。这一点来自第三方整理与开放平台入驻页摘要，**未在官方页面直接逐字核实**，只作为背景，不作为结论依据。

社区/上游现状：

- catbus（MIT）：`docs/capabilities.md` 的能力矩阵中，`bilibili` 的 `msg list`、`msg history`、`msg send`、`msg listen` 全部是 `○`（planned，未实现）。
  - 依据：<https://raw.githubusercontent.com/cv-cat/catbus/master/docs/capabilities.md> 第 233–236 行；列顺序见同文件第 14 行。
  - 许可证：<https://raw.githubusercontent.com/cv-cat/catbus/master/LICENSE>（MIT）。
- `bilibili-API-collect`（社区逆向接口收集）：仓库 README 已标记 **Deprecated / 本仓库停止维护并永久关停**。原因写明：2026-01-28 维护者收到 B 站委托律师事务所的律师函，指控其「对哔哩哔哩平台非公开的 API 接口及其调用逻辑、参数结构、访问控制及安全认证机制进行系统性收集、整理，并以技术文档、代码示例等形式向不特定公众传播」。
  - 依据：<https://github.com/SocialSisterYi/bilibili-API-collect> 的 README（2026-11-13 抓取；仓库已关停）。
  - 这意味着此前流传的 `api.vc.bilibili.com` 私信接口文档不再是一个可依赖的公开来源，且继续整理/传播存在明确法律风险。

消息格式：

- **无官方 IM 消息格式。**
- 社区资料曾记录：发送私信走 `POST https://api.vc.bilibili.com/web_im/v1/web_im/send_msg`，需要 `SESSDATA` Cookie、`bili_jct` CSRF token 和 Wbi 签名，`msg_type` 支持 1 文字、2 图片、5 撤回，文字内容不超过 2000 字节。该资料来自已被律师函关停的仓库，**标记为「未核实、不可作为实现依据」**。
- 统一模型映射时，如果未来有合法上游，至少需要：平台消息 ID、会话 ID（对方 UID 或会话 ID）、发送者 UID/昵称、文本或图片 URL、时间戳。当前没有可落地的字段来源。

限制与合规风险：

- 无官方授权通道；逆向接口涉及非公开 API，律师函已经说明平台态度。
- 即使技术上能跑，也不符合项目「不复制三方代码、许可不清先讨论」的红线。
- 账号风控、验证码、Wbi 签名变化都会导致不可维护。

判定：**继续 planned**。只有在 B 站开放平台正式开放私信能力，或 catbus 上游先实现且许可清晰时，才重新评估。不要自写逆向。

---

### 1.2 `kuaishou` 快手私信

**结论：快手开放平台公开的客服能力是小程序客服工作台 + `button` 入口，没有开放的消息收发 API；电商开放平台存在「客服管理」菜单，但接口参数未核实。继续 planned。**

官方能力（小程序侧）：

- 快手开放平台《客服消息能力》文档说明：用户通过小程序里的 `button` 组件进入咨询；客服在平台「客服工作台」回复，支持在线/忙碌/下班、转单、关单、常用话术、分流策略、敏感词等。
- 文档没有给出开放的消息收发 API、消息字段或协议；`button` 只是前端入口，不是服务端接口。
  - 依据：<https://open.kuaishou.com/docs/develop/functionAccessGuide/customerService.html>（2026-11-13 抓取）

官方能力（电商侧，未完全核实）：

- 快手电商开放平台 `open.kwaixiaodian.com` 的文档中心存在「客服管理」分类，菜单项包括「发送客服信息 / 订单卡片 / 商品卡片」。搜索索引能看到这些菜单标题，但具体 API 名称、请求参数、返回字段需要登录文档中心，**未核实**。
  - 依据：<https://open.kwaixiaodian.com/>（首页为 SPA；文档路径形如 `https://open.kwaixiaodian.com/docs/api?apiName=...`，未登录无法取到正文）
  - 第三方 Python SDK 文档提到 OAuth scope `merchant_customer_service`（客服消息/工单管理）和消息推送服务，可作为「电商侧存在客服消息能力」的旁证，但不是官方原文：<https://andersonby.github.io/kwaixiaodian-python-sdk/>
- 快手电商的「消息推送」是事件订阅：应用中心配置回调 URL，POST JSON，3 秒内返回 `{"result":1}`，消息体 AES 加密，带重试与心跳；事件包括订单等业务事件，不等同于私信会话。
  - 依据：第三方 SDK 文档《消息服务说明》<https://andersonby.github.io/kwaixiaodian-python-sdk/开发指南和规则协议/开发文档/消息服务说明/>（非官方；标记为旁证）

社区/上游现状：

- catbus：`kuaishou` 的 `msg list`、`msg history`、`msg send`、`msg listen` 全部是 `○`（planned）。
  - 依据：catbus `docs/capabilities.md` 第 233–236 行。
- 第三方博客称快手开发者开放平台没有公开个人号私信/评论读写接口，个人号只有 App 内「被关注后自动回复」；该说法非官方，标记为旁证。

消息格式：

- 官方小程序客服文档没有字段定义。电商客服「发送客服信息/订单卡片/商品卡片」的字段**未核实**。
- 如果未来接电商客服，至少需要：会话 ID、消息 ID、发送者/客服 ID、消息类型（文本/订单卡片/商品卡片）、卡片业务 ID、时间戳。当前没有可引用的官方字段表。

限制与合规风险：

- 个人号私信没有公开 API；自动化/浏览器方案有风控与封号风险。
- 小程序客服是「工作台」形态，适合人工，不适合作为 AllBot 的消息通道。
- 电商客服接口如果存在，通常要求商家/服务商资质、应用审核、OAuth 授权，且可能限制发送窗口。

判定：**继续 planned**。不把「小程序客服工作台」当成 IM API；如果未来只做电商客服消息，需要先拿到官方文档与 scope 再单独评估。

---

### 1.3 `weibo` 微博私信

**结论：官方 wiki 仍有「获取私信」读接口，但发送接口文档页已 404；私信互动被归入「微服务」，仅企业开发者可申请。继续 planned，需要企业资质与白名单。**

官方能力：

- 《2/direct_messages》文档存在，接口为 `GET https://api.weibo.com/2/direct_messages.json`，用于「获取当前登录用户收到的最新私信列表」。
  - 参数：`access_token`（必填）、`since_id`、`max_id`、`count`（默认 20）、`page`（默认 1）。
  - 返回：`id`、`created_at`、`text`、`send_type`、`sender_id`/`recipient_id`、`sender_screen_name`/`recipient_screen_name`、`mid`、`status_id`、`sender`/`recipient`，以及 `previous_cursor`/`next_cursor`/`total_number`。
  - 访问级别原文：「高级接口（需要授权）」；文档更新时间 2022-02-09；页面没有废弃说明。
  - 依据：<https://open.weibo.com/wiki/2/direct_messages>（2026-11-13 抓取）
- 发送私信文档 `https://open.weibo.com/wiki/2/direct_messages/new` 返回 **HTTP 404**，wiki 内部链接显示为 redlink（页面不存在）。
  - 依据：2026-11-13 直接请求该 URL，返回 404；`https://open.weibo.com/wiki/index.php?title=Index` 中对应链接为 redlink。
- 微博开放平台 Index 页写明：「企业开发者通过微博开放平台提供的接口及通路，向微博帐号提供的与用户私信互动、主页定制、数据分析等服务，即微服务。微服务仅支持企业开发者申请接入。」
  - 依据：<https://open.weibo.com/wiki/index.php?title=Index>（2026-11-13 抓取，原文见「商业服务」段）
- 《微服务接入指南》只讲企业开发者入驻与创建应用流程，没有给出私信 API 的请求参数、消息字段或频控；文档更新时间 2014-06-04。
  - 依据：<https://open.weibo.com/wiki/微服务接入指南>（2026-11-13 抓取）

社区/上游现状：

- catbus：`weibo` 的 `msg list`、`msg history`、`msg send`、`msg listen` 全部是 `○`（planned）。
  - 依据：catbus `docs/capabilities.md` 第 233–236 行。
- 有第三方项目（如 `chenhg5/cc-connect` 的 `docs/weibo.md`）称微博提供 Open IM WebSocket：`open-im.api.weibo.com`，`/open/auth/ws_token` 取 token，`ws/stream?app_id=...&token=...` 长连接，心跳约 30 秒。**未找到微博官方公开文档**，标记为「未核实」，不能作为实现依据。
  - 旁证：<https://github.com/chenhg5/cc-connect/blob/main/docs/weibo.md>（非官方）

消息格式：

- 读接口字段如上，是官方可查的。
- 发送接口字段：**未核实**（文档页 404）。社区曾记录 `POST /2/direct_messages/new.json`，参数 `access_token`、`user_id`/`uid`/`screen_name`、`text`（URL 编码，少于 300 个汉字），返回完整消息对象；但这是旧 wiki 的搜索摘要，当前页面已不可访问，不能作为依据。
- 如果未来接企业微服务，需要重新拿官方文档确认：收消息是推送还是轮询、发送窗口、消息 ID、会话 ID、媒体消息结构。

限制与合规风险：

- 高级接口需要授权，普通个人开发者基本拿不到；微服务只面向企业开发者。
- 发送接口公开文档缺失，可能存在白名单/商务准入。
- 微博 API 历史上多次收紧，第三方客户端受限；不要基于旧 wiki 片段实现。

判定：**继续 planned**。先解决「企业开发者资质 + 私信发送权限」两个前置条件，再谈 provider。

---

### 1.4 `pinduoduo` 拼多多客服

> 2026-11-14 更新：本渠道已按「商家后台 Web 协议 + 自研 Node 实现」进入代码（L1，待真机），不引用无许可项目；最新取证见 [pinduoduo-merchant-web-protocol.md](pinduoduo-merchant-web-protocol.md)。

**当时结论（2026-11-13）：在可公开访问的官方文档中，没有找到拼多多客服 IM 会话收发 API；相关文档需要登录。社区方案走商家后台内部接口，且 Customer-Agent 没有 LICENSE，不可引用。继续 planned。**

官方能力：

- 拼多多开放平台公开文档入口：<https://open.pinduoduo.com/application/document/browse>。文档站是 SPA，正文需要登录/动态加载。
- 通用 API 调用文档确认：正式网关 `https://gw-api.pinduoduo.com/api/router`，公共参数 `type`、`client_id`、`timestamp`、`sign`，签名是参数 ASCII 升序拼接 + 首尾 `client_secret` + MD5 大写；示例接口是 `pdd.order.number.list.get`。该页没有客服 IM 接口。
  - 依据：<https://open.pinduoduo.com/application/document/browse?idStr=8EC06C399636041E>（经 r.jina.ai 抓取，2026-11-13）
- 开放平台导航中有「消息推送」「客服平台」栏目，但可公开抓取到的内容只有智能客服 FAQ、公告、工单/测试/授权工具，没有客服 IM 会话收发 API 的字段或事件表。
  - 依据：<https://open.pinduoduo.com/application/chat>（经 r.jina.ai 抓取，2026-11-13）
- 搜索 `site:open.pinduoduo.com 客服 API 消息 pdd.customer` 只返回公告页和聊天 FAQ，没有 API 文档页。
  - 依据：2026-11-13 搜索；拼多多文档对搜索引擎索引很差，实际接口可能在登录后的「客服/消息」章节。

社区/上游现状：

- 第三方项目 `rfdiosuao/pdd-cs-gateway` 的 README 声称可在开放平台申请 `pdd.customer.service.message.send`、`pdd.customer.service.session.get`、`pdd.customer.service.history.get`，并配置 `POST /api/webhook/pdd/message`。这些方法名**未在官方文档核实**，且不同社区文章的命名互相冲突（另有 `pdd.kefu.message.send`）。
  - 依据：<https://github.com/rfdiosuao/pdd-cs-gateway>（非官方）
- 多个社区项目实际走的是商家后台内部接口：
  - 发送文本/图片：`https://mms.pinduoduo.com/plateau/chat/send_message`
  - 最近会话：`/plateau/chat/latest_conversations`
  - 会话转移：`/plateau/chat/move_conversation`
  - 客服列表：`/latitude/assign/getAssignCsList`
  - WebSocket：`wss://m-ws.pinduoduo.com/`
  - 依据：`zhinianboke/pdd-auto-reply`、`JC0v0/Customer-Agent` 等社区仓库；非官方、未核实。
- `JC0v0/Customer-Agent`：仓库根目录没有 `LICENSE` 文件（`https://raw.githubusercontent.com/JC0v0/Customer-Agent/main/LICENSE` 返回 404），README 自述是 PyQt6 桌面应用，通过拼多多 WebSocket 接收消息。按项目红线，**无 LICENSE 不可引用、不可抄代码**。
- catbus：支持平台列表里没有拼多多；`docs/capabilities.md` 的 15 个平台列也没有拼多多。
  - 依据：catbus `docs/capabilities.md` 第 14 行平台列；README 明确「不支持拼多多」。

消息格式：

- **无官方公开字段。** 社区逆向接口的消息模型没有稳定文档，且伴随 `anti-content` 签名、登录态、风控。
- 如果未来拿到官方客服 API，至少需要：会话 ID、消息 ID、买家/客服 ID、消息类型（文本/图片/商品卡片/订单卡片）、业务 ID、时间戳、48 小时窗口信息。

限制与合规风险：

- 商家后台内部接口不是开放平台契约，随时可能变；需要处理 `anti-content`、Cookie、验证码、风控。
- 无 LICENSE 的上游不能引用；这是项目明确红线。
- 拼多多对客服自动化有平台规则限制，封号/处罚风险高。

判定：**继续 planned**。在拿到「有 LICENSE 的上游」或「官方客服 API 文档 + 权限」之前，不实现。

---

### 1.5 `wechat_auto` 微信个人号（automation）

**结论：微信个人号没有官方服务端 IM API；2026 年生态是 UI 自动化 + 本地数据库解密，版本脆弱、封号风险高。继续 planned，主动不做。**

官方能力：

- 微信个人号没有面向普通好友/群的官方服务端发消息 API。官方合规替代是企业微信（应用消息、群机器人）和微信公众号（客服消息）。这是产品事实，官方文档没有「个人号 API」这一项；本项目已有 `wecom`、`wecom_kf`、`mp` 三个官方渠道。
- 微信明确禁止未授权自动化；个人号自动化属于灰色方案。**官方条款原文未逐字抓取**，标记为「未核实原文」，但生态事实与上游免责声明一致。

上游/生态现状：

- `cluic/wxauto`：README 标注「wxauto (2021-2025)」，微信版本徽章是 **3.9.X**；许可证 Apache-2.0；免责声明写明「代码仅用于对 UIAutomation 技术的交流学习使用，禁止用于实际生产项目，请勿用于非法用途和商业用途」。
  - 依据：<https://raw.githubusercontent.com/cluic/wxauto/main/README.md>；`LICENSE` 为 Apache License 2.0。
- `cluic/wxauto4`：README 只有一行「# 停止更新」；未提供 LICENSE 文件（raw LICENSE 404）。目标是微信 4.0.5 的兼容分支，已停止维护。
  - 依据：<https://raw.githubusercontent.com/cluic/wxauto4/main/README.md>（2026-11-13 抓取）
- `fanyuantaier/wechatauto-replica`：目前最活跃的 wxauto 复刻版，Apache-2.0；README 标注当前版本 1.2.10（2026-11-08），兼容微信 **4.1.12+**，已在 4.1.15.53 / 4.2.0.11 验证。
  - 两条技术路线：一是解密本地 `xwechat_files/.../db_storage/` 下的 `contact.db` / `message_*.db` / `sns.db`（SQLCipher）读取消息；二是「坐标 + OCR」发送，辅以 UIA 混合驱动（热激活 `Weixin.dll` 的 Qt 可访问性门）。
  - README 同时写明维护者开学后几乎没有时间更新；微信小版本变化可能需要校准布局常量与 gate RVA 表。
  - 依据：<https://github.com/fanyuantaier/wechatauto-replica> 的 `README.zh-CN.md`；`LICENSE` 为 Apache-2.0。
- Wechaty 官方 FAQ：2017 年后注册的微信号无法通过 Web 协议（`wx.qq.com`）登录；Web 协议路线基本不可用。
  - 依据：<https://wechaty.js.org/zh/docs/explanations/faq>（2026-11-13 抓取）
- 另有社区文章提到微信 8.0.70+ 灰度「ClawBot / iLink 协议」扫码接入 bot，号称零封号风险；**未找到官方文档，标记为「未核实」**，不能作为设计依据。

消息格式：

- **没有稳定协议。** UI 自动化读取的是微信本地数据库表（`message_*.db` 等）或控件树，字段随微信版本变化；发送依赖窗口坐标/OCR/UIA，不是可移植的消息协议。
- 如果未来要做，统一模型至少需要：本地消息 ID/`server_id`、会话 username（wxid/群 ID）、发送者 wxid/昵称、消息类型（文本/图片/语音/文件/引用）、时间戳、原始数据库字段。当前不应把这些写进协议。

限制与合规风险：

- 微信个人号自动化违反平台规则，存在封号风险；上游 wxauto 明确禁止生产/商业使用。
- 微信 4.x 改成 Qt 自绘，传统 UIAutomation 失效；每个小版本可能要重新适配。
- 需要常驻 Windows 桌面、登录态、数据库密钥；不适合服务器多租户 C1 形态。
- 许可证：wxauto / replica 是 Apache-2.0，但「许可证允许」不等于「平台允许」；免责声明已经限制生产使用。

判定：**继续 planned，主动不做**。如果用户坚持，先按 AGENTS.md §7 讨论合规与账号风险，并只作为用户侧 connector，不放到服务器集中托管。

---

### 1.6 `douyin_im` 抖音企业号 IM

**结论：`enterprise.im` 发私信接口明确「内测名额已满，已暂停申请」；2025-04 公告停止新增并回收存量权限。保持 unavailable。**

官方能力：

- 抖音开放平台《发私信给用户》文档：
  - 接口：`POST /enterprise/im/message/send/`
  - scope：`enterprise.im`，需要用户授权；被授权的抖音用户必须是企业号。
  - 消息类型：text（`text`）、image（`media_id`）、video（`item_id`）、card（`card_id`）；暂不支持群聊。
  - 频控：非互关且用户未主动咨询时，同一用户最多 3 条；每小时最多 40 个用户；每天最多 100 个用户；用户主动来消息后 48 小时内可发 6 条；双关用户无条数和频次限制。
  - 申请状态原文：「当前能力内测名额已满，已暂停申请。」
  - 依据：<https://open.douyin.com/platform/resource/docs/openapi/enterprise-open-ability/message-management-enterprise/message-to-user/>（2026-11-13 抓取）
- 抖音开放平台公告《移动/网站应用的私信群聊能力下线/回收公告》（2025-04-14，公告 300）：
  - 即日起停止接收私信、群聊相关能力的新增开通申请；
  - 对已开通的存量应用分批回收；近 90 天无调用记录的当日回收，有调用记录的从 2025-05-19 起分批关停；
  - 涉及 scope 包括 `enterprise.im`、`im.direct_message`、`im.message_card`、`im.customer.message` 等。
  - 依据：<https://developer.open-douyin.com/announcement/300>。**该页是 SPA，正文未能直接抓取**；上述日期与 scope 来自搜索引擎索引摘要及第三方转述，标记为「部分未核实」。同系列公告 289（2025-02-13）见 <https://developer.open-douyin.com/announcement/289>。
- 《线索能力开放》文档（partner.open-douyin.com）：
  - 有「接入私信能力」章节，接口 `/im/send/msg/`，需要用户授权，仅支持一个用户授权一个应用；
  - 开放范围：「当前开放用户范围：线索投广商家」；
  - 原文明确：「私信能力已不支持新增准入，相关能力申请不用提单」。
  - 依据：<https://partner.open-douyin.com/docs/resource/zh-CN/dop/ability/enterprise-account-open-ability/leads-b2c-im-ability/clue-component-open>（2026-11-13 抓取）

替代官方入口（不是企业号私信）：

- 抖音小程序《客服消息能力》提供三种接入：
  1. 抖音 IM 能力：由抖音客户端提供，绑定客服抖音号后在「抖音客服服务平台」网页端回复；
  2. 小程序官方客服（小6客服）：后续不计划迭代；
  3. 消息推送客服：配置服务器 URL、Token 和加密方式，用户消息与事件以 JSON/XML POST 到开发者 URL，开发者再异步调用接口回复。
- 前端用 `button` 组件，`open-type="im"`，`data-im-id` 传客服抖音号；基础库 2.68.0 起支持，商品/订单卡片 2.80.0 起支持。
  - 依据：<https://developer.open-douyin.com/capacity-center-page/capacity-detail/7205180847350087741>（经 r.jina.ai 抓取）；<https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/component/open-capacity/button-im-customer-service/>
- 这是「抖音小程序客服」能力，不是「企业号主动发私信」；如果要接，应作为新的 `douyin_miniapp` planned 渠道单独评估，不要混进 `douyin_im`。

消息格式：

- 企业号发私信：text `{text}`、image `{media_id}`、video `{item_id}`、card `{card_id}`；请求头 `access-token` 来自 `/oauth/access_token/` 用户授权。
- 小程序消息推送客服：官方文档只说 JSON/XML POST 到开发者 URL，具体字段在另一篇接口文档里，**未核实**。

限制与合规风险：

- 新开发者已无法申请 `enterprise.im`；存量权限也在回收。
- 主动私信有严格频控，非互关用户每天 3 条、每小时 40 人、每天 100 人。
- 线索业务通道要求线索投广商家，ISV 还有日耗门槛（社区资料称 ToB SaaS、线索广告日耗 ≥10 万元，经营者自研 ≥2 万元；**未核实**）。
- 群聊主动消息另有 `ByteDance/douyin-im-group-open-capabilities` 内测项目（`https://im-open.douyin.com/im/send/msg`，每群每天最多 10 次），也不是通用私信 API。

判定：**保持 unavailable**。不要因为「有 `/enterprise/im/message/send/` 文档」就判定可接；文档自己写了内测名额已满。若未来政策恢复，再按官方 scope 重新评估。

### 1.7 许可证红线记录（不复制代码）

| 项目 | 许可证事实 | 处理 |
|---|---|---|
| `cv-cat/catbus` | MIT（`LICENSE` 原文） | 可作为外部可执行文件调用；不复制源码 |
| `cluic/wxauto` | Apache-2.0，但 README 免责声明禁止生产/商业使用 | 只记录形态，不复制 |
| `fanyuantaier/wechatauto-replica` | Apache-2.0 | 只记录形态，不复制 |
| `JC0v0/Customer-Agent` | 仓库根目录无 `LICENSE`（raw LICENSE 404） | **不可引用、不可抄代码** |
| `cv-cat/XianYuApis` | 仓库根目录无 `LICENSE`（raw LICENSE 404） | **不可引用、不可抄代码** |
| `cv-cat/TaoBaoApis` | 仓库根目录无 `LICENSE`（raw LICENSE 404） | **不可引用、不可抄代码** |
| `SocialSisterYi/bilibili-API-collect` | 仓库已因律师函关停，文档/代码已删除 | 不作为来源，不复制 |

> 说明：这里只记录「能不能引用」的结论。AllBot 现有 `provider-catbus` 是 CLI 子进程调用 catbus（MIT），不是复制 catbus 源码；这条边界不能破。

---

## 2. 通用兜底通道设计参照

### 2.1 Chatwoot `Channel::Api`

Chatwoot 的 API channel 是「任意系统接入客服收件箱」的成熟参照。它的核心是：每个 inbox 一个不透明 `identifier`，可选 HMAC，入站走 Client API，出站走 webhook。

数据模型（`app/models/channel/api.rb:1-40`）：

| 字段 | 作用 |
|---|---|
| `identifier` | inbox 的公开标识，`has_secure_token` 生成，唯一 |
| `hmac_token` | HMAC 密钥，唯一；`hmac_mandatory` 控制是否强制校验 |
| `secret` | webhook 签名密钥 |
| `webhook_url` | 出站回调地址 |
| `hmac_mandatory` | 是否强制入站 HMAC |
| `additional_attributes` | 扩展配置，如 `agent_reply_time_window` |

依据：<https://github.com/chatwoot/chatwoot/blob/develop/app/models/channel/api.rb>

入站 API：

- Client APIs 仍是 alpha；用 `inbox_identifier`（`channel.identifier`）和 `customer_identifier`（即 `source_id`）定位客户。
- HMAC token 从 `channel.hmac_token` 取；文档给出 HMAC 认证示例。
- 路由（`config/routes.rb:689-706`）：
  - `POST /public/api/v1/inboxes/:inbox_id/contacts/:contact_id/conversations/:conversation_id/messages`
  - 同层还有 contacts、conversations 的创建/查询。
- 消息创建控制器（`app/controllers/public/api/v1/inboxes/messages_controller.rb`）：
  - 只允许 `content` 和 `echo_id`；
  - 服务端设置 `message_type: :incoming`，sender 是该 contact；
  - `echo_id` 是客户端消息 ID，用于回显/去重。
- 依据：<https://github.com/chatwoot/docs/blob/038f483f097365a79eedee4c77daa41fda1b0401/docs/product/channels/api/client-apis.md>

出站 webhook：

- 事件：`conversation_created`、`conversation_updated`、`conversation_status_changed`、`message_created`、`message_updated`、`webwidget_triggered`、`conversation_typing_on/off`。
- payload 顶层有 `event`，消息字段包括 `id`、`content`、`message_type`（incoming/outgoing/template）、`created_at`、`private`、`source_id`、`content_type`、`content_attributes`、`sender`、`account`、`conversation`、`inbox`。
- 签名头：
  - `X-Chatwoot-Signature: sha256=<HMAC-SHA256(secret, "{timestamp}.{raw_body}")>`
  - `X-Chatwoot-Timestamp`（Unix 秒）
  - `X-Chatwoot-Delivery`（投递 ID）
  - 文档建议拒绝超过 5 分钟的时间戳，使用原始 body 和常量时间比较。
- 依据：<https://www.chatwoot.com/docs/product/others/webhook-events/>

可借鉴的点：

1. 每个接入点一个不透明 `identifier`，不暴露内部 tenant/account 结构。
2. HMAC 是可配置的（mandatory 开关），本地开发可以先 token，公网再强制 HMAC。
3. 入站有客户端消息 ID（`echo_id`），出站有 `source_id`，两边都能做幂等。
4. 统一事件 envelope（`event` + 模型对象），而不是为每种消息写一套顶层结构。
5. 签名覆盖「时间戳 + 原始 body」，避免重放和 JSON 重序列化导致验签失败。

### 2.2 Apprise 的 provider 注册表与统一 payload

Apprise 是「一个 payload 发给几十种通知服务」的参照。它的核心是：用 URL schema 自描述 provider，用统一的 `notify()` 发消息。

provider 注册与自描述：

- 服务通过 URL 注册：`apobj.add('mailto://...')`、`apobj.add('slack://...')`；Apprise 根据 schema 自动选择 provider。`add()` 只有全部 URL 都解析成功才返回 `True`。
- `details()` 返回：
  - `version`、`asset`、`schemas`；
  - 每个 plugin 的 `service_name`、`service_url`、`setup_url`、`attachment_support`、`category`、`details`。
- 依据：`apprise/apprise.py:1982-2030`（details 实现）；<https://github.com/caronc/apprise/wiki/Development_API>
- 这意味着 provider 是「自描述」的：配置是一串 URL，能力（是否支持附件、文档地址、分类）由 provider 自己声明。

统一 payload：

```python
apobj.notify(
    body: str | bytes,
    title: str = "",
    notify_type: NotifyType = NotifyType.INFO,
    body_format: str | None = None,
    tag: Any = MATCH_ALL_TAG,
    match_always: bool = True,
    attach: Any = None,
    interpret_escapes: bool | None = None,
    template: dict | None = None,
    timeout: int | float = 0,
    ...
)
```

- `notify_type`：`info` / `success` / `warning` / `failure`。
- `tag`：按标签过滤服务；支持 AND/OR 组合。
- `attach`：附件（具体支持情况由 provider 的 `attachment_support` 声明）。
- 依据：`apprise/apprise.py:1050-1066`；<https://github.com/caronc/apprise/wiki/Development_API>

可借鉴的点：

1. 每个 provider 自描述能力（是否支持附件、媒体、群聊），AllBot 的 conformance 已经在做类似的事（`capabilities`）。
2. 统一 payload 只保留跨渠道共性：正文、标题、类型、标签、附件；渠道特有字段放扩展区。
3. 配置用「一个字符串/URL」表达一个接入点，降低接入成本；AllBot 的 `http` 账号配置可以类比。
4. 不要为每个渠道发明一套完全不同的顶层字段；差异放 `capabilities` 和 `metadata`。

### 2.3 通用 webhook 的签名、幂等与重试最佳实践

Standard Webhooks 规范（<https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md>）：

| 项 | 规范 |
|---|---|
| 请求 | HTTP POST，payload 放 body |
| `webhook-id` | 唯一消息 ID；重试时保持不变，用作幂等键（spec 第 137 行） |
| `webhook-timestamp` | Unix 秒；参与签名（第 211–213 行） |
| `webhook-signature` | 空格分隔的 `v1,<base64>` 列表，支持密钥轮换；验签时任一匹配即可（第 211–224 行） |
| 签名内容 | `{webhook-id}.{webhook-timestamp}.{raw-body}`，HMAC-SHA256，base64（第 211–234 行） |
| 密钥 | `whsec_` 前缀去掉后 base64 decode；常量时间比较（第 233 行附近） |
| 重放防护 | 时间戳容差建议 5 分钟（第 264 行示例） |
| 重试 | 非 2xx、超时、连接错误重试；指数退避 + 随机 jitter，跨多天；示例：立即、5 秒、5 分钟、30 分钟、2 小时、5 小时、10 小时、14 小时、20 小时（第 254–264 行） |
| 失败处理 | 长期失败要换渠道通知，并考虑禁用 endpoint（第 254 行附近） |

Stripe 的工程实践（<https://docs.stripe.com/webhooks/signature>、<https://docs.stripe.com/events/manage-webhook-endpoints>）：

- `Stripe-Signature` 头，格式 `t=<timestamp>,v1=<signature>`；验签必须用原始 body，不能在验签前做 JSON 重序列化。
- 自动重试最长 3 天；收到重复事件要按 event ID 去重；先快速返回 2xx，再异步处理。
- 只订阅需要的事件类型；HTTPS；签名 + IP allowlist 双保险；密钥可轮换。

Chatwoot 的实现与 Standard Webhooks 同构：

- `X-Chatwoot-Signature` = `sha256=HMAC-SHA256(secret, "{timestamp}.{raw_body}")`。
- 5 分钟时间戳容差；原始 body；常量时间比较。

综合成 AllBot 的原则：

1. **签名覆盖原始字节 + 时间戳**，不要签名「解析后再序列化」的 JSON。
2. **幂等键稳定**：入站用 `messageId`/`webhook-id`，出站用 command id；重试不改键。
3. **先 ACK 再处理**：入站 3–5 秒内返回 2xx；重活异步做（AllBot 已经是入站写库 + SSE，天然适合）。
4. **重试分类**：网络错误、超时、429、5xx 重试；4xx 不重试。
5. **指数退避 + jitter + 上限**；尊重 `Retry-After`。
6. **至少一次投递**：接收方必须按幂等键去重；发送方不能假设只投一次。

---

## 3. AllBot `http` 通用兜底通道建议契约

目标：任意系统用最小成本把消息送进 AllBot，并能接收 AllBot 的回复。现有 `packages/provider-http/index.js` 已经支持 `conversationId`/`sessionId`/`conversation`/`chatId`、`sender`/`from`/`fromId`、`senderName`、`text`/`content`/`message`/`messageStr`、`timestamp`、`x-allbot-token`、`replyUrl` 等；下面是在此基础上的**建议契约**，不是当前代码已全部实现。

### 3.1 设计原则

- **`messageId` 必填**：拿不到就 400 拒收并计数，不许编造（项目纪律第 6 条）。
- **一个入站端点只做一件事**：接收消息；控制类事件（已读、撤回、输入中）用 `event` 区分，不和消息混在一起。
- **字段别名兼容**：对端系统通常有自己的命名（`id`、`content`、`from`），AllBot 做别名归一，但 canonical 字段只有一个。
- **鉴权分级**：本地开发可以 token；公网必须 HMAC。
- **返回体稳定**：对端只依赖 `ok`/`status`/`messageId`，其余字段可扩展。

### 3.2 入站端点

```http
POST /inbound
Content-Type: application/json
X-AllBot-Token: <token>            # 或 Authorization: Bearer <token>
X-AllBot-Timestamp: 1763000000     # 可选；启用 HMAC 时必填
X-AllBot-Signature: sha256=<hex>   # 可选；启用 HMAC 时必填
Idempotency-Key: <messageId>       # 可选，等价于 body.messageId
```

建议 URL 继续用账号配置的 `path`（默认 `/inbound`），端口用账号配置的 `port`。多租户时可以用 `/inbound/<accountId>` 或 `X-AllBot-Account` 区分，但不要在 body 里信任客户端传来的 tenant。

### 3.3 入站 JSON 字段

Canonical 字段 + 兼容别名：

| 字段 | 必填 | 类型 | 说明 | 兼容别名 |
|---|---|---|---|---|
| `messageId` | 是 | string | 平台消息唯一 ID；同一会话内唯一；重试不变 | `id`、`msgId`、`eventId` |
| `conversationId` | 是 | string | 会话/线程 ID；群聊建议 `group:<id>` | `sessionId`、`conversation`、`chatId`、`threadId` |
| `messageType` | 否 | `dm` \| `group` | 会话类型；缺省由 `conversationId` 前缀推断 | `type`、`chatType` |
| `sender` | 是 | object | 发送者 | `from`（字符串或对象） |
| `sender.id` | 是 | string | 发送者稳定 ID | `fromId`、`senderId`、`from.id` |
| `sender.name` | 否 | string | 显示名 | `senderName`、`from.name` |
| `text` | 是（文本消息） | string | 文本正文 | `content`、`message`、`messageStr`、`body` |
| `timestamp` | 否 | ISO 8601 / epoch ms | 平台时间；缺省用服务端时间 | `time`、`createdAt` |
| `event` | 否 | string | 事件类型，默认 `message.created` | `eventType` |
| `attachments` | 否 | array | 附件列表 | `media`、`files` |
| `attachments[].type` | 是（附件） | `image` \| `file` \| `audio` \| `video` | 附件类型 | — |
| `attachments[].url` | 是（附件） | string | 可下载 URL | `href` |
| `attachments[].name` | 否 | string | 文件名 | `filename` |
| `attachments[].mimeType` | 否 | string | MIME | `mime` |
| `attachments[].size` | 否 | number | 字节数 | — |
| `replyUrl` | 否 | string | 本条消息的回复地址；覆盖账号级 `replyUrl` | `callbackUrl`、`webhookUrl` |
| `metadata` | 否 | object | 对端自定义字段，原样保存 | `meta`、`extra` |
| `raw` | 否 | object | 原始报文；不传则 AllBot 保存整个 body | `original` |

最小示例：

```json
{
  "messageId": "msg_10001",
  "conversationId": "user_42",
  "messageType": "dm",
  "sender": { "id": "user_42", "name": "张三" },
  "text": "你好，在吗？",
  "timestamp": "2026-11-13T10:00:00+08:00",
  "event": "message.created",
  "metadata": { "source": "crm" },
  "replyUrl": "https://crm.example.com/allbot/reply"
}
```

群聊示例：

```json
{
  "messageId": "msg_10002",
  "conversationId": "group:room_9",
  "messageType": "group",
  "sender": { "id": "user_7", "name": "李四" },
  "text": "大家好",
  "timestamp": 1763000000000
}
```

### 3.4 鉴权

推荐两档：

1. **Token（本地/内网）**
   - `X-AllBot-Token: <token>` 或 `Authorization: Bearer <token>`。
   - 账号配置里的 `token` 为空时表示不校验；公网部署必须配置。
2. **HMAC（公网/多租户）**
   - `X-AllBot-Timestamp: <unix-seconds>`
   - `X-AllBot-Signature: sha256=<hex>`，签名内容 `{timestamp}.{rawBody}`，HMAC-SHA256，密钥为账号配置的 `hmacSecret`。
   - 时间戳容差 5 分钟；常量时间比较；使用原始 body。
   - 支持 `hmacSecrets: [old, new]` 轮换：验签时任一匹配即可。

与现有实现的关系：当前只校验 `x-allbot-token`，没有 HMAC。建议新增 `hmacSecret`、`hmacMandatory`、`timestampToleranceMs` 配置，默认关闭以保持兼容。

### 3.5 返回体与状态码

成功：

```json
{ "ok": true, "status": "accepted", "messageId": "msg_10001" }
```

重复（幂等命中）：

```json
{ "ok": true, "status": "duplicate", "messageId": "msg_10001" }
```

状态码约定：

| 状态码 | 含义 | 对端是否重试 |
|---|---|---|
| 200 | 已接收（accepted / duplicate） | 否 |
| 400 | JSON 非法、缺 `messageId`、字段类型错误 | 否 |
| 401/403 | token/HMAC 失败 | 否 |
| 409 | 同一 `messageId` 但内容不同（幂等冲突） | 否 |
| 413 | body 超过 1 MiB（当前 `MAX_BODY_BYTES`） | 否 |
| 429 | 限流 | 是，遵守 `Retry-After` |
| 500/502/503/504 | 服务端临时错误 | 是 |

要求：入站处理尽快返回 2xx（建议 < 3 秒）；落库、去重、SSE 推送可以异步，但「是否接收」要在返回前确定。

### 3.6 幂等

- 入站幂等键：`messageId`（或 `Idempotency-Key` 头）。同一会话同一 `messageId` 只处理一次；重复返回 `status: "duplicate"`。
- 同一 `messageId` + 不同内容：返回 409，避免对端用同一个 ID 发不同消息。
- 出站幂等键：AllBot 的 command id（现有 `commands` 表的 `idempotency_key`）。重试时保持不变。
- 接收方（对端）也必须按 `messageId`/`Idempotency-Key` 去重，因为 AllBot 出站是至少一次语义。

### 3.7 出站回发

AllBot 回复时 POST 到账号级 `replyUrl`，或消息里的 `replyUrl`（优先级更高）。建议 body：

```json
{
  "event": "message.created",
  "messageId": "allbot_cmd_123",
  "conversationId": "user_42",
  "messageType": "dm",
  "text": "你好，我在。",
  "sender": { "id": "allbot", "name": "AllBot" },
  "timestamp": "2026-11-13T10:00:05+08:00",
  "replyTo": "msg_10001",
  "metadata": { "channel": "http", "accountId": "local" }
}
```

请求头：

```http
Content-Type: application/json
X-AllBot-Token: <token>
X-AllBot-Timestamp: <unix-seconds>
X-AllBot-Signature: sha256=<hex>
Idempotency-Key: <commandId>
```

对端返回：

- 2xx：成功；可选返回 `{ "messageId": "<platform-msg-id>" }`，AllBot 用它记录平台消息 ID。
- 非 2xx：按 3.8 分类。

### 3.8 重试语义

| 结果 | 是否重试 | 说明 |
|---|---|---|
| 网络错误 / 连接超时 | 是 | 可能已送达，接收方必须幂等 |
| 429 | 是 | 遵守 `Retry-After` |
| 500/502/503/504 | 是 | 指数退避 + jitter |
| 400/401/403/404/409/422 | 否 | 配置或协议错误，重试无意义 |
| 无响应 / 结果未知 | 不自动重发 | 对应现有 outbox `unknown`，人工确认，避免重复发送 |

退避建议（可配置）：

```text
第 1 次：立即
第 2 次：5 秒
第 3 次：30 秒
第 4 次：2 分钟
第 5 次：10 分钟
第 6 次：30 分钟
第 7 次：2 小时
第 8 次：6 小时
之后：停止，标记 failed，告警
```

每次退避加 ±20% 随机 jitter；最大尝试次数可配置（建议 8 次）；尊重 `Retry-After`（秒或 HTTP-date）。

### 3.9 与现有 `provider-http` 的兼容

当前已实现（`packages/provider-http/index.js`）：

- 入站：`POST <path>`，`x-allbot-token` 或 `?token=`，1 MiB 限制，JSON object，`toDraft()` 做别名归一。
- 出站：POST `replyUrl`，body `{ conversationId, messageType, text }`，2xx 成功，429/5xx 可重试，网络错误可重试。
- 支持 `conversationId`/`sessionId`/`conversation`/`chatId`、`sender`/`from`/`fromId`/`senderName`、`text`/`content`/`message`/`messageStr`。

建议增量（未来实现时）：

1. 入站增加 `event`、`attachments`、`replyUrl`、`metadata` 的归一。
2. 增加 HMAC 校验（`hmacSecret`/`hmacMandatory`/`timestampToleranceMs`）。
3. 返回体增加 `status`（accepted/duplicate）和 `messageId`。
4. 出站 body 增加 `messageId`、`timestamp`、`replyTo`、`sender`、`metadata`；请求头增加 `Idempotency-Key` 和 HMAC。
5. 明确 `messageId` 缺失时 400，并在计数里体现。
6. 文档里把字段别名和状态码写成契约，避免对端猜。

### 3.10 不建议做的事

- 不要在入站 body 里信任 `tenantId`/`userId`；租户由账号/token 绑定。
- 不要用「解析后的 JSON」做 HMAC 验签；必须用原始 body。
- 不要对 4xx 做无限重试；不要把「未知结果」自动重发。
- 不要为每个对端发明一套字段；别名归一 + `metadata` 扩展即可。
- 不要把 `messageId` 变成可选；没有就拒收。

---

## 4. 参考来源清单

### 4.1 渠道官方文档

1. 哔哩哔哩开放平台文档目录：<https://openhome.bilibili.com/doc>（2026-11-13 抓取；公开能力无独立私信/IM）
2. 哔哩哔哩开放平台：<https://open.bilibili.com/doc>
3. `bilibili-API-collect` 仓库（已因律师函关停）：<https://github.com/SocialSisterYi/bilibili-API-collect>
4. 快手开放平台《客服消息能力》：<https://open.kuaishou.com/docs/develop/functionAccessGuide/customerService.html>
5. 快手电商开放平台：<https://open.kwaixiaodian.com/>
6. 快手小店 Python SDK（第三方旁证）：<https://andersonby.github.io/kwaixiaodian-python-sdk/>
7. 微博开放平台《2/direct_messages》：<https://open.weibo.com/wiki/2/direct_messages>
8. 微博开放平台 Index（微服务说明）：<https://open.weibo.com/wiki/index.php?title=Index>
9. 微博《微服务接入指南》：<https://open.weibo.com/wiki/微服务接入指南>
10. 微博发送私信旧文档（当前 404）：<https://open.weibo.com/wiki/2/direct_messages/new>
11. 拼多多开放平台文档入口：<https://open.pinduoduo.com/application/document/browse>
12. 拼多多通用 API 调用文档：<https://open.pinduoduo.com/application/document/browse?idStr=8EC06C399636041E>
13. 拼多多开放平台聊天/FAQ 页：<https://open.pinduoduo.com/application/chat>
14. 抖音开放平台《发私信给用户》：<https://open.douyin.com/platform/resource/docs/openapi/enterprise-open-ability/message-management-enterprise/message-to-user/>
15. 抖音开放平台公告 300（私信群聊能力下线/回收，2025-04-14）：<https://developer.open-douyin.com/announcement/300>
16. 抖音开放平台公告 289（部分能力权限下线/回收，2025-02-13）：<https://developer.open-douyin.com/announcement/289>
17. 抖音《线索能力开放》（私信已不支持新增准入）：<https://partner.open-douyin.com/docs/resource/zh-CN/dop/ability/enterprise-account-open-ability/leads-b2c-im-ability/clue-component-open>
18. 抖音小程序《客服消息能力》：<https://developer.open-douyin.com/capacity-center-page/capacity-detail/7205180847350087741>
19. 抖音小程序 button IM 客服：<https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/component/open-capacity/button-im-customer-service/>

### 4.2 社区/上游仓库

20. catbus 能力矩阵：<https://raw.githubusercontent.com/cv-cat/catbus/master/docs/capabilities.md>（第 14、227–237 行）
21. catbus 许可证（MIT）：<https://raw.githubusercontent.com/cv-cat/catbus/master/LICENSE>
22. catbus README：<https://github.com/cv-cat/catbus>
23. wxauto README（微信 3.9.X、生产禁用声明）：<https://raw.githubusercontent.com/cluic/wxauto/main/README.md>
24. wxauto LICENSE（Apache-2.0）：<https://raw.githubusercontent.com/cluic/wxauto/main/LICENSE>
25. wxauto4 README（停止更新）：<https://raw.githubusercontent.com/cluic/wxauto4/main/README.md>
26. wechatauto-replica（微信 4.x，Apache-2.0）：<https://github.com/fanyuantaier/wechatauto-replica>
27. Wechaty FAQ（Web 协议不可用）：<https://wechaty.js.org/zh/docs/explanations/faq>
28. `JC0v0/Customer-Agent`（无 LICENSE，不可引用）：<https://github.com/JC0v0/Customer-Agent>
29. `rfdiosuao/pdd-cs-gateway`（非官方，方法名未核实）：<https://github.com/rfdiosuao/pdd-cs-gateway>
30. `chenhg5/cc-connect` 微博 Open IM 旁证（非官方，未核实）：<https://github.com/chenhg5/cc-connect/blob/main/docs/weibo.md>
31. `cv-cat/XianYuApis`（无 LICENSE，不可引用）：<https://github.com/cv-cat/XianYuApis>
32. `cv-cat/TaoBaoApis`（无 LICENSE，不可引用）：<https://github.com/cv-cat/TaoBaoApis>

### 4.3 通用 webhook / 兜底通道参照

33. Chatwoot `Channel::Api` 模型：<https://github.com/chatwoot/chatwoot/blob/develop/app/models/channel/api.rb>
34. Chatwoot 公共 API 路由：<https://github.com/chatwoot/chatwoot/blob/develop/config/routes.rb>（第 689–706 行）
35. Chatwoot 入站消息控制器：<https://github.com/chatwoot/chatwoot/blob/develop/app/controllers/public/api/v1/inboxes/messages_controller.rb>
36. Chatwoot Client APIs 文档：<https://github.com/chatwoot/docs/blob/038f483f097365a79eedee4c77daa41fda1b0401/docs/product/channels/api/client-apis.md>
37. Chatwoot Webhook 事件与签名：<https://www.chatwoot.com/docs/product/others/webhook-events/>
38. Apprise `notify()` 签名：`apprise/apprise.py:1050-1066`（<https://github.com/caronc/apprise/blob/master/apprise/apprise.py>）
39. Apprise `details()`：`apprise/apprise.py:1982-2030`
40. Apprise Development API Wiki：<https://github.com/caronc/apprise/wiki/Development_API>
41. Standard Webhooks 规范：<https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md>（第 137、211–234、254–264 行）
42. Stripe Webhook 签名与重试：<https://docs.stripe.com/webhooks/signature>、<https://docs.stripe.com/events/manage-webhook-endpoints>

---

## 5. 给下一次讨论的待决项

1. `http` 通道是否要在本轮就补 HMAC，还是先做 `event`/`attachments`/`messageId` 缺失拒收？
2. 入站是否支持每条消息的 `replyUrl` 覆盖账号级 `replyUrl`？（建议支持，便于多对端共用一个账号）
3. 幂等冲突返回 409 还是 200 + `duplicate` + `conflict: true`？（建议 409，语义更明确）
4. 附件是只存 URL，还是下载到 `data/`/对象存储？（涉及配额和清理策略）
5. 是否把 `douyin_miniapp` 作为独立 planned 渠道登记？它与 `douyin_im` 不是同一能力。
6. `wechat_auto` 是否继续保留「主动不做」的说明，还是移出 planned 清单？当前矩阵把它算在 6 个 planned 里。
