# 小红书（xhs）接入取证：官方路径与 catbus 消息契约

> 结论先行：小红书**私信没有面向普通开发者的公开 API**。官方的「私信三方服务」只对企业专业号 + 聚光投放资质开放，且公开文档不给出完整发送端点。当前实现采用 **catbus（MIT）外部 CLI**，不复制上游代码；已于 2026-11-14 通过真实账号 L4 收发验证。上游地址与升级检查点见文末。
>
> 取证日期：2026-11-14。上游可能变化，升级 catbus 后必须重新核对本文引用的契约。

---

## 1. 官方路径评估

| 项 | 结论 | 证据 |
|---|---|---|
| 官方产品 | 小红书商业开放平台「私信三方服务 API」 | <https://ad-market.xiaohongshu.com> |
| 账号门槛 | 必须完成**企业专业号（蓝V）认证**，并在聚光平台完成广告主/投放资质认证 | 第三方客服接入指南均如此描述：<https://help.clink.cn/archives/8260>、<https://www.hollycrm.com/blog/app/246.html> |
| 授权方式 | 聚光平台「工具 → 三方客服管理」授权服务商，再走商业开放平台 OAuth；App ID / Secret / 授权 URL 由平台应用中心生成 | 同上；Go SDK 有 OAuth 示例：<https://github.com/zsmhub/xhs-sdk>（Apache-2.0） |
| 回调 | 平台配置 URL / Token / EncodingAESKey；GET 验签、POST 密文、5 秒内返回 `success` | 小程序文档（同一套消息加解密机制）：<https://miniapp.xiaohongshu.com/docs?path=/third/api-3rd-doc/msgCrypt> |
| 发送端点 | **公开资料没有完整、可核实的私信发送端点与字段** | 上述第三方指南只讲后台配置；公开 SDK `xhs-sdk` 只覆盖订单/售后/商品，不含私信 |
| 可用前提 | 企业专业号 + 聚光资质 + 服务商入驻/应用审核 | 个人号、个人专业号不可接入 |

**因此当前不实现官方 provider**：没有企业资质与应用授权时拿不到真实凭据；公开资料也不足以写出可验证的发送端点。按 AGENTS §7，不硬编码未核实端点，也不把猜测写成官方实现。若将来拿到官方应用与文档，应新增独立渠道（例如 `xhs_official`）并走 OAuth + 回调加解密，而不是改动本 catbus 适配器。

---

## 2. 候选开源项目

