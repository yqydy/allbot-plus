# 渠道账号接入与在线状态契约

> 面向各渠道 provider 的实现规范。统一入口在 Web 页面「渠道账号」：每个已接入渠道都能绑定新账号、重新登录、检测在线状态、解绑。
>
> 通用框架在 `packages/core`（provider 契约）、`packages/server/src/accounts.js`（登录流程、配置写回、热加载）、`packages/server/public`（页面）。provider 只实现平台相关的 `status` / `login`。
>
> 逐渠道“重新登录是否一键/免手填”的审计见 [channel-login-audit.md](channel-login-audit.md)。

## 1. 用户路径

1. 左侧导航「渠道账号」打开弹层；或在对话右上角的在线状态标签上点击，直接定位到当前渠道。即使实例还没有绑定任何账号，也会列出全部已实现渠道，显示「未绑定」和「绑定第一个账号」入口。
2. 每个渠道列出账号：显示名、账号 id、详情、状态（在线 / 离线 / 登录失效 / 未检测）。
3. 每个账号可「重新登录」「检测」「解绑」；渠道底部可「绑定新账号」。
4. 登录流程按 `kind` 渲染：
   - `qr`：页面显示二维码，自动轮询扫码结果；
   - `browser`：显示说明与「打开登录页面」，provider 可在本机直接拉起浏览器；
   - `form`：显示字段表单（密钥类用 `password`），提交后完成；
   - `external`：只显示步骤，用户完成后点「检测」。
5. 登录成功后，服务端把账号写回 `allbot.config.json`，原子替换并热加载该渠道，无需重启 `serve`。
6. 凭据只保存在配置文件；接口与页面永远拿不到明文密钥。

## 2. provider 契约

`defineProvider` 的 `accounts` 对象在原有 `listAccountIds` / `resolveAccount` 之外支持以下**可选**字段。提供即会校验形状；不提供时页面显示「该渠道暂未提供…」。

```js
accounts: {
  listAccountIds(): string[],
  resolveAccount(id): object,

  // 安全展示：只返回可给用户看的字段，禁止带 cookie/token/secret。
  describe?(accountId): { id, label?, detail? },

  // 在线状态检测。必须快速失败；框架 6 秒超时。
  async status?(accountId): { state: 'online'|'offline'|'expired'|'unknown', detail? },

  // 该账号在配置文件中的数组路径，用于解绑。例：['weibo','web','accounts']。
  configPath?(accountId): string[],

  // 解绑前的平台侧清理（可选）。配置删除与热加载由框架负责。
  async logout?(accountId): void,

  // 启动本机外部协议端（可选）。只拉起已配置的命令，不内嵌三方代码。
  // 成功返回 { ok:true, pid?, alreadyRunning?, message? }；失败返回 { ok:false, code, error }。
  async launch?(accountId): object,

  // 历史会话补名（可选）。serve 启动时为没有入站昵称的会话调用一次。
  // DM 返回对方昵称；群聊返回群名；拿不到返回 null，不要伪造。
  async resolvePeerName?(accountId, { kind, nativeId, lastMessageText }): string | null,

  login?: {
    // accountId 为 null 表示绑定新账号；有值表示重新登录该账号。
    async start({ accountId }): Flow,
    async poll(flowId): Flow,
    async submit?(flowId, values): Flow,
    async cancel?(flowId): void,
  },
}
```

`Flow` 形状：

```js
{
  flowId: 'provider 内部的流程 id',           // 必填；poll/submit/cancel 用
  kind: 'qr' | 'browser' | 'form' | 'external',
  state?: 'pending' | 'scanned' | 'authorized' | 'success' | 'failed' | 'expired',
  title?, instructions?, message?,
  qr?: { image: 'data:image/... 或 https URL', expiresAt?: ISO },
  url?: 'https://...',                        // browser / external
  fields?: [{ name, label, type: 'text'|'password'|'url'|'tel', required, placeholder?, help? }],
  pollMs?: 1000..10000,
  result?: {                                   // state = 'success' 时必填
    config: {
      path: ['<配置段>', '...', 'accounts'],
      account: { id: '稳定账号 id', ...要写入该数组的完整账号对象 },
    },
  },
}
```

规则：

