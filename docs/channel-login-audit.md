# 渠道登录方式审计（2026-11-20）

> 目标：确认每个渠道的「重新登录」是否做到一键/免手填，以及首次绑定哪些字段是平台强制、无法省略。
>
> 结论分三类：
> - **✅ 一键发起**：页面点一次即可扫码/拉起浏览器，不需要手填字段；仍需用户在平台侧确认（手机扫码、浏览器登录），这是平台强制。
> - **🟡 重登可留空**：重新登录时字段全部留空即可沿用已保存凭据；首次绑定仍必须填平台密钥。
> - **⛔ 受平台/配置限制**：无法做到完全一键，原因写在备注。

| 渠道 | 重新登录 | 首次绑定 | 结论 / 限制 |
|---|---|---|---|
| `onebot` | ✅ 有顶层 `launch` 时点绑定自动启动 NapCat 并显示二维码；也支持「启动协议端」+ UAC | 默认地址 `127.0.0.1:3000/3001`；NapCat 首次扫码 | NapCat 注入 QQ 需要管理员权限；协议端本身必须存在 |
| `qqbot` | 🟡 AppID/AppSecret/BotSecret 留空沿用 | AppID + AppSecret（平台强制）；BotSecret 仅 Webhook | 已实现留空沿用；QQ 无扫码登录 |
| `dingtalk` | 🟡 ClientID/ClientSecret 留空沿用（已实现），robotCode 也保留 | ClientID + ClientSecret（平台强制） | 无扫码/免密；重登只是重新校验凭据 |
| `feishu` | 🟡 AppID/AppSecret 留空沿用（已实现） | AppID + AppSecret（平台强制） | 无扫码；需在开放平台发布应用并开权限 |
| `wecom` | 🟡 corpId/secret/agentId/token/aesKey 留空沿用（已实现） | 五项均为平台/回调必需 | 无扫码；仅发送可少 token/aesKey，但当前契约要求必填 |
| `wecom_kf` | 🟡 corpId/secret/openKfId/token/aesKey 留空沿用（已实现） | 五项均为平台/回调必需 | 无扫码；入站回调还需公网 HTTPS |
| `weibo` | 🟡 AppID/AppSecret 留空沿用（已实现） | AppID + AppSecret（平台强制） | 官方 Open IM 仅所有者 ↔ 龙虾助手 |
| `weibo_web` | ✅ 浏览器一键拉起，自动抓 Cookie | 完成一次微博网页登录 | 每次使用新临时 profile，必须重新登录一次；无浏览器时回退手填 Cookie |
| `xhs` | ✅ catbus 扫码，页面展示二维码 | 需已有 `catbus.accounts` 种子条目 + 扫码 | 扫码必须；多身份共享同一份 catbus 登录态 |
| `jd` | ✅ catbus 扫码，页面展示二维码 | 需已有 `catbus.accounts` 种子条目 + 扫码 | 二维码 4 秒内未生成会退化为 external；多身份共享登录态 |
| `xianyu` | ✅ catbus 扫码，页面展示二维码 | 需已有 `catbus.accounts` 种子条目 + 扫码 | 必须扫码；多身份共享登录态 |
| `taobao` | ✅ 页面拉起浏览器，自动导入 catbus | 完成一次真实淘宝登录 | 每次新临时 profile，必须重新登录一次 |
| `douyin` | ✅ bridge `login --force`，页面展示二维码 | 抖音 App 扫码；配置需 `accountsDir` 与账号占位 | 无表单；二次验证（MFA）在非交互 bridge 中会失败；同一时间只允许一个登录流程 |
| `bilibili` | ✅ `bili auth login --qr-out`，页面展示二维码 | B站 App 扫码 | 必须手机扫码；无法绕过平台登录 |
| `http` | — | 无 | 本机未配置账号 |
| `mp` | — | 公众号 AppID/AppSecret | 未配置认证服务号 |

## 登录时序约定（2026-11-20 修复）

- 登录子进程退出码为 **0** 只表示进程结束，不代表登录态已写入：catbus 四平台、B 站、抖音、微博网页版都会在状态未确认时保持 `pending`，继续轮询到框架 TTL，不立即判 `failed`。
- 只有非 0 退出、明确的平台错误、二维码过期才进入 `failed/expired`；状态查询超时保持 `pending/unknown`。
- 失败/过期后不再返回旧二维码；成功或失败由前端轮询刷新。
- 已补假平台测试：淘宝、B 站的状态延迟 → 最终 success；catbus JD/XHS/闲鱼、抖音、微博网页版按同一规则改为退出 0 保持 pending。

## 必须由用户完成的动作

- **扫码/浏览器登录**：所有 `✅` 渠道都无法绕过平台侧的扫码或浏览器登录；这是平台安全要求，不是 AllBot 表单。
- **首次填写应用密钥**：`qqbot` / `dingtalk` / `feishu` / `wecom` / `wecom_kf` / `weibo` 首次绑定必须填 AppID/Secret 等，平台没有扫码登录入口。
- **协议端/UAC**：`onebot` 需要本机 NapCat 已安装、管理员启动，并在 QQ 侧确认登录。

## 配置驱动的已知限制

- `xhs` / `jd` / `xianyu` / `taobao` 由 `provider-catbus` 按 `catbus.accounts` 注册；从零绑定前需要一条种子配置（`id`、`platform`、`account`、`binPath/script`）。这是配置层限制，可后续改为占位注册。
- `douyin` 需要配置 `accountsDir` 和一条账号占位才会注册 provider；首次登录后 `selfId` 自动补齐。
- catbus 四个平台共享一份 CLI 登录态，绑定第二个身份会替换第一个；需要多身份时先扩展 catbus 多 profile。
