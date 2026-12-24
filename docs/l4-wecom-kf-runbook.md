# 微信客服（`wecom_kf`）真机接入与 L4 验证手册

> 适用：个人单用户把企业微信「微信客服」接进 AllBot，收到客户消息并在 Web 收件箱回复。
> 实现方式：**企业微信官方 HTTP API**，未使用第三方开源/RPA/抓包代码。
> 官方文档（唯一依据）：
> - 接收消息和事件：<https://developer.work.weixin.qq.com/document/path/94670>
> - 发送消息：<https://developer.work.weixin.qq.com/document/path/96427>
> - 上传临时素材：<https://developer.work.weixin.qq.com/document/path/90253>
> - 获取临时素材：<https://developer.work.weixin.qq.com/document/path/96486>
> - 回调 URL 验证与接收事件：<https://developer.work.weixin.qq.com/document/path/90930>
>
> 代码：`packages/provider-wecom-kf/`；测试：`packages/provider-wecom-kf/tests/`。

---

## 0. 验证状态

- **2026-11-13：L4 通过。** 真实微信客户发送「弄好」→ AllBot 入库；AllBot 回复「收到，微信客服接入测试成功」→ 客户微信收到。
- 证据：[verification.md](../output/artifacts/20261113-190315-wecom-kf-l4/verification.md)（机器可读：`evidence.json`）。
- 本次使用 `robot007` 客服账号（`open_kfid=wkCV28bQAAXk0lJMhSLA2PzIY3M8Lmvw`）；回调通过临时 localtunnel 验证，长期使用需换成稳定的公网 HTTPS 地址。

---

## 1. 先理解这条链路

```text
客户在微信里发消息
  → 企业微信推送 kf_msg_or_event 回调（只有 Token + OpenKfId，没有正文）
  → AllBot 验签、解密、立即回 200
  → AllBot 带回调 Token 调 sync_msg 拉取正文
  → 只保留 origin=3（客户发送）的消息进收件箱
  → 页面回复 → send_msg（文本/图片/语音/视频/文件/位置/链接）
```

几个容易记错的点：

- 回调 Token **10 分钟内有效**，`sync_msg` 能拉**最近 3 天**的消息。
- `origin=3` 才是客户；`5` 是接待人员，`4` 是系统事件。AllBot 只转 `3`。
- `sync_msg` 的 `has_more=1` 时 `msg_list` 可能为空，不能拿空列表判断结束。
- 回复窗口：客户主动发消息后 **48 小时 / 5 条**；客户再发消息会重置。
- 由于 2023-12-01 起系统应用 secret 不再可用，`corpSecret` 必须填**微信客服 Secret**。

---

## 2. 平台侧准备

