# 抖音接入取证：@alemonjs/douyin SDK + bridge

> 用途：`douyin` 渠道的实现选型、SDK 契约与升级依据。**不是**渠道状态事实源；状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 取证日期：2026-11-14。
> 实现：`packages/provider-douyin/` + `scripts/douyin-bridge/`。

---

## 1. 选型结论

| 路线 | 结果 | 依据 |
|---|---|---|
| 官方企业号私信 `enterprise.im` | ❌ 不可用 | 公告 300（2025-04-14）停止新增，存量分批回收 |
| 官方小程序主动私信 | ❌ 不适用 | 仅已上线企业主体小程序 + 同主体企业机构账号 |
| catbus 网页端 | ❌ 出站不投递 | 接口 200 + 消息 ID，但对方收不到；[L4 attempt](../../output/artifacts/20261114-110900-douyin-l4-attempt/summary.md) |
| **@alemonjs/douyin** | ✅ L4 | 桌面 IM WebSocket，入站 + 出站真机通过；[L4 evidence](../../output/artifacts/20261114-112500-douyin-sdk-l4/summary.md) |

### 采用的上游

| 项 | 值 |
|---|---|
| 项目 | lemonade-lab/alemonjs |
| 地址 | <https://github.com/lemonade-lab/alemonjs> |
| npm 包 | `@alemonjs/douyin`（`/sdk` 子路径可独立使用） |
| 已核对版本 | **2.1.1**（`npm view`：license `MIT`） |
| Node | ≥ 20.19（本项目 ≥ 22.18 满足） |
| 依赖 | `ws`、`protobufjs`、`react`、`react-dom`（只装在 bridge 目录） |

> 这是本项目唯一的「provider 带外部依赖」例外：依赖不进入 `packages/`，只放在 `scripts/douyin-bridge/package.json`；provider 通过子进程调用，保持零运行时依赖。

---

## 2. SDK 契约

独立入口：`import { createAccountManager, contact, message, parsePeerFromConversationId } from '@alemonjs/douyin/sdk'`。

### 登录

```js
const manager = createAccountManager({ accountsDir });
await manager.restore();
const account = await manager.loginByQr({
  onQr: (info) => { /* info.qrcodeBase64 / info.qrcodeIndexUrl */ },
  onStatus: (status) => {},
  onVerifyUrl: (url) => {},
  onMfa: (info) => { /* 非交互场景直接报错 */ },
});
```

`account.platformUid` 是数字 uid；`account.client` 是 `ImClient`。

### 收消息

```js
account.client.on('message', (event) => {
  // event.parsed: { kind, text, image?, video?, file?, link?, user? }
  // event.text: 展示文本；event.serverMessageId / conversationId / senderUid / createTime
});
await account.client.start();
```

`ParsedMessageContent.kind`：`text | image | video | file | link | user | emoji | audio | ...`。
图片 URL 取 `image.originUrls[0]`（依次回退 large/medium/thumb）。

### 发消息

```js
const peer = parsePeerFromConversationId(conversationId, account.platformUid);
const address = await contact.resolveFriendAddress(account.client, peer);
await message.sendText(account.client, address, text);
await message.sendImage(account.client, address, bytes);
await message.sendFile(account.client, address, bytes, name);
```

返回 `{ statusCode, statusMsg, serverMessageId, clientMessageId }`；`statusCode === 0` 为成功。
`client.start()` 后 HTTP/WS 通道都可用。

### 注意

- `resolveFriendAddress` 按 uid 解析会话地址；解析失败返回 `undefined`。
- 发送需要已登录的 `accountsDir`；登录态失效需重新扫码。
- SDK README 明确：离线测试不覆盖真实登录、真实投递与平台风控；本项目的真机证据见 §4。

---

## 3. Bridge 协议

`scripts/douyin-bridge/index.mjs` 把 SDK 包装成稳定的子进程协议；stdout 只放 JSON/JSONL。

