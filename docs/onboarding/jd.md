# `jd` — 京东咚咚

> 状态：✅ L4 真机（2026-11-14）｜ 方式：cli ｜ 风险：**high**
> 配置段：`catbus` ｜ 上游：[cv-cat/catbus](https://github.com/cv-cat/catbus)（MIT，只做外部可执行文件）
> 官方 API 对照与资质要求：[research/jd-catbus-msg-contract.md](../research/jd-catbus-msg-contract.md)

## 1. 创建什么

不需要创建机器人。需要一个**京东买家账号**、本机 catbus、以及 catbus 的京东登录态。

> catbus 是**买家侧咚咚**：会话 id 是商家 `venderId`，回复回到该商家客服；它不是商家客服工作台。

## 2. 在哪里创建/登录

1. 按 [catbus README](https://github.com/cv-cat/catbus) 安装 `catbus`。
2. `catbus jd auth login` 扫码/短信/Cookie 登录京东账号。
3. 登录态在 catbus 数据目录（默认 `~/.catbus/`），AllBot 不保存。

## 3. 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "jd-main", "platform": "jd", "account": "default", "selfId": "<可选：咚咚 pin>" }
    ]
  }
}
```

`selfId` 用于识别登录账号自己发出的 echoed 消息；不填时按 inbound 处理。

## 4. 启动与验证

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

从京东买家侧联系商家客服；收件箱出现会话后，在页面回复文本。

## 5. 注意

- L4 证据：[output/artifacts/20261114-114253-jd-l4/summary.md](../output/artifacts/20261114-114253-jd-l4/summary.md)（真实商家客服入站 + AllBot provider 回复）。
- 买家侧商家客服私聊；**不支持按用户 `--to` 发起会话**，只能用商品/订单/已有会话。
- **出站只支持文本**；图片/视频在 provider 层直接返回 `UNSUPPORTED_SEGMENT`。
- `type=other` 的系统消息/撤回/会话事件标成 `direction=system`，不自动回复。
- 风控较严，测试账号有被封记录；`RISK_CONTROL` 不能连续重试。
- 官方完整收发需要京东 ISV 资质（`aspid/source/accessToken`）；普通自用实例拿不到，故采用 catbus。详见研究文档。
- 上游能力矩阵：[catbus capabilities](https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md)。
