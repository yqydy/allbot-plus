# 淘宝 / 天猫店铺官方 API 调研（仅官方来源）

> 检索日期：2026-12-16
> 范围：仅收录淘宝开放平台及阿里官方文档站（`open.taobao.com`、`developer.alibaba.com`、`r.fuwu.taobao.com`、`open.m.taobao.com`、`open.fliggy.com`、`api.alidayu.com`、`doc.alidayu.com`）可查的内容，不含第三方教程、开源项目或非官方接口。
> 结论性质：本文是取证记录，事实以官方文档与平台控制台实际可申请权限为准。

## 1. 结论摘要

- 淘宝店与天猫店共用 **淘宝开放平台**（`open.taobao.com`），没有独立的“天猫开放平台”。
- **店铺信息、订单、商品、库存、退款、物流**：有官方 API，可申请接入；门槛为企业主体，自研商家仅限天猫卖家，淘宝集市卖家只能走服务市场或通过 ISV 接入。
- **买家私信 / 客服会话收发**：官方 FAQ（更新 2026-11-12）明确“平台未开放客服消息收发类接口，无法获取千牛客服聊天对话信息，不支持第三方系统双向对接旺旺”。旧旺旺聊天记录接口已于 2021-09-15 下线；替代的「旺旺聊天消息服务」为邀约制，一期仅向已有「旺旺聊天记录」权限的应用开放，暂不支持新用户申请。
- 其余官方客服相关能力（BC 消息卡片、千牛新版智能客服、AI PaaS 人机接待、开放平台 MCP、店小蜜 API、千牛 openChat 亮灯）均为定向开放、卡片消息、淘宝站内 AI 座席或界面唤起形态，不能实现外部系统收发对话原文。
- 因此：**只走官方接口时，可实现店铺信息与经营数据接入，无法实现买家私信收发**。

## 2. 可接入的官方经营类 API

| 类别 | 官方接口 | 说明 |
| --- | --- | --- |
| 店铺信息 | `taobao.shop.get` | 返回店铺 `sid`、`cid`、`nick`、`title`、`desc`、`bulletin`、`pic_path`、`created`、`modified`、`shop_score` |
| 店铺信息 | `taobao.sellercenter.user.info.get` | 商家 / 卖家账号信息 |
| 店铺信息 | `taobao.shop.remainshowcase.get` | 橱窗数量 |
| 订单 | `taobao.trades.sold.get` | 三个月内已卖出订单（初始化） |
| 订单 | `taobao.trades.sold.increment.get` | 增量订单（按修改时间） |
| 订单 | `taobao.trade.fullinfo.get` | 单笔订单详情（含 `buyer_open_uid`） |
| 商品 | `taobao.item.get` 等商品 / 库存同步接口 | 按权限组申请 |
| 退款售后 | `taobao.refunds.receive.get`、`taobao.refund.get`、`taobao.refunds.apply.get` 等 | `refunds.receive.get` 不支持售后类退款 |
| 物流发货 | `taobao.logistics.online.send`、`taobao.logistics.offline.send`、`taobao.logistics.trace.search`、`taobao.wlb.waybill.i.get` 等 | 另有新版一单多包裹发货接口 |
| 业务消息推送 | 开放平台「消息服务」：TMC / `taobao.tmc.messages.consume` / 聚石塔 MQ | 推送交易、商品、退款、物流等业务事件，**不含买家聊天消息** |

### 2.1 接入条件

- 必须企业主体，绑定企业实名认证的支付宝账号。
- 身份二选一：
  - **自研商家**：仅限天猫卖家；淘宝集市卖家不支持自研接入（官方引导在服务市场订购应用）。需提交 OMS/ERP 软著、产品说明书、源码片段等；应用仅限自己店铺使用；一家公司只能创建 1 个商家后台系统应用。
  - **ISV 服务商**：入驻开放平台开发应用，上架服务市场供商家订购，按应用类目申请权限包。
- 订单、商品、库存、物流、退款等敏感接口必须在**聚石塔** ECS 内调用；塔内不得以自定义接口与塔外直连（需走奇门标准接口）。
- 收件人姓名、手机、地址等字段脱敏返回（OAID 等）。
- 网关：`https://eco.taobao.com/router/rest`；AppKey / AppSecret + OAuth 2.0 授权，MD5 / HMAC 签名。
- 人工审核约 3–10 个工作日；新应用有每日免费调用额度（如商家后台系统类新应用正式环境 5000 次/日）。
- 计费（《开放平台技术服务费规则》）：基础 API 聚石塔内约 0.02 元/百次、塔外约 0.2 元/百次；增值 API 约 0.06 / 0.6 元/百次。

## 3. 消息 / 客服类官方接口现状

