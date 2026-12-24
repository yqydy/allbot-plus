# AMS v1 收发、扩展与外部渠道改动

2026-11-23

这次补齐了消息级扩展的出站链路、`custom` 的发送能力判断，以及通过配置登记独立外部渠道。收发路径可以在[动态架构图](ams-v1-runtime-architecture.html)中切换查看。

| 改动 | 当前行为 | 实现 |
|---|---|---|
| 标准请求 | `POST /api/messages` 接受 `target.connectionId` 和 `target.conversationId`，校验两者归属。支持显式协议版本和命令过期时间。原有 `conversationId + text` 路径继续可用。 | [Web 发送](../packages/server/src/inbox.js) |
| 扩展双向流转 | 入站校验命名空间、`description` 和 `value`。合法扩展可从时间线和 SSE 读取。出站请求可以显式提交消息级和段级扩展，目标用 `capabilities.extensions.send` 声明可以接收哪些完整键名。 | [扩展校验与交付](../packages/core/ams.js) |
| 出站能力 | `custom` 原样发送要求目标支持该段、平台匹配且声明对应 schema。默认策略为 `reject`。公开内容可以按 `text` 或 `drop` 处理，私有扩展和私有 `custom` 只允许拒绝或省略。 | [Core 派发](../packages/core/outbox-worker.js) |
| 保存和重试 | API 在同一事务保存命令、Outbox 和时间线。队列保留原始内容，时间线记录接受时预计交付的内容。Worker 派发时重新检查能力，并把实际转换写入发送尝试。 | [SQLite 存储](../packages/store-sqlite/index.js) |
| 外部渠道 | `http.channels` 中以 `x-` 开头的渠道在启动时注册。每个账号用自己的 token 和监听地址绑定身份，外部系统可发送结构化消息，AllBot 通过该账号的 `replyUrl` 回发。 | [HTTP 适配器](../packages/provider-http/index.js) |

## 如何接入

按[外部渠道配置示例](channel-setup/http.md#7-用配置接入独立外部渠道)添加 `x-acme-orders` 与账号。外部系统可以把订单编号放进 `x-acme.order-id`。声明支持该键后，发送调用方提供同一扩展，目标便会在回发 JSON 的 `extensions` 中收到原始值。对端可用回发的 `commandId` 做重复请求识别。

扩展默认接受省略 `visibility` 的条目。需要限制交付的内容使用 `visibility: "private"`。未声明某个公开扩展键时，`text` 策略要求该项有明确的 `fallbackText`。

外部渠道目前通过本机配置登记。对外部平台的登录、事件格式转换和发送接口调用，由接入方的适配器或桥接服务完成。这一变更复用了现有通用 HTTP 传输和 SQLite 表结构。

## 验证

- 全量测试 `node --test --test-force-exit --test-concurrency=1` 共 1066 项通过。
- 相关包与渠道台账校验共 118 项通过。HTML 通过几何和无外部资源检查，并在 Chrome 验证桌面、手机横向滚动、视图切换、字段展开和减少动态效果。
- [装配测试](../packages/cli/tests/cli.test.mjs)覆盖独立渠道注册和账号 token 必填。[往返测试](../packages/server/tests/inbox-api.test.mjs)覆盖无 token 拒绝、来源绑定、标准入站字段、扩展入库与回发、错误 schema 和私有扩展拒绝，以及按策略降级与记录。
- 外部渠道采用本地 HTTP 和假回发验证，验证等级见[台账](verification.md)。
