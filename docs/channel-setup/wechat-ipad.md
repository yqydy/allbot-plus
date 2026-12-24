# `wechat_ipad`：微信ipad 接入配置

> 状态：✅ **已实现（L4 真机）**。方式：本机协议网关（非官方），风险 **high**。
> 协议取证：[wechat-ipad-gateway.md](../research/wechat-ipad-gateway.md)。
> 真机证据：[20261120-133254-wechat-ipad-l4](../output/artifacts/20261120-133254-wechat-ipad-l4/summary.md)（真实入站「您好」→ 回复发送者 `ret=0`）。
> 适用：Windows 本机已运行 iPad 协议网关，并有一台已扫码登录微信的 iPad。

## 1. 需要准备什么

| 组件 | 说明 |
|---|---|
| iPad 微信 | 已扫码登录，保持在线 |
| 网关进程 | 仓库内置 `vendor/wxipad/stay-windows-amd64.exe`，本机监听 `127.0.0.1:8099` |
| 网关状态库 | `vendor/wxipad/data/wechat.db`（缺失时建 0 字节同名文件，网关会自建表） |
| Redis | `127.0.0.1:6379` 的 `db2`，无密码；可用内置 `vendor/wxipad/redis/` |
| 设备 key | 网关侧终端授权 key，WS/HTTP 的 `?key=` |

> 网关和 Redis 是独立进程。AllBot 只连接 `127.0.0.1:8099`，不会随 `serve` 自动拉起网关；可以用下面的脚本启动。缺 Redis 的典型症状是「网关在跑、设备也显示登录，但一条消息都收不到」。
> `vendor/wxipad` 的许可边界与内容清单见 [vendor/wxipad/README.md](../../vendor/wxipad/README.md)。

## 2. 启动网关与 Redis

推荐用内置脚本（会检查 8099、必要时拉起内置 Redis、补齐 `data/wechat.db`）：

```powershell
npm run wxipad-status
npm run wxipad-gateway
npm run wxipad-stop
```

手工方式（工作目录必须是 `vendor/wxipad`，配置和数据都是相对路径）：

```powershell
cd vendor\wxipad
.\redis\redis-server.exe --port 6379 --save "" --appendonly no
.\stay-windows-amd64.exe
```

探活：

```powershell
curl.exe http://127.0.0.1:8099/docs
```

> `vendor/wxipad/assets/setting.json` 默认 `host: 127.0.0.1`、`adminKey: gucheng`；对外提供局域网访问前先把 `adminKey` 改成随机值，并配好防火墙。

## 2.1 换一台电脑部署

前提：目标机器是 Windows，Node ≥ 22.18（AllBot 零依赖，不需要 `npm install`）。

1. 复制整个 AllBot 仓库（包含 `vendor/wxipad`；不要只拷 exe）。
2. 启动网关：`npm run wxipad-gateway`。
3. 设备授权：新机器一般要重新扫码——`GenAuthKey3` 拿 key → `GetLoginQrCodeNew` 出二维码 → iPad 微信扫码 → `CheckLoginStatus` 到 `online`。同一微信账号不能在两台网关同时在线，会互踢。
4. 在 `allbot.config.json` 填 `wechatIpad.accounts[].deviceKey` 和 `gatewayBase`（默认 `http://127.0.0.1:8099`）。
5. 启动 AllBot：`node packages/cli/index.js serve --config ./allbot.config.json --port 8788`，在「渠道账号」里确认在线。

如果网关留在旧电脑、只把 AllBot 放到新电脑：把 `gatewayBase` 改成旧机地址（如 `http://192.168.x.x:8099`），防火墙只放行新电脑；设备 key 会在明文 HTTP 里传输，只建议可信局域网使用，且同一设备 key 仍只能有一个 WS 消费者。

## 3. 拿设备 key

设备 key 每台机器一份，**不要跨机器复用**，不要贴到聊天或文档。

1. 已有绑定设备：平台接口 `POST /sale/ipadwechatInfo`（Header `shopToken`）返回 `data.key`。
2. 本机配置：`%APPDATA%\<DSH 安装变体>\tuoke\ipad-ai-host.json` 的 `deviceKey`，或环境变量 `IM_MCP_IPAD_DEVICE_KEY`。
3. 从零授权：网关 `POST /admin/GenAuthKey3?key=<adminKey>` → `POST /login/GetLoginQrCodeNew?key=` 取二维码 → iPad 微信扫码 → 轮询 `CheckLoginStatus` 到 `online`。

> `wxipad/bind_znt_config.json` 的 `znt_id` 是智能体绑定，不是设备 key。
> 对**已在线**设备调用 `GetLoginQrCodeNew` 可能踢掉当前登录，操作前先探活。

## 4. 填到哪

```json
"wechatIpad": {
  "accounts": [
    {
      "id": "wechat-ipad-main",
      "deviceKey": "设备 key",
      "gatewayBase": "http://127.0.0.1:8099",
      "selfWxid": "",
      "includeSelf": false,
      "reconnectDelaysMs": [15000, 30000, 45000, 60000],
      "pullFallbackMs": 15000
    }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 账号标识，`allbot send` 与页面里用它 |
| `deviceKey` | 是 | 设备 key；页面与日志只显示前 4 位 |
| `gatewayBase` | 否 | 网关地址，默认 `http://127.0.0.1:8099` |
| `selfWxid` | 否 | 本机微信号；留空时启动会调 `GET /user/GetProfile` 自动获取 |
| `includeSelf` | 否 | 是否把自己的消息也写进收件箱，默认 `false`（避免与 Outbox 出站重复） |
| `reconnectDelaysMs` | 否 | 断线重连退避序列，默认 15/30/45/60 秒（会加 ±20% 抖动） |
| `pullFallbackMs` | 否 | WS 假活兜底拉取间隔，默认 15000；`0` 关闭 |
| `mediaDir` | 否 | 入站图片落盘目录；默认与页面附件一致（`ALLBOT_MEDIA_DIR` 或 `./allbot.media`） |
| `gatewayDataDb` | 否 | 网关 SQLite 路径（用于补会话名）；默认 `vendor/wxipad/data/wechat.db`，也可用 `WXIPAD_DATA_DB` |