### 3.1 官方明确不开放的

商家服务市场官方 FAQ（知识库更新 2026-11-12）：

> “接口能力平台未开放客服消息收发类接口，无法获取千牛客服聊天对话信息，不支持第三方系统双向对接旺旺。”
>
> “客服场景相关的应用类目和接口，平台目前均已不开放申请，包括智能客服应用……”

《千牛应用审核规范》禁止使用非开放平台 / 千牛官方授权的 API（UI 抓取、内存钩子、模拟点击等）。

### 3.2 已下线的旧接口

2021-08-16 官方公告《旺旺聊天记录接口下线与升级》，以下 6 个接口于 2021-09-15 下线：

- `taobao.wangwang.abstract.logquery`
- `taobao.wangwang.eservice.chatrelation.get`
- `taobao.wangwang.abstract.getwordlist`
- `taobao.wangwang.abstract.addword`
- `taobao.wangwang.abstract.deleteword`
- `taobao.wangwang.abstract.initialize`

### 3.3 旺旺聊天消息服务（官方唯一聊天消息服务，邀约制）

- 替代能力：**旺旺聊天消息服务**、**旺旺聊天（系统）消息服务**，用于向开发者推送旺旺聊天消息。
- 开放范围：公告原文“一期仅向已有‘旺旺聊天记录’权限的应用开放，暂不支持新用户申请”。
- 计费：按应用每日新增聊天消息量 **0.01 元/百条**，收费对象包括卖家类服务商和自研发商家。
- 前置条件：应用需有「消息服务」权限包 + 对应业务权限包 + IP 白名单；TMC（`TmcClient` 长连接或 `taobao.tmc.messages.consume` 轮询）或聚石塔 MQ/ONS，核心数据 Topic 只能走 MQ。
- 「旺旺聊天记录」增值包申请口径（articleId=101164）：**仅支持含绩效考核类功能的应用提交申请，非绩效考核类一律拒绝**；特殊需求邮件至 `wangwangseller@taobao.com`；审核约 3 个工作日。
- 公告给出的对接方案语雀链接目前只显示标题（“BC消息推送接入流程”），无公开正文。
- 待核实项：第三方实践称人工消息的 `chatContent` 会被脱敏为关键词数组，官方公告未明示，需向平台小二确认。

### 3.4 其余官方通道（均不能实现外部系统收发对话原文）

| 官方能力 | 能力形态 | 限制 |
| --- | --- | --- |
| **BC 消息开放 / 客服场景化开放**（articleId=121186） | `taobao.top.event.publish` → 连接器网关 → 千牛「客服→跟单工具」开启后下发场景化卡片 | 仅虚拟商品发货、商品补发、延迟发货、改地址等卡片；不能自由对话或接收会话 |
| **AI PaaS 智能体「人机接待」**（articleId=122202） | AI 应用开发商入驻 → 类目「客服 > 智能客服 > 人机接待」→ `createConversation` / `streamCall` 等，HMAC-SHA256 加签，客服场景传 `X-Open-Id` / `X-Seller-Open-Id` | 第三方 AI 作为淘宝客服工作台内的座席，不是把会话外接到自有系统 |
| **开放平台 MCP**（articleId=122221 / 122222） | Agent 中调用「官方 / 我的 / 已申请的」MCP 服务；2025-10-01 起收费：基础 0.02、增值 0.06、**客服 MCP 0.03**、质检 MCP 0.012 元/百次/Appkey | 需 AI 应用开发商身份并在「MCP 管理→官方」申请审核；未公开客服消息收发类工具清单 |
| **千牛新版智能客服三方场景** | 千牛商家应用类目：客服接待 / 管理场景 / 客服绩效，如“协同工单” | 定向开放，需联系平台小二；客服相关类目已停止新申请 |
| **店小蜜 API** | `taobao.alimi.message.task.send`（主动服务消息任务）、`taobao.timi.reply.info.query`（对话消息查询）、`taobao.timi.alphago.assistant.status.set`（智能辅助开关） | 店铺自用能力，不是第三方通用消息收发通道 |
| **千牛 openChat 亮灯**（articleId=120962，2024-08 更新） | `my.qn.openChat({ text, openUId, sceneParam })` 或 `QN.application.invoke` 打开聊天窗并预填文本；`buyer_open_uid` 可从 `taobao.trade.fullinfo.get` / `taobao.trades.sold.get` / `taobao.fenxiao.orders.get` 取 | 仅打开窗口并预填，需人工点击发送 |
| **`taobao.jindoucloud.message.send`**（apiId=22542） | ISV 向千牛用户发送站内消息 | 官方页面仍标注“接口还在内部调试中，ISV 先不要集成” |
| **云旺 OpenIM / WSDK**（treeId=74，2016 年文档） | 买家侧 H5 SDK：`sdk.Chat.sendMsg`、`sdk.Chat.sendMsgToCustomService` 由网页发给千牛客服 | 老方案，面向买家侧网页 IM，不是商家服务端收 / 回消息 |
| **消息服务 TMC / MQ**（articleId=101663） | 推送交易、商品、退款、物流等事件 | 不是买家聊天消息 |

