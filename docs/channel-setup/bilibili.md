# `bilibili`：B 站私信接入配置

> 状态：✅ **已实现（L4）**。2026-11-14 真实账号「测试账号」扫码登录，完成私信入站与出站，证据见 [L4 summary](../output/artifacts/20261114-175223-bilibili-l4/summary.md)。
> 接入方式：**cli · 复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT，PyPI `bili-agent`）**，不复制上游代码。
> 风险：高。非官方 Web IM 接口，账号风控、Cookie/登录态失效与合规风险需要自行承担。

## 1. 为什么复用 bili-cli

B 站开放平台没有公开的私信 / IM 能力。`bili-cli` 已经把一个完整的 B 站命令行工具做出来了，并且正好覆盖本渠道需要的部分：

- `bili auth login` 扫码登录，自动管理 Cookie / 续期
- `bili dm watch` 实时收私信（推送 + 20 秒兜底轮询 + 定期全量对账，JSONL 输出）
- `bili dm send` 发私信，支持文字和最多 3 张图片
- 默认本地限流（私信 10 秒/次、20 次/小时），遇到风控 / 验证码立即停止
- 统一 `{"ok":true,"data":...}` / `{"ok":false,"error":{"code","message","hint"}}` 输出
- MIT 许可，2026-11 仍在更新

AllBot 只做一层薄封装：spawn `bili` 子进程、把 JSONL 映射成 AMS、把错误码映射成 `retryable`/`outcomeKnown`。**不把 bili-cli 的 Python 代码复制进仓库，也不新增 npm 运行时依赖。**

> 上游依赖 `bilibili-api-python` 的许可与维护状态由 bili-cli 自己管理；AllBot 只在进程外调用 `bili`，不导入其代码。

## 2. 安装 bili-cli

需要 Python 3.10+。任选一种：

```bash
uv tool install bili-agent
```

```bash
pipx install bili-agent
```

```bash
pip install bili-agent
```

装好后命令是 `bili`（PyPI 包名是 `bili-agent`，因为 `bili-cli` 已被占用）。

升级：

```bash
uv tool upgrade bili-agent
```

## 3. 扫码登录

```bash
bili auth login
```

终端会输出二维码，用 B 站 App 扫码确认。然后检查：

```bash
bili auth status --wait 120
```

可选：设置“主人”（bili-cli 的私信白名单和 `owner` 别名会用到）：

```bash
bili owner set <你的UID>
```

> AllBot 回复的是已经给你发过私信的人，通常不需要 `--allow-new`；只有主动给陌生人发第一条私信时才需要，且容易被判为骚扰。

## 4. 配置

`allbot.config.json` 增加：

```json
{
  "bilibili": {
    "binPath": "bili",
    "env": {},
    "accounts": [
      {
        "id": "bilibili-main",
        "pollSeconds": 20,
        "backlog": false,
        "markRead": true,
        "includeSelf": false,
        "allowNew": false
      }
    ]
  }
}
```

字段说明：

| 字段 | 必填 | 说明 |
|---|---|---|
| `binPath` | 否 | `bili` 可执行文件路径，默认 `bili` |
| `env` | 否 | 透传给 `bili` 子进程的环境变量，例如 `{ "BILI_CLI_HOME": "F:/allbot/bili-cli" }` |
| `id` | 是 | 本机账号标识，如 `bilibili-main` |
| `pollSeconds` | 否 | 兜底轮询间隔，默认 20；bili-cli 最小 10 |
| `backlog` | 否 | 启动时先输出积压的未读私信，默认 `false` |
| `markRead` | 否 | 输出后标记已读，默认 `true`；设为 `false` 可保留未读（靠 core 去重） |
| `includeSelf` | 否 | 也接收自己发出的消息（含手机端发的），默认 `false`；开启后 AllBot 自己的出站可能和 Outbox 投影重复，通常不建议 |
| `noPush` | 否 | 不连推送通道，只靠轮询；推送连不上时用 |
| `resyncSeconds` | 否 | 全量对账间隔，默认由 bili-cli 决定（120 秒） |
| `allowNew` | 否 | 允许主动给未联系过、非互关的人发私信，默认 `false`；慎用 |

