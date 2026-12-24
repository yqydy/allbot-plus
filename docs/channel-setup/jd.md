# `jd`：京东咚咚接入配置

> 状态：✅ L4 真机（2026-11-14 真实入站 + AllBot provider 出站往返通过）。接入方式：catbus CLI 子进程（MIT）。
> 风险：**high**；风控较严，测试账号有被封记录。
> **口径纠正**：catbus 的京东端是**买家侧咚咚**——登录账号是买家，会话 `conversation_id` 是商家 `venderId`（京东自营为 `1`），回复会回到该商家的客服。它不是商家客服工作台，不能接收商家后台的买家咨询。
> 官方 API 为什么没有采用、需要什么资质，见 [docs/research/jd-catbus-msg-contract.md](../research/jd-catbus-msg-contract.md)。

---

## 1. 要创建什么

1. 一个**京东买家账号**（建议小号；不要用主账号做风控测试）。
2. 本机安装 **catbus**（<https://github.com/cv-cat/catbus>，MIT），确保 `catbus` 在 PATH。
   - 京东登录态默认在 `~/.catbus/auth/jd/<endpoint>/<account>.json`，由 catbus 自己管理，AllBot 不保存。
3. 按 catbus 京东登录说明完成扫码/短信/Cookie 登录：

```bash
catbus jd auth login
catbus jd auth status
```

## 2. 本机配置

| 项 | 位置 | 说明 |
|---|---|---|
| catbus 可执行文件 | PATH 或 `catbus.binPath` | 示例 `catbus` |
| 京东登录态 | `~/.catbus/auth/jd/...` | 由 catbus 登录命令生成 |
| 账号名 | catbus `-a <account>` | 默认 `default` |
| 自发消息识别（可选） | `catbus.accounts[].selfId` | 填登录账号的咚咚 pin；不填时无法辨认 echoed 自发消息 |

## 3. AllBot 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      {
        "id": "jd-main",
        "platform": "jd",
        "account": "default",
        "selfId": "<可选：登录账号的咚咚 pin>"
      }
    ]
  }
}
```

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用登录 catbus 的京东账号，从商品页/订单页进入某个商家的咚咚客服，发一条消息。
2. 商家客服回复后，收件箱出现会话（会话 id 是商家 `venderId`）；页面回复文本。
3. 商家客服侧应收到；`catbus jd msg send` 的回执超时只表示“可能没送达”，不能当成功证据。

## 5. 能力与限制

- **买家侧**商家客服私聊；`conversation_id` 是商家 `venderId`，不是买家 pin；京东自营是 `1`。
- **出站只支持文本**；图片/视频/文件在 provider 层直接返回 `UNSUPPORTED_SEGMENT`，不会降级成文本。
- **不支持 `--to` 主动按用户发起**；只能 `--conversation`（已有会话）/ `--item`（商品）/ `--order`（订单）。本适配器当前只用 `--conversation` 回复入站会话。
- 入站 `type=other` 是系统消息、撤回、会话建立/结束；统一层标成 `direction=system`，不触发自动回复。
- 入站若出现图片/视频/卡片，仍会落成 AMS 段；但页面回复仍受“只发文本”限制。
- `msg send` 会等回执 5 秒；超时只在 stderr 警告，不抛错。
- 风控很严；退出码 5 `RISK_CONTROL` 不要连续重试。
- 需要商家客服工作台（接收买家咨询）请走官方 ISV 路线；当前 catbus 做不到。

## 6. 测试与上游文档

- L4 证据：[output/artifacts/20261114-114253-jd-l4/summary.md](../output/artifacts/20261114-114253-jd-l4/summary.md)（真实商家客服入站 + AllBot provider 回复，平台 `platformMessageId` 确认）
- 契约测试：`packages/provider-catbus/tests/provider-jd.test.mjs`
- 假平台：`packages/provider-catbus/tests/fake-catbus-jd.mjs`
- 取证与官方 API 对照：[docs/research/jd-catbus-msg-contract.md](../research/jd-catbus-msg-contract.md)
- catbus：<https://github.com/cv-cat/catbus>
- catbus 京东说明：<https://github.com/cv-cat/catbus/blob/master/docs/platforms/jd.md>
- 京东上游移植基线：<https://github.com/cv-cat/JdApis>
