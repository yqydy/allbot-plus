# 微信 iPad 协议网关取证（`wechat_ipad`）

> 状态：协议取证（G1），2026-11-20
> 证据来源：
> - `用户本地的《iPad 消息通道接入指南》整理稿`（整理稿，含真机实测数据）
> - `用户本地的《iPad 消息通道接入说明》工程稿`（工程细节稿）
> - 用户自有实现：`dsh-feature-tuoke-service/server/ipad-channel.cjs`、`ipad-ai-host.cjs`、`ipad-native-send.cjs`、`ipad-gateway.cjs`
>
> 本文只记录 AllBot 接入所需的最小协议事实；实现见 `packages/provider-wechat-ipad/`。

## 1. 组件与前置

| 组件 | 事实 |
|---|---|
| 网关进程 | `stay-windows-amd64.exe`（约 42 MB），独立进程，默认监听 `0.0.0.0:8099`（本机用 `127.0.0.1:8099`） |
| 网关配置 | `wxipad/assets/setting.json`：`redisConfig`（`127.0.0.1:6379` / db2）、`wsSingle: true`、`sqliteDbPath: ./data/wechat.db` |
| Redis | 网关**硬依赖**但自己不启动；缺 Redis 时网关照常监听 8099，但**一条消息都收不到**（静默失败） |
| 状态库 | `wxipad/data/wechat.db` 缺失时网关可能 1 秒内退出且不写日志；建 0 字节同名文件即可 |
| 设备 key | 每台设备一个凭据；WS/HTTP 都用 `?key=`；日志只显示前 4 位 |

## 2. 收消息

```text
ws://127.0.0.1:8099/ws/GetSyncMsg?key=<urlencode(设备key)>
```

**必须带浏览器握手三件套**（实测裸连约 583ms 被 1006 关闭；只带一项约 1s 被关闭）：

```text
Origin: http://127.0.0.1:8099
Referer: http://127.0.0.1:8099/
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36
```

约束与事实：

- `wsSingle: true`：**同一设备 key 只允许一条 WS**；新连接踢掉旧连接。
- 探活不能建 WS（会踢掉收消息连接），必须走 HTTP `GET /login/CheckLoginStatus?key=`。
- 网关每 30 秒 ping 一次；断线后立刻重连会反复撞上未释放的槽位，推荐退避 15/30/45/60 秒（±20% 抖动）。
- 帧是 JSON：`msg_id`、`new_msg_id`、`msg_type`、`from_user_name`/`to_user_name`/`content`（均为 `{str}` 包装，也兼容裸字符串）、`create_time`（**秒**）、`img_buf.buffer`（图片 base64）。
- 去重键：`msg_id:new_msg_id`。
- 接受类型：`1` 文本、`3` 图片、`49` appmsg；`49` 且正文含 `<type>6</type>` 的文件类丢弃。
- 自己发的消息：`from_user_name === 本机 wxid`；会话 ID 取 `to_user_name`。本机 wxid 从 `GET /user/GetProfile?key=` 的 `Data.userInfo.userName.str` 获取。
- 群聊：会话 ID 含 `@chatroom`；正文为 `发送者wxid:\n实际内容`，按**第一个** `:\n` 拆分。
- `49` 且 `<type>57</type>` 是引用消息：最外层 `<title>` 是本次文本，`<refermsg>` 内 `<displayname>` / `<title>` 是被引用者与原文（兼容 `&lt;title&gt;` 转义形态）。

### 2.1 拉取兜底

真机遇到过「WS 已连接但一帧都不推」的假活。兜底接口：

```text
POST http://127.0.0.1:8099/other/GetRedisSyncMsg?key=<设备key>
Body: {}
```

`Data.AddMsgs` 与 WS 帧同构；只处理 `create_time` 大于本地水位、类型合法、非自己发送的消息，去重规则不变。

`POST /message/NewSyncHistoryMessage` 实测恒返回 `{Count:0,List:[]}`，不能当收消息主通道。

## 3. 发消息

```text
GET  /login/CheckLoginStatus?key=          # 发前探活；Data.loginState !== "online" 就不要发

POST /message/SendTextMessage?key=
{"MsgItem":[{"TextContent":"你好","ToUserName":"wxid_xxx 或 xxx@chatroom"}]}

POST /message/SendImageMessage?key=
{"MsgItem":[{"ImageContent":"<纯 base64，不带 data: 前缀>","MsgType":2,"ToUserName":"wxid_xxx"}]}
```

发送不需要 WS；建 WS 反而会踢掉正在收消息的连接。

### 3.1 回执判定

外层 `Code: 200` 不代表成功，网关在失败时也会回 `Code: 200`，`Data[0].isSendSuccess` 成功/失败都可能是 `true`（没有判别力）。

有效判据（两种回包形状都兼容）：

```text
Data[0].resp.chat_send_ret_list[*].ret === 0
Data[0].chat_send_ret_list[*].ret    === 0
```

常见 `ret`：

| ret | 含义 |
|---|---|
| `0` | 成功 |
| `4294967294` / `-2` | 微信侧通用失败（对方不是好友、会话不存在、账号受限、内容被拦截） |
| `4294967295` / `-1` | 未知错误 / 入参问题 |

拿不到逐条 `ret` 时按**未确认成功**处理，不乐观判成功。

### 3.2 群成员（目录，待实现）

