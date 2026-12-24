# 逐渠道接入索引（已合并）

> ⚠️ 本目录是早期单页副本；正式文档已合并到 [docs/channel-setup/](../channel-setup/README.md)。新增/修改请只改 `docs/channel-setup/`，避免两处漂移。（历史草稿）

> 每个渠道一份：要创建什么机器人/账号、在哪里创建、`allbot.config.json` 填什么、回调或登录怎么设置。
> 配置字段的唯一契约仍是 [allbot.config.example.json](../../allbot.config.example.json)；凭据只进 `allbot.config.json`，不要写进文档、截图或聊天。
> 状态与验证等级以 [channel-matrix.md](../channel-matrix.md)、[verification.md](../verification.md) 为准。

| # | 渠道 | 状态 | 方式 | 需要准备 | 配置段 | 文档 |
|---|---|---|---|---|---|---|
| 1 | `qqbot` | ✅ L4 | official | QQ 开放平台机器人 | `qqbot` | [qqbot.md](qqbot.md) |
| 2 | `wecom_kf` | ✅ L4 | official | 企业微信 + 微信客服账号 | `wecomKf` | [wecom-kf.md](wecom-kf.md) |
| 3 | `wecom` | ✅ L4 | official | 企业微信自建应用 | `wecom` | [wecom.md](wecom.md) |
| 4 | `feishu` | ✅ L4 | official | 飞书企业自建应用 | `feishu` | [feishu.md](feishu.md) |
| 5 | `dingtalk` | ✅ L4 | official | 钉钉企业内部应用 + 机器人 | `dingtalk` | [dingtalk.md](dingtalk.md) |
| 6 | `onebot` | ✅ L4 | protocol | QQ 小号 + NapCat/Lagrange | `onebot` | [onebot.md](onebot.md) |
| 7 | `xianyu` | 🟡 代码就绪 | cli | catbus + 闲鱼账号 | `catbus` | [xianyu.md](xianyu.md) |
| 8 | `taobao` | 🟡 代码就绪 | cli | catbus + 淘宝账号 | `catbus` | [taobao.md](taobao.md) |
| 9 | `xhs` | 🟡 代码就绪 | cli | catbus + 小红书账号 | `catbus` | [xhs.md](xhs.md) |
| 10 | `douyin` | ✅ 真机可用（L4） | protocol | `@alemonjs/douyin` + 抖音账号 | 本机 bridge | [douyin.md](douyin.md) |
| 11 | `jd` | 🟡 代码就绪 | cli | catbus + 京东账号 | `catbus` | [jd.md](jd.md) |
| 12 | `http` | 🟡 代码就绪（L3） | webhook | 任意能发 HTTP 的系统 | `http` | [http.md](http.md) |
| 13 | `bilibili` | ✅ 真机可用（L4） | cli | bili-cli（扫码登录，非官方 Web IM） | `bilibili` | [bilibili.md](bilibili.md) |
| 14 | `weibo` | ✅ L4（仅所有者 ↔ 龙虾助手） | official | Open IM `appId`/`appSecret`（私信 @微博龙虾助手） | `weibo` | [weibo.md](weibo.md) |
| 15 | `weibo_web` | ✅ L4 真机 | automation | 已登录 `weibo.com` 的浏览器 Cookie（含 `SUB`/`SUBP`/`SCF`）；可用 `npm run weibo-login` 自动获取 | `weibo.web` | [weibo-web.md](../channel-setup/weibo-web.md) |

> planned / unavailable 渠道当前不会启动；对应文档只说明为什么不能接、将来需要什么，不要提前创建账号或填假凭据。
> 已接入渠道的完整 L4 步骤见 `docs/l4-<channel>-runbook.md`（存在时）。
> 需要一页看完所有渠道的合并版，见 [channel-setup-guide.md](../channel-setup-guide.md)。
