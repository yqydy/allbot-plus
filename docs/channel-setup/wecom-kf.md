# 微信客服（`wecom_kf`）接入配置

> 状态：✅ L4 真机。实现方式：企业微信官方「微信客服」API，零第三方运行时依赖。
> 复用评估：官方无 Node 服务端 SDK；保持自研 raw HTTP，`@wecom/crypto` 1.0.1（MIT）未引入，详见 [reuse-registry.md](../reuse-registry.md) §3.1。
> 详细手册：[l4-wecom-kf-runbook.md](../l4-wecom-kf-runbook.md)；L4 证据：[output/artifacts/20261113-190315-wecom-kf-l4/verification.md](../../output/artifacts/20261113-190315-wecom-kf-l4/verification.md)。

## 1. 要创建什么

一个 **企业微信「微信客服」客服账号**，并让自建应用有调用微信客服接口的权限。

## 2. 在哪创建

1. 打开 [企业微信管理后台](https://work.weixin.qq.com/)。
2. 进入「应用管理」→「微信客服」，创建或选择一个客服账号，记下 **客服账号 ID**（形如 `wk...`，即 `openKfId`）。
3. 进入「微信客服」→「开发配置」，拿到：
   - **Secret**：微信客服专用 Secret（不是通讯录/外部联系人 Secret）
   - **Token**：自定义字符串，≤32 位英文/数字
   - **EncodingAESKey**：43 位
4. 确认「可调用接口的应用」包含当前自建应用；接待人员在该应用可见范围内。
5. 客服账号的接待方式设为「API 管理」或允许 API 收发。

## 3. 要拿到的值

| 配置字段 | 填什么 | 在哪 |
|---|---|---|
| `corpId` | 企业ID | 我的企业 → 企业信息 |
| `corpSecret` | 微信客服专用 Secret | 微信客服 → 开发配置 |
| `token` | 回调 Token | 微信客服 → 开发配置 |
| `encodingAesKey` | 43 位 EncodingAESKey | 微信客服 → 开发配置 |
| `openKfId` | 客服账号 ID（`wk...`） | 微信客服 → 客服账号 |

## 4. AllBot 配置

配置段名是 **`wecomKf`**（驼峰），channel id 是 `wecom_kf`（下划线）。

```json
{
  "wecomKf": {
    "accounts": [
      {
        "id": "wecom-kf-main",
        "corpId": "ww...",
        "corpSecret": "微信客服 Secret",
        "token": "回调 Token",
        "encodingAesKey": "43 位 EncodingAESKey",
        "openKfId": "wk...",
        "port": 8790,
        "path": "/wecom-kf"
      }
    ]
  }
}
```

### 4.1 页面内绑定 / 重新登录

页面「渠道账号 → 微信客服」可以不用手改配置文件：

- **首次绑定**：`corpId`、`corpSecret`、`openKfId`、`token`、`encodingAesKey` 五项必填；`port`/`path` 可选，默认 `8790` / `/wecom-kf`。
- **重新登录已有账号**：上面五项都可以留空，留空沿用已保存值；只填要修改的字段即可。提示文案为「已保存，留空沿用」。
- 留空不会清空已保存的 Secret/Token；只有填写了才替换。
- 提交时会先用最终凭据调 `gettoken` 验证，验证通过才写回配置；失败不会覆盖旧配置。

## 5. 回调与启动

```text
https://<你的域名>/wecom-kf  →  http://127.0.0.1:8790/wecom-kf
```

在企业微信「微信客服 → 开发配置 → 接收消息服务器配置」填这个 HTTPS 地址。

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

## 6. 验证

1. 用真实微信客户给客服账号发一条文字。
2. 页面收件箱出现该会话与消息。
3. 页面回复，客户微信收到。
4. 再测图片/文件/语音（可选）。

## 7. 限制与常见错误

- 回调只给 `Token/OpenKfId`，正文要再调 `sync_msg` 拉取；实现已按「先回 200 再异步拉」处理。
- 只转 `origin=3`（客户发送）；`5` 是接待人员，`4` 是系统事件。
- 48 小时/5 条回复窗口；客户再发消息会重置。
- 2023-12-01 起系统应用 Secret 不再可用，`corpSecret` 必须填微信客服专用 Secret。
- `60030`：接待人员不在应用可见范围。
- `40007`：临时素材过期（3 天）。
- ⛔ 长期运行需要固定公网 HTTPS（域名/服务器）；临时隧道重启后回调 URL 会失效，只影响入站。

## 8. 官方文档

- 接收消息和事件：<https://developer.work.weixin.qq.com/document/path/94670>
- 发送消息：<https://developer.work.weixin.qq.com/document/path/96427>
- 上传临时素材：<https://developer.work.weixin.qq.com/document/path/90253>
- 获取临时素材：<https://developer.work.weixin.qq.com/document/path/96486>
- 回调 URL 验证：<https://developer.work.weixin.qq.com/document/path/90930>