> 不需要在 AllBot 配置里填 `SESSDATA` / `bili_jct` / `DedeUserID`。登录态由 bili-cli 自己管理，避免在项目配置里复制 Cookie。

> **Windows 已知问题**：如果 `%APPDATA%` 位于跨盘 junction 或不可原子替换的位置，bili-cli 1.4.0 写入 `pending_login.json` 时可能报 `WinError 17`。在 `env` 里把 `BILI_CLI_HOME` 和 `BILI_CLI_STATE_DIR` 指到同一本地磁盘的可写目录，例如：
>
> ```json
> "env": { "BILI_CLI_HOME": "C:/Users/<you>/.allbot/bili/config", "BILI_CLI_STATE_DIR": "C:/Users/<you>/.allbot/bili/config" }
> ```
>
> 该目录保存登录凭证，**不要提交到仓库，也不要放在仓库 `temp/` 内**（`node --test` 会递归扫描仓库，venv/大量文件会拖慢测试）。

## 5. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用另一个 B 站账号给被测账号发一条私信：`B站接入测试`。
2. 收件箱应出现会话，渠道为 `bilibili`。
3. 再发一张图片，收件箱应显示图片。
4. 在收件箱回复，平台私信历史应出现 AllBot 发出的消息。

完整 L4 步骤与留证要求见 [l4-bilibili-runbook.md](../l4-bilibili-runbook.md)。

## 6. 能力与限制

| 能力 | 状态 |
|---|---|
| 私聊文本入站/出站 | ✅ |
| 图片入站 | ✅（bili-cli 输出 `[图片] URL`） |
| 图片出站 | ✅（最多 3 张，png/jpg/jpeg/gif/webp，单张 ≤20MB） |
| 分享 / 通知 / 卡片 | ✅ 入站降级为 `custom` |
| 撤回 / 系统提示 | ✅ 入站标记为 `unsupported` |
| 粉丝团 / 群聊 | ✗ 当前只接私聊 |
| 视频 / 文件 / 语音出站 | ✗ |
| 主动撤回 / 已读回执 | ✗ |
| 单条文本上限 | **500 字**（bili-cli 限制） |
| 主动私信陌生人 | 默认禁止；需要 `allowNew: true`，风险高 |

## 7. 常见错误

| 现象 / bili-cli code | 处理 |
|---|---|
| `not_logged_in` / `auth_expired` | 运行 `bili auth login` 重新扫码 |
| `risk_control` / `captcha_required` | 被风控拦截；停止调用，按 hint 在浏览器完成验证后再试 |
| `rate_limited` | 等待 bili-cli 提示的秒数；不要连续重试 |
| `invalid_argument`（没有给你发过私信） | 只能回复联系过你/互关的人；确需主动私信才设 `allowNew: true` |
| `network_error` | 检查网络/代理；AllBot 标记为可重试但结果未知 |
| 启动报找不到 `bili` | 先 `uv tool install bili-agent`，确认 `bili --help` 可用 |

## 8. 来源与维护

| 内容 | 地址 / 许可 |
|---|---|
| bili-cli（复用） | <https://github.com/kukemc/bili-cli> · MIT · PyPI `bili-agent` |
| 协议背景与风险 | [research/bilibili-web-im-contract.md](research/bilibili-web-im-contract.md) |
| 官方开放平台（无私信能力） | <https://openhome.bilibili.com/doc> |
| 私信网页 | <https://message.bilibili.com/> |

升级维护时先复核 bili-cli 的输出契约：

1. `dm watch` 是否仍输出 `event: ready/message/error`，`message` 是否仍有 `uid/seqno/from/type/text/time/name`；
2. `dm send` 是否仍返回 `data.sent` + `data.msg_keys`；
3. 错误码是否仍在 `src/bili_cli/errors.py` 的 `ERROR_TABLE` 里；
4. 文本/图片上限、限流窗口是否变化；
5. 平台是否新增官方私信能力；一旦有官方接口，优先迁移并下线本实现。
