# 企业微信应用（`wecom`）真机接入与 L4 验证手册

> 适用：个人单用户把企业微信「自建应用」接进 AllBot，成员给应用发消息后，在 Web 收件箱回复。
> 实现方式：**企业微信官方 HTTP API**，未使用第三方开源/RPA/抓包代码，也没有新增运行时依赖。
> 官方文档（唯一依据）：
> - 接收消息与事件（URL 验证、加密回调）：<https://developer.work.weixin.qq.com/document/path/90930>
> - 普通消息格式：<https://developer.work.weixin.qq.com/document/path/90239>
> - 事件格式：<https://developer.work.weixin.qq.com/document/path/90240>
> - 发送应用消息：<https://developer.work.weixin.qq.com/document/path/90236>
> - 上传临时素材：<https://developer.work.weixin.qq.com/document/path/90253>
> - 获取 access_token：<https://developer.work.weixin.qq.com/document/path/91039>
>
> 代码：`packages/provider-wecom/`；测试：`packages/provider-wecom/tests/provider-wecom.test.mjs`。

**当前状态（2026-11-14）**：已用真实企业微信成员完成 L4 往返——成员发「您好」→ AllBot 收件库；AllBot 回复「企业微信接入联调成功…」→ 成员确认收到。证据见 [output/artifacts/20261114-092649-wecom-l4/verification.md](../output/artifacts/20261114-092649-wecom-l4/verification.md)。当前公网回调是 cloudflared 临时隧道，长期运行需换成固定域名/服务器；出站首次因 `60020` 被拒，已把出口 IP `39.91.85.188` 加入企业可信 IP。

---

## 1. 先理解这条链路

```text
企业成员给自建应用发消息
  → 企业微信 POST 加密回调 XML（外层 ToUserName / AgentID / Encrypt）
  → AllBot 校验 msg_signature、解密、检查内层 AgentID、立即回 success
  → 解析 text/image/voice/video/location/link 为 AMS 段，写入收件箱
  → 页面回复 → gettoken → message/send（带 agentid、touser）
  → 图片/语音/视频/文件先调 media/upload 换 media_id
```

几个容易记错的点：

- 同一个 URL 要同时支持 **GET（验证 URL）** 和 **POST（接收消息）**。
- GET 验证要求 **1 秒内**返回解密后的 `echostr`；不能带引号、BOM、换行。
- POST 回调要求 **5 秒内**响应；官方超时会断开并重试，总共重试 3 次。AllBot 先验签解密、同步写库，再回 `success`。
- 回调外层 `AgentID` 是明文；真正可信的应用标识在**加密内层**，两层都会校验。
- `MsgType=event` 的事件回调（关注、菜单、通讯录变更等）当前直接忽略，不写收件箱。
- 只支持**单聊**：成员 × 应用。没有群聊入站；群发/群聊不是本渠道的目标。

---

## 2. 平台侧准备

