# 微博网页版好友私信取证（2026-11-16）

> 结论源提醒：本文是**协议证据**，不是渠道状态事实源。渠道状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 实现：`packages/provider-weibo-web/`；方式：微博 PC 网页版 WebIM（`api.weibo.com/webim/`）+ 浏览器 Cookie；不引入第三方运行时依赖。

## 1. 结论

官方通道有两条，但都不覆盖「个人号好友私信」：

| 路线 | 覆盖范围 | 结论 |
|---|---|---|
| 官方 Open IM（`open-im.api.weibo.com`） | 仅所有者本人 ↔ @微博龙虾助手 | 已由 `provider-weibo` 实现并 L4；不接收第三方私信 |
| 官方开放平台 `direct_messages/*` | 需要「高级接口」权限，面向企业/已授权应用 | 个人账号拿不到，不采用 |
| **PC 网页版 WebIM（`api.weibo.com/webim/`）** | **好友/互关私信（单聊）** | **本渠道采用**；Cookie 鉴权，主动轮询，不需要公网回调 |

网页版协议没有官方公开文档；端点与字段由两个**当前仍在维护的 MIT 项目**交叉核对，并由本项目重新实现 Node 零依赖客户端：

- [Tsingyun/bili-weibo-dm-backup](https://github.com/Tsingyun/bili-weibo-dm-backup)（MIT，2026-11-05 仍在更新）：PC WebIM 的 `contacts.json` / `conversation.json`、`source=209678993`、消息字段与图片字段。
- [alloevil/weibo-chat-auto](https://github.com/alloevil/weibo-chat-auto)（MIT，2026-11-01 仍在更新）：群聊发送端点、`annotations` / `return_detail`、`21301` 鉴权语义、`contacts.json` 真实响应形态、`weibo.com` 滚动会话续期。

本项目**没有复制上述项目源码**，只按协议事实自行实现；复用登记见 [reuse-registry.md](../reuse-registry.md) §3。

## 2. 端点与请求头

| 用途 | 方法与端点 |
|---|---|
| 登录态 / 自己的 uid | `GET https://api.weibo.com/webim/query_primary_info.json?source=209678993` |
| 会话列表 | `GET https://api.weibo.com/webim/2/direct_messages/contacts.json?special_source=3&add_virtual_user=3,4&is_include_group=0&need_back=0,0&is_include_folder=1&count=200&source=209678993` |
| 单聊历史 | `GET https://api.weibo.com/webim/2/direct_messages/conversation.json?convert_emoji=1&count=50&max_id=0&uid=<对方uid>&is_include_group=0&from_contacts=1&source=209678993&t=<毫秒时间戳>` |
| 发送文本 | `POST https://api.weibo.com/webim/2/direct_messages/new.json`（form-urlencoded） |
| 上传图片 | `POST https://api.weibo.com/webim/uploadx.json?source=209678993`（multipart，字段 `file`） |
| 获取 clientid | `POST https://web.im.weibo.com/im/handshake`（JSON 数组，取 `clientId`） |
| 滚动会话续期 | `GET https://weibo.com/ajax/profile/info?custom=1`（吸收 `Set-Cookie`） |

请求头（除上传外均为 JSON 响应）：

```text
Cookie: SUB=...; SUBP=...; SCF=...
Referer: https://api.weibo.com/chat
X-Requested-With: XMLHttpRequest
User-Agent: <桌面浏览器 UA>
Accept: application/json, text/plain, */*
```

- `source=209678993` 是微博**网页版应用标识**，不是用户 uid；它不是 `access_token` 的 AppKey。若微博改版，应允许配置覆盖。
- `Cookie` 必须来自 `weibo.com` 登录态（含 `SUB` / `SUBP` / `SCF`）；`m.weibo.cn` 的移动端 Cookie 不能用于 `api.weibo.com`。
- **2026-11-16 无凭证探活**：`POST /webim/2/direct_messages/new.json` 与 `POST /webim/uploadx.json` 均返回 `{"error":"auth by Null spi!","error_code":21301}`（路径存在、只缺登录态）；`POST https://web.im.weibo.com/im/handshake` 返回 `successful:true` 与 `clientId`。

## 3. 会话列表 `contacts.json`

真实响应形态（来自 `weibo-chat-auto` 的线上同构测试样本）：

```json
{
  "totalNumber": 173,
  "contacts": [
    {
      "unread_count": 1,
      "message": { "text": "y" },
      "user": { "id": 7892270010, "screen_name": "微博智搜", "profile_image_url": "..." }
    },
    {
      "unread_count": 0,
      "message": { "text": "x" },
      "user": { "id": 4760000000000000, "name": "某群", "type": 2, "group_type": 1, "member_count": 0 }
    }
  ]
}
```

- 单聊与群聊都在 `contacts[].user` 下；**群聊的 `user.type === 2`**，单聊没有 `type` / `group_type`。
- `unread_count` 是未读数；`message.text` 是最后一条消息预览。
- 本渠道只接收单聊，群聊条目直接跳过。

## 4. 单聊历史 `conversation.json`

响应：

```json
{
  "direct_messages": [
    {
      "id": 5310000000000003,
      "idstr": "5310000000000003",
      "sender_id": 2015108055,
      "recipient_id": 1000000007,
      "sender_screen_name": "好友",
      "created_at": "2026-11-16 14:53:22",
      "text": "你好",
      "media_type": 0,
      "recall_status": 0,
      "pic_infos": [],
      "att_ids": [],
      "url_objects": []
    }
  ]
}
```

- `direct_messages` 按**新到旧**返回；`max_id=<本页最老一条 idstr>` 继续向更早翻页。本渠道轮询只取最新一页（`max_id=0`），用消息 id 去重。
- `media_type` 映射（与 `bili-weibo-dm-backup` 的 normalize 一致）：

| `media_type` | 含义 | 本渠道处理 |
|---|---|---|
| `0` | 文本 | `text` 段 |
| `1` / `15` | 图片 | `pic_infos[].original_pic` 等公开 URL → `image` 段；只有 `att_ids` 时降级 `unsupported` |
| `4` | 语音 | `unsupported` |
| `9` | 表情 | 有文本用文本，否则 `unsupported` |
| `10` | 视频 | `unsupported` |
| `11` | 链接 | 文本或 `url_objects` 长链 |
| `13` / `14` | 卡片 / 分享 | 有文本用文本，否则 `unsupported` |
| 其他 | 未知 | `unsupported` |

- `recall_status === 1` 视为撤回，`direction=system`。
- `att_ids` 图片需带登录 Cookie 调 `upload.api.weibo.com/2/mss/msget`，本渠道不落盘，也不伪造可匿名访问的 URL。

## 5. 发送 `new.json`

表单参数（当前客户端同时带新旧两套客户端标记，服务端会忽略多余字段）：

```text
source=209678993
uid=<对方uid>
text=<文本>
content=<文本>
media_type=0
annotations={"webchat":1,"clientid":"<clientId 或空串>"}
extensions={"clientid":"<clientId 或空串>"}
is_encoded=0
decodetime=1
return_detail=1
fids=<图片 fid，仅图片消息>
```

- `clientId` 来自 `web.im.weibo.com/im/handshake`；拿不到时传空串——网页客户端未连 comet 长连接时也这样做。
- `annotations` 与 `return_detail=1` 不是可选装饰：`weibo-chat-auto` 实测缺少 `annotations` 时接口返回 `result:true`，但消息随即被风控撤回；`return_detail=1` 让响应带回已创建消息对象，便于拿到平台 id。
- 失败判断不能只看 HTTP 200：微博用 `error_code` + `result:false` 表达失败。
- 已知错误码（来自 `weibo-chat-auto`，其探测为群聊端点；私信端点共用同一鉴权层）：

| `error_code` | 含义 | 本渠道映射 |
|---|---|---|
| `21301` | 未鉴权 / Cookie 失效 | `AUTH`，不可重试 |
| `21201` | 目标不存在 | `NOT_FOUND` |
| `100001` | 对方隐私设置 / 非好友 | `NEED_PERMISSION` |
| `100005` | 操作过于频繁 | `RATE_LIMITED`，可重试 |
| `100007` | 违规内容 | `CONTENT_REJECTED` |
| `20099` | 接口不允许访问 | `API_NOT_ALLOWED` |

- 文本上限取 **2000 字符**（与 `weibo-chat-auto` 群聊发送一致）；超长自动分块。
- 图文不能同一条发送：图片先 `uploadx.json` 拿 `fid`，再以 `media_type=1` + `fids` 发送，文本固定「分享图片」。
- 无官方发送 ACK；`return_detail` 能返回消息 id 时可作为较强证据，但平台是否投递仍以对方收到/历史记录为准。

## 6. 鉴权与续期

- 登录态唯一判据是 WebIM 的 `error_code`，不要用页面 DOM/标题判断；Cookie 失效时页面仍可能长得像已登录。
- `api.weibo.com` 的响应不下发 `Set-Cookie`；可续期的是 `weibo.com` 侧的 24 小时滚动会话（`WBPSESS` + `XSRF-TOKEN`）。本渠道在收到 `21301` 时尝试一次 `weibo.com/ajax/profile/info?custom=1`，吸收 `Set-Cookie` 后重试原请求。
- 续期只更新内存 Cookie，不写回配置文件；长期运行仍可能因 Cookie 过期需要重新复制。

## 7. 参考实现与许可

| 项目 | 许可 | 用途 |
|---|---|---|
| [Tsingyun/bili-weibo-dm-backup](https://github.com/Tsingyun/bili-weibo-dm-backup) | MIT | 核对 `contacts.json` / `conversation.json`、`source=209678993`、消息字段、图片字段、`max_id` 翻页 |
| [alloevil/weibo-chat-auto](https://github.com/alloevil/weibo-chat-auto) | MIT | 核对发送端点、`annotations` / `return_detail`、`21301` 语义、`contacts.json` 真实形态、`weibo.com` 续期 |
| [MerlinCN/WeiboBot](https://github.com/MerlinCN/WeiboBot) | AGPL-3.0 | **仅设计参考，未复制代码**；其 `m.weibo.cn/api/chat/*` 移动端路线在本项目不复用（发送端点可能已停用） |
| [简书《微博私信协议》](https://www.jianshu.com/p/5230fa92adc4) | 未声明 | 仅用于核对 `new.json` 参数与 `handshake`；不复制代码 |
| [微博开放平台 · direct_messages/new](https://open.weibo.com/wiki/Direct_messages/new/en) | 官方 wiki | 确认官方私信发送需要 OAuth / AppKey 与权限；个人号不走该路线 |

**复用评估结论（2026-11-16）**：官方 Open IM 不覆盖好友私信；官方 v2 私信接口属高级权限；`WeiboBot` 是 AGPL 且走移动端；`bili-weibo-dm-backup` / `weibo-chat-auto` 是 MIT 但为独立应用（Node CLI / Tauri），没有可直接依赖的库形态。因此保持零依赖自研，仅登记协议参考。

## 8. 未核实与风险

1. **私信 `new.json` 只做了无凭证探活，尚未用真实 Cookie 实测投递**：2026-11-16 探活确认路径存在并返回 `21301`；群聊发送端点已由 `weibo-chat-auto` 实测。若私信发送返回 `100003` / `20099`，需要按新 bundle 重新取证。
2. **`source=209678993` 可能随网页改版变化**：已做成配置项 `weibo.web.accounts[].source`。
3. **Cookie 会过期**：滚动续期只能延长，不能永久保活；失效后渠道以 `AUTH` 停止，等待重新复制 Cookie。
4. **频控/风控未知**：默认 20 秒轮询；连续高频发送可能触发验证码或静默撤回。
5. **只能给好友/互关发**：平台权限限制；非好友会返回 `100001` 等错误。
6. **群聊不支持**：`contacts.json` 中 `user.type===2` 的条目跳过。
7. **图片附件**：公开 `pic_infos` URL 可直接展示；只有 `att_ids` 时需要登录 Cookie 下载，当前降级为 `unsupported`。
8. **无发送 ACK**：`return_detail` 有 id 时可作为平台已创建消息的证据，但不等于对方已读。

## 9. 当前实现与验证

- 实现：`packages/provider-weibo-web/index.js`、`src/client.js`、`src/mapper.js`。
- 契约测试：`packages/provider-weibo-web/tests/provider-weibo-web.test.mjs`（14 条），覆盖鉴权、单聊发现、未读补拉、手机已读后的签名变化、去重、自发/群聊过滤、文本分块、图片上传与发送、错误码映射、Cookie 续期。
- 真 CLI E2E：`provider-weibo-web-cli-e2e.test.mjs`（本地 WebIM 桩 → 真 `allbot listen` 子进程 → SQLite → JSONL）。
- 自动登录：`scripts/weibo-web-login.mjs`（Chrome/Edge CDP，Node 自带 `WebSocket`/`fetch`，零第三方依赖）；登录后自动抓取 `api.weibo.com` 可用的 Cookie、验证 `query_primary_info.json` 并写入 `allbot.config.json`，不打印 Cookie。Cookie 过滤与配置合并的 7 条单测见 `provider-weibo-web-login.test.mjs`。
- 验证等级：**L4**（真实账号双向收发）。
- 2026-11-16 真机登录与读取：`scripts/weibo-web-login.mjs` 自动登录成功（uid `1000000007`）；真实 `contacts.json` 返回 30 个单聊会话，`conversation.json` 返回 5 条消息。
- 2026-11-16 真机双向：互关好友「测试好友」（uid `1000000001`）入站「消息」`5310000000000002`；AllBot 回复「收到，微博好友私信测试成功（AllBot L4）」，Outbox `submitted`（attempts 1），平台消息 ID `5310000000000001`，`created_at=Mon Nov 16 16:15:53 +0800 2026`。证据 [summary](../output/artifacts/20261116-161612-weibo-web-l4/summary.md)。
- 配置与操作步骤：[channel-setup/weibo-web.md](../channel-setup/weibo-web.md)。