- `kind: 'qr'` 时 `start` 直接返回二维码；`poll` 可返回新的 `qr` 刷新（如二维码过期）。
- `kind: 'form'` 时 `start` 必须返回 `fields`；框架不会对表单流程自动轮询，只有 `submit` 后才会继续。
- 登录成功后返回的 `account` 会按 `id` upsert 到 `path` 指向的数组；`reload` 失败会回滚配置文件。
- `status` 不允许返回密钥；`describe` 同样。
- `launch` 只负责按账号配置拉起本机外部进程（如 NapCat），传入 `detached` 并在启动后立即返回；不等待登录、不代持凭据。在线状态仍由 `status` 与入站连接判断。
- provider 不得自行写配置文件、不得启动/重启渠道；这些由框架统一完成。
- 未新增运行时依赖；命令行走 `node:child_process`，HTTP 走 `fetch`，二维码由平台返回或本地渲染。
- `resolvePeerName` 由 `packages/core/peer-names.js` 在 `serve` 启动时后台调用，结果写入 `conversations.peer_name`（schema v3）。单个查询框架 6 秒超时，失败只计数、不影响启动；provider 内部应更短超时并返回 `null`。

## 3. 服务端接口

全部需要登录；写操作额外要求 CSRF 头 `x-csrf-token`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/accounts` | 渠道与账号列表（含缓存状态）；`?refresh=1` 强制重测 |
| POST | `/api/accounts/:channel/login` | `{ accountId? }` 开始登录，返回 flow |
| GET | `/api/accounts/:channel/login/:flowId` | 轮询登录状态 |
| POST | `/api/accounts/:channel/login/:flowId/submit` | `{ values }` 提交表单 |
| DELETE | `/api/accounts/:channel/login/:flowId` | 取消登录流程 |
| POST | `/api/accounts/:channel/:accountId/status` | 立即重测单账号 |
| POST | `/api/accounts/:channel/:accountId/launch` | 启动外部协议端（仅提供 `accounts.launch` 的渠道） |
| POST | `/api/accounts/:channel/:accountId/logout` | 解绑并删除配置条目 |

配置写入规则：

- 原子写：临时文件 + rename；旧文件备份到 `temp/config-backup-*.json`。
- 写后调用 CLI `serve` 的 `reloadProviders`：停旧渠道 → 注册新 provider → 启动新账号；失败自动回滚。
- 状态缓存 30 秒；登录成功或解绑后清空。

## 4. 页面约定

- 所有登录入口只通过上述接口，不在前端拼平台请求。
- 二维码用 `img` 显示（`data:image/*` 或 `https`）；外链必须 `http/https`。
- 表单字段类型只接受 `text/password/url/tel`；密码框 `autocomplete="new-password"`。
- 重新登录已有账号时，表单字段留空表示沿用本机已保存值；provider 不得把密钥回填到页面。首次绑定才要求完整填写。
- 关闭弹层会 `DELETE` 正在进行的登录流程，避免后台残留进程。
- 登录流程进入独立视图：账号列表暂时隐藏，二维码/表单占满弹层并可滚动；二维码额外提供「在新窗口打开」，方便挪到副屏或放大展示。

## 5. 各渠道实现清单

| 渠道 | 状态 | 接入方式 | 状态检测 | 备注 |
|---|---|---|---|---|
| `onebot` | ✅ | 表单（HTTP/WS 地址）+ 页面「启动协议端」 | `get_login_info` | 协议端自己扫码；AllBot 只验证 HTTP API，可按账号配置 `launch` 拉起 NapCat |
| `qqbot` | ✅ | 表单（AppID/AppSecret/BotSecret） | access_token + `/users/@me` | BotSecret 仅 Webhook 需要 |
| `dingtalk` | ✅ | 表单（ClientID/ClientSecret） | `oauth2/accessToken` | Stream 无平台侧登出 |
| `wecom` | ✅ | 表单（corpId/secret/agentId/token/aesKey） | `gettoken` | token/aesKey 回调必填 |
| `wecom_kf` | ✅ | 表单（corpId/secret/openKfId/token/aesKey） | `gettoken` | 多账号需不同 port/path |
| `wecom_aibot` | ✅ | 表单（Bot ID / Secret / 可选长连接地址） | 当前 WebSocket 长连接是否已鉴权（`serve` 内） | 创建时选「多人使用」并设置可使用成员，不要开个人授权；提交时先做一次 WS 鉴权探测；官方 WS；无入站 ACK、断线不重放 |
| `feishu` | ✅ | 表单（AppID/AppSecret） | `tenant_access_token` | 官方无扫码/免密登录 |
| `mp` | ⏳ | 未实现 | — | 代码就绪，待认证服务号 |
| `xhs` | ✅ | 扫码（catbus `qrcode.png`） | `catbus xhs auth status` | 图片缺失回退 external |
| `douyin` | ✅ | 扫码（bridge 二维码） | bridge `status`（会话可用性探测） | 同一时间一个流程；服务端拒绝会话时直接返回「登录失效」 |
| `jd` | ✅ | 扫码（catbus `qrcode.png`） | `catbus jd auth status` | 买家侧咚咚；单 default 登录态 |
| `xianyu` | ✅ | 扫码（catbus `qrcode.png`） | `auth status` + 轻量历史 | 风控错误映射 `expired` |
| `taobao` | ✅ | 浏览器一键登录（自动抓 Cookie 后调用 catbus） | `catbus taobao auth status` + 唤醒 | CDP 打开 taobao.com，登录后自动写入 catbus |
| `bilibili` | ✅ | 扫码（`bili auth login --qr-out`） | `bili auth status` | 单 BILI_CLI_HOME 共享登录态 |
| `weibo` | ✅ | 表单（AppID/AppSecret） | WS 连接 / `ws_token` | 仅所有者 ↔ 龙虾助手 |
| `weibo_web` | ✅ | 浏览器（自动抓 Cookie），回退表单 | `query_primary_info` | 需 serve 与本机浏览器同机 |
| `wechat_ipad` | ✅ | 扫码（网关在线时自动生成设备 key 并出二维码；网关没跑会尝试拉起内置网关） | `login/CheckLoginStatus` | 扫码不可用时退回「设备 key + 网关地址」表单；重登直接出二维码；页面写入 `wechatIpad.accounts` |

### 5.1 历史会话补名

`serve` 启动后会对没有昵称的会话调用一次 `resolvePeerName`，结果写入 `conversations.peer_name`（schema v3），页面无需额外操作。

| 渠道 | 实现依据 | 需要平台权限 / 限制 |
|---|---|---|
| `onebot` | `get_friend_list` / `get_group_info` | 协议端 HTTP API 可访问 |
| `qqbot` | 官方 `users/{openid}/info`、`groups/{group_openid}/info` | 群信息需要白名单；无好友关系的单聊可能查不到 |
| `dingtalk` | 群名走 `topapi/sns/conversation/info`；单聊用回调缓存的 `senderNick` | 群名需要开通 `open_app_api_base`；历史单聊无接口 |
| `wecom` | `user/get`、`externalcontact/get` | 通讯录成员读取 / 外部联系人读取权限 |
| `wecom_kf` | `kf/customer/batchget` | 只覆盖近 48 小时有互动的客户 |
| `feishu` | `im/v1/chats`、成员/通讯录 | 需要 `im:chat:readonly`、`contact:contact.base:readonly` |
| `xhs` | catbus `user get` | 登录态有效 |
| `xianyu` / `taobao` / `jd` | 一次轻量 `msg history` 取最近发送者 | 登录态有效；受风控影响 |
| `douyin` | bridge 好友/陌生人列表 | 需要抖音会话可读取 |
| `bilibili` | `bili user info <uid>`；官方通知号用最近一条入站正文作标题 | 普通账号查不到时返回 null；通知号显示「UP主荣誉周报」这类通知标题 |
| `weibo_web` | `contacts.json` remark / screen_name | Cookie 有效 |
| `weibo` | 无第三方昵称接口 | 只能等入站消息自带名字 |
| `wechat_ipad` | 网关 `data/wechat.db` 的 `mod_contact_db`：`remark` > `nickName` > `alias`；新入站单聊还会用 `push_content` 前缀 | 需能读到当前网关的 SQLite（默认 `vendor/wxipad/data/wechat.db`，外部网关用 `gatewayDataDb` / `WXIPAD_DATA_DB` 指定）；群名同样从联系人库取 |

拿不到名字时回退 `nativeId`，不伪造。权限开通后重启 `serve` 会自动重试未补全的会话。

**手动兜底**：对话右上角的铅笔按钮可以给任意会话改名，调用 `POST /api/conversations/:id/name` 写入 `peer_name`，适合平台本身不提供名字的会话（官方通知号、缺权限的飞书/钉钉等）。

### 5.2 已知限制

- catbus 四个平台与 bilibili 都只有一份 CLI 登录态：新增多个账号条目会共享同一份平台凭据，绑定第二个身份会替换第一个；需要真正多账号时先扩展 CLI 的多 profile 能力。
- `douyin` 的 `status` 会调用一次轻量会话列表请求：账号存在但服务端拒绝会话（如 `unexepcted session length`）时返回 `expired`，不再把失效会话误报为在线；发送前解析不到会话时也会直接返回 `AUTH_REQUIRED`。
- `weibo_web` 的浏览器流程依赖本机 Chrome/Edge 与 `scripts/weibo-web-login.mjs`，服务端与浏览器必须同机。
- 解绑会删除该账号的本地配置并停止它的收发；历史消息仍保留。渠道不会消失，而是显示「未绑定」，可重新绑定。重新绑定可能生成新的账号 id/连接；服务启动和每次 provider 热加载都会把旧连接会话并回当前唯一账号，并迁移尚未发送的 outbox，避免页面继续向旧账号发送时报「未知账号」。只想刷新登录态时请用「重新登录」，不要解绑。

### 5.3 协议端启动（OneBot / NapCat）

`onebot` 账号可在配置里增加可选 `launch`，页面会多出「启动协议端」按钮（协议端已在线时隐藏）：

```json
{
  "id": "qq-main",
  "wsUrl": "ws://127.0.0.1:3001",
  "httpUrl": "http://127.0.0.1:3000",
  "launch": {
    "command": "C:\\path\\to\\NapCatWinBootMain.exe",
    "args": ["C:\\path\\to\\QQ.exe", "C:\\path\\to\\NapCatWinBootHook.dll"],
    "cwd": "C:\\path\\to\\NapCatShell",
    "elevate": true,
    "logFile": "temp/napcat/napcat.log",
    "env": { "NAPCAT_MAIN_PATH": "C:\\path\\to\\NapCatShell\\napcat.mjs" }
  }
}
```

- `command` 必填；`args` / `cwd` / `logFile` / `env` / `elevate` 可选。`env` 会叠加到 serve 进程环境上。
- 可用 `npm run setup:onebot` 自动检测 QQ、下载固定版本 NapCat 到仓库外并生成上述配置，详见 [channel-setup/onebot.md](channel-setup/onebot.md) §3.1。
- `launch` 可以放在 `onebot` 顶层（账号级 `launch` 优先）。有顶层 `launch` 时，点「绑定第一个账号」会先尝试启动协议端，再读取 `<cwd>/cache/qrcode.png` 显示二维码；扫码成功后自动写回账号，无需手填地址。
- `elevate: true`（仅 Windows）会通过 PowerShell `Start-Process -Verb RunAs` 触发 UAC；NapCat 注入 QQ 需要管理员权限，不加会表现为 QQ 进程启动后立即退出。提权模式默认加 `-WindowStyle Hidden` 隐藏协议端控制台，排查时可用 `showWindow: true` 显示；`logFile` 在该模式下不生效。
- 启动前先探测；已在线直接返回「无需重复启动」。进程以 detached 方式拉起，不占用 serve。
- AllBot 不内嵌、不复制 NapCat 代码，只执行本机配置命令；进程退出原因看 `logFile`。
- 入站 WebSocket 断线后按 5s→60s 退避自动重连，点按钮后无需重启 `serve`。
- 首次登录仍由协议端自己完成（扫码 / QQ 确认）；页面只负责启动与状态检测。

实现顺序建议：先 `status`（页面立刻有在线状态），再 `login`（扫码 → 浏览器 → 表单 → 外部）。

## 6. 验收

- 每个渠道至少覆盖：状态在线/失效两种映射、登录成功写回配置、登录失败/取消。
- provider 测试使用假平台/假进程，不碰网络、不需要真实凭据。
- 新增/修改 provider 后跑 `node --test --test-force-exit` 全量门。
- 真机接入证据写入 `docs/verification.md` 与 `output/artifacts/<批次>/`。
