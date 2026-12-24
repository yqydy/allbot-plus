# `xhs`：小红书接入配置

> 状态：✅ 已实现（L4，2026-11-14）｜ 方式：`cli`（catbus 外部子进程）｜ 风险：**high**
> 上游（开源，MIT）：<https://github.com/cv-cat/catbus>。只作为外部可执行文件调用，**不复制上游代码**。
> 取证与升级检查点：[docs/research/xhs-catbus-msg-contract.md](../research/xhs-catbus-msg-contract.md)。

---

## 1. 官方路径与当前选择

小红书私信**没有面向普通开发者的公开 API**：

- 官方「私信三方服务 API」在[小红书商业开放平台](https://ad-market.xiaohongshu.com)，要求**企业专业号（蓝V）** + 聚光投放资质 + 服务商应用授权；
- 公开资料只说明后台配置与 OAuth 流程，**没有可核实的私信发送端点/字段**；
- 个人号、个人专业号不可接入。

因此当前不使用官方 API，也不硬编码未核实端点。实现选择 **catbus（MIT）**：它已经覆盖 xhs 的私信会话、历史、监听、发送与已读/撤回/删除；AllBot 只调用它的 CLI，不把它变成 npm 依赖（上游带约 115 MB onnx 模型）。

> 将来若拿到企业资质与官方应用，应新增独立渠道（例如 `xhs_official`），走 OAuth + 回调加解密；不要在本适配器里混入未验证的官方端点。

---

## 2. 要创建什么

1. 一个**小红书账号**（建议小号，账号控制类渠道有封号风险）。
2. 本机安装 **catbus**，确保 `catbus` 在 PATH：
   - <https://github.com/cv-cat/catbus>
3. 按 catbus 登录文档完成小红书扫码/登录：
   - 登录态在 catbus 自己的数据目录（默认 `~/.catbus/`），AllBot 不保存、不读取。
4. 可选：拿到当前账号的小红书用户 ID 后，填到 `selfId`，用于识别群聊里自己发出的消息。

---

## 3. AllBot 配置

`catbus` 五个平台共用一个配置段，用 `accounts[].platform` 区分。小红书只需要其中一项：

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      {
        "id": "xhs-main",
        "platform": "xhs",
        "account": "default",
        "selfId": ""
      }
    ]
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `binPath` | 是 | catbus 可执行文件；也可在账号上用 `binPath` / `script` 覆盖 |
| `accounts[].id` | 是 | AllBot 内部账号 id，页面/CLI 用它选择账号 |
| `accounts[].platform` | 是 | 固定 `xhs` |
| `accounts[].account` | 否 | catbus `-a <account>`，默认 `default` |
| `accounts[].selfId` | 否 | 当前小红书用户 ID；单聊靠会话对称性已能识别自发消息，群聊需要它才能识别 |

真实登录态与账号信息只放在 catbus 自己的目录；`allbot.config.json` 已被 gitignore，不要把 Cookie、登录态写进文档或提交。

---

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用**另一个小红书账号**给该账号发一条私信。
2. 收件箱出现单聊会话；在页面回复文本。
3. 用小红书群聊发一条消息：应能收到（`group:<群 id>` 会话），但**不能回复**——页面/队列会返回 `UNSUPPORTED`。
4. 用本账号在单聊里发一条消息：应标记为 outbound，不应触发自动回复。
5. 真实收发成功后，把截图/日志放 `output/artifacts/<批次>/`，并更新 [verification.md](../verification.md) 为 L4。

> **2026-11-14 已完成 L4**：真实账号「测试账号」发「老慢了」→ AllBot 入库 → AllBot 回复「收到，小红书真机测试成功」→ catbus `msg history` 确认平台侧出站消息，对方账号确认收到。证据见 [L4 summary](../../output/artifacts/20261114-112223-xhs-l4/summary.md)。

---

## 5. 能力与限制

| 项 | 支持情况 |
|---|---|
| 单聊发送 | ✅ 纯文本 |
| 群聊 | 👀 只读（`msg list` / `msg history`）；`msg send` 报 `UNSUPPORTED` |
| 图片 / 视频发送 | ❌ 上游只发文本 |
| 图片 / 视频接收 | ◐ 上游 Message 没有可访问 URL，入站降级为 `unsupported` 段 |
| 卡片接收 | ◐ 转 `custom` 段（`xhs.card.v1`），`text` 作为兜底 |
| 已读 / 撤回 / 删除 | ✅ 上游命令存在；AllBot 当前未在页面暴露 |
| 自发消息 | ✅ 单聊按 `from.id` 与 `conversation_id` 识别；群聊需配置 `selfId` |
| 风控 | ⚠️ 登录/评论容易触发人机验证；退出码 5 `RISK_CONTROL` **不可连续重试** |

---

## 6. 实现位置与测试

| 内容 | 位置 |
|---|---|
| 通用 catbus 适配 | `packages/provider-catbus/index.js` |
| xhs 差异（群聊只读、自发消息、能力） | `packages/provider-catbus/src/xhs.js` |
| 假 catbus CLI | `packages/provider-catbus/tests/fake-catbus-xhs.mjs` |
| xhs 契约测试（12 条） | `packages/provider-catbus/tests/provider-catbus-xhs.test.mjs` |
| 上游取证 | [docs/research/xhs-catbus-msg-contract.md](../research/xhs-catbus-msg-contract.md) |

升级 catbus 后先复核上游 Message 契约与 `msg` 命令，再跑上述测试；不要直接改测试迁就上游变化。

---

## 7. 上游文档

- catbus 仓库：<https://github.com/cv-cat/catbus>
- 输出契约（Message / UserRef / Media）：<https://github.com/cv-cat/catbus/blob/master/AGENTS.md>
- 小红书平台说明：<https://github.com/cv-cat/catbus/blob/master/docs/platforms/xhs.md>
- 小红书消息实现：<https://github.com/cv-cat/catbus/blob/master/src/platforms/xhs/web/commands.ts>
