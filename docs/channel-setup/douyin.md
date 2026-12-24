# `douyin`：抖音接入配置

> 状态：✅ **L4 真机可用**（2026-11-14）。
> 接入方式：开源 SDK `@alemonjs/douyin`（MIT）+ `scripts/douyin-bridge` 子进程。
> 上游地址：<https://github.com/lemonade-lab/alemonjs> · npm `@alemonjs/douyin@2.1.1`。
> 风险：**high**；账号控制类，仅私聊；高频主动发送可能触发风控。

---

## 1. 为什么不用官方 API

| 路线 | 结论 |
|---|---|
| 企业号私信 `enterprise.im` | 官方 2025-04 公告 300 已停止新增，存量分批回收；当前账号无可用权限 |
| 小程序主动私信 | 仅「已上线企业主体小程序 + 同主体企业机构账号」，普通抖音号不适用 |
| catbus 网页端私信 | 入站可用；出站接口返回 200 但不投递，真机对照见 [L4 attempt](../../output/artifacts/20261114-110900-douyin-l4-attempt/summary.md) |
| `@alemonjs/douyin` 桌面 IM SDK | ✅ 入站 + 出站均通过真机验证 |

选型与协议取证见 [docs/research/douyin-sdk-integration.md](../research/douyin-sdk-integration.md)。

---

## 2. 要准备什么

1. **一个抖音账号**（建议小号）。
2. Node ≥ 20.19（本项目要求 ≥ 22.18）。
3. 安装 bridge 依赖（只需一次）：

```bash
npm install --prefix scripts/douyin-bridge
```

依赖只落在 `scripts/douyin-bridge/node_modules`，`packages/` 仍保持零运行时依赖；`node_modules/` 已被 `.gitignore` 忽略。

---

## 3. 登录

```bash
node scripts/douyin-bridge/index.mjs login
```

- 终端会输出 ASCII 二维码，同时把 PNG 写到 `~/.allbot/douyin/accounts/qrcode.png`。
- 用抖音 App 扫码并在手机上确认。
- 成功输出：`{"ok":true,"command":"login","account":{"uid":"..."}}`。
- 登录态保存在 `~/.allbot/douyin/accounts`（可用 `accountsDir` 覆盖）；**不要提交、不要截图外发**。
- 登录失效时重新执行 `login --force`。

---

## 4. AllBot 配置

```json
{
  "douyin": {
    "accounts": [
      {
        "id": "douyin-main",
        "selfId": "<自己的数字 uid>",
        "accountsDir": "C:\\Users\\<你>\\.allbot\\douyin\\accounts"
      }
    ]
  }
}
```

| 字段 | 说明 |
|---|---|
| `id` | AllBot 账号 id，启动渠道时使用 |
| `selfId` | 自己的数字 uid，用于把自己发出的回推消息标成 outbound；可留空，bridge 的 `ready` 事件会补上 |
| `accountsDir` | 登录态目录；留空时用 `~/.allbot/douyin/accounts` |
| `nodePath` | 可选，Node 可执行文件；默认当前进程 |
| `bridgePath` | 可选，bridge 入口；默认 `scripts/douyin-bridge/index.mjs` |

> 抖音已从 `catbus` 配置段迁出；旧配置里的 `catbus.accounts[].platform: "douyin"` 会被忽略，不会注册重复渠道。

---

## 5. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json
```

1. 用另一个抖音号给已登录账号发一条私信；
2. 收件箱出现会话；页面回复文本；
3. 对方收到即链路正常。

L4 证据：[output/artifacts/20261114-112500-douyin-sdk-l4/summary.md](../../output/artifacts/20261114-112500-douyin-sdk-l4/summary.md)。

---

## 6. 能力与限制

- 仅私聊（`chatTypes: ['dm']`）。
- 出站：文本、图片、文件（URL 或 AllBot uploadId）；**视频出站暂未接入**。
- 入站：文本、图片（URL/宽高）；视频、文件、链接、用户名片分别降级为 `unsupported` 或 `custom`。
- 会话 ID 形如 `0:1:<uid>:<uid>`；发送时 bridge 会解析出对方 uid 再解析会话地址。
- 账号控制类高风险，建议小号；高频群发会触发平台风控。

---

## 7. 升级与维护

```bash
npm view @alemonjs/douyin version      # 核对新版本与 LICENSE
npm install --prefix scripts/douyin-bridge @alemonjs/douyin@<新版本>
node --test --test-force-exit packages/provider-douyin/tests/
```

升级后做一次真实文字收发并更新台账。SDK 的 `ImClient` / `contact.resolveFriendAddress` / `message.sendText` 是 bridge 依赖的稳定接口，见 [docs/research/douyin-sdk-integration.md](../research/douyin-sdk-integration.md)。

---

## 8. 出站兜底：官方网页版 RPA

自 2026-11-19 起，桌面 HTTP 发送端点会被平台以 `statusCode=3 / checkCode=10509` 拒绝。2026-11-20 实测桌面 Frontier WS 对**真实对端**同样返回 10509（本人会话可通过），说明这是业务层风控/版本校验，与传输通道无关；bridge 保持 HTTP 发送，provider 收到 10509 后切到官方网页版 UI 发送：

- 触发：SDK 发送失败且 `statusCode=3` 或错误包含 `10509`，且消息只含文本。
- 一次性登录网页版：

```bash
npm install --prefix scripts/douyin-rpa
node scripts/douyin-rpa/login.mjs      # 一次性扫码（daemon 未运行时）
node scripts/douyin-rpa/daemon.mjs     # 常驻发送服务（provider 也会自动拉起）
```

扫码后登录态保存在 `~/.allbot/douyin/browser-profile`。

- **常驻 daemon**：Chrome 只启动一次并预打开消息面板；后续发送走本地 `127.0.0.1:8796` HTTP，热发送约 2–4 秒（从页面发送到 Outbox `submitted` 约 4–5 秒）。窗口可最小化，不需要每次弹新窗口。
- daemon 未运行时 provider 会自动 `spawn` 它；首次启动、登录态失效或切换会话时会慢一些（约 10–20 秒）。也可以手动先启动 daemon。
- 网页版登录失效时，在已打开的 Chrome 窗口扫码即可；`/health` 会实时检测登录态。
- 10509 后 5 分钟内 provider 会跳过必然失败的桌面 SDK，直接走网页版；昵称按 uid 缓存 10 分钟。
- 图片/文件：纯媒体优先走 SDK（实测文件发送成功、返回平台消息 ID）；**文本 + 媒体**或 SDK 遇 10509 时走 daemon——先发文本，再上传并点「发送 (N)」。daemon 不可用时返回明确错误，不会静默降级。
- 视频出站仍不支持；网页版登录失效时返回 `AUTH_REQUIRED`。
- RPA 发送结果不确定时（页面未确认/超时）Outbox 记为 `unknown`，页面显示「结果未知」，不会误报「发送失败」；登录失效、找不到会话等确定未发送的错误仍显示失败。
- 这是官方网页版自动化（Playwright + 系统 Chrome），不是模拟器/设备指纹伪造。
- 选型与证据见 [research/douyin-sdk-integration.md](../research/douyin-sdk-integration.md)。