顶层字段（与 `accounts` 同级）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `autoGenKey` | `true` | 扫码绑定时是否自动调 `GenAuthKey3` 生成设备 key；设为 `false` 则只允许手填已有 key |
| `keyReuseMs` | `600000` | 未完成扫码的 key 复用窗口；窗口内重试不会再生成新 key，避免 `license_key` 表膨胀 |

### 4.1 页面绑定（扫码优先）

「渠道账号」里点「绑定微信ipad」，正常情况下**直接显示二维码**，用 iPad 微信扫码并在手机端确认即可，不需要填任何配置：

1. 网关在线：页面请求 `GenAuthKey3` 自动生成设备 key → `GetLoginQrCodeNew` 取二维码 → 每 2 秒轮询 `CheckLoginStatus`；
2. 网关没跑（本机默认地址）：页面会尝试用 `vendor/wxipad` 自动拉起 Redis 和网关，再出二维码；
3. 扫码成功后才写回 `allbot.config.json` 的 `wechatIpad.accounts` 并热加载；
4. 重新登录已有账号：直接出二维码，沿用已保存的 deviceKey，不再申请新 key。

只有扫码链路失败（网关不可达、没有 `adminKey`、二维码获取失败）才退回「设备 key + 网关地址」表单作为兜底。即使没有任何账号，渠道目录和收件箱左侧「渠道」栏也会显示「微信ipad」；未绑定时点击只显示空会话，底部「发送」下拉仍只列已绑定账号的渠道。

## 5. 启动与验证

```powershell
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 里应能看到 `wechat_ipad` 为 implemented、风险 high。启动后 provider 会：

1. 调 `GET /user/GetProfile` 确认本机 wxid（配置了 `selfWxid` 则跳过）；
2. 连 `ws://127.0.0.1:8099/ws/GetSyncMsg?key=…`，带 `Origin` / `Referer` / `User-Agent`；
3. 每 `pullFallbackMs` 调一次 `POST /other/GetRedisSyncMsg` 兜底；
4. 把 1/3/49 型帧翻译成 AMS 入站消息，按 `msg_id:new_msg_id` 去重。

验证顺序：

1. `GET /login/CheckLoginStatus?key=` 返回 `Data.loginState === "online"`；
2. 页面「渠道账号」里该账号状态为在线；
3. 用另一台手机给这个微信发一条消息，收件箱应出现；
4. 在页面回复，消息应到达对方；发不出去时先看是不是 `ret=4294967294`（不是好友/会话不存在/被限制）。

## 6. 能发什么

- 文本：直接发 `SendTextMessage`。
- 图片：AMS `image` 段（`data` / `url` / `uploadId` 均可，provider 会读成字节再转 base64）；发送前不要带 `data:image/...` 前缀。
- 其它段（文件/语音/视频/卡片）在发请求前返回 `UNSUPPORTED_SEGMENT`。

## 6.1 名称与图片

- **会话名**：新入站单聊优先用网关帧的 `push_content`（「昵称 : 正文」）作为发送者名；历史会话在 `serve` 启动时读网关 SQLite 的 `mod_contact_db`（备注 > 昵称 > 别名）回填。默认读 `vendor/wxipad/data/wechat.db`；如果网关在别的目录，设置 `gatewayDataDb`（账号字段）或环境变量 `WXIPAD_DATA_DB`。
- **入站图片**：`img_buf.buffer` 会落盘成 `<uploadId>.bin/.json`（默认 `allbot.media/`，可用 `mediaDir` / `ALLBOT_MEDIA_DIR` 覆盖），消息段引用 `uploadId`，页面通过 `/api/media/:id` 显示；base64 不写进 SQLite。没有 `img_buf` 的图片仍降级 `[图片]`。
- **出站图片**：网关图片端点没有逐条 `ret`，只回 `imageId`；拿到 `imageId` 即按「已接收」处理（`confirmed=false`，真实送达无法确认）。

## 7. 单消费者与排障

- **同一设备 key 只能有一条 WS**：官方客户端窗口、用户自己的 AI 托管、本 provider 只能保留一个消费者；探活一律走 HTTP。
- WS 连上马上 1006：检查握手三件套、key 是否为空/错误、是否已有同 key 连接。
- 一直 1006、重连不恢复：网关槽位未释放；保持 15～60 秒退避，确认没有第二个消费者。
- 网关在跑但收不到任何消息：先查 Redis；再查 `CheckLoginStatus` 是否 online。
- `Code 300` / `WX 长链接不存在`：设备离线，去 iPad 客户端重新扫码。
- 发送显示成功但对方没收到：不要只看外层 `Code=200`，必须逐条 `ret=0`。
- 网关 spawn 后 1 秒内退出、无日志：`wxipad/data/wechat.db` 是否缺失。
