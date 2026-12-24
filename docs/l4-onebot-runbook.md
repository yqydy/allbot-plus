# L4 真机 Runbook：OneBot 11

> 目标：把 `onebot` 从 L1（假平台测试）提升到 **L4（真实 QQ 账号收发）**，并把证据落到台账。
> 建议使用**小号**：OneBot 协议端属于账号控制类接入，有封号风险，台账里 `risk: high`。

## 1. 准备协议端

任选其一，进程外运行，不复制其代码：

- **NapCat**（自定义许可，只做外部进程）
- **Lagrange.Core**（无 LICENSE，只做外部进程）

以 NapCat 为例：

1. 安装并启动 NapCat，用 QQ 扫码登录一个小号。
2. 打开 NapCat WebUI → 网络配置：
   - 添加 **HTTP Server**，端口 `3000`（出站发消息用）
   - 添加 **WebSocket Server**，端口 `3001`（入站收消息用）
   - 如有 access token，记下来；没有就留空
3. 确认协议端已登录，且两个端口都在监听。

## 2. 验证协议端

```bash
curl -s "http://127.0.0.1:3000/get_login_info"
```

如果配置了 token：

```bash
curl -s -H "Authorization: Bearer <你的token>" "http://127.0.0.1:3000/get_login_info"
```

返回里有 `user_id` / `nickname` 即正常。

## 3. AllBot 配置

仓库根目录已生成 `allbot.config.json`（已被 `.gitignore` 忽略）：

- `wsUrl`: `ws://127.0.0.1:3001`
- `httpUrl`: `http://127.0.0.1:3000`
- `accessToken`: 留空或填协议端 token

端口不同就改这个文件；**不要把 token 贴到对话或文档里**。

体检：

```bash
node packages/cli/index.js doctor --config allbot.config.json
```

只配了 OneBot 时应该是 8 个渠道（实现 1 / planned 6 / unavailable 1）。

## 4. 真实收发

启动监听：

```bash
node packages/cli/index.js listen --jsonl --config allbot.config.json
```

然后用另一个 QQ 号：

- 私聊机器人小号 → stdout 应出现 `"sessionKey":"onebot:dm:<你的QQ号>"`
- 或在群里 @机器人 → `"sessionKey":"onebot:group:<群号>"`

回复：

```bash
node packages/cli/index.js send onebot qq-main dm <对方的QQ号> "L4 测试回复"
```

群聊把 `dm` 换成 `group`，peerId 换成群号。

> 注意：OneBot 协议端的发送能力取决于协议端版本与账号权限；如果回复失败，先看 stdout 的 `retryable` 与错误码。

## 5. 取证与台账

1. 终端输出保存到：
   `output/artifacts/<YYYYMMDD-HHmmss>-onebot-l4/listen.jsonl`
2. QQ 收发截图保存到：
   `output/screenshots/<YYYYMMDD-HHmmss>-onebot-l4/`
3. 更新 `docs/verification.md`：
   - `onebot` 行从 **L1** 改为 **L4**
   - 证据列写上面两个路径
   - 统计里 L1 减 1、L4 加 1（L4 从 0 变 1）
4. 不要提交 `allbot.config.json`、Cookie、登录态。

## 6. 完成判据

- [ ] 协议端已登录，`get_login_info` 返回正确账号
- [ ] `listen` stdout 收到真实私聊或群聊消息
- [ ] `send` 能向真实 QQ 发出文本并收到
- [ ] 证据已落到 `output/artifacts/` 与 `output/screenshots/`
- [ ] `docs/verification.md` 的 `onebot` 已改为 L4
- [ ] `node --test --test-force-exit` 仍为 127 pass

## 7. 本机验证结果（2026-11-12）

- 小号：`1000000006`（梦里不知身是客）
- 协议端：NapCat 4.18.42 + QQNT 9.9.33.52230
- 入站：私聊 `onebot:dm:1000000003`，`messageId=205000001`，内容「你好帅哥」
- 出站：`{"ok":true,"platformMessageId":"619122650"}`
- 证据目录：`output/artifacts/20261112-182244-onebot-l4/`
- 台账：`docs/verification.md` 的 `onebot` 已改为 **L4**
- 用户确认：2026-11-12 已在 QQ 收到这条真实回复

## 8. 本机启动坑（已踩）

- 旧版 NapCat 必须用原 `launcher-win10.bat` 的**完整环境变量**启动：
  `NAPCAT_PATCH_PACKAGE` / `NAPCAT_LOAD_PATH` / `NAPCAT_INJECT_PATH` / `NAPCAT_LAUNCHER_PATH` / `NAPCAT_MAIN_PATH`。
- 直接调用 `NapCatWinBootMain.exe` 会让 QQ 报「文件已损坏，请重新安装QQ」。
- 可复用的启动脚本：`temp/napcat/restart-napcat-full.bat`（管理员权限）。
- OneBot HTTP 3000 / WS 3001 是通过 NapCat WebUI API 写入的：
  `/api/auth/login`（WebUI token + `.napcat` 的 SHA256）→ `/api/OB11Config/GetConfig` → `/api/OB11Config/SetConfig`。
- WebUI token 在 `NapCatShell/config/webui.json`；**不要**写进文档或对话。
