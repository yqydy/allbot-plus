# `weibo` — 微博个人机器人

> ⚠️ 本页是早期单页副本，已合并到正式文档：[docs/channel-setup/weibo.md](../channel-setup/weibo.md)。
> 好友/互关私信是独立渠道 `weibo_web`，见 [docs/channel-setup/weibo-web.md](../channel-setup/weibo-web.md)。
> 新增或修改请只改正式文档；本页仅保留历史入口。

## 当前状态

- 方式：**official** · 微博官方 Open IM WebSocket（`open-im.api.weibo.com`）。
- 状态：✅ **L4 真机（范围受限）**；2026-11-16 用真实凭证完成所有者本人 ↔ @微博龙虾助手 的入站与出站。**不接收第三方用户私信。**
- 不再依赖 catbus：catbus 0.3.0 的微博 `msg` 仍未实现。

## 要准备什么

1. 用微博私信 **@微博龙虾助手**，发送「连接龙虾」。
2. 按回复取得 `appId` / `appSecret`。
3. 填进 `allbot.config.json` 的 `weibo.accounts[0]`；字段与完整步骤见 [channel-setup/weibo.md](../channel-setup/weibo.md)。
4. 不需要公网回调、域名或反向代理。

## 不要做什么

- 不要把 `appSecret` 提交到仓库、贴到聊天或写进截图。
- 不要把 catbus 的 Cookie 当成 Open IM 凭证；两者不通用。
- 没有真实凭证时不要把状态写成 L4。