- 网关二进制包含 `GetChatroomMemberDetail` 路由；实测 `POST /group/GetChatroomMemberDetail?key=` 返回 HTTP 200（`/contact`、`/chatroom`、`/room` 等前缀均 404），说明路由存在。
- 响应模型字段（二进制字符串）：`chatroom_member_list` / `memberList` / `member_data` / `chatroom_wxid` / `chatroomUserName` / `memberName` / `ChatroomNickname` / `NicknameInChatroom`。
- 请求字段未确证：模型名 `GetChatroomMemberDetailModel`，候选 `ChatRoomId` / `ChatroomId` / `chatroomId` / `chatroomUserName`。当前设备 key 实测返回 `Code:-2 该链接不存在`，无法完成参数级真机验证。
- 出站 @：二进制包含 `AtUserList` / `xml:"atuserlist"`，说明网关支持真实 @ 列表；`SendTextMessage` 的 `MsgItem` 可带 `AtUserList`（按微信 XML 约定使用逗号分隔 wxid）。
- 已实现（2026-12-10，L1 假网关）：
  - `directory.list` → `POST /group/GetChatroomMemberDetail`，body 同时带 `ChatRoomId` / `ChatroomUserName` / `chatroomUserName`；响应兼容 `chatroom_member_list` / `memberList` / `member_data`。
  - 出站 `mention` → 文本 `@昵称` + `MsgItem[].AtUserList`；`mention_all` → 文本 `@所有人`（AtUserList 暂不填）。
- 仍待真机：请求字段是否被网关接受、`AtUserList` 是否被微信识别为真实 @、`@所有人` 是否需要 sentinel。
- 真机复核（2026-12-10，有效设备 key）：网关对测试群 `5457533713@chatroom` 返回 `Code:200` 但 `member_data.member_count=0`，多种字段/GET 变体结果一致；说明该群在网关侧没有可用的成员缓存。
- 因此 AllBot 服务端在群目录为空时回退到「本群最近发言成员」（本地 `messages` 表 distinct sender），页面明确标注列表可能不完整。
- 结论：**目录/出站 @ 代码就绪（假平台 L1 + 本地兜底）**；完整成员列表仍依赖网关成员缓存或后续协议能力。

### 3.3 原生引用发送（已实现）

- 网关确实有 `POST /message/SendAppMessage`。从二进制类型信息还原出请求模型：
  `req.AppMessageModel { AppList []AppMessageItem }`，`AppMessageItem { ToUserName string; ContentXML string; ContentType uint32 }`。
- 真机探测（有效设备 key，非法目标仅验证解析）：
  `{AppList:[{ToUserName, ContentXML:<msg>…</msg>, ContentType:57}]}` 返回 `Code:200`；
  `Data[0]` 带 `isSendSuccess`、`retCode`、`resp.BaseResponse.ret`，非法目标为 `ret=-2`。
- `ContentXML` **只接受内层 `<appmsg>`**，网关会自己包 `<msg>`：
  内层 `<appmsg appid="" sdkver="0"><title>正文</title><action>view</action><type>57</type><refermsg>…</refermsg><appattach /></appmsg>` 真机 `ret=0`；
  带完整 `<msg>…</msg>` 包裹时微信侧返回 `ret=-2`（对 self 和 filehelper 复现一致）。
- `refermsg` 字段：`svrid` 取被引用消息的 `new_msg_id`，`fromusr` 群聊为群 ID、单聊为被引用者，`chatusr` 为被引用者 wxid，`displayname` 昵称，`content` 原文，`createtime` 秒。
- provider 已把 `replyTo` 映射为原生引用；服务端在 `replyTo` 内部补充 `senderId` / `senderName` / `quotedText` / `quotedAt`；`reply.quote=true`。

### 3.4 入站图片下载（已实现）

- WS / `GetRedisSyncMsg` 帧里的 `img_buf` 只有 `len`（`img_buf.len=0`），没有 base64；这正是入站图片长期降级为 `[图片]` 的原因。
- **首选直连 CDN**：`POST /message/SendCdnDownload`，请求模型 `req.DownMediaModel { AesKey, FileURL, FileType }`；`AesKey` / `FileURL` 直接取图片 XML 的 `aeskey` 与 `cdnbigimgurl` / `cdnmidimgurl` / `cdnthumburl`，`FileType=2`。
  回包 `Data.RetCode=0`、`Data.FileData` 是完整图片 base64（真实图片 889KB）；不依赖网关缓存，通常一次成功。
- 备选 `POST /message/GetMsgBigImg`（`req.DownloadParam`）：`TotalLen` 必须填 `0`，`Section.DataLen` 61440、`CompressType` 0；`Data.Data.Buffer` 为分段 base64。
  刚收到帧时缓存可能未就绪，会返回 `ret=-2, Args error`，需重试；因此只作为 CDN 失败后的兜底。
- provider 优先 CDN 下载；失败再按 `msg_id` 走 `GetMsgBigImg`（独立队列重试，不阻塞文字消息）。下载后统一落盘 `uploadId`。

## 4. 已知限制

- Windows 本机 + 已扫码登录的 iPad 微信 + 网关 + Redis 缺一不可；不是云端 API。
- 单消费者：官方客户端窗口、用户自己的 AI 托管、本 provider 同时只应有一个持有 WS。
- 图片入站：帧只给 `img_buf.len`，由 `GetMsgBigImg` 补下载后落盘 `uploadId`，不把 base64 写进 SQLite。
- 未核实：文本长度上限、发送频控窗口、撤回/已读事件；不做假设。