## 4. 对 AllBot 的含义

1. 店铺信息、订单、商品、退款、物流可走官方 API（企业主体 + 自研商家或 ISV 入驻）。
2. 买家私信收发目前没有可自助申请的官方接口；AllBot 的 `taobao` 渠道现走 catbus（第三方 MIT 外部进程 + Cookie），不属于官方授权通道。
3. 若坚持官方路线做消息收发，唯一可能是以企业 ISV 身份入驻淘宝开放平台后联系平台小二申请定向开放（旺旺聊天消息服务 / AI PaaS 人机接待 / BC 消息 / 客服 MCP），获批与否由平台决定。
4. 网传 `taobao.kefu.message.get`、`taobao.kefu.message.reply`、`taobao.message.receive`、`taobao.message.send` 等接口名在官方文档中不存在，与官方公告矛盾，不采信。

## 5. 官方来源

- [淘宝开放平台（官方入口）](https://open.taobao.com)
- [淘宝开放平台：taobao.shop.get（apiId=68）](https://developer.alibaba.com/docs/api.htm?apiId=68)
- [淘宝开放平台：Shop 数据结构](https://open.taobao.com/apidoc/dataStruct.htm?path=scopeId:287-dataStructId:10382-apiId:69)
- [淘宝开放平台公告：旺旺聊天记录接口下线与升级（id=25584）](https://developer.alibaba.com/support/announcementDetail.htm?source=search&id=25584)
- [淘宝开放平台：基础技术 / 旺旺聊天记录增值包申请条件（articleId=101164）](https://developer.alibaba.com/docs/doc.htm?treeId=1&articleId=101164&docType=1)
- [开放平台技术服务费规则（articleId=104559）](https://developer.alibaba.com/docs/doc.htm?treeId=23&articleId=104559&docType=1)
- [开放平台消息服务（articleId=101663）](https://developer.alibaba.com/docs/doc.htm?treeId=1&articleId=101663&docType=1)
- [商家服务市场 FAQ：客服系统接口与类目是否开放（更新 2026-11-12）](https://r.fuwu.taobao.com/doc2/docSearch.htm?keyword=%e5%ae%a2%e6%9c%8d%e7%b3%bb%e7%bb%9f&treeId=20)
- [品牌商自研系统对接简介（articleId=118848）](https://developer.alibaba.com/docs/doc.htm?articleId=118848&docType=1&treeId=1)
- [BC 消息开放能力对接方案（articleId=121186）](https://developer.alibaba.com/docs/doc.htm?treeId=1&articleId=121186&docType=1)
- [AI 智能体 - 人机接待（articleId=122202）](https://open.fliggy.com/docs/doc.htm?articleId=122202&docType=1&treeId=843)
- [AI PaaS 调用文档（articleId=122185）](https://developer.alibaba.com/docs/doc.htm?treeId=843&articleId=122185&docType=1)
- [AI PaaS 调用 MCP 服务（articleId=122221）](https://developer.alibaba.com/docs/doc.htm?treeId=843&articleId=122221&docType=1)
- [AI PaaS 创建 MCP 服务（articleId=122222）](https://developer.alibaba.com/docs/doc.htm?treeId=843&articleId=122222&docType=1)
- [开放平台 MCP 服务收费启动公告（id=25809）](https://open.fliggy.com/support/announcementDetail.htm?source=search&id=25809)
- [店小蜜主动服务消息任务接口（apiId=76136）](https://r.fuwu.taobao.com/docs/api.htm?apiId=76136)
- [店小蜜对话消息查询接口（apiId=52004）](https://r.fuwu.taobao.com/docs/api.htm?apiId=52004)
- [淘宝 Nick 脱敏旺旺亮灯改造方案（articleId=120962）](https://r.fuwu.taobao.com/docs/doc.htm?treeId=796&articleId=120962&docType=1)
- [taobao.jindoucloud.message.send（apiId=22542）](https://developer.alibaba.com/docs/api.htm?apiId=22542)
- [云旺 OpenIM：接入 WSDK（articleId=103010）](https://r.fuwu.taobao.com/docs/doc.htm?treeId=74&articleId=103010&docType=1)
- [千牛开放业务（ISV 准入，tagId=79）](https://open.taobao.com/businessDetail.htm?tagId=79)
