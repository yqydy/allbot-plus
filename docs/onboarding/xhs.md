# `xhs` — 小红书

> 状态：🟡 代码就绪（待真机）｜ 方式：cli ｜ 风险：**high**
> 配置段：`catbus` ｜ 上游：[cv-cat/catbus](https://github.com/cv-cat/catbus)（MIT，只做外部可执行文件）

## 1. 创建什么

不需要创建机器人。需要小红书账号、本机 catbus、以及 catbus 的登录态。

## 2. 在哪里创建/登录

1. 按 [catbus README](https://github.com/cv-cat/catbus) 安装 `catbus`。
2. 按 [catbus 登录文档](https://github.com/cv-cat/catbus/blob/master/docs/guide/login.md) 登录小红书账号。
3. 登录态在 catbus 数据目录（默认 `~/.catbus/`），AllBot 不保存。

## 3. 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "xhs-main", "platform": "xhs", "account": "default" }
    ]
  }
}
```

## 4. 启动与验证

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

用另一个小红书账号发私信；收件箱出现会话后，在页面回复。

## 5. 注意

- **只能单聊**；群聊会话只能读取，不能回复。
- **只支持纯文本**，图片/视频都不支持。
- 登录/评论容易触发人机验证；风控风险高。
- 上游能力矩阵：[catbus capabilities](https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md)。
