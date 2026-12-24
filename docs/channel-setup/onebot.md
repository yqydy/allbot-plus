# `onebot`：QQ 真实号 + 协议端创建与配置

> 状态：✅ L4 真机。接入方式：OneBot 11 协议；本机运行 NapCat / Lagrange 等协议端。
> 风险：**high**（账号控制类，有封号风险，建议用小号）。
> 详细 L4 记录：[l4-onebot-runbook.md](../l4-onebot-runbook.md)

---

## 1. 要创建什么

1. 一个 **QQ 小号**（不要用主号）。
2. 一个 OneBot 11 协议端，任选其一，**进程外运行**：
   - NapCat：<https://github.com/NapNeko/NapCatQQ>（自定义许可，只做外部进程）
   - Lagrange.Core：<https://github.com/LagrangeDev/Lagrange.Core>（无 LICENSE，只做外部进程）
3. 用 QQ 扫码登录小号。
4. 在协议端开启两个本地服务：
   - **HTTP Server**：端口 `3000`，AllBot 用来发消息；
   - **WebSocket Server**：端口 `3001`，AllBot 用来收事件。
5. 如有 access token，记下来；没有就留空。

> 本项目**不复制协议端代码**，只通过 OneBot 11 HTTP/WS 协议通信。

## 2. 平台侧在哪里配置

以 NapCat 为例：

| 配置项 | 位置 | 说明 |
|---|---|---|
| QQ 登录 | NapCat 启动后的 WebUI / 扫码 | 登录小号 |
| HTTP Server | NapCat WebUI → 网络配置 | 端口 `3000`，出站发消息 |
| WebSocket Server | NapCat WebUI → 网络配置 | 端口 `3001`，入站收事件 |
| access token | 同上 | 可选；与 AllBot 配置一致 |

验证协议端：

```bash
curl -s "http://127.0.0.1:3000/get_login_info"
# 配了 token 时：
curl -s -H "Authorization: Bearer <token>" "http://127.0.0.1:3000/get_login_info"
```

返回 `user_id` / `nickname` 即正常。

## 3. AllBot 配置

```json
{
  "onebot": {
    "accounts": [
      {
        "id": "qq-main",
        "wsUrl": "ws://127.0.0.1:3001",
        "httpUrl": "http://127.0.0.1:3000",
        "accessToken": ""
      }
    ]
  }
}
```

- 端口不同就改 `wsUrl` / `httpUrl`。
- 协议端配了 token 就把同一个值填进 `accessToken`。
- 不需要公网回调；本机能访问协议端即可。
- Web 页面「重新登录」时 HTTP / WebSocket 地址和 Token 都可以留空，沿用当前配置；首次绑定也可以全部留空，自动使用 `http://127.0.0.1:3000`、`ws://127.0.0.1:3001`。

可选：在 `onebot` 段增加顶层 `launch`，页面就能一键启动协议端并显示二维码，不必先开命令行（账号级 `launch` 会覆盖顶层）：

```json
"onebot": {
  "launch": {
    "command": "cmd.exe",
    "args": ["/c", "C:\\path\\to\\NapCatShell\\launcher.bat"],
    "cwd": "C:\\path\\to\\NapCatShell",
    "elevate": true,
    "logFile": "temp/napcat/napcat.log"
  }
}
```

> 推荐直接调用 NapCat 官方的 `launcher.bat`：它会自己设置 `NAPCAT_*`、从注册表找到 QQ 并启动。`launch.elevate` 会先以管理员身份运行它（UAC）。

- 有顶层 `launch` 时，点「绑定第一个账号」会先尝试启动 NapCat，再读取 `<cwd>/cache/qrcode.png` 显示二维码；扫码成功后自动写回账号，不需要手填 HTTP/WS 地址。
- 页面「渠道账号」里 OneBot 账号离线时显示「启动协议端」；启动后会自动重测状态。
- Windows 上 NapCat 注入 QQ 需要管理员权限：`elevate: true` 会触发 UAC，点「是」后协议端在管理员权限下启动；不加会表现为 QQ 进程立即退出。
- 提权启动默认加 `-WindowStyle Hidden`，不会再弹出黑色控制台；排查启动问题时可在 `launch` 里加 `"showWindow": true` 让它显示。
- 协议端和 QQ 进程必须保持运行才能收发；QQ 主窗口不是 Web 控制台，可以最小化到托盘。Windows 上没有官方的 NapCat 无窗口模式，完全隐藏 QQ 窗口需要额外的 Win32 操作，当前不默认做。
- AllBot 只执行本机命令，不内嵌 NapCat；首次登录/扫码仍由协议端完成。
- 非提权模式下 NapCat 进程退出原因看 `logFile`。

### 3.1 一键准备运行时（Windows）

```bash
npm run setup:onebot
# 等价于
node scripts/prepare-onebot-runtime.mjs
```

脚本会：

1. 从注册表/常见目录找到本机 QQ，读取 `versions/<版本>/resources/app/package.json` 的真实版本；
2. 下载固定版本 NapCat `v4.18.42` 到仓库外目录（默认 `%LOCALAPPDATA%\AllBot\runtime\napcat-v4.18.42`），并用固定 SHA256 校验；
3. 解压后把 `launch` 写入 `allbot.config.json`，自动带上 `elevate: true`（Windows 需要管理员权限注入 QQ）。