| 项目 | 许可 | 私信能力 | 结论 |
|---|---|---|---|
| [cv-cat/catbus](https://github.com/cv-cat/catbus) | MIT | `msg list/history/read/revoke/delete/send/listen`，xhs 群聊只读 | **采用**：只作为外部可执行文件调用 |
| [xpzouying/xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) | Apache-2.0 | 无（发布/搜索/评论/点赞/收藏） | 不适用 |
| [cv-cat/Spider_XHS](https://github.com/cv-cat/Spider_XHS) | **无 LICENSE** | 有逆向私信能力 | 按 AGENTS §6.6 不可引用 |

---

## 3. catbus 消息契约（xhs）

### 3.1 Message / UserRef / Media

来源：<https://github.com/cv-cat/catbus/blob/master/AGENTS.md>（Message L816、Message.type L860、Media L781）

```text
Message   { id, conversation_id, from: UserRef, type, text, media: Media[], created_at }
UserRef   { id, name, url, avatar }
Media     { id, type, url, width, height, duration }     // duration 单位为秒
Message.type ∈ { text, image, video, card, other }
```

- 所有 ID 都是字符串；缺失值上游用 `null` 或 `[]`，不会省略字段。
- `msg listen` 逐行输出上述 Message（JSONL），不是 `{ok,data}` 信封；信封只用于普通命令。
- 普通命令 `-o json` 输出 `{ ok, platform, endpoint, resource, action, account, data, page, error }`。

### 3.2 xhs 会话与消息

来源：<https://github.com/cv-cat/catbus/blob/master/src/platforms/xhs/web/commands.ts>

| 事实 | 位置 | 说明 |
|---|---|---|
| 单聊会话 id = 对方用户 id（24 位十六进制） | L969-L970 | 不是独立 conversation id |
| 群聊会话 id = `group:<群 id>` | L969-L977 | 群聊只支持 `msg list` / `msg history`，`msg send` 报 `UNSUPPORTED` |
| `content_type` 映射 | L1047-L1060 | 1→text、2→image、3→card、4→video，其余→other |
| 发送只支持文本 | L1103-L1106 | `--image` / `--video` 直接报 `UNSUPPORTED` |
| 发送目标 | L1103-L1115 | `--to <用户>` 或 `--conversation <对方 id>`，只能单聊 |
| 自发消息 | L1148-L1163 | `inboundMessageOf` 把 `conversation_id` 取为对方：自己发的取接收方，`from.id` 是自己 |
| 监听去重 | L1166-L1193 | 进程内按 `messageId` 去重，重启丢失；持久去重仍归 core |

### 3.3 本适配器的处理

| 上游现象 | AllBot 处理 |
|---|---|
| `conversation_id` / `from` / `created_at` / snake_case | `provider-catbus` 按现行契约读取，同时兼容旧样本的 camelCase |
| 单聊自发消息：`from.id ≠ conversation_id` | xhs 单聊标记 `direction=outbound`、`isSelf=true`，避免自动回复自环 |
| 群聊自发消息：没有对称关系 | 可配置 `catbus.accounts[].selfId`；未配置时群消息按 inbound 处理（群聊本来只读） |
| 群聊 `group:` 会话不能发送 | provider 层直接返回 `UNSUPPORTED`，不启动 catbus 子进程 |
| xhs 图片/视频消息没有可访问的 `media.url` | 入站降级为 `unsupported` 段，保留消息本身 |
| 卡片消息 | 入站转 `custom` 段（`xhs.card.v1`），`text` 作为 `fallbackText` |
| 风控退出码 5 `RISK_CONTROL` | 不可重试；只有 `NETWORK` 可重试 |

---

## 4. 本机只读核对（2026-11-14）

把 `catbus-cli@0.3.0` 安装到 `temp/` 后只执行了只读命令，**没有登录、没有发消息**：

| 命令 | 结果 |
|---|---|
| `catbus version` | `0.3.0`，Node `22.23.1`，`win32/x64` |
| `catbus platforms xhs` | `msg list/history/send/listen/read/revoke/delete` 全部 `implemented`；`msg list` 备注含群聊，群聊 id 为 `group:<群 id>`；`msg history` 单聊传对方 id |
| `catbus xhs msg send --help` | 选项含 `--to` / `--conversation` / `--item` / `--image` / `--video`；输出 `Message` |

结论：CLI 契约与本文一致。注意 `--image` / `--video` 是 catbus 的通用选项，xhs 源码会直接报 `UNSUPPORTED`（commands.ts L1103-L1106），不能按 help 误判为支持。

---

## 5. 真机 L4（2026-11-14）

- 登录账号：不瘦二十斤不改名（`69925fe5000000002102f158`），扫码登录 catbus。
- 入站：真实账号「测试账号」发送「老慢了」，AllBot 收到并写入 SQLite（`messageId 63bbfb...1eaf7d3c70cedfb`，会话 `63bbfb200000000026012b51`）。
- 出站：AllBot CLI 回复「收到，小红书真机测试成功」，Outbox `submitted`；catbus `msg history` 在平台侧看到该出站消息（`2026-11-14T11:21:57+08:00`）。
- 证据：[L4 summary](../../output/artifacts/20261114-112223-xhs-l4/summary.md)。
- 踩坑：同一账号不要同时开两个 `msg listen` 消费者；验证时 AllBot 与原始 catbus 同时监听，AllBot 未收到推送，改为单监听后正常。

---

## 6. 升级检查点

升级 catbus 后按顺序复核：

1. `catbus platforms xhs` 与 `catbus xhs msg --help`：确认 `msg send/listen/history` 仍存在、仍只支持文本。
2. 核对 `AGENTS.md` 的 Message / UserRef / Media 字段；若有新增字段，先更新 `packages/provider-catbus/src/xhs.js` 与本文。
3. 用假 CLI 跑 `packages/provider-catbus/tests/provider-catbus-xhs.test.mjs`；再接真实账号补 L4。
4. 若上游开始支持群聊发送或 xhs 媒体 URL，同步改能力声明、AMS 映射和验证台账。
