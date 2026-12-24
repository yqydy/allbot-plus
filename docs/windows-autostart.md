# Windows 登录自启（AllBot serve）

> 目标：登录 Windows 后自动启动 AllBot Web 收件箱，不需要每次手动开终端。
> 方式：把 `scripts/start-allbot.ps1` 的启动项放进当前用户的「启动」文件夹；不需要管理员权限。
> 只启动 AllBot 本身；NapCat / Lagrange、catbus、微信 ipad 网关等外部依赖仍由各自决定是否自启。

## 1. 安装 / 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-autostart.ps1
```

安装后在当前用户的启动文件夹生成 `AllBot.vbs`，下次登录自动运行。卸载：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/uninstall-autostart.ps1
```

也可以使用 npm 脚本：

```bash
npm run autostart:install
npm run autostart:uninstall
```

## 2. 手动启停

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-allbot.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/stop-allbot.ps1
```

- `start-allbot.ps1` 会先检查 `127.0.0.1:8788`；已在监听就跳过，不会起第二个实例。
- 启动后 Web UI 仍是 `http://127.0.0.1:8788/`。

## 3. 日志

- 启动记录：`logs/allbot-start-YYYYMMDD.log`
- serve 标准输出：`logs/allbot-serve-YYYYMMDD.log`
- serve 错误输出：`logs/allbot-serve-YYYYMMDD.err.log`

## 4. 适用范围

- `qqbot`、`wecom`、`wecom_kf`、`feishu`、`dingtalk` 等官方渠道只需要网络和 `allbot.config.json`，登录自启即可工作。
- `onebot` 还需要 NapCat / Lagrange 已启动并完成 QQ 登录。
- `xianyu` / `taobao` / `xhs` / `douyin` / `jd` 还需要 catbus 及其登录态。
- `wechat_ipad` 还需要微信 ipad 网关和登录态。
- 自启只运行 `serve`，不会替你启动或登录这些外部程序。

## 5. 说明

- 这是**用户登录后**自启，不是开机未登录就运行。个人单用户场景足够。
- 如果确实需要开机即运行（无人登录），要用 Windows 服务或 Task Scheduler 的“无论用户是否登录都运行”，通常需要管理员权限和保存凭据；当前不默认采用。
- 当前 `serve` 若已在运行，安装自启不会打断它；下次登录或手动执行启动脚本时生效。
