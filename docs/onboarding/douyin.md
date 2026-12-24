# `douyin` — 抖音

> 状态：✅ 真机可用（L4）｜ 方式：protocol（`@alemonjs/douyin` SDK + bridge）｜ 风险：**high**
> 配置段：`douyin` ｜ 上游：[lemonade-lab/alemonjs](https://github.com/lemonade-lab/alemonjs)（MIT）
> 完整步骤以 [docs/channel-setup/douyin.md](../channel-setup/douyin.md) 为准。

## 1. 创建什么

不需要创建机器人。需要一个抖音账号（建议小号）；不需要 catbus。

## 2. 登录

```bash
npm install --prefix scripts/douyin-bridge
node scripts/douyin-bridge/index.mjs login
```

用抖音 App 扫码确认；登录态保存在 `~/.allbot/douyin/accounts`。

## 3. 配置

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

## 4. 启动与验证

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

用另一个抖音号发私信；收件箱出现会话后，在页面回复。L4 证据见 [L4 summary](../../output/artifacts/20261114-112500-douyin-sdk-l4/summary.md)。

## 5. 注意

- 仅私聊；文本收发已真机，图片/文件出站已实现待真机；视频出站未接入。
- 账号控制类高风险，建议小号，避免高频群发。
- catbus 网页端出站不投递，已不再用于 `douyin`；相关取证见 [docs/research/douyin-catbus-msg-contract.md](../research/douyin-catbus-msg-contract.md)。
