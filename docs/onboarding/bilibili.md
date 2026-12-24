# `bilibili` — B站私信

> 状态：✅ **已实现（L4）** ｜ 方式：cli ｜ 风险：**high**
> 当前实现：`packages/provider-bilibili/`，**复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT，PyPI `bili-agent`）**，不复制上游代码。
> 完整配置与风险说明见 [../channel-setup/bilibili.md](../channel-setup/bilibili.md)。

## 1. 要准备什么

- Python 3.10+。
- 一个 B站账号（建议小号）。
- 安装 bili-cli：`uv tool install bili-agent`（或 `pipx install bili-agent`）。
- 运行 `bili auth login` 扫码登录，`bili auth status --wait 120` 确认。

不需要创建机器人，也不需要官方开放平台权限（官方没有私信能力）。

## 2. 怎么接

1. 在 `allbot.config.json` 增加 `bilibili` 段：
   `binPath` 默认 `bili`，`accounts` 里填 `id`、`pollSeconds`、`backlog`、`markRead`、`includeSelf`、`allowNew`。
2. 运行 `node packages/cli/index.js doctor --config ./allbot.config.json` 确认渠道已装配。
3. 启动 `serve` 或 `listen`，用另一个账号发私信验证入站与出站。
4. 真机通过后更新 [verification.md](../verification.md) 到 L4，并把证据放到 `output/artifacts/<批次>/`。

## 3. 风险与限制

- 非官方接口，平台可随时改字段或风控；`bilibili-API-collect` 已因律师函关停。
- 只接私聊；粉丝团/群聊、视频/文件出站、主动撤回暂不支持。
- 文本 500 字、最多 3 张图片、单张 ≤20MB。
- 默认只能回复联系过你/互关的人；主动私信陌生人需 `allowNew: true`，慎用。
- `auth_expired` 时需重新 `bili auth login`。
- 高频调用会被 bili-cli 本地限流；遇到 `risk_control` / `captcha_required` 立即停止。
- 不要把登录态或接口资料发到聊天、文档或提交记录里。

## 4. 来源

- 复用 CLI（MIT）：<https://github.com/kukemc/bili-cli>
- 协议背景与风险：[../research/bilibili-web-im-contract.md](../research/bilibili-web-im-contract.md)
- 官方开放平台（无私信能力）：<https://openhome.bilibili.com/doc>