1. 登录[企业微信管理后台](https://work.weixin.qq.com/)。
2. 进入「应用管理 → 应用 → 自建」，创建或选择一个自建应用。
3. 在应用详情页拿到：
   - **AgentId**：应用 ID，整数，例如 `1000002`。
   - **Secret**：应用 Secret，对应配置里的 `corpSecret`。
4. 在「我的企业 → 企业信息」拿到 **企业 ID（CorpID）**，形如 `ww...`。
5. 在应用详情页进入「接收消息 → 设置 API 接收」，填写：
   - **URL**：公网 HTTPS 回调地址，例如 `https://<你的域名>/wecom`。
   - **Token**：自定义字符串，≤32 位英文或数字。
   - **EncodingAESKey**：43 位英文或数字。
6. 确认要发消息的成员在应用的**可见范围**内；否则 `message/send` 会返回 `invaliduser`，全部无效时为 `81013`。
7. 如果企业开启了「企业可信 IP」，把 AllBot 所在机器的**公网出口 IP** 加入可信 IP；否则接口会报 `60020`。本机开发时出口 IP 可能随网络变化。

> 保存回调 URL 时企业微信会立刻发 GET 验证。保存成功说明 CorpID、Token、EncodingAESKey 三者匹配；失败先核对这三项，不要先改代码。

---

## 3. AllBot 配置

`allbot.config.json` 只保留需要接的渠道，字段如下：

```json
{
  "wecom": {
    "accounts": [
      {
        "id": "wecom-main",
        "corpId": "ww1234567890abcdef",
        "corpSecret": "自建应用 Secret",
        "agentId": "1000002",
        "token": "回调 Token",
        "encodingAesKey": "43 位 EncodingAESKey",
        "port": 8792,
        "path": "/wecom"
      }
    ]
  }
}
```

- 配置段名与 channel id 都是 **`wecom`**。
- `agentId` 建议写成字符串，实现会转成整数发给企业微信。
- `port`/`path` 是本机回调监听地址，默认示例为 `8792` / `/wecom`。
- 凭据只进 `allbot.config.json`；该文件已被 gitignore，不要写进文档、截图或日志。

启动：

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 显示 `wecom` 装配成功只代表代码注册成功，不等于真机可用；继续做第 4、5 步。

---

## 4. 公网回调

企业微信要求 HTTPS 回调。本机开发用 tunnel/反向代理把公网地址转到本机：

```text
https://<你的域名>/wecom  →  http://127.0.0.1:8792/wecom
```

在企业微信「应用 → 接收消息 → 设置 API 接收」里填上面的 HTTPS 地址并保存。保存时：

- AllBot 校验 `msg_signature`；
- 用 `EncodingAESKey` 解密 `echostr`，`receiveid` 必须是 `corpId`；
- 1 秒内返回明文。

保存成功后，用应用可见范围内的成员给应用发一条消息，观察收件箱。

---

## 5. L4 验证清单

完成以下每一步并留证据，才能把 `docs/verification.md` 里的 `wecom` 从 L2 改成 L4：

1. 用真实企业成员给自建应用发一条「文字」。
2. Web 收件箱出现该会话与消息，渠道显示「企业微信应用」。
3. 在页面回复一条文字，成员在企业微信里收到。
4. 再测一条图片（入站 + 出站）和一条文件或语音。
5. 测试链接段：页面发链接时，企业微信里应收到一条图文消息（`news`），标题/摘要/URL 正确。
6. 测试卡片段：带 `actions[].url` 的卡片应收到 `textcard`；没有 URL 的卡片应降级为文本，不应报错。
7. 发一条超过 2048 字节的文字，确认企业微信收到的是按字节拆分后的多条消息，中文/emoji 没有被截断。
8. 重启 AllBot 后再收一条消息，确认回调端口恢复、消息不重复。
9. 截图/日志放 `output/screenshots/<批次>/`、`output/artifacts/<批次>/`，更新 `docs/verification.md`。

> 「写了代码」「测试通过」都不等于 L4；必须真实账号收到并回复成功。

---

## 6. 已实现的加固点

- **URL 验证**：GET 校验 `msg_signature`，解密 `echostr`，明文返回；缺 Token/EncodingAESKey 时直接 500，不“放行”。
- **回调鉴权**：POST 校验 `msg_signature`；外层与内层 `AgentID` 都必须与配置一致；`MsgType=event` 直接忽略。
- **响应时间**：验签解密后同步写库，立即回 `success`，不等待自动回复。
- **Token**：`gettoken` 结果缓存到过期前 60 秒；`40001/40014/41001/42001/42007/42009` 自动强制刷新并重试一次。
- **文本**：按 UTF-8 字节切分到 ≤2048 字节，不破坏中文/emoji；分片中途失败标记 `outcomeKnown=false`，避免 Outbox 重试重复投递已成功的分片。
- **限流**：`45009`、`45033`、`-1` 可重试；`40003` 等参数错误不可重试。
- **媒体**：发送前调 `media/upload` 换 `media_id`；官方限制为图片 JPG/PNG ≤10 MB、语音 AMR ≤2 MB、视频 MP4 ≤10 MB、文件 ≤20 MB。非 JPG/PNG 的图片、非 AMR 的语音、非 MP4 的视频会**按文件发送**，不直接失败。
- **链接/卡片**：`link` 段发 `news` 图文消息，带 `thumbnail` 时写入 `picurl`；`card` 段发 `textcard`，必须有 `http(s)` URL，否则降级为文本；标题/摘要按官方的 128/512 字节上限截断。
- **入站映射**：`text/image/voice/video/location/link/file` 转 AMS；视频保留 `ThumbMediaId`，链接保留 `PicUrl` 缩略图；未知类型标记为 `unsupported`，不丢消息也不伪装。
- **媒体有效期**：临时素材 `media_id` 只有 3 天；过期后发送会报 `40007`，需要重新上传。

---

## 7. 已知限制

- **只支持单聊**。自建应用没有群聊入站；群聊/群发不在本渠道范围。
- **入站语音/视频/文件暂不能在页面直接播放或下载**。这些消息只有 `MediaId`，需要通过 `media/get` 换取临时素材；当前 Web 收件箱只直接渲染 URL 型媒体（图片 `PicUrl`）。这是系统级媒体代理的缺口，不是 wecom 独有；需要时另开一轮加 `media/get` 代理。
- **图片 `PicUrl` 和 `MediaId` 有有效期**，长期存档要尽快下载。
- **企业可信 IP**：开启后必须配置公网出口 IP，否则 `60020`。
- **回调必须公网 HTTPS**；本地只能靠 tunnel/反向代理。
- **文本上限 2048 字节**：实现会自动拆成多条，不保证原子性；分片中途失败会标记结果未知。

---

## 8. 常见错误

| 现象 / 错误码 | 原因 | 处理 |
|---|---|---|
| 保存回调 URL 失败 | Token / EncodingAESKey / CorpID 不匹配，或返回内容带引号/换行 | 核对三项；确认 GET 返回纯明文 |
| 回调 200 但收件箱没有消息 | 内外层 `AgentID` 与配置不一致、签名错误、或消息是 `event` | 看 AllBot 日志与回调 URL 参数；确认配置的 `agentId` |
| `60020` | 企业开启了可信 IP，但当前出口 IP 不在列表 | 把服务器公网出口 IP 加入企业可信 IP |
| `40003 invalid userid` | `touser` 不是有效成员 ID，或成员不在应用可见范围 | 用成员 UserID，不要用姓名/手机号；检查可见范围 |
| `81013` | 全部接收人无效 | 同 `40003` |
| `45009 / 45033` | 接口频率/并发限制 | 实现会自动重试；不要高频发送 |
| `40014 / 42001` | access_token 无效/过期 | 实现会自动刷新重试；仍失败查 Secret |
| `40007 invalid media_id` | 临时素材超过 3 天，或 media_id 属于别的企业 | 重新上传 |
| 语音/图片发不出去 | 语音只支持 AMR；图片只支持 JPG/PNG | 实现会降级为文件；也可先转格式 |
| 卡片发不出去 | `textcard` 必须有 `http(s)` URL | 给卡片 `actions` 配 URL；否则会自动降级为文本 |
| 成员收不到应用消息 | 成员不在应用可见范围，或应用被停用 | 检查应用可见范围与状态 |

---

## 9. 维护与来源

- 本渠道**没有复制任何第三方代码**；字段、限制和流程全部来自上面的企业微信官方文档。
- 行为对照过的参考项目（**未引用代码、未新增依赖**，仅用于核对官方行为）：
  - 腾讯官方团队 `WecomTeam/aibot-node-sdk`：<https://github.com/WecomTeam/aibot-node-sdk>（智能机器人 WebSocket SDK，不是自建应用回调，未使用）
  - 官方加解密库 `@wecom/crypto`：<https://www.npmjs.com/package/@wecom/crypto>（MIT；本项目按官方文档自行实现 `packages/shared/wecom-crypto.js`，未引入依赖）
  - 社区自建应用适配器（仅作行为对照，许可未逐一核实，未复制）：
    - `@zhin.js/adapter-wecom`：<https://www.npmjs.com/package/@zhin.js/adapter-wecom>
    - `@onebots/adapter-wecom`：<https://www.npmjs.com/package/@onebots/adapter-wecom>
    - `@agentor/chat-wecom`：<https://www.npmjs.com/package/@agentor/chat-wecom>
    - `dsh-im-wecom`：<https://www.npmjs.com/package/dsh-im-wecom>
- 如果后续要参考/引入任何开源实现，必须在本节登记项目地址、许可证和用途；AGPL/GPL/无许可项目只能进程外调用或只借设计。
- 修改字段或流程前先对照官方文档；拿不准时按 `AGENTS.md` 第 7 节讨论，不要硬编码未核实端点。
