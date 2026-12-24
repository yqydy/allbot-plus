# `wecom_kf` — 微信客服

> 状态：✅ L4（2026-11-13 真实微信客户收发）
> 方式：official ｜ 风险：none ｜ 配置段：`wecomKf`（注意驼峰）
> 完整步骤：[l4-wecom-kf-runbook.md](../l4-wecom-kf-runbook.md)

## 1. 创建什么

在企业微信里开通「微信客服」，创建一个客服账号，并配置接收消息服务器。需要企业微信企业、至少一个客服账号、可被客户添加的客服入口。

## 2. 在哪里创建

1. 登录 [企业微信管理后台](https://work.weixin.qq.com/)。
2. 「我的企业 → 企业信息」拿 **CorpID**（`ww...`）。
3. 「应用管理 → 微信客服」创建/选择客服账号，记下 **客服账号 ID**（`wk...`，即 `openKfId`）。
4. 「微信客服 → 开发配置」拿：
   - **Secret**（微信客服专用 Secret，不是通讯录 Secret）
   - **Token**
   - **EncodingAESKey**（43 位）
5. 客服账号接待方式设为「API 管理」；接待人员加入应用可见范围。
6. 公网 HTTPS 回调指向 `/wecom-kf`（本机默认端口 8790）。

## 3. 配置

```json
{
  "wecomKf": {
    "accounts": [{
      "id": "wecom-kf-main",
      "corpId": "ww...",
      "corpSecret": "微信客服 Secret",
      "token": "回调 Token",
      "encodingAesKey": "43 位 EncodingAESKey",
      "openKfId": "wk...",
      "port": 8790,
      "path": "/wecom-kf"
    }]
  }
}
```

## 4. 启动与回调

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

把公网 `https://<域名>/wecom-kf` 反代到 `http://127.0.0.1:8790/wecom-kf`，在企业微信「微信客服 → 开发配置 → 接收消息服务器配置」保存。保存时平台会发 GET 验证，必须 1 秒内返回解密后的 `echostr`。

## 5. 注意

- 只转 `origin=3`（客户消息）；`5` 是接待人员，`4` 是系统事件。
- 回复窗口：客户消息后 48 小时/5 条。
- `sync_msg` 能拉最近 3 天；回调 Token 10 分钟有效。
- 语音只支持 AMR；链接必须带缩略图。
- 官方文档：[接收消息](https://developer.work.weixin.qq.com/document/path/94670)、[发送消息](https://developer.work.weixin.qq.com/document/path/96427)。
