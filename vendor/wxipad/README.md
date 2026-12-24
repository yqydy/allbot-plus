# 内置 iPad 协议网关（vendor）

本目录随 AllBot 源码一起分发，供 `wechat_ipad` 渠道在本机使用。
网关是独立进程，AllBot 只通过 `HTTP/WS 127.0.0.1:8099` 与它通信。

## 目录内容

| 文件 / 目录 | 说明 |
|---|---|
| `stay-windows-amd64.exe` | 网关主程序（约 42 MB） |
| `assets/` | 网关配置与静态资源；`setting.json` 已做脱敏与默认值调整 |
| `static/` | 网关自带页面 / 二维码模板 |
| `redis/` | Redis for Windows（`redis-server.exe`、`redis-cli.exe`、配置）；附 BSD-3-Clause 说明 |
| `data/` | 运行态目录：首次启动时自动生成 `wechat.db`，不入库 |
| `log/` | 运行日志目录，不入库 |

未包含（按需另行获取）：

- `ws/ipadWs.jar`：可选 Java 组件（8098），最小接入不需要；
- `redis/*.pdb`、Redis 文档与调试工具：调试符号，不影响运行；
- `bind_znt_config.json`、`data/wechat.db`、`log/`：含本机智能体绑定 / 登录态 / 运行日志，不随源码分发。

## 许可边界

- AllBot 本体是 MIT；**本目录不在 MIT 覆盖范围内**。
- 网关二进制来自项目自有的 `@shukeyun/dsh-feature-tuoke-service` 插件（其 npm 元数据为 `UNLICENSED`），由项目所有者确认可随本源码分发。
- `redis/` 是 Redis for Windows 二进制，按其上游 BSD-3-Clause 许可分发，见 `redis/NOTICE.md`。
- 二次分发前请确认你拥有同等授权。

## 启动

```powershell
node scripts/wxipad-gateway.mjs start    # 或 npm run wxipad-gateway
node scripts/wxipad-gateway.mjs status   # 或 npm run wxipad-status
node scripts/wxipad-gateway.mjs stop     # 或 npm run wxipad-stop
```

脚本会按 `assets/setting.json` 的端口检查 8099、必要时拉起 `redis-server.exe`、确保 `data/wechat.db` 存在，再以本目录为工作目录启动网关；`stop` 依赖 `data/gateway.pid`，手工启动的网关请在原终端 Ctrl-C。

手工启动（工作目录必须是本目录）：

```powershell
cd vendor\wxipad
.\redis\redis-server.exe --port 6379 --save "" --appendonly no
.\stay-windows-amd64.exe
```

探活：`curl http://127.0.0.1:8099/docs`。

## 配置

`assets/setting.json` 默认值：

- `host: 127.0.0.1`、`port: 8099`（只在 IPv6 或局域网访问时改 `host`，并配防火墙）；
- Redis `127.0.0.1:6379` / `Db: 2`；
- `adminKey: "gucheng"`：申请新设备 key（`/admin/GenAuthKey3`）时使用，**上线前请改成自己的随机值**；
  该接口是管理操作，每次成功都会在 `license_key` 表新增一条 365 天有效期的设备 key；AllBot 页面扫码绑定会调用它，未完成扫码的 key 默认复用 10 分钟，可通过 `wechatIpad.autoGenKey: false` 关闭自动生成；
- `wsSingle: true`：同一设备 key 只允许一条 WS。

运行态数据在 `data/`、`log/`，已被 `.gitignore` 排除，不会入库。

## 注意

- Windows 专用；需要已扫码登录的 iPad 微信。
- `assets/sae.dat` 原样保留，可能与插件授权绑定；换机器后若网关拒绝启动或授权，请联系插件提供方更新该文件。
- 同一微信账号同时只能有一个网关在线，新机器登录会踢掉旧机器。
- 非官方协议，账号风险为 high；发送是真实外发。
