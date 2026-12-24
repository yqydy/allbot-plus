# 淘宝私信接入取证：官方状态与 catbus 消息契约

> 用途：`taobao` 渠道的协议取证（G1）与升级依据。**不是**渠道状态事实源；状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 取证日期：2026-11-14。
> 实现位置：`packages/provider-catbus/index.js`（一个包注册 5 个平台，淘宝只是其中一个）。

---

## 1. 官方路线结论

| 路线 | 结论 | 依据 |
|---|---|---|
| 淘宝/天猫买卖双方聊天消息的收发 API | ❌ **没有面向普通开发者或单个商家自研应用的公开接口** | 淘宝开放平台把聊天会话能力放在千牛/客服 ISV 权限包里，需服务市场入驻与类目审批；公开文档只有系统通知类消息 |
| 千牛系统消息 `taobao.jindoucloud.message.send` | 🟡 只发系统通知，不是聊天私信；页面曾标注「接口还在内部调试中，ISV 先不要集成」 | <https://developer.alibaba.com/docs/api.htm?apiId=22542> |
| 千牛模板消息 `taobao.tpn.template.message.send` | 🟡 模板通知，发给订阅了对应服务号的用户 | <https://developer.alibaba.com/docs/api.htm?apiId=41814> |
| 消息通道 `taobao.message.send` | 🟡 `target_id + template_instance_id` 模板消息，需 sessionKey，不是聊天会话 | <https://r.fuwu.taobao.com/docs/api.htm?source=search&apiId=50611> |
| 旺旺旧接口 `taobao.wangwang.eservice.chatlog.get` / `chatpeers.get` | 🟡 历史只读聊天记录，不能实时监听，也不能回复 | <https://open.m.taobao.com/docs/doc.htm?treeId=5&articleId=102464&docType=1> |
| 千牛插件本地能力（`QN.application.invoke({cmd:'openChat'})`） | ❌ 只能在千牛客户端插件里打开聊天窗，不是服务端收发 | <https://jdy.tmall.com/doc/detail?tbpm=3&id=145> |

结论：**个人自用、单账号的私信收发没有可用的官方开放接口**。官方「千牛消息」是 ISV 往商家客户端推系统通知，和本项目的「把买家/卖家私信收进统一收件箱并回复」不是同一件事。

因此本渠道不采用官方 API，改用开源 CLI **catbus**（MIT）作为进程外适配器。若将来拿到千牛客服 ISV 权限或官方私信接口，另立 provider，不复用本实现。

---

## 2. 采用的上游

| 项 | 值 |
|---|---|
| 项目 | catbus |
| 地址 | <https://github.com/cv-cat/catbus> |
| 许可 | MIT（以仓库 LICENSE 为准；升级前复核） |
| 本次核对版本 | `catbus-cli@0.3.0`（npm） |
| 淘宝平台说明 | <https://github.com/cv-cat/catbus/blob/master/docs/platforms/taobao.md> |
| 能力矩阵 | <https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md> |
| 输出契约 | <https://github.com/cv-cat/catbus/blob/master/AGENTS.md> §6 |
| 本机登录态 | `~/.catbus/auth/taobao/web/<account>.json`（可用 `CATBUS_HOME` 覆盖） |

不把 catbus 作为 npm 依赖：它自带约 115 MB 模型，且本项目要求 Core / Providers 零第三方运行时依赖。只以子进程调用。

---

## 3. 登录：只支持 Cookie

淘宝没有扫码、短信、密码或 OAuth 登录；catbus 只接受浏览器登录后的 Cookie。

```bash
# 1) 浏览器登录 https://www.taobao.com ，F12 → Network → 任意请求 → 复制完整 Cookie 请求头
# 2) 存到文件（避免进 shell 历史），再导入
catbus taobao auth login --cookie @taobao-cookie.txt
# 或从 stdin
pbpaste | catbus taobao auth login --cookie -

catbus taobao auth status
catbus taobao auth logout
```

必须包含的 Cookie：

- `unb`：当前用户 id，缺失直接报 `USAGE`。
- `_m_h5_tk`、`cookie2`：mtop 签名必需。

导入时 catbus 会换一次私信 token 做在线校验；无效或过期返回 `AUTH_REQUIRED`，不会保存。

> Cookie 是账号凭据，只放本机 `~/.catbus/`，不要写进 `allbot.config.json`、文档、日志或提交。

