# `wecom` — 企业微信应用

> 状态：✅ L4（2026-11-14 真实企业成员收发）
> 方式：official ｜ 风险：none ｜ 配置段：`wecom`
> 完整步骤：[l4-wecom-runbook.md](../l4-wecom-runbook.md)

## 1. 创建什么

在企业微信管理后台创建一个**自建应用**，让成员给应用发消息。需要企业微信企业、自建应用、应用可见范围；公网 HTTPS 回调。

## 2. 在哪里创建

1. 登录 [企业微信管理后台](https://work.weixin.qq.com/)。
2. 「我的企业 → 企业信息」拿 **CorpID**。
3. 「应用管理 → 应用 → 自建」创建应用，拿：
   - **AgentId**
   - **Secret**（应用 Secret）
4. 应用详情 →「接收消息 → 设置 API 接收」：
   - URL：`https://<域名>/wecom`
   - Token / EncodingAESKey（自定义/生成）
5. 把要发消息的成员加入应用**可见范围**。
6. 如企业开启「企业可信 IP」，把运行 AllBot 的公网出口 IP 加进去，否则报 `60020`。

## 3. 配置

```json
{
  "wecom": {
    "accounts": [{
      "id": "wecom-main",
      "corpId": "ww...",
      "corpSecret": "自建应用 Secret",
      "agentId": "1000002",
      "token": "回调 Token",
      "encodingAesKey": "43 位 EncodingAESKey",
      "port": 8792,
      "path": "/wecom"
    }]
  }
}
```

## 4. 启动与回调

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

公网 `https://<域名>/wecom` 反代到 `http://127.0.0.1:8792/wecom`。同一 URL 要同时支持 GET（URL 验证）和 POST（消息回调）；GET 必须 1 秒内返回明文 `echostr`，POST 5 秒内响应。

## 5. 注意

- 只支持单聊（成员 × 应用）；事件回调忽略。
- 文本超过 2048 字节会自动拆分。
- 媒体先上传换 `media_id`，临时素材 3 天有效。
- 官方文档：[接收消息](https://developer.work.weixin.qq.com/document/path/90930)、[发送应用消息](https://developer.work.weixin.qq.com/document/path/90236)。
