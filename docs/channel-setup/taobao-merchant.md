# 淘宝商家（官方开放平台）`taobao_merchant` 接入

> 状态：**L1（代码就绪、待真机）**。契约测试与假平台已完成，尚未用真实淘宝商家应用验证；完成真实店铺探测与订单增量同步后再升等级。
> 事实源：渠道状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)，复用登记见 [reuse-registry.md](../reuse-registry.md)。

## 1. 这是什么

- **定位**：走淘宝开放平台（`open.taobao.com`）**官方 API** 的商家经营数据渠道。
- **能做什么**：
  - 用 `taobao.shop.get` 做账号鉴权探测与店铺信息展示；
  - 用 `taobao.trades.sold.increment.get` 按修改时间增量轮询已卖出订单，把新订单/状态变化映射成 AMS `card` 系统消息，进入 AllBot 收件箱；
  - 账号页支持表单绑定、状态检测与解绑。
- **明确不能做什么**：
  - 官方 FAQ 明确「平台未开放客服消息收发类接口，无法获取千牛客服聊天对话信息，不支持第三方系统双向对接旺旺」；本渠道**不接收、也不发送买家私信**，出站会返回 `UNSUPPORTED_CAPABILITY`。
  - 需要买家私信收发请继续使用现有 `taobao`（catbus + 自研 IMPaaS 唤醒）渠道；两者是独立渠道，互不替代。
  - 旺旺聊天消息服务是邀约制，一期仅向已有权限的老应用开放，当前不支持新用户自助申请；本 provider 不实现未公开的邀约接口。

协议取证与官方来源见 [research/taobao-tmall-official-api.md](../research/taobao-tmall-official-api.md)。

## 2. 要创建什么、在哪创建

1. 在 [淘宝开放平台](https://open.taobao.com/) 以**企业主体**入驻并绑定企业实名支付宝账号。
2. 身份二选一：
   - **自研商家**：仅限天猫卖家；淘宝集市卖家官方不支持自研接入，需走服务市场或 ISV。
   - **ISV 服务商**：上架应用由商家订购，按应用类目申请权限包。
3. 创建应用后，申请店铺信息与订单相关权限；通过 OAuth 2.0 授权店铺，拿到 `session`（即配置里的 `sessionKey`）。
4. 记录应用的 `AppKey`、`AppSecret`、`SessionKey` 与店铺主账号昵称 `sellerNick`。
5. **注意**：官方说明订单、商品、库存、物流、退款等敏感接口需在**聚石塔** ECS 内调用；本 provider 从本机直接请求网关，真机接入前需按控制台权限确认是否允许塔外调用，或把 AllBot 部署在聚石塔内。

## 3. 配置

字段契约以根目录 `allbot.config.example.json` 为准；真实凭据只写进 `allbot.config.json`（已 gitignore）。

```json
{
  "taobaoMerchant": {
    "accounts": [{
      "id": "taobao-merchant-main",
      "appKey": "<TAOBAO_APP_KEY>",
      "appSecret": "<TAOBAO_APP_SECRET>",
      "sessionKey": "<OAUTH_SESSION_KEY>",
      "sellerNick": "<店铺主账号昵称，可选>",
      "gateway": "https://eco.taobao.com/router/rest",
      "signMethod": "md5",
      "pollIntervalMs": 30000,
      "lookbackMinutes": 60,
      "overlapSeconds": 120
    }]
  }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | AllBot 账号 ID；建议 `taobao-merchant-main`。 |
| `appKey` / `appSecret` | 是 | 开放平台应用凭据；`AppSecret` 用于 TOP 签名，绝不入库或外发。 |
| `sessionKey` | 是 | OAuth 授权后的 `session`；店铺类接口需要它。 |
| `sellerNick` | 否 | `taobao.shop.get` 的 `nick` 参数；不填则使用授权会话对应店铺。 |
| `gateway` | 否 | 默认 `https://eco.taobao.com/router/rest`。 |
| `signMethod` | 否 | `md5`（默认）、`hmac` / `hmac-md5`、`hmac-sha256`。 |
| `pollIntervalMs` | 否 | 订单增量轮询间隔，默认 30000。 |
| `lookbackMinutes` | 否 | 首次启动回看分钟数，默认 60，最大 1440。 |
| `overlapSeconds` | 否 | 每次轮询向前重叠秒数，避免平台写入延迟漏单，默认 120。 |

## 4. 页面绑定

- 左侧「渠道账号」→「淘宝商家（官方开放平台）」→ 表单填写：
  - `AppKey`、`AppSecret`、`SessionKey`（首次必填，重新登录可留空沿用已保存值）；
  - `店铺主账号昵称`（可选）、`网关地址`（可选）。
- 提交时先调用 `taobao.shop.get` 探测；成功后由服务端写回 `taobaoMerchant.accounts` 并热加载。
- 状态检测：`online` 显示店铺名；会话失效返回 `expired`；网络失败返回 `offline`。

## 5. 消息映射与限制

- **订单 → AMS**：
  - `messageId` 使用 `tid:modified`（均来自平台字段；`modified` 变化表示订单状态更新，产生新卡片；无 `modified` 时退回 `tid`；无 `tid` 的订单拒收，不伪造 ID）。
  - 会话按买家聚合：`sessionId` 优先 `buyer_open_uid`，其次 `buyer_nick`，都没有时 `order:<tid>`；`messageType=dm`。
  - 方向 `system`；内容为单个 AMS `card` 段，`fallbackText` 为可读摘要，`blocks` 列出订单号/状态/金额/买家/商品/运单号。
  - 时间字段按 GMT+8 解析后写 `occurredAt`。
- **出站**：明确返回 `UNSUPPORTED_CAPABILITY`，`retryable=false`；不把订单通知伪装成可回复会话。
- **媒体**：入站/出站媒体均为空。
- **初始追溯**：首次启动回看 `lookbackMinutes`；多个 30 分钟窗口分页拉取（每页 50，最多 20 页），轮询结果依赖 `messageId` 幂等去重。
- **平台差异**：`fields` 默认请求 `tid,status,created,modified,payment,total_fee,buyer_nick,buyer_open_uid,orders,out_sid,logistics_company`；账号级 `tradeFields` 可覆盖以匹配控制台实际权限字段。
- **未核实**：真实店铺字段名、`trades.sold.increment.get` 时间窗口上限、频控与聚石塔调用限制，均需真实应用复核。

## 6. 验证

```bash
# L1 契约测试（假平台，不碰网络与真实凭据）
node --test --test-force-exit packages/provider-taobao-merchant/tests/provider-taobao-merchant.test.mjs

# 真实环境（拿到淘宝商家开放平台应用后）
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

真实 L4 验收目标为：账号状态探测显示店铺名、真实订单变化进入收件箱并落成 AMS `card`、重复轮询不重复入库；**不包含**买家私信收发，因为在官方接口层面不存在该能力。