---

## 4. 命令与参数（淘宝）

```bash
catbus taobao msg listen -o jsonl -a <account>
catbus taobao msg send <text> --conversation <会话 ID> [--image <path|url>] -o json -a <account>
catbus taobao msg send <text> --item <商品 ID 或链接> [--image <path|url>] -o json -a <account>
```

- 收件人二选一：`--conversation <id>` 回复已有会话，`--item <商品>` 通过商品页找卖家并新建会话。
- **不支持 `--to`**：淘宝没有按用户 ID 发起会话的接口，传了返回 `UNSUPPORTED`（退出码 2）。
- **不支持 `--video`**：淘宝私信只支持文字和图片。
- `--image` 可重复；文字和图片按「先文字、后每张图片」依次发送，命令返回最后一条 `Message`。
- 会话 ID 形如 `<我的用户 id>.1-<对方用户 id>.1#11001`，可能带 `@cntaobao` 后缀；来自 `msg listen` / `msg history` 的 `conversation_id`。
- 商品参数接受纯数字 ID、`item.taobao.com` / `detail.tmall.com` 链接、`m.tb.cn` 分享短链。
- `msg history` 可读历史；`msg list/read/revoke/delete` 仍是 planned（`NOT_IMPLEMENTED`，退出码 4）。

本实现：

- 入站 `conversation_id` 原样回填为 `peer.id`，回复时走 `--conversation`。
- 出站 peer 是纯数字或淘宝/天猫/`tb.cn` 链接时走 `--item`；否则走 `--conversation`。
- 只声明并发送 `text` / `image`；其他段在 provider 层直接拒绝，不静默降级。

---

## 5. JSONL 输出契约

`msg listen` 每行是一个 `Message`（`-o json` 时外包 `{ ok, data, page, error }` 信封）。

```json
{
  "id": "消息 id",
  "conversation_id": "123456789.1-987654321.1#11001",
  "from": {
    "id": "987654321",
    "name": "买家昵称",
    "url": null,
    "avatar": null
  },
  "type": "text | image | card | other",
  "text": "文本或 null",
  "media": [
    {
      "id": "媒体 id 或 null",
      "type": "image",
      "url": "https://... 或 null",
      "width": 800,
      "height": 600,
      "duration": null
    }
  ],
  "created_at": "2026-11-14T10:00:00.000Z"
}
```

字段要点：

- `type` 只有 `text` / `image` / `card` / `other`，没有视频。
- `card` 没有独立结构，只有纯文本摘要；本实现放 `custom` 段，`text` 作 `fallbackText`。
- `type=other` 映射为 AMS `unsupported` 段，仍入库，不吞消息。
- `width` / `height` / `url` / `id` 可能为 `null`；本实现只把正整数写入 AMS，避免 `null` 被整数校验拒绝。
- `created_at` 可能是 `null`；本实现回退到当前时间（由 core 填）。
- 自己发出的消息由 catbus 按 `sender_nick` 过滤，不会回流到入站。

`msg send` 成功时 `data` 同样是 `Message`；本实现取 `data.id` 作为 `platformMessageId`。

---

## 6. 退出码与错误分类

| code | 退出码 | 本实现 retryable |
|---|---|---|
| `USAGE` / `UNSUPPORTED` / `CONFIRM_REQUIRED` | 2 | 否 |
| `AUTH_REQUIRED` / `AUTH_EXPIRED` | 3 | 否 |
| `NOT_IMPLEMENTED` | 4 | 否 |
| `RISK_CONTROL` | 5 | **否**（连续重试会加重风控） |
| `NETWORK` | 6 | 是 |
| `UPSTREAM` | 7 | 否（要人工看 detail） |

---

## 7. 风险与限制

- **账号控制类渠道**：Cookie 即账号登录态，平台风控/封号风险由使用者承担；建议用小号。
- Cookie 会过期；失效后需要重新从浏览器导入。
- `RISK_CONTROL`（退出码 5）不可连续重试。
- 上游文档明确写着：**`msg send` 尚未真机验证**；`auth status`、listen、图片上传已验证。
- 中文昵称使用 Cookie `_nk_` 原值，可能带编码；入站只做展示，不参与身份判断。
- 淘宝私信没有「按用户发起」接口；新会话只能从商品（`--item`）开始，或回复已有会话。

---

## 8. 升级 catbus 时的检查清单