1. 登录[企业微信管理后台](https://work.weixin.qq.com/)。
2. 进入「应用管理 → 微信客服」，创建或选择一个客服账号，记下 **客服账号 ID**（形如 `wk...`，即 `openKfId`）。
3. 进入「微信客服 → 开发配置」，拿到：
   - **Secret**：微信客服专用 Secret，不是通讯录/外部联系人 Secret。
   - **Token**：自定义字符串，≤32 位英文或数字。
   - **EncodingAESKey**：43 位。
4. 确认「可调用接口的应用」已包含当前自建应用；接待人员在该应用可见范围内（否则可能报 `60030`）。
5. 客服账号的接待方式设为「API 管理」或允许 API 收发；否则可能出现回调正常但 `sync_msg` 拉不到消息。

---

## 3. AllBot 配置

`allbot.config.json` 只保留需要接的渠道，字段如下：

```json
{
  "wecomKf": {
    "accounts": [
      {
        "id": "wecom-kf-main",
        "corpId": "ww1234567890abcdef",
        "corpSecret": "微信客服 Secret",
        "token": "回调 Token",
        "encodingAesKey": "43 位 EncodingAESKey",
        "openKfId": "wk1234567890abcdef",
        "port": 8790,
        "path": "/wecom-kf"
      }
    ]
  }
}
```

- 配置段名是 **`wecomKf`**（驼峰），channel id 是 `wecom_kf`（下划线）。
- `corpSecret` 也可写成 `secret`；实现两者都认，推荐用 `corpSecret` 与示例保持一致。
- `port`/`path` 是本机回调监听地址，默认 `8790` / `/wecom-kf`。
- 凭据只进 `allbot.config.json`；该文件已被 gitignore，不要写进文档、截图或日志。

启动：

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 里 `wecom_kf` 应显示为代码装配成功；这仍不等于真机可用，继续做第 4、5 步。

---

## 4. 公网回调

企业微信要求 HTTPS 回调。本机开发用 tunnel/反向代理把公网地址转到本机：

```text
https://<你的域名>/wecom-kf  →  http://127.0.0.1:8790/wecom-kf
```

在企业微信「微信客服 → 开发配置 → 接收消息服务器配置」里填上面的 HTTPS 地址，保存时企业微信会发 `GET` 验证：

- AllBot 校验 `msg_signature`；
- 解密 `echostr`；
- 1 秒内返回明文，不带引号、BOM、换行。

保存成功说明 Token / EncodingAESKey / CorpID 三者都对。若失败，先查这三项，不要先改代码。

---

## 5. L4 验证清单

完成以下每一步并留证据，才能把 `docs/verification.md` 里的 `wecom_kf` 从 L2 改成 L4：

1. 用真实微信客户给客服账号发一条「文字」。
2. Web 收件箱出现该会话与消息，渠道显示「微信客服」。
3. 在页面回复一条文字，微信客户收到。
4. 再测一条图片（入站 + 出站）和一条文件或语音。
5. 页面回复一条链接时，必须带缩略图；没有缩略图会被明确拒绝（官方要求 `thumb_media_id`）。
6. 重启 AllBot 后再收一条消息，确认游标从 SQLite `sync_cursors` 继续，没有重复或漏拉。
7. 截图/日志放 `output/screenshots/<批次>/`、`output/artifacts/<批次>/`，更新 `docs/verification.md`。

> 「写了代码」「测试通过」都不等于 L4；必须真实账号收到并回复成功。

---

## 6. 已实现的加固点

- **Token**：`gettoken` 结果缓存到过期前 60 秒；并发请求单飞；`40014/42001/41001` 自动强制刷新并重试一次。
- **游标**：按 `wecom_kf|<accountId>|<openKfId>` 持久化到 SQLite `sync_cursors`，重启不丢；同一客服账号的并发回调串行拉取，避免游标回退。
- **文本**：按 UTF-8 字节切分到 ≤2048 字节，不破坏 emoji/中文。
- **幂等**：出站 `send_msg` 带 `msgid`，由 Outbox 幂等键哈希生成，重试不会重复发；同一批分片各自唯一。
- **link**：先上传 `segment.thumbnail` 为图片素材，再发 `thumb_media_id`；官方要求，不能再用旧的 `pic_url` 字段。
- **媒体**：上传前按官方上限校验（图片/视频 10 MB、语音 2 MB、文件 20 MB）。
- **入站**：`text/image/voice/video/file/location/link` 转 AMS；名片/小程序/菜单/商品/订单/合并转发等标记为 `unsupported`，不丢消息也不伪装。
- **会话**：`sessionId=external_userid`，`threadId=open_kfid`；回复时优先使用会话的 `open_kfid`。

---

## 7. 常见错误

| 现象 / 错误码 | 原因 | 处理 |
|---|---|---|
| 保存回调 URL 失败 | Token / EncodingAESKey / CorpID 不匹配，或返回内容带引号/换行 | 核对三项；确认 GET 返回纯明文 |
| 回调 200 但收不到消息 | 客服账号没有「API 管理」、接待人员不在应用可见范围 | 检查客服账号接待方式与可见范围 |
| `95000 invalid open_kfid` | `openKfId` 填错、用了 CorpID，或请求方法不对 | 填客服账号 ID；`sync_msg` 必须 POST |
| `60030` | 接待人员不在应用可见范围 | 在应用可见范围里加入接待人员 |
| `40007 invalid media_id` | 素材超过 3 天过期，或 media_id 属于别的企业 | 重新上传；临时素材有效期 3 天 |
| `45009` | 接口频率限制 | 自动可重试；不要高频轮询 |
| `40014/42001` | access_token 无效/过期 | 实现已自动刷新重试；仍失败查 Secret |
| `sync_msg` 一直空列表 | 回调 Token 用错（用了验证 Token 而非事件 Token）、账号未开启 API 管理、或官方已知延迟 | 用回调内层 XML 的 `Token`；稍后重试 |
| 语音发不出去 | 微信客服语音只支持 AMR | 转 AMR；不要发 MP3 |
| 链接发不出去 | 缺 `thumb_media_id` | 给 `segment.thumbnail` 提供图片 URL/uploadId |
| 超过 48 小时回复失败 | 回复窗口关闭 | 等客户再发消息；官方不允许主动触达 |

---

## 8. 已知限制

- 入站图片/语音/视频/文件以平台 `media_id` 保存（AMS `native` 媒体），Web 页面显示占位；要直接预览需要再实现 `GET /cgi-bin/media/get` 下载并落本机媒体目录。当前所有渠道统一采用 `native` 引用，不是 `wecom_kf` 独有。
- `send_msg` 返回成功只代表平台已受理；官方后续可能推送 `msg_send_fail` 事件（`origin=4`）。当前实现不把失败事件反写 Outbox，页面看到的「已提交」不等于客户一定收到。
- 不支持主动触达：只能回复客户最近 48 小时内发起的会话，且最多 5 条。
- 语音只支持 AMR；链接必须带缩略图；这些是官方限制，不是实现缺陷。

## 9. 维护与来源

- 本渠道**没有复制任何第三方代码**，字段、限制和流程全部来自上面的企业微信官方文档。
- 如果后续参考开源实现，必须在本节登记项目地址、许可证和用途；AGPL/GPL/无许可项目只能进程外调用或只借设计。
- 修改字段或流程前先对照官方文档；拿不准时按 `AGENTS.md` 第 7 节讨论，不要硬编码未核实端点。
