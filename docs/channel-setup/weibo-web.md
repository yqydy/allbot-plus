# `weibo_web`：微博好友私信接入配置

> 状态：✅ **L4 真机可用**：契约测试、真 CLI 子进程 E2E、自动登录、真实入站与出站均已通过。2026-11-16 互关好友「测试好友」入站「消息」`5310000000000002` → AllBot 回复「收到，微博好友私信测试成功（AllBot L4）」平台消息 ID `5310000000000001`。
> 方式：**automation** · 微博 PC 网页版 WebIM（`api.weibo.com/webim/`）+ 浏览器 Cookie。
> 范围：**好友/互关单聊私信**；群聊跳过。与官方 Open IM 渠道 `weibo` 并存，互不影响。
> 不需要公网回调、域名或反向代理；可用登录脚本自动获取 Cookie，也可手动复制。
> 2026-11-16 无凭证探活：`POST /webim/2/direct_messages/new.json` 与 `POST /webim/uploadx.json` 返回 `21301`（路径存在、只缺登录态），`POST https://web.im.weibo.com/im/handshake` 返回 `clientId`。

## 1. 要准备什么

| 项 | 说明 |
|---|---|
| 微博账号 | 你自己的个人微博号；好友/互关对象才能收发私信 |
| 浏览器登录态 | 在 `https://weibo.com` 正常登录（不是只登录 `m.weibo.cn`） |
| `Cookie` | 含 `SUB`、`SUBP`、`SCF` 等；**等同于登录凭据，不要提交到仓库或贴到聊天** |
| Node | ≥ 22.18；无需安装第三方依赖 |

> 官方 Open IM 的 `appId` / `appSecret` 不能用于本渠道；本渠道走网页版 Cookie。

## 2. 获取 Cookie

### 2.1 自动登录脚本（推荐）

```bash
node scripts/weibo-web-login.mjs --config ./allbot.config.json
```

或：

```bash
npm run weibo-login
```

脚本会：

1. 用临时 profile 打开 Chrome / Edge 的 `https://weibo.com`（不会碰你日常浏览器的 profile）。
2. 等你在窗口里扫码或输入账号密码登录。
3. 通过 CDP 读取 `api.weibo.com` 可用的 Cookie，并调用 `query_primary_info.json` 验证登录态。
4. 验证成功后，把 `cookie` 和 `uid` 写入 `allbot.config.json` 的 `weibo.web.accounts[0]`，旧配置备份到 `temp/allbot.config.weibo-login-backup-*.json`。
5. 只打印昵称、uid、Cookie 长度和字段名，**不打印 Cookie 内容**；默认清理临时 profile，失败时也不保留（排查可加 `--keep-profile`）。

常用参数：

| 参数 | 说明 |
|---|---|
| `--browser <path>` | 找不到 Chrome/Edge 时指定可执行文件 |
| `--timeout <秒>` | 等待登录时间，默认 600 |
| `--account <id>` | AllBot 账号 id，默认 `weibo-friends` |
| `--keep-open` | 成功后保持浏览器打开 |
| `--keep-profile` | 保留临时浏览器 profile（含 Cookie，默认清理） |

> 脚本只依赖 Node 自带 `fetch` / `WebSocket`，不需要安装 Playwright、Puppeteer 或任何 npm 包。
> 如果 Chrome/Edge 没有自动弹出，检查任务栏；也可以手动在打开的窗口里访问 `https://weibo.com/`。

### 2.2 手动复制 Cookie

1. 用 Chrome / Edge 打开 `https://weibo.com` 并登录。
2. 按 `F12` 打开开发者工具 → **Network**。
3. 刷新页面或点击「消息」；在请求列表中选择任意 `weibo.com` 或 `api.weibo.com` 请求。
4. 在 **Request Headers** 中找到 `Cookie:`，复制整行值（形如 `SUB=...; SUBP=...; SCF=...`）。
5. 只写进 `allbot.config.json`；该文件已被 `.gitignore` 忽略。

> 如果 Cookie 里没有 `SUB` / `SUBP` / `SCF`，说明复制的是游客或移动端 Cookie；请回到 `weibo.com` 重新登录后再复制。

## 3. 填到哪

自动登录脚本会直接创建/更新这一段；只有手动复制 Cookie 时才需要自己填。在 `allbot.config.json` 的 `weibo` 段增加 `web`：

```json
{
  "weibo": {
    "accounts": [],
    "web": {
      "accounts": [
        {
          "id": "weibo-friends",
          "cookie": "SUB=...; SUBP=...; SCF=...",
          "uid": "",
          "pollSeconds": 20,
          "includeSelf": false,
          "source": "209678993"
        }
      ]
    }
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | AllBot 内部账号 ID，可自定义 |
| `cookie` | 是 | 浏览器请求头里的完整 Cookie |
| `uid` | 否 | 自己的微博 uid；留空会从 `query_primary_info.json` 自动获取 |
| `pollSeconds` | 否 | 轮询间隔，默认 20 秒；不建议低于 10 秒 |
| `includeSelf` | 否 | 是否把手机/网页端自己发的消息也收进收件箱；默认 `false`，避免与 Outbox 重复 |
| `source` | 否 | 网页版应用标识，默认 `209678993`；微博改版时才需要覆盖 |

> 若只接好友私信，`weibo.accounts` 可以保留为空数组；官方 Open IM 与本渠道互不依赖。

只检查是否填好（不输出 Cookie 值）：

```bash
node -e "const c=require('./allbot.config.json');const a=c.weibo?.web?.accounts?.[0];console.log({hasWeb:!!c.weibo?.web,id:a?.id??null,cookieLength:a?.cookie?.length??0,hasSUB:/SUB=/.test(a?.cookie??'')})"
```

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

浏览器打开 `http://127.0.0.1:8788/`，登录后进入收件箱。