1. 复核 `AGENTS.md` §6 / `src/core/schemas.ts` 的 `Message` / `Media` / `UserRef` 字段是否改名。
2. 复核 `msg send` 的 `--conversation` / `--item` / `--image` 是否仍在；`--to` / `--video` 是否仍被拒绝。
3. 复核退出码表；`RISK_CONTROL` 必须保持不可重试。
4. 跑 `node --test --test-force-exit packages/provider-catbus/tests/`；`fake-catbus-taobao.mjs` 是契约样本，升级后按新契约更新它。
5. 真机升级后把结果写回 [verification.md](../verification.md)，不要只改代码。

---

## 9. 来源

- catbus 仓库：<https://github.com/cv-cat/catbus>
- catbus 淘宝平台说明：<https://github.com/cv-cat/catbus/blob/master/docs/platforms/taobao.md>
- catbus 能力矩阵：<https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md>
- catbus 输出契约：<https://github.com/cv-cat/catbus/blob/master/docs/guide/output.md>
- 千牛场景之发送消息（系统通知，不是私信）：<https://open.m.taobao.com/docs/doc.htm?treeId=5&articleId=101681&docType=1>
- 千牛消息发送 `taobao.jindoucloud.message.send`：<https://developer.alibaba.com/docs/api.htm?apiId=22542>
- 千牛模板消息 `taobao.tpn.template.message.send`：<https://developer.alibaba.com/docs/api.htm?apiId=41814>
- 消息通道 `taobao.message.send`：<https://r.fuwu.taobao.com/docs/api.htm?source=search&apiId=50611>
- 旺旺旧接口说明：<https://open.m.taobao.com/docs/doc.htm?treeId=5&articleId=102464&docType=1>
- 打开旺旺聊天窗（客户端插件）：<https://jdy.tmall.com/doc/detail?tbpm=3&id=145>

---

## 10. 真机观察（2026-11-14，未达 L4）

- `catbus taobao auth status`：`logged_in:true`，账号 `tb3120248354`；`msg listen --duration 5s` 返回 `ok:true, error:null`。
- 真实卖家回复在浏览器/手机 App 可见，但 catbus `msg listen` 在多次重启、关闭浏览器后仍未输出任何消息；AllBot 入站 0 条。
- `e.tb.cn` 分享短链无法被 catbus `resolveItem` 展开；直连 `item.taobao.com` 商品页触发 `淘宝要求滑块验证`。
- 与闲鱼一致的现象：catbus 0.3.0 的 `msg listen` 会跳过 `contentType:8 sessionArouse`，淘宝真实新消息可能先以会话唤醒形式到达；闲鱼已用「IMPaas 唤醒 + `msg history`」补齐（`src/xianyu-im.js` / `xianyu-poll.js`），淘宝可复用同一思路。
- 账号侧：受控浏览器曾登录成另一账号，`unb` 与目标账号不匹配；纠正后仍无推送，排除消息源账号错误。
- **自研 IMPaaS 唤醒**：`src/taobao-im.js` 已实现 WSS `/reg` + `ackDiff` + 心跳 + 推送帧会话 ID 提取 + `msg history` 补拉，并有 4 条纯函数单测；真实运行时 token 接口 `mtop.taobao.login.token.get.h5` 对 Node `fetch` 返回 `FAIL_SYS_SESSION_EXPIRED`，而 catbus 自身 `auth status` 仍为 `logged_in:true`。说明 catbus 的浏览器指纹 HTTP 客户端能通过，Node 普通请求不能。
- 后续解决：token 改为调用 catbus 内部 `core/http.js` 的浏览器指纹 `HttpClient`（wreq），推送用 catbus `platforms/taobao/web/sign.js` 的 `decrypt` 解码；这两处是 catbus 内部实现，已固定 `catbus-cli 0.3.0`，升级前必须复核导出。
- **最终 L4（2026-11-14）**：账号 `tb569995425636`；唤醒收到加密推送 → 解码拿 cid → 让出连接 → `msg history` 入站「感激不尽」`4407499621815.PNM`；AllBot 出站「淘宝 AllBot 出站测试」返回 `4404465280199.PNM`。
- 早期失败证据：`output/artifacts/20261114-143604-taobao-l4-attempt/summary.md`；最终证据：`output/artifacts/20261114-153350-taobao-l4/summary.md`。
