# `xianyu` — 闲鱼

> 状态：🟡 代码就绪（待真机）｜ 方式：cli ｜ 风险：**high**
> 配置段：`catbus`（五个平台共用）｜ 上游：[cv-cat/catbus](https://github.com/cv-cat/catbus)（MIT，只做外部可执行文件）

## 1. 创建什么

不需要创建机器人。需要：
1. 一个闲鱼账号；
2. 本机安装 **catbus** 可执行文件；
3. 用 catbus 登录闲鱼账号，登录态保存在 catbus 自己的数据目录。

## 2. 在哪里创建/登录

1. 按 [catbus README](https://github.com/cv-cat/catbus) 安装可执行文件，确认 `catbus --help` 可用。
2. 按 [catbus 登录文档](https://github.com/cv-cat/catbus/blob/master/docs/guide/login.md) 登录闲鱼账号。
3. 默认数据目录 `~/.catbus/`，可用 `CATBUS_HOME` 覆盖；凭证在 `auth/xianyu/...`。AllBot 不保存登录态。

## 3. 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "xianyu-main", "platform": "xianyu", "account": "default" }
    ]
  }
}
```

| 字段 | 说明 |
|---|---|
| `binPath` | catbus 可执行文件路径或命令名 |
| `account` | catbus 的账号名，对应 `-a <account>`；不是闲鱼昵称 |
| `platform` | 固定 `xianyu` |

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

用另一个账号给该闲鱼号发私信；收件箱应出现会话。页面回复走 `catbus xianyu msg send`。

## 5. 注意

- 只支持私聊；文字 + 图片，不支持视频。
- 风控（`RISK_CONTROL` / 退出码 5）**不能连续重试**，否则可能加重风控。
- 这是高风险渠道，页面会标红；封号风险自担。
- 上游能力矩阵：[catbus capabilities](https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md)。