| 命令 | 输出 |
|---|---|
| `login [--force]` | `{"ok":true,"command":"login","account":{"uid":"..."}}`；二维码同时写 PNG 到 `accountsDir/qrcode.png` |
| `status` | `{"ok":true,"command":"status","account":{"uid":"..."}}` |
| `listen` | 首行 `{"type":"ready","uid":"..."}`，之后每条 `{"type":"message", id, conversationId, conversationType, senderUid, senderSecUid, createTime, text, content}`；错误 `{"type":"error",...}` |
| `send --conversation <id> [--text <t>] [--image <path|url>]... [--file <path|url>] [--name <n>]` | `{"ok":true,"statusCode":0,"platformMessageId":"...","clientMessageId":"..."}` 或 `{"ok":false,"code","error"}` |

错误码：`AUTH_REQUIRED`、`PEER_NOT_FOUND`、`MEDIA_UNRESOLVED`、`NETWORK`、`UPSTREAM`、`USAGE`。
只有 `NETWORK` 可重试；风控/上游错误不重试。

---

## 4. 真机证据

2026-11-14，账号 测试账号（uid `3430000000000000`），对方 `321000000000000`：

- 入站：「变了」，`messageId=7707862693039261221`；
- 出站：「抖音SDK接入成功」，Outbox `submitted`，平台消息 ID `7707862766900839985`；对方确认收到。
- 完整记录：[L4 summary](../../output/artifacts/20261114-112500-douyin-sdk-l4/summary.md)。

---

## 5. 升级检查清单

1. `npm view @alemonjs/douyin version license`，复核 MIT 与版本。
2. 检查 `lib/sdk/index.d.ts` 是否仍导出 `createAccountManager`、`contact.resolveFriendAddress`、`message.sendText/sendImage/sendFile`、`parsePeerFromConversationId`。
3. 检查 `InboundMessage` 的 `parsed.kind` 与图片/视频/文件字段是否改名。
4. 更新 `scripts/douyin-bridge/package.json` 的固定版本并重装。
5. 跑 `node --test --test-force-exit packages/provider-douyin/tests/`。
6. 做一次真实文字收发，更新 [verification.md](../verification.md) 与 [channel-task-progress.md](../channel-task-progress.md)。

---

## 6. 出站 10509 与网页版兜底（2026-11-19）

现象：入站正常；桌面 HTTP `/v1/message/send` 返回 `statusCode=3, checkCode=10509`；手机 App 和网页版 UI 手动发送成功。

已排除：

- `ImClient.start()` 只连 WS（打开后只做心跳），发送走 HTTP `sendCookieProto`，移除 `start()` 不是原因；
- 线程 shortId `7675313231023440425`、`inboxType=0` 与 `resolveFriendAddress` / 发送默认值一致，不是地址过期；
- `status` 正常、入站 WS 正常，拒绝是业务级 checkCode，不是 401/AUTH；
- SDK 与参考仓库 `douyin-im` 都走同一桌面 HTTP 端点，SDK 没有非桌面发送 profile，Android WS 没有发送接口（2026-11-20 补充：桌面 Frontier WS 试验见 §6.1，真实对端仍 10509）。

