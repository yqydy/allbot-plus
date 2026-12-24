# B站私信 Web IM 取证与风险记录

> 日期：2026-11-14
> 结论：B站**没有官方私信开放 API**；当前实现**复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT，PyPI `bili-agent`）**，由它负责扫码登录、`dm watch` 与 `dm send`；AllBot 只做子进程封装与 AMS 映射。验证等级 **L4（真实账号扫码登录 + 私信入站/出站）**，证据见 [L4 summary](../../output/artifacts/20261114-175223-bilibili-l4/summary.md)。
> 适用范围：`packages/provider-bilibili/`。这不是官方文档，也不是稳定性承诺。

## 1. 官方能力核实

- B站开放平台公开能力集中在账号授权、视频稿件、专栏、数据开放、直播（含直播弹幕长连接）。
- 官方文档目录中没有「私信」「IM」「消息」独立能力分类；搜索 `site:open.bilibili.com 私信` 无结果。
- 直播消息长连接是**弹幕**，不是私信。
- 结论：要接私信，只能走主站 Web 私信接口；没有可申请的官方私信权限。

官方入口：

- <https://openhome.bilibili.com/doc>
- <https://open.bilibili.com/doc>

## 2. 选用方案

| 项 | 取值 |
|---|---|
| 方式 | `cli`（复用 bili-cli 子进程；AllBot 不直接调用 HTTP） |
| 登录 | `bili auth login` 扫码；登录态由 bili-cli 管理，AllBot 配置不保存 Cookie |
| 入站 | `bili dm watch`（推送 + 20 秒兜底轮询 + 定期对账，JSONL） |
| 出站 | `bili dm send`（文字 + 最多 3 张图片） |
| 依赖 | Python 3.10+ 与外部 `bili` 命令；不新增 npm 运行时依赖，不复制上游代码 |
| 上游 | [bili-cli / MIT](https://github.com/kukemc/bili-cli)（PyPI `bili-agent`，2026-11 仍活跃） |
| 协议背景 | `bili-cli` 内部调用主站 Web IM；下方接口事实用于维护/排障，不是 AllBot 的直接调用 |
| 历史资料 | [bilibili-API-collect](https://github.com/SocialSisterYi/bilibili-API-collect)（已于 2026-01-28 收到律师函后关停，仅作历史参考） |

> 以下接口事实来自 bili-cli 源码与其内部 `bilibili-api-python` 调用，用于理解行为、排障和升级复核；AllBot provider 只 spawn `bili`，不直接请求这些端点。

## 3. 接口事实（bili-cli 内部）

### 3.1 轮询新会话

```text
GET https://api.vc.bilibili.com/session_svr/v1/session_svr/new_sessions
    ?begin_ts=<毫秒时间戳>&build=0&mobi_app=web
Cookie: SESSDATA=...
```

响应：

```json
{
  "code": 0,
  "data": {
    "session_list": [
      {
        "talker_id": 456,
        "session_type": 1,
        "ack_seqno": 0,
        "max_seqno": 12,
        "unread_count": 3,
        "session_ts": 1762900000000,
        "last_msg": {}
      }
    ]
  }
}
```

- `session_type=1` 私聊，`2` 粉丝团；当前只接私聊。
- `begin_ts` 按毫秒使用（参考实现传 `Date.now()`）；不同实现/时期可能按微秒解释，升级时要复核。
- `code=-101` / `-6` 表示未登录或登录态失效。

### 3.2 拉取会话消息

```text
GET https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs
    ?talker_id=<对方mid>&session_type=1&begin_seqno=<ack_seqno>&size=20&build=0&mobi_app=web
Cookie: SESSDATA=...
```

响应 `data`：

- `messages[]`：`msg_key`、`sender_uid`、`receiver_id`、`receiver_type`、`msg_type`、`content`（JSON 字符串）、`msg_seqno`、`timestamp`（秒）、`msg_status`、`notify_code`
- `has_more`、`min_seqno`、`max_seqno`、`e_infos`

注意：

- `msg_key` 在部分响应里是**裸数字**，直接 `JSON.parse` 会失败；实现里只对 `"msg_key":(\d+)` 做加引号修复。
- `msg_seqno` 单调递增；实现按升序处理后，再回写 `update_ack`。
- `msg_status=1` 表示目标消息已被撤回；历史仍可能返回撤回消息。

### 3.3 回写已读

```text
POST https://api.vc.bilibili.com/session_svr/v1/session_svr/update_ack
Content-Type: application/x-www-form-urlencoded

talker_id=<mid>&session_type=1&ack_seqno=<max_seqno>&build=0&mobi_app=web&csrf=<bili_jct>&csrf_token=<bili_jct>
```

实现只在消息成功交给 core 之后回写；拉取失败不回写，下一轮继续拉。

### 3.4 发送私信

```text
POST https://api.vc.bilibili.com/web_im/v1/web_im/send_msg?<WBI签名>
Content-Type: application/x-www-form-urlencoded
Cookie: SESSDATA=...; bili_jct=...; DedeUserID=...

msg[sender_uid]=<mid>&msg[receiver_id]=<对方mid>&msg[receiver_type]=1
&msg[msg_type]=1&msg[msg_status]=0&msg[content]=<JSON字符串>
&msg[timestamp]=<秒>&msg[dev_id]=<UUID v4>&msg[new_face_version]=1
&build=0&mobi_app=web&csrf=<bili_jct>&csrf_token=<bili_jct>
```

WBI 查询参数：

- `w_sender_uid`、`w_receiver_id`、`w_dev_id` 参与签名；
- `wts` 为秒级时间戳；
- `w_rid = MD5(排序后的查询串 + mixinKey)`；
- `mixinKey` 由 `nav` 返回的 `wbi_img.img_url` / `sub_url` 提取文件名后按固定 64 项置换表取前 32 位；
- 密钥按天缓存；`nav` 取不到时发送失败并按网络错误重试。

`msg[content]`：

| `msg_type` | 内容 |
|---|---|
| `1` 文本 | `{"content":"..."}`，整体不超过 2000 字节 |
| `2` 图片 | `{"url":"...","width":300,"height":200,"imageType":"jpeg","original":1,"size":55.4}`；`url` 必须是 B站图片 CDN 地址，需先上传 |
| `5` 撤回 | 目标消息 `msg_key`（当前未开放） |

图片上传：

```text
POST https://api.bilibili.com/x/dynamic/feed/draw/upload_bfs
multipart/form-data: file_up=<bytes>, biz=im, csrf=<bili_jct>
```

响应 `data.image_url` / `image_width` / `image_height` / `img_size`。

### 3.5 消息类型映射

| `msg_type` | 含义 | 当前处理 |
|---|---|---|
| 1 | 文本 | `text` |
| 2 / 6 | 图片 / 自定义表情 | `image`（有 URL）或 `unsupported` |
| 3 | 不可显示 | `unsupported` |
| 5 / 8 | 撤回 / 系统撤回 | `unsupported`，`[消息已撤回]` |
| 7 / 14 | 分享 | `custom` `bilibili.share.v1` |
| 9 | 小程序 | `custom` `bilibili.miniapp.v1` |
| 10 | 通知 | `custom` `bilibili.notification.v1` |
| 11 | 视频推送 | `custom` `bilibili.video.v1` |
| 12 | 专栏推送 | `custom` `bilibili.article.v1` |
| 13 | 图片卡片 | `custom` `bilibili.imageCard.v1` |
| 16 | 关注自动回复 | `custom` `bilibili.autoReply.v1` |
| 18 | 系统提示 | `unsupported` |
| 19 | AI 消息 | `custom` `bilibili.ai.v1` |
| 301–306 | 粉丝团系统消息 | `unsupported`（当前不接粉丝团） |
| 其它 | 未知 | `unsupported`，不丢整条消息 |

## 4. 与 AllBot 的边界

- provider 只做 bili-cli JSONL → AMS 映射、能力声明、错误码 → `retryable`/`outcomeKnown` 分类；去重、会话键、串行、Outbox 仍归 core。
- 入站用 `event.uid` + `event.seqno` 组成稳定 `messageId`（`uid:seqno`）；缺 `seqno` 交给 core 拒收，不编造。
- 出站只允许 `text` / `image`；其它段在 spawn 前拒绝，不静默降级。
- 文本超过 500 字、图片超过 3 张、单图超过 20MB 时直接拒绝，不截断。
- 登录态失效 / 风控 / 限流由 bili-cli 返回稳定错误码，provider 映射成 `AUTH` / `RISK_CONTROL` / `RATE_LIMITED`（带 `retryAfterMs`）。
- 当前只接私聊；粉丝团/群聊不进入 AMS。
- bili-cli 默认只允许发给主人、给你发过私信的人、互关好友；`allowNew: true` 才允许主动私信陌生人。

## 5. 风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 非官方接口 | 平台可随时改字段、加签或封禁 | 契约测试 + 升级复核清单；一旦官方开放私信能力优先迁移 |
| 合规/法律 | `bilibili-API-collect` 因律师函关停；传播接口资料有风险 | 只在本机个人使用；不对外分发接口文档；不复制第三方代码 |
| 账号风控 | 高频轮询/发送可能触发 `risk_control` / `rate_limited` | bili-cli 自带本地限流与风控即停；默认 20 秒兜底轮询；建议小号 |
| 登录态失效 | bili-cli 的扫码登录态会过期 | `auth_expired` / `not_logged_in` 时提示重新 `bili auth login` |
| 图片上传 | bili-cli 负责上传并拼 `msg_type=2` | 单张 ≤20MB、最多 3 张；失败返回结构化错误 |
| 上游变更 | bili-cli 的输出契约或错误码变化 | 升级前复核 `dm watch` / `dm send` 输出与 `ERROR_TABLE` |
| 上游依赖 | bili-cli 依赖 `bilibili-api-python` | 只进程外调用，不复制代码；关注 bili-cli 的 pin 与更新 |

## 6. 验证状态

| 项 | 状态 |
|---|---|
| 官方私信 API | 不存在 |
| 契约测试 | `packages/provider-bilibili/tests/provider-bilibili.test.mjs` 15 条，全绿 |
| 假 CLI | `packages/provider-bilibili/tests/fake-bili-cli.mjs`（模拟 `dm watch` / `dm send`，无网络、无真实账号） |
| 真进程 E2E | ✅ `packages/provider-bilibili/tests/provider-bilibili-e2e.test.mjs`（真 `allbot listen` 子进程 + 假 bili-cli 子进程 → SQLite/JSONL → CLI `send` → Outbox → `dm send`） |
| 真机 L4 | ✅ 2026-11-14 真实账号「测试账号」UID 10000001 扫码登录；UID 350000001 入站「我们已互相关注，开始聊天吧~」「[星星眼]」→ AllBot 回复「收到，B站接入测试成功」，平台历史 `from:"me"`、`seqno=2666804636012566`；证据 [L4 summary](../../output/artifacts/20261114-175223-bilibili-l4/summary.md) |
| 当前等级 | **L4** |

## 7. 升级复核清单

1. `bili dm watch` 是否仍输出 `event: ready/message/error`，`message` 是否仍有 `uid/seqno/from/type/text/time/name`；
2. `bili dm send` 是否仍返回 `data.sent` + `data.msg_keys`；
3. 错误码是否仍在 `src/bili_cli/errors.py` 的 `ERROR_TABLE`（`not_logged_in` / `auth_expired` / `risk_control` / `rate_limited` / `invalid_argument` / `network_error`）；
4. 文本/图片上限、限流窗口、白名单规则是否变化；
5. 平台是否新增官方私信开放能力；若有，迁移到官方 provider 并下线本实现。
