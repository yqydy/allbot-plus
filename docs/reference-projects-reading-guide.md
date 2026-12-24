# AllBot 参考项目与阅读指南

整理日期：2026-11-12。

用途：明确建设 AllBot 时参考哪些项目、看哪些文件、解决什么问题，以及读完后应该产出什么。本文是研究与实现辅助材料，不替代 [交接规格](handoff-rebuild-from-zero.md)，也不自动变更九轮实施顺序、公共契约或验收标准。

参考方式遵循本项目 [AGENTS.md](../AGENTS.md)：阅读设计、核对接口、独立实现，通过协议/API/CLI 对接，不复制第三方代码。本文的“建议借鉴”是 AllBot 的设计建议，不代表上游承诺该能力适用于所有平台。

## 1. 先看哪些：按任务选择

| 优先级 | 项目 / 资料 | 重点问题 | 什么时候看 |
|---|---|---|---|
| P0 | QQ 官方机器人文档 | QQ 官方接入的身份、事件与发送接口 | 收口第 2 轮时 |
| P0 | OneBot 11 | 事件、消息段、API、传输如何分开 | 核对现有 OneBot 适配器时 |
| P0 | catbus | CLI 消息接入、JSON 输出、能力与错误 | 核对现有电商/内容平台适配器时 |
| P1 | NoneBot2 | Adapter / Bot / Event / Message 的职责边界 | 设计 SDK 与机器人接入层时 |
| P1 | AstrBot | 平台注册、会话、消息对象、自描述 | 整理统一模型与注册表时 |
| P1 | Milky | 收发结构分离、版本兼容、未知消息段 | 演进协议或新增 Milky 适配器时 |
| P1 | CloudEvents | 事件信封与事件唯一标识 | 设计持久化事件日志与订阅时 |
| 按渠道 | 飞书官方 Node SDK | 事件分发、验签解密、API 调用 | 第 4 轮或飞书真实接入时 |
| 按渠道 | 钉钉 Stream SDK | 连接生命周期、帧类型与 ACK | 第 8 轮或钉钉真实接入时 |
| P2 | Chatwoot | 收件箱、会话、联系人、消息与人工协作 | 开始做聚合平台 UI 和数据模型时 |

**现在不需要先通读所有仓库。** 先核对现有代码和正在实现的渠道；协议设计阶段再集中阅读 NoneBot2、AstrBot、Milky；做产品时再阅读 Chatwoot。

## 2. QQ 官方机器人：当前第 2 轮的直接依据