结论（仅针对 HTTP 端点）：平台对桌面 HTTP 发送端点的风控/限流拒绝，代码无法在保持同一端点的情况下修复。上游 [zhinjs/douyin-im#7](https://github.com/zhinjs/douyin-im/issues/7) 于 2026-11-18 的解包分析进一步确认：`/v1/message/send/` 新增 `X-Tt-Token` + REE（ticket-guard）原生签名校验，算法在 `imcppsdk.dll`；作者实测改版本号、补 `sdk-version`/`X-Tt-Token`、用 ticket-guard 签名仍未通过 10509。纯 JS 复刻等于逆向闭源原生库，不作为方案。

兜底：官方网页版 UI + Playwright（Apache-2.0）+ 系统 Chrome，持久 profile 保存网页版登录；provider 在 10509 时解析对方昵称并调用 `scripts/douyin-rpa/send.mjs`。2026-11-19 真机 Outbox `submitted`，证据见 [artifacts](../../output/artifacts/20261119-145100-douyin-rpa-send/summary.md)。

### 6.1 桌面 Frontier WS 试验（2026-11-20，负结果）

为确认 10509 是否只在 HTTP 层校验，2026-11-20 直接对桌面 Frontier 长连接做了发送试验：

- 地址 `wss://frontier100-normal.zijieapi.com/ws/v2`，`access_key = md5("<fpid 89><appKey><uid><salt>")`，请求头带 Cookie、`Origin/Referer: https://imdesktop.douyin.com`、`x-support-qos2/ack`；
- 发送帧为 `im.Frame{service=1, method=1, payloadType:"pb", payload=RequestEnvelope}`，`cmd=100` 的 `sendMessage` 体与 HTTP 路径一致；
- **本人会话**：文本与图片返回 `statusCode=0` 和平台 `serverMessageId`，会话历史可见（平台对 self 会话不触发校验）；
- **真实对端**（`0:1:321000000000000:3430000000000000`）：同一帧结构返回 envelope `statusCode=0`，但 `body.sendMessage.status=3`、`checkCode=2`，`checkMessage.status_code=10509`，提示仍是「请前往抖音聊天官网升级最新版本」；把 `sdkVersion` 改为 `1.1.35`、`buildNumber=554497596` 后同样 10509。

结论：**10509 是业务层风控/版本校验，与传输通道无关**；WS 不绕过 10509，不能作为真实会话的发送方案。bridge 保持 HTTP 发送 + provider 网页版 RPA 兜底，本次试验代码未保留。未验证项：`authType=3` + session token、`inboxType=1` 等变体因需要向真实对端实际发消息，未继续测试。证据见 [artifacts](../../output/artifacts/20261120-103043-douyin-frontier-ws/summary.md)。

### 6.2 官方桌面客户端 CDP 试验（2026-11-20，负结果）

思路：不逆向签名，直接驱动官方「抖音聊天」1.1.35，让它的原生 SDK 完成签名。实测：

- 客户端是 Electron（`resources/app.asar` 36MB），但启动代码在创建窗口前执行 `app.commandLine.removeSwitch("remote-debugging-port")` 与 `removeSwitch("remote-debugging-pipe")`（`app.asar` 内可检索到）；
- 带 `--remote-debugging-port=9333` 重启后端口无监听；`/json/version` 无响应；
- 主进程 `--inspect=9334`、`NODE_OPTIONS=--inspect=9335` + `--inspect-brk` 均无监听（打包配置关闭了 Node CLI inspector）；
- 结论：**官方客户端默认没有 CDP 入口**。要用它自动化，只能修改 `app.asar` 去掉 `removeSwitch`（需复制安装目录做实验，升级即失效，且有许可/ToS 风险），或退回网页版 RPA / Windows UI Automation。
- 本次未修改安装目录文件，试验后客户端已正常重启。证据见 [artifacts](../../output/artifacts/20261120-135444-douyin-desktop-cdp/summary.md)。

常驻 daemon：`scripts/douyin-rpa/daemon.mjs` 只启动一次 Chrome 并预打开消息面板，后续发送走本地 `127.0.0.1:8796` HTTP；2026-11-19 实测热发送约 2.4 秒（Outbox 端到端约 4–5 秒），冷启动/首次约 9–12 秒。provider 在 10509 后 5 分钟内跳过桌面 SDK，昵称按 uid 缓存 10 分钟。daemon 未运行时 provider 会自动拉起；网页版登录态独立，失效时在 daemon 窗口扫码。

媒体兜底：daemon 通过网页版隐藏 `input.semi-upload-hidden-input` 上传图片/文件，再点「发送 (N)」确认；2026-11-19 实测「文本 + 图片」成功（文本先发、图片面板随后发送）。带媒体的兜底要求 daemon 运行；一次性 `send.mjs` 仍只支持文本。

限制：常驻一个 Chrome 窗口（可最小化）；一次只处理一个发送队列；视频出站仍不支持；选择器依赖网页版 DOM。

---

## 7. 来源

- SDK 仓库：<https://github.com/lemonade-lab/alemonjs>
- SDK README（`/sdk` 独立用法）：<https://github.com/lemonade-lab/alemonjs/tree/master/packages/douyin>
- 桌面发送 10509 分析：<https://github.com/zhinjs/douyin-im/issues/7>
- 桌面 Frontier 协议参考（MIT）：<https://github.com/zhinjs/douyin-im>
- 抖音公告 300：<https://developer.open-douyin.com/announcement/300>
- 企业私信接入方案：<https://open.douyin.com/platform/resource/docs/ability/enterprise-account-open-ability/message-solution/>
- 小程序主动私信能力：<https://developer.open-douyin.com/docs/resource/zh-CN/mini-app/develop/tutorial/open-capabilities/management/private-domain/auth-private-im>
