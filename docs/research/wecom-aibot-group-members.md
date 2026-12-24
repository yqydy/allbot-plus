# 企业微信智能机器人（aibot）群成员取证

> 状态：协议取证（2026-12-10）
> 结论：**智能机器人没有官方「获取群成员列表」接口**；只能从 `aibot_msg_callback` 逐个拿到发言者 `from.userid`。

## 证据

1. 企业微信开发者社区问答「有没有 API 接口获取企微群的成员列表」明确回答：没有提供相关 API。
2. 智能机器人（aibot）无法设置 IP 白名单；调用 `chat/get` 等接口会返回 `86008 you has no privilege to access this chat, which is created by other agent`。
3. GitHub 项目 mimi-agent 的渠道文档总结：智能机器人回调既没有「拉取本群最近消息」，也没有「列出群成员」的接口。
4. 官方 `aibot_msg_callback`（URL 模式 / 长连接模式）会带 `from.userid`；创建者是超级管理员时是明文 userid，否则是加密 userid，需要另接自建应用转换。
5. 替代路径都不是 aibot 自带能力：
   - 客户群/外部群：`externalcontact/groupchat/get` 的 `member_list`，需要客户联系权限。
   - 内部群：会话内容存档 `msgaudit/groupchat/get`，需要购买存档并申请「数据与智能专区」权限。
   - 通讯录：需要自建应用 + 通讯录权限；智能机器人不能直接复用。

## 对 AllBot 的影响

- `wecom_aibot` 渠道无法获得完整群成员列表，不能像 OneBot/KOOK 那样实现完整 @成员。
- 可行但不完整的方案：把群内**最近发言者**（入站消息的 sender）作为 @候选，并明确标注「最近发言成员，可能不完整」。
- 若需要完整列表，必须增加自建应用/客户联系/会话存档的配置与权限，属于新的集成范围，不是当前 aibot 渠道的协议能力。

## 来源

- [企业微信社区：怎么获取群消息和群成员](https://developer.work.weixin.qq.com/community/question/detail?content_id=16808094316506641234)
- [企业微信社区：有没有 API 获取企微群成员列表](https://developer.work.weixin.qq.com/community/question/detail?content_id=16908948154018648081)
- [企业微信社区：智能机器人如何获取内部群成员 id](https://developer.work.weixin.qq.com/community/question/detail?content_id=16932806277426555555)
- [mimi-agent：渠道-企业微信](https://github.com/endtree-FDE/mimi-agent/blob/main/docs/%E6%B8%A0%E9%81%93-%E4%BC%81%E4%B8%9A%E5%BE%AE%E4%BF%A1.md)
