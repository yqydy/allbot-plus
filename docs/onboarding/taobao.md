# `taobao` — 淘宝私信

> 状态：🟡 代码就绪（按 catbus v0.3.0 契约对齐），待真机 ｜ 方式：cli ｜ 风险：**high**
> 配置段：`catbus` ｜ 上游：[cv-cat/catbus](https://github.com/cv-cat/catbus)（MIT，只做外部可执行文件）

## 1. 创建什么

不需要创建机器人。需要淘宝账号、本机 catbus、以及浏览器登录后的 Cookie。

## 2. 安装与登录

```bash
npm i -g catbus-cli          # Node 22.22.2+
catbus --help
```

1. 浏览器登录 <https://www.taobao.com>。
2. F12 → Network → 复制请求头里的完整 `Cookie`（必须含 `unb`、`_m_h5_tk`、`cookie2`）。
3. 导入：
   ```bash
   catbus taobao auth login --cookie @taobao-cookie.txt
   catbus taobao auth status
   ```
4. 登录态在 `~/.catbus/auth/taobao/web/<account>.json`，AllBot 不保存 Cookie。

## 3. 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "taobao-main", "platform": "taobao", "account": "default" }
    ]
  }
}
```

## 4. 启动与验证

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

从淘宝买家侧发私信；收件箱出现会话后，在页面回复。

## 5. 注意

- 仅私聊；文字 + 图片；**不支持视频**。
- **不支持按用户 `--to` 发起会话**：回复已有会话用 `--conversation`，从商品发起用 `--item`（纯数字商品 ID 或淘宝/天猫/`m.tb.cn` 链接）。
- 风控与封号风险高，退出码 5 `RISK_CONTROL` 不能连续重试。
- Cookie 会过期；上游标注 `msg send` 尚未真机验证。
- 取证与升级依据：[taobao-catbus-msg-contract.md](../research/taobao-catbus-msg-contract.md)。
