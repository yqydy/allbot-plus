# 企业微信应用（`wecom`）接入配置

> 状态：✅ L4 真机。实现方式：企业微信官方 HTTP 回调 + `message/send`，零第三方运行时依赖。
> 复用评估：官方无面向自建应用的 Node 服务端 SDK；保持自研 raw HTTP，`@wecom/crypto` 1.0.1（MIT）未引入，详见 [reuse-registry.md](../reuse-registry.md) §3.1。
> 详细手册：[l4-wecom-runbook.md](../l4-wecom-runbook.md)；L4 证据：[20261114-092649-wecom-l4](../../output/artifacts/20261114-092649-wecom-l4/verification.md)。

## 1. 要创建什么

一个 **企业微信自建应用**，让企业成员可以给应用发消息。

## 2. 在哪创建

1. 打开 [企业微信管理后台](https://work.weixin.qq.com/)，登录管理员账号。
2. 进入「应用管理」→「应用」→「自建」→ 创建应用。
3. 在应用详情拿到 **AgentId** 和 **Secret**。
4. 在「我的企业」→「企业信息」拿到 **企业ID（CorpID）**。
5. 进入应用 →「接收消息」→「设置API接收」，填：
   - **URL**：`https://<你的公网域名>/wecom`
   - **Token**：自定义字符串（≤32 位英文/数字）
   - **EncodingAESKey**：43 位（可点随机获取）
6. 把测试成员加入应用「可见范围」。
7. 如果企业开启了「企业可信IP」，把运行 AllBot 的机器**公网出口 IP** 加进去，否则 `message/send` 会报 `60020`。

## 3. 要拿到的值

| 配置字段 | 填什么 | 在哪 |
|---|---|---|
| `corpId` | 企业ID，形如 `ww...` | 我的企业 → 企业信息 |
| `corpSecret` | 应用 Secret | 应用详情 → Secret |
| `agentId` | 应用 AgentId（整数） | 应用详情 → AgentId |
| `token` | 回调 Token | 应用 → 接收消息 → 设置API接收 |
| `encodingAesKey` | 43 位 EncodingAESKey | 同上 |

## 4. AllBot 配置

```json
{
  "wecom": {
    "accounts": [
      {
        "id": "wecom-main",
        "corpId": "ww...",
        "corpSecret": "应用 Secret",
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

- 配置段名与 channel id 都是 `wecom`。
- `port` / `path` 是本机回调监听地址，示例 `8792` / `/wecom`。
- 真实凭据只写 `allbot.config.json`，该文件已 gitignore。

### 4.1 页面内绑定 / 重新登录

页面「渠道账号 → 企业微信应用」可以不用手改配置文件：

- **首次绑定**：`corpId`、`corpSecret`、`agentId`、`token`、`encodingAesKey` 五项必填；`port`/`path` 可选，默认 `8792` / `/wecom`。
- **重新登录已有账号**：上面五项都可以留空，留空沿用已保存值；只填要修改的字段即可。提示文案为「已保存，留空沿用」。
- 留空不会清空已保存的 Secret/Token；只有填写了才替换。
- 提交时会先用最终凭据调 `gettoken` 验证，验证通过才写回配置；失败不会覆盖旧配置。

## 5. 回调与启动

企业微信要求 HTTPS 回调。本机开发用 tunnel/反向代理：

```text
https://<你的域名>/wecom  →  http://127.0.0.1:8792/wecom
```

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

保存回调 URL 时企业微信会发 GET 验证；服务必须先启动。

## 6. 验证

1. 成员给应用发一条文字 → 页面收件箱出现会话。
2. 页面回复 → 成员收到。
3. 再测图片/文件/链接/卡片（可选）。

## 7. 限制与常见错误

- 只支持单聊；没有群聊入站。
- 文本上限 2048 字节，实现自动分片。
- 媒体：图片 JPG/PNG ≤10 MB、语音 AMR ≤2 MB、视频 MP4 ≤10 MB、文件 ≤20 MB；其他格式按文件发送。
- `60020`：企业可信 IP 未配置或出口 IP 变了。
- `40003`：成员不在应用可见范围，或 UserID 不对。
- `45009/45033`：频率/并发限制，可重试。
- 入站语音/视频/文件会下载到本机媒体目录（`uploadId`），网页可直接读取；下载失败时保留 `media_id` 占位。
- ⛔ 长期运行需要固定公网 HTTPS（域名/服务器）；临时隧道重启后回调 URL 会失效，只影响入站。

## 8. 官方文档

- 接收消息与事件：<https://developer.work.weixin.qq.com/document/path/90930>
- 普通消息格式：<https://developer.work.weixin.qq.com/document/path/90239>
- 发送应用消息：<https://developer.work.weixin.qq.com/document/path/90236>
- 上传临时素材：<https://developer.work.weixin.qq.com/document/path/90253>
- 获取 access_token：<https://developer.work.weixin.qq.com/document/path/91039>