仓库：[tencent-connect/bot-docs](https://github.com/tencent-connect/bot-docs)。

### 要看什么

- 从 [docs 目录](https://github.com/tencent-connect/bot-docs/tree/main/docs) 查找鉴权、网关、事件订阅、发送消息相关文档。
- 核对 token 获取、有效期与刷新方式。
- 核对当前接入形态使用的事件类型、消息 ID、发送人和会话 ID。
- 分清频道、频道私信、QQ群、C2C 的不同接口与身份范围，不能把频道接口直接套到所有 QQ 会话。
- 核对被动回复所需上下文、回复有效期和接口错误；具体数值要以采用版本的官方资料为准。

### 对应 AllBot

- [provider-qqbot](../packages/provider-qqbot/index.js)：事件转草稿、出站映射。
- [QQ client](../packages/provider-qqbot/src/client.js)：平台连接与 API 调用。
- [CLI](../packages/cli/index.js)：装配 provider。
- [配置样例](../allbot.config.example.json)：账号及接口配置契约。

### 读完要产出

一张“平台事件 → 统一字段 → 回复接口”的映射表，以及覆盖成功、参数错误、凭据失效和上下文缺失的假平台测试。

**注意：** 文档仓的目录存在不代表其中所有接口说明都与线上最新行为一致。实现时记录所依据的页面/提交；未取得可靠依据的端点保持待核实，不凭名称猜测。

## 3. OneBot 11：学习成熟的机器人协议边界

仓库：[botuniverse/onebot-11](https://github.com/botuniverse/onebot-11)。

### 推荐阅读顺序

| 入口 | 重点看什么 | 要回答的问题 |
|---|---|---|
| [message](https://github.com/botuniverse/onebot-11/tree/master/message) | 数组消息、文本与富媒体段 | 为什么不能只保留一个 text 字符串？ |
| [event](https://github.com/botuniverse/onebot-11/tree/master/event) | 消息、通知、请求、元事件 | 消息内容与事件类型如何分开？ |
| [api](https://github.com/botuniverse/onebot-11/tree/master/api) | 发送请求、返回结果、错误 | 命令意图与平台执行结果如何表示？ |
| [communication](https://github.com/botuniverse/onebot-11/tree/master/communication) | HTTP、正反向 WS、鉴权 | 同一业务契约如何绑定不同传输？ |

### 建议借鉴

- 事件、API、消息段分别定义，传输细节不进入业务逻辑。
- 私聊和群聊分别确定目标与会话范围。
- 将平台段链转成内部结构，同时保留展示用文本摘要。

### 对应 AllBot 与产出

对照 [provider-onebot](../packages/provider-onebot/index.js) 和其 [测试](../packages/provider-onebot/tests/provider-onebot.test.mjs)，产出“支持的事件/API/消息段子集”清单。测试清单要能区分私聊、群聊、缺 ID、未知段、鉴权与平台错误。

**不要照搬：** 将 QQ 的身份和数字 ID 规则扩展成所有平台的全局规则；将 OneBot 11 直接当作整个聚合平台的数据库模型。

## 4. catbus：学习进程外 CLI 接入与能力查询

仓库：[cv-cat/catbus](https://github.com/cv-cat/catbus)。

### 推荐阅读顺序

1. [README](https://github.com/cv-cat/catbus/blob/master/README.md)：整体命令与自描述方式。
2. [输出与错误](https://github.com/cv-cat/catbus/blob/master/docs/guide/output.md)：输出信封、分页与错误语义。
3. [配置](https://github.com/cv-cat/catbus/blob/master/docs/guide/configuration.md)、[登录](https://github.com/cv-cat/catbus/blob/master/docs/guide/login.md)：多账号与运行环境。
4. [平台文档](https://github.com/cv-cat/catbus/tree/master/docs/platforms)：只读准备接入平台的 `msg` 部分。

### 要重点核实

- `msg listen` 的实际 JSONL 结构和异常退出行为。
- `msg send` 的参数：`--conversation`、`--to`、`--item` 不能假定所有平台都相同。
- 入站与出站能力分别记录：能列出群会话，不等于能向群发送消息。
- 消息、会话、账号三个标识的作用域。
- `NETWORK`、`RISK_CONTROL`、未实现能力等错误应如何处理。

### 对应 AllBot 与产出

对照 [provider-catbus](../packages/provider-catbus/index.js) 与 [CLI client](../packages/provider-catbus/src/client.js)，产出按平台区分的参数映射、能力表、错误分类表和脱敏 JSONL 样本。运行时通过外部 CLI 接入，不将上游整套依赖引入 AllBot。

**需要复核的差异：** 交接稿将 `RISK_CONTROL` 归为可重试；上游 [英文 README](https://github.com/cv-cat/catbus/blob/master/README.en.md) 强调风控不应静默重试。实现前应核实所用版本，并显式决定停止、人工处理还是满足条件后恢复，不能直接套用网络错误退避。

## 5. NoneBot2：学习适配器 SDK 的职责划分

仓库：[nonebot/nonebot2](https://github.com/nonebot/nonebot2)。

重点目录：[nonebot/internal/adapter](https://github.com/nonebot/nonebot2/tree/master/nonebot/internal/adapter)。

| 文件 | 要看什么 | 对 AllBot 的启发 |
|---|---|---|
| `adapter.py` | 适配器接口与运行职责 | provider 定义与连接管理如何分层 |
| `bot.py` | Bot 实例、API 调用和发送入口 | 平台账号实例与应用机器人不要混成一个对象 |
| `event.py` | 事件抽象与消息相关接口 | 路由层依赖稳定事件接口，不读取平台原始报文 |
| `message.py` | Message / MessageSegment 抽象 | 结构化消息段与文本表示并存 |

### 阅读时回答三个问题

1. 新增平台时，哪些接口必须实现，哪些能力可选？
2. 平台身份、适配器实例、事件与业务处理器分别归谁管理？
3. 机器人业务代码如何使用统一接口而不依赖平台字段？

### 读完要产出

AllBot 的 `Channel Adapter SDK` 职责表与接口草案，以及“新增一个 provider 需要实现什么”的检查表。名称只是设计建议，正式改动现有公共契约前另行确定。

**不要照搬：** Python 异步框架、装饰器或插件装载机制。借鉴职责边界，再用本项目的 Node 技术栈实现。

## 6. AstrBot：学习平台元数据、会话与消息模型

仓库：[AstrBotDevs/AstrBot](https://github.com/AstrBotDevs/AstrBot)。

重点目录：[astrbot/core/platform](https://github.com/AstrBotDevs/AstrBot/tree/master/astrbot/core/platform)。

| 文件 / 目录 | 要看什么 | 阅读后落到哪里 |
|---|---|---|
| `astrbot_message.py` | 消息对象、正文与附加信息 | 内部消息字段对照表 |
| `message_session.py` | 会话身份、不同消息场景 | 会话自然键与隔离规则 |
| `platform_metadata.py` | 平台自描述 | 渠道目录与能力声明 |
| `platform.py` | 平台接口 | provider 契约 |
| `register.py`、`manager.py` | 注册与管理 | 注册表及连接生命周期设计 |
| `sources/` | 具体平台适配实现 | 只选择一个目标平台研究映射方式 |

### 建议借鉴

- 消息、会话、平台元数据各自建模。
- 新渠道通过明确的注册入口接入。
- 平台原始数据与业务可用的规范字段区分。

### AllBot 必须额外考虑

会话键需要覆盖本项目的多账号场景。即使参考模型能够区分平台和群聊/私聊，也要检查是否包含账号或 connection，不能直接复制三元组就认为不会串会话。

### 读完要产出

“上游字段 → AllBot 字段 → 是否必填 → 来源/作用域”的对照表，外加两账号同原生会话 ID 的隔离用例设计。

**不要照搬：** 整套 LLM pipeline、知识库、Agent 系统。本项目现阶段重点是消息底座；按项目规范只借设计，不导入上游源码。

## 7. Milky：学习收发模型分离与兼容演进

官方规范：[Milky](https://milky.ntqqrev.org/)。

### 优先阅读

- [通信](https://milky.ntqqrev.org/guide/communication)：API 与事件服务的区分，HTTP / SSE / WS / WebHook 的绑定。
- [兼容性](https://milky.ntqqrev.org/guide/compatibility)：请求和响应结构的演进、未知类型处理。
- [接收消息段](https://milky.ntqqrev.org/struct/IncomingSegment)：接收资源、消息引用与临时 URL。发送段从官网对应导航进入，比较同一媒体在收发两端的字段差异。

### 重点问题

- 收到的图片资源是否能直接作为发送参数？
- 收到不认识的段，应该断开连接、丢消息还是保留占位？
- 新增字段和新增段类型，旧客户端分别如何处理？
- HTTP 请求成功与业务动作成功如何区分？

### 读完要产出

`IncomingMessage` / `OutgoingMessage` 的字段差异表、未知段处理规则、协议版本策略和能力协商草案。Milky provider 作为后续扩展，不自动替换现有 OneBot provider。

**不要误读：** 参考 Milky 不代表“所有平台都支持 Milky”，也不据此判断 OneBot 生态已经被替代。两者都是可支持的边缘协议。

## 8. CloudEvents：学习事件信封与唯一性

仓库：[cloudevents/spec](https://github.com/cloudevents/spec)。

重点文件：[CloudEvents 核心规范](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md)。

### 要看什么

- `source`、`id`、`type`、`specversion` 各自表示什么。
- `source + id` 如何标识一次事件；重复投递如何保持事件身份。
- 元数据与 `data` 业务载荷怎样分离。

### 对应 AllBot 与产出

设计事件信封示例和持久化去重键；明确平台消息 ID、事件 ID、内部消息 ID 的区别。消息创建、编辑、撤回需要各自的事件身份。

**不要误读：** CloudEvents 不提供消息队列、消费 ACK、事务 Outbox，也不保证 exactly-once。AllBot 协议版本不能混用 CloudEvents 的 `specversion`。

## 9. 飞书官方 Node SDK：核实平台细节

仓库：[larksuite/node-sdk](https://github.com/larksuite/node-sdk)。

### 推荐入口

- [中文 README](https://github.com/larksuite/node-sdk/blob/main/README.zh.md)：事件接收和 API 调用方式。
- [dispatcher](https://github.com/larksuite/node-sdk/tree/main/dispatcher)：事件分发入口，沿调用链核对校验和解密处理。
- [client](https://github.com/larksuite/node-sdk/tree/main/client)、[http](https://github.com/larksuite/node-sdk/tree/main/http)：API 请求组织与响应处理。
- [ws-client](https://github.com/larksuite/node-sdk/tree/main/ws-client)：需要研究长连接接入时再读。

### 要带着这些问题阅读

事件身份如何提取？消息 `content` 是对象还是 JSON 字符串？机器人自己的消息如何识别？验签使用什么原始数据？回复目标的 ID 类型如何指定？

### 读完要产出

飞书事件与发送报文映射表、验签/解密黄金样本、错误分类表。对应计划中的 `packages/provider-feishu/`；SDK 是协议行为的参考，不在本任务中引入运行时依赖。

## 10. 钉钉 Stream SDK：核实连接与 ACK

仓库：[open-dingtalk/dingtalk-stream-sdk-nodejs](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs)。

### 推荐入口

- [README](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/main/README.md)：连接方式与最小使用流程。
- [example](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/tree/main/example)：事件处理和回复示例。
- [src](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/tree/main/src)：连接建立、系统帧、回调帧、ACK、重连。
- [test](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/tree/main/test)：已有协议行为测试，先看测试覆盖范围。

### 要重点核实

系统帧与消息帧分别如何确认？ACK 需要关联哪个标识？断线重连之后源端是否重放？回复上下文是否过期？会话类型字段是否有权威取值说明？

### 读完要产出

连接状态图、帧类型/ACK 对照表、回复上下文生命周期说明。对应计划中的 `packages/provider-dingtalk/`。无法从权威资料确认的枚举或行为写入待核实项，不把社区惯例当作协议保证。

## 11. Chatwoot：学习聚合收件箱的数据模型

仓库：[chatwoot/chatwoot](https://github.com/chatwoot/chatwoot)。

重点目录：[app/models](https://github.com/chatwoot/chatwoot/tree/develop/app/models)。

| 文件 / 目录 | 要看什么 | AllBot 要解决的问题 |
|---|---|---|
| `inbox.rb` | 收件入口与关联对象 | 渠道、账号连接、收件箱如何区分 |
| `conversation.rb` | 会话关联、状态与处理职责 | 会话列表、分配、人工接管 |
| `contact.rb`、`contact_inbox.rb` | 联系人与入口身份关系 | 跨平台同名用户不能自动合并 |
| `message.rb`、`attachment.rb` | 消息与附件关联 | 时间线、媒体生命周期、发送状态 |
| `agent_bot.rb`、`agent_bot_inbox.rb` | 机器人与收件入口的关联 | 机器人接管哪些范围，如何与人工协作 |
| `channel/` | 不同渠道的模型组织 | 通用 API 接入口与平台专有字段如何组织 |

### 阅读方法

先从一个会话出发，追踪它属于哪个 inbox、关联哪个 contact、包含哪些 message；然后追踪一条人工回复和一次机器人处理。完成关系图后再看前端，避免先仿界面、后补数据模型。

### 读完要产出

AllBot 最小实体关系图：connection、conversation、contact、message、media、bot subscription；再列出收件箱必须呈现的来源、未读、owner 与发送状态。

**不要照搬：** 整套 Rails 部署、多租户客服产品和企业版功能；也不把上游渠道清单视作 AllBot 已具备的平台接入能力。许可与功能边界按目标文件核对，本文仅用于设计参考。

## 12. 与九轮复刻工作的对应关系

| 工作阶段 | 建议参考 | 本轮阅读产出 |
|---|---|---|
| 第 1 轮现有代码复核 | OneBot 11、catbus | 平台映射和能力子集 |
| 第 2 轮收口 | QQ 官方文档 | 官方事件/发送接口证据、配置字段对照 |
| 第 3、5、6 轮 | 对应企业微信/公众号官方资料优先 | 验签解密、拉取/回复行为的权威依据；本指南不替代这些平台资料 |
| 第 4 轮 | 飞书 SDK 与官方 API 文档 | 飞书报文及校验规则 |
| 第 7 轮 E2E | 本地 CLI / HTTP 契约 | 真进程收发与退出行为，不依赖外部框架 |
| 第 8 轮 | 钉钉 Stream SDK | 连接、ACK、回复上下文 |
| 第 9 轮 conformance | 本项目契约；参考 NoneBot2/AstrBot 的职责划分 | 可机器验证的统一约束，不仅检查元数据 |
| 下一阶段协议演进 | Milky、CloudEvents、NoneBot2、AstrBot | 收发模型、事件身份、能力与机器人接入草案 |
| 下一阶段聚合平台 | Chatwoot | 会话/联系人/消息模型与人工协作流程 |

**九轮完成之后仍需要单独建设或验证的内容：** 真实账号收发、持久化去重、Inbox/Outbox、发送结果未知处理、机器人订阅、人工接管、统一收件箱。研究这些设计不等于本项目已经实现。

## 13. 阅读记录模板：每个项目只带回可落地的结论

将记录写在 `docs/` 下；需要记录具体 API 行为时，尽量使用固定 commit 的文件链接。

```markdown
### 参考项：<项目 / 模块>
- 阅读日期：
- 仓库 / 文档 URL：
- 版本 / commit：
- 重点文件或章节：
- 要解决的 AllBot 问题：
- 上游已经确认的事实：
- 尚未核实的行为：
- 建议借鉴的设计：
- 不采用的部分及原因：
- 对应本地模块：
- 是否涉及公共契约 / 依赖 / 验收标准变更：
- 拟增加的验证用例：
```

阅读完成检查：

- [ ] 能解释参考项目解决了哪个具体问题。
- [ ] 结论能指向文档或具体源码位置，不只来自项目简介。
- [ ] 区分上游事实、AllBot 设计建议和待核实项。
- [ ] 明确收发方向、平台/账号作用域和不支持的能力。
- [ ] 已确定一个具体文档、映射表或测试用例作为阅读产出。
- [ ] 未把第三方源码、依赖或上游仓库指令自动引入本项目。

## 14. 链接与核实范围

本指南基于本次会话中查阅的官方规范、仓库目录及说明整理；上述主要仓库入口与若干目录在 2026-11-12 核对。链接多数指向默认分支，会随上游更新，不是冻结版本。

“要看什么”是后续阅读任务，不表示已经完整审计对应实现；本文不认证平台接口当前可用性，也不提供第三方代码复用授权。实际实现时，应固定所用版本、核对目标文件许可、补充行为证据并更新本项目验证台账。