验证步骤（2026-11-16 已真机通过）：

1. 用另一个微博号（好友/互关）给你的账号发一条私信，例如「微博好友私信测试」。
2. 确认 AllBot 收件箱出现该会话，渠道为 `weibo_web`，方向 `inbound`，文本完整。
3. 在页面或 CLI 回复「收到，微博好友私信测试成功」。
4. 在对方微博的私信会话里确认收到回复。
5. 记录时间、对方 uid、平台消息 ID（如响应带 `return_detail`）到 `output/artifacts/<批次>/`，并把 [verification.md](../verification.md) 的 `weibo_web` 改为 L4。

> 实测（2026-11-16）：好友「测试好友」（uid `1000000001`）发来「消息」`5310000000000002`；AllBot 回复「收到，微博好友私信测试成功（AllBot L4）」，Outbox `submitted`（attempts 1），平台消息 ID `5310000000000001`。证据 [summary](../output/artifacts/20261116-161612-weibo-web-l4/summary.md)。

CLI 观察模式（便于取证）：

```bash
node packages/cli/index.js listen --jsonl --config ./allbot.config.json --db ./allbot.db
```

## 5. 能力与限制

| 能力 | 当前支持 |
|---|---|
| 会话范围 | 好友/互关单聊；**群聊跳过** |
| 私聊文本 | ✅ 入站 + 出站；2000 字符自动分块 |
| 私聊图片 | 出站 ✅（上传后以 `fids` 发送，≤20 MB）；入站仅公开 `pic_infos` URL 可展示，`att_ids` 降级 `unsupported` |
| 私聊文件 | ✗ |
| 发送回执 | ◐ `return_detail` 可能返回消息 id，但无官方 ACK |
| 撤回 / 已读 | 撤回入站标记为 `system`；已读状态未接入 |
| 公网回调 | 不需要，主动轮询 `contacts.json` / `conversation.json` |
| 账号风险 | ⚠ high：非官方接口；高频轮询/发送可能触发风控 |

协议与错误码见 [research/weibo-web-dm.md](../research/weibo-web-dm.md)。

## 6. 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 启动即报「缺少 Cookie」 | `weibo.web.accounts[].cookie` 为空 | 按第 2 节复制完整 Cookie |
| 渠道启动后立即停止，日志含 `AUTH` / `21301` | Cookie 过期、复制不完整、复制成了 `m.weibo.cn` 的 Cookie | 重新登录 `weibo.com` 并复制 `SUB` / `SUBP` / `SCF`；确认没有换行 |
| 发送返回 `NEED_PERMISSION` / `100001` | 对方设置隐私或不是好友/互关 | 先让对方关注你或互相关注；平台限制无法绕过 |
| 发送返回 `RATE_LIMITED` / `100005` | 发送过于频繁 | 降低频率，等待一段时间再试 |
| 发送返回 `CONTENT_REJECTED` / `100007` | 内容被平台判定违规 | 修改内容；不要连续重试 |
| 发送返回 `API_NOT_ALLOWED` / `20099` | 网页接口改版或路径失效 | 查看 [research/weibo-web-dm.md](../research/weibo-web-dm.md)，按最新网页 bundle 重新取证 |
| 能连上但收不到某条消息 | 对方不是好友；消息在手机端被读后才轮询；群聊被跳过 | 确认是单聊好友；缩短 `pollSeconds`；群聊暂不支持 |
| 图片入站显示 `unsupported` | 只有 `att_ids`，需要登录 Cookie 下载 | 已知限制；不伪造公开 URL |
| 重启后重复收到最近消息 | 内存游标丢失，重新拉取最新一页 | 核心会按 `messageId` 去重；不会重复入库 |

## 7. 安全提示

- `cookie` 是完整登录凭据：只放 `allbot.config.json`（已 gitignore），不要提交、截图或粘贴到对话。
- 不要把 `allbot.config.json` 打包分享；分享配置时使用 `allbot.config.example.json`。
- 本渠道不会把 Cookie 写入日志；排错时只检查长度与是否含 `SUB`。
- 如怀疑泄露，立即在微博「账号设置 → 安全」里退出全部设备并重新登录，旧 Cookie 随即失效。

## 8. 官方与实现来源

- 协议取证与参考项目：[research/weibo-web-dm.md](../research/weibo-web-dm.md)
- 网页版 WebIM：`https://api.weibo.com/webim/`
- 发送端点：`POST https://api.weibo.com/webim/2/direct_messages/new.json`
- 会话列表：`GET https://api.weibo.com/webim/2/direct_messages/contacts.json`
- 单聊历史：`GET https://api.weibo.com/webim/2/direct_messages/conversation.json`
- 参考实现：[Tsingyun/bili-weibo-dm-backup](https://github.com/Tsingyun/bili-weibo-dm-backup)（MIT）、[alloevil/weibo-chat-auto](https://github.com/alloevil/weibo-chat-auto)（MIT）；仅借协议，未复制代码
- 实现：`packages/provider-weibo-web/`；契约测试：`packages/provider-weibo-web/tests/provider-weibo-web.test.mjs`；真 CLI E2E：`provider-weibo-web-cli-e2e.test.mjs`
- 自动登录：`scripts/weibo-web-login.mjs`（Chrome/Edge CDP，零第三方依赖）；Cookie 过滤与配置合并单测：`packages/provider-weibo-web/tests/provider-weibo-web-login.test.mjs`