**已验证组合**：QQ `9.9.33-52230` + NapCat `v4.18.42`（SHA256 `02e5ff0f79916c1e04c81c1b4590056406fb4293f1f1300c955e71fd08b2829d`）。QQ 会自动更新，所以脚本不写死 QQ 版本，只检测并提示；NapCat 版本固定以保证可复现。

常用选项：

```bash
node scripts/prepare-onebot-runtime.mjs --dry-run                 # 只检测并打印配置
node scripts/prepare-onebot-runtime.mjs --qq "E:\qq\QQ.exe" --uin 123456
node scripts/prepare-onebot-runtime.mjs --archive D:\NapCat.Shell.zip   # 离线安装包
node scripts/prepare-onebot-runtime.mjs --force                   # 重新解压
```

QQ 必须使用腾讯官方安装包（<https://im.qq.com/pcqq/index.shtml>），脚本不会代下载或分发 QQ；NapCat 也只下载到仓库外，不提交 git。

### 3.2 入站模式（HTTP POST / 反向 WebSocket）

默认 `inbound.mode` 为 `ws`：AllBot 作为客户端连协议端的 WebSocket Server。也可以让协议端主动推给 AllBot：

| `inbound.mode` | AllBot 行为 | 协议端配置 |
|---|---|---|
| `ws`（默认） | 连 `wsUrl` | 开启 WebSocket Server |
| `http` | 监听 HTTP POST | 事件推送到 `http://<host>:<port><path>` |
| `ws-server` | 监听 WebSocket Server | 反向 WS 连 `ws://<host>:<port><path>` |

```json
"inbound": {
  "mode": "http",
  "host": "127.0.0.1",
  "port": 8796,
  "path": "/onebot",
  "token": ""
}
```

- `token` 留空时沿用账号 `accessToken`；支持 `Authorization: Bearer <token>` 或 `?access_token=<token>`。
- 反向 WS 推荐只绑 `127.0.0.1`，不要把无鉴权端口暴露公网。
- HTTP POST 成功返回 `204`；token 错误 `401`；非 JSON `400`。
- `message` 支持段数组和 CQ 码字符串；CQ 解析规则见 §5。

### 3.3 OneBot 12 兼容模式

账号加 `"version": 12` 后切换到 OneBot 12：事件用 `type/detail_type`，动作是 `{action,params,echo}` 信封，出站 `send_message`，状态探测 `get_self_info`。

若所用 v12 实现把 action 放在 URL 而不是请求体（例如 onebots），给账号加 `"httpActionStyle": "path"`；不配置时按版本选择：OneBot 11 走路径，OneBot 12 走 `{action,params,echo}`。

- OneBot 12 媒体是 `file_id`，出站只支持 AMS `native` 媒体；`url`/`data`/`uploadId` 会返回 `UNSUPPORTED_SEGMENT`。
- `custom`、`card`、`link`、`sticker` 出站不支持；入站未知段转 `unsupported`。
- OneBot 12 目前只有假平台契约测试，未做真机验证。

## 4. 启动与验证

也可以直接在 Web「渠道账号」点「启动协议端」（需要上面的 `launch` 配置）；命令行方式：

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js listen --jsonl --config ./allbot.config.json
```

用另一个 QQ 号：

1. 私聊机器人小号 → stdout 出现 `"sessionKey":"onebot:dm:<QQ号>"`。
2. 或在群里 @ 小号 → `"sessionKey":"onebot:group:<群号>"`。
3. 回复：

```bash
node packages/cli/index.js send onebot qq-main dm <对方QQ号> "L4 测试回复"
# 群聊把 dm 换成 group，peer 换成群号
```

## 5. 限制与坑

- 账号控制类接入，封号风险高；只建议小号。
- `message_sent` 会收到自己发的消息；实现按 outbound 入库，私聊会话取 `target_id`（对方）、群聊取 `group_id`；`self_id` 与发送者相同也会标 outbound，不要让它们触发自动回复。
- `message` 既可以是段数组，也可以是 CQ 码字符串；CQ 字符串会解析成同一套 AMS 段，`&#91;`/`&#93;`/`&#44;`/`&amp;` 会还原，未闭合的 CQ 码按普通文本保留。
- OneBot 11 标准段没有 `file`；群文件上传是 notice 事件，发送文件需协议端扩展。
- `message_id` 是 int32，不保证全局唯一；去重键包含渠道/账号/会话。
- NapCat 旧版必须用完整 `NAPCAT_*` 环境变量启动；直接调 `NapCatWinBootMain.exe` 会让 QQ 报“文件已损坏”。
- 认证 token、登录态、真实配置不进文档/日志。

## 6. 官方/上游文档

- OneBot 11 规范：<https://github.com/botuniverse/onebot-11>
- NapCat：<https://github.com/NapNeko/NapCatQQ>
- Lagrange.Core：<https://github.com/LagrangeDev/Lagrange.Core>

## 7. 复用评估

候选 OneBot 11 Node SDK：[NapLink](https://github.com/naplink/naplink)（MIT）、[node-napcat-ts](https://github.com/huankong-team/node-napcat-ts)（MIT，0.4.25）、[napcat-sdk](https://www.npmjs.com/package/napcat-sdk)（MIT，0.16.2）。它们偏 NapCat 扩展且会引入运行时依赖；当前客户端已 L4 且保持零依赖，**保留自研，候选 SDK 仅作协议对照**。详见 [reuse-registry.md](../reuse-registry.md) §3。
