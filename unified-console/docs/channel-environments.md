# 渠道运行环境清单

> 随仓库携带。统一控制台在启动（`scripts/start-all.mjs`）与登录前（`POST /api/console/channels/:channelId/login`）
> 会自动读取本文档的机器可读块 `json channel-env`，逐项检测本机依赖；缺失且可自动安装的依赖会按清单
> 执行安装命令，并回写 AllBot 配置（`runtime/allbot.config.json`）；无法自动安装的会返回原因与链接。
>
> 修改规则：
> - 只改下面 JSON 块里的数据（以及上方说明），不要改字段名；
> - `${CONSOLE_ROOT}` = 本仓库根目录；`${RUNTIME_DIR}` = 运行数据目录（默认 `<仓库>/runtime`，可用 `CONSOLE_RUNTIME_DIR` 覆盖）；
>   `${ALLBOT_ROOT}` = AllBot 源码目录（默认 `F:\work\news`，可用 `CONSOLE_ALLBOT_ROOT` 覆盖）；
>   `${UV_TOOL_BIN}` = `uv tool dir --bin` 解析出的工具目录；
> - `detect.type` 支持 `command` / `file` / `file-any` / `config` / `qq` / `tcp` / `docker`；
> - 自动安装只用于命令行可完成的依赖；需要用户交互/管理员确认的（QQ 安装包、Docker Desktop）写 `manual`，
>   不伪造成功。

## 渠道与依赖速查

| 渠道 | 登录方式 | 外部依赖 / 说明 |
|---|---|---|
| QQ 官方机器人 `qqbot` | 表单 | 无外部运行环境；需要开放平台 AppId/AppSecret，不能扫码 |
| 微信客服 `wecom_kf` | 表单 | 无外部运行环境；需要企业微信管理后台凭据 |
| 企业微信自建应用 `wecom` | 表单 | 无外部运行环境；需要企业微信管理后台凭据 |
| 飞书 `feishu` | 表单 | 无外部运行环境；需要开放平台凭据 |
| 钉钉 `dingtalk` | 表单 | 无外部运行环境；需要开放平台凭据 |
| QQ 真实号 `onebot` | 二维码 | 腾讯 QQ 客户端 + NapCat Shell（自动下载）+ `onebot.launch` 配置（自动写入） |
| 闲鱼 `xianyu` | 二维码 | catbus-cli（自动安装） |
| 淘宝千牛 `taobao` | 浏览器（可扫码） | catbus-cli（自动安装） |
| 小红书 `xhs` | 二维码 | catbus-cli（自动安装） |
| 抖音 `douyin` | 二维码 | douyin-bridge 依赖（自动安装） |
| 京东咚咚 `jd` | 二维码 | catbus-cli（自动安装） |
| 任意系统 `http` | 外部 | 通过配置文件与回调接入，不能扫码 |
| B 站私信 `bilibili` | 二维码 | bili-cli（`uv tool install bili-agent` 自动安装，写 `bilibili.binPath`） |
| 微博个人机器人 `weibo` | 表单 | 无外部运行环境；需要开放平台 AppID/AppSecret |
| 微博好友私信 `weibo_web` | 浏览器 | Chrome/Edge 浏览器 + AllBot `scripts/weibo-web-login.mjs` |
| 微信 iPad 网关 `wechat_ipad` | 二维码 | 网关 `127.0.0.1:8099`（`start-all` 自动 ensure，含 Redis 6379） |
| 企业微信智能机器人 `wecom_aibot` | 表单 | 无外部运行环境；需要 Bot ID/Secret |
| OpenIM Server `openim` | 外部 | 自建 OpenIM Server 与 webhook 配置，不能扫码 |
| KOOK `kook` | 表单 | 无外部运行环境；需要 Bot Token |
| 微信桌面版 `wechat_selkies` | 外部 / 容器桌面扫码 | Docker Desktop + wechat-selkies 容器（人工准备） |

## 机器可读清单

```json channel-env
{
  "version": 1,
  "channels": {
    "qqbot": {
      "label": "QQ 官方机器人",
      "login": "form",
      "summary": "官方机器人：填写开放平台 AppID/AppSecret。",
      "notQrReason": "QQ 官方机器人需要开放平台的 AppID 与 AppSecret，无法通过二维码登录。",
      "requires": []
    },
    "wecom_kf": {
      "label": "微信客服",
      "login": "form",
      "summary": "企业微信客服：填写企业管理后台的接入凭据。",
      "notQrReason": "微信客服需要企业微信管理后台的 CorpID、Secret、Token 与 EncodingAESKey，无法通过二维码登录。",
      "requires": []
    },
    "wecom": {
      "label": "企业微信自建应用",
      "login": "form",
      "summary": "企业微信自建应用：填写 AgentId 与收发消息凭据。",
      "notQrReason": "企业微信自建应用需要企业管理后台的 AgentId 与回调凭据，无法通过二维码登录。",
      "requires": []
    },
    "feishu": {
      "label": "飞书",
      "login": "form",
      "summary": "飞书自建应用：填写 AppID 与 AppSecret。",
      "notQrReason": "飞书自建应用需要开放平台的 AppID 与 AppSecret，无法通过二维码登录。",
      "requires": []
    },
    "dingtalk": {
      "label": "钉钉",
      "login": "form",
      "summary": "钉钉企业内部应用：填写 ClientID、ClientSecret 与 RobotCode。",
      "notQrReason": "钉钉企业内部应用需要开放平台的 ClientID 与 ClientSecret，无法通过二维码登录。",
      "requires": []
    },
    "onebot": {
      "label": "QQ 真实号",
      "login": "qr",
      "summary": "需要本机腾讯 QQ 与 NapCat 协议端；首次登录会自动下载 NapCat、写入 onebot.launch、开启本地 HTTP 3000 / WebSocket 3001 并重启 AllBot，随后由 AllBot 拉起协议端显示二维码（首次会弹 UAC，请点「是」）。",
      "requires": [
        {
          "id": "qq",
          "label": "腾讯 QQ 客户端",
          "detect": { "type": "qq" },
          "manual": {
            "reason": "需要安装腾讯官方 QQ 客户端（安装后回到本页点「重新检测」）",
            "url": "https://im.qq.com/pcqq/index.shtml"
          }
        },
        {
          "id": "napcat",
          "label": "NapCat Shell v4.18.42",
          "needs": ["qq"],
          "detect": {
            "type": "file",
            "path": "%LOCALAPPDATA%/AllBot/runtime/napcat-v4.18.42/NapCatWinBootMain.exe"
          },
          "install": {
            "type": "command",
            "command": "node",
            "args": [
              "${CONSOLE_ROOT}/scripts/prepare-onebot-env.mjs",
              "--config",
              "${RUNTIME_DIR}/allbot.config.json",
              "--allbot-root",
              "${ALLBOT_ROOT}"
            ],
            "timeoutMs": 300000,
            "changesAllbotConfig": true
          }
        },
        {
          "id": "onebot-launch",
          "label": "AllBot onebot.launch 配置",
          "needs": ["qq", "napcat"],
          "detect": { "type": "config", "path": "onebot.launch" },
          "install": {
            "type": "command",
            "command": "node",
            "args": [
              "${CONSOLE_ROOT}/scripts/prepare-onebot-env.mjs",
              "--config",
              "${RUNTIME_DIR}/allbot.config.json",
              "--allbot-root",
              "${ALLBOT_ROOT}"
            ],
            "timeoutMs": 300000,
            "changesAllbotConfig": true
          }
        }
      ]
    },
    "xianyu": {
      "label": "闲鱼",
      "login": "qr",
      "summary": "用闲鱼 App 扫码；依赖 catbus-cli，缺失时自动安装。",
      "requires": [
        {
          "id": "catbus",
          "label": "catbus-cli（catbus 命令）",
          "detect": { "type": "command", "names": ["catbus"] },
          "install": {
            "type": "command",
            "command": "npm",
            "args": ["install", "-g", "catbus-cli"],
            "timeoutMs": 300000
          }
        }
      ]
    },
    "taobao": {
      "label": "淘宝千牛",
      "login": "browser",
      "summary": "打开浏览器登录淘宝（页面内可扫码），由 catbus 自动抓取 Cookie；依赖 catbus-cli。",
      "requires": [
        {
          "id": "catbus",
          "label": "catbus-cli（catbus 命令）",
          "detect": { "type": "command", "names": ["catbus"] },
          "install": {
            "type": "command",
            "command": "npm",
            "args": ["install", "-g", "catbus-cli"],
            "timeoutMs": 300000
          }
        }
      ]
    },
    "xhs": {
      "label": "小红书",
      "login": "qr",
      "summary": "用小红书 App 扫码；依赖 catbus-cli，缺失时自动安装。",
      "requires": [
        {
          "id": "catbus",
          "label": "catbus-cli（catbus 命令）",
          "detect": { "type": "command", "names": ["catbus"] },
          "install": {
            "type": "command",
            "command": "npm",
            "args": ["install", "-g", "catbus-cli"],
            "timeoutMs": 300000
          }
        }
      ]
    },
    "douyin": {
      "label": "抖音",
      "login": "qr",
      "summary": "用抖音 App 扫码；依赖 AllBot 自带的 douyin-bridge 依赖。",
      "requires": [
        {
          "id": "douyin-bridge",
          "label": "douyin-bridge 依赖（@alemonjs/douyin）",
          "detect": {
            "type": "file",
            "path": "${ALLBOT_ROOT}/scripts/douyin-bridge/node_modules/@alemonjs/douyin/package.json"
          },
          "install": {
            "type": "command",
            "command": "npm",
            "args": ["install", "--prefix", "${ALLBOT_ROOT}/scripts/douyin-bridge"],
            "timeoutMs": 300000
          }
        }
      ]
    },
    "jd": {
      "label": "京东咚咚",
      "login": "qr",
      "summary": "用京东 App 扫码；依赖 catbus-cli，缺失时自动安装。",
      "requires": [
        {
          "id": "catbus",
          "label": "catbus-cli（catbus 命令）",
          "detect": { "type": "command", "names": ["catbus"] },
          "install": {
            "type": "command",
            "command": "npm",
            "args": ["install", "-g", "catbus-cli"],
            "timeoutMs": 300000
          }
        }
      ]
    },
    "http": {
      "label": "任意系统",
      "login": "external",
      "summary": "通过 runtime/allbot.config.json 的 http.accounts 与外部系统对接。",
      "notQrReason": "任意系统（HTTP）渠道通过配置文件与外部回调接入，不支持二维码登录。",
      "requires": []
    },
    "bilibili": {
      "label": "B 站私信",
      "login": "qr",
      "summary": "用 B 站 App 扫码；依赖 bili-cli，缺失时自动通过 uv 安装 bili-agent 并写入 bilibili.binPath（首次生效需重启 AllBot）。",
      "requires": [
        {
          "id": "bili-cli",
          "label": "bili-cli（bili 命令）",
          "detect": {
            "type": "command",
            "names": ["bili"],
            "extraDirs": ["${UV_TOOL_BIN}"]
          },
          "install": {
            "type": "command",
            "command": "uv",
            "args": ["tool", "install", "bili-agent"],
            "timeoutMs": 300000,
            "writeConfig": {
              "path": "bilibili.binPath",
              "command": "bili",
              "extraDirs": ["${UV_TOOL_BIN}"]
            },
            "changesAllbotConfig": true
          }
        }
      ]
    },
    "weibo": {
      "label": "微博个人机器人",
      "login": "form",
      "summary": "微博官方 Open IM 应用：填写 AppID 与 AppSecret。",
      "notQrReason": "微博个人机器人需要开放平台的 AppID 与 AppSecret，无法通过二维码登录。",
      "requires": []
    },
    "weibo_web": {
      "label": "微博好友私信",
      "login": "browser",
      "summary": "在服务端打开的 Chrome/Edge 中登录 weibo.com（页面内可扫码），自动抓取 Cookie。",
      "requires": [
        {
          "id": "browser",
          "label": "Chrome 或 Edge 浏览器",
          "detect": {
            "type": "file-any",
            "paths": [
              "%LOCALAPPDATA%/Google/Chrome/Application/chrome.exe",
              "%LOCALAPPDATA%/Microsoft/Edge/Application/msedge.exe",
              "C:/Program Files/Google/Chrome/Application/chrome.exe",
              "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
              "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
              "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
            ]
          },
          "manual": {
            "reason": "需要安装 Chrome 或 Edge 浏览器后重新检测",
            "url": "https://www.microsoft.com/edge"
          }
        },
        {
          "id": "weibo-login-script",
          "label": "AllBot weibo-web-login.mjs",
          "detect": {
            "type": "file",
            "path": "${ALLBOT_ROOT}/scripts/weibo-web-login.mjs"
          },
          "manual": { "reason": "AllBot 源码目录缺少 scripts/weibo-web-login.mjs，请检查 CONSOLE_ALLBOT_ROOT" }
        }
      ]
    },
    "wechat_ipad": {
      "label": "微信 iPad 网关",
      "login": "qr",
      "summary": "用手机微信扫码；网关 127.0.0.1:8099 与 Redis 6379 由 start-all 自动拉起，缺失时本清单会自动 ensure。",
      "requires": [
        {
          "id": "wxipad-gateway",
          "label": "微信 iPad 网关（127.0.0.1:8099）",
          "detect": { "type": "tcp", "host": "127.0.0.1", "port": 8099 },
          "install": {
            "type": "command",
            "command": "node",
            "args": ["${CONSOLE_ROOT}/scripts/ensure-wxipad-gateway.mjs"],
            "timeoutMs": 30000
          }
        }
      ]
    },
    "wecom_aibot": {
      "label": "企业微信智能机器人",
      "login": "form",
      "summary": "企业微信智能机器人：填写 Bot ID 与 Secret。",
      "notQrReason": "企业微信智能机器人需要 Bot ID 与 Secret，无法通过二维码登录。",
      "requires": []
    },
    "openim": {
      "label": "OpenIM Server",
      "login": "external",
      "summary": "自建 OpenIM Server 并通过 webhook 接入。",
      "notQrReason": "OpenIM 通过自建服务器与 webhook 配置接入，不支持二维码登录。",
      "requires": []
    },
    "kook": {
      "label": "KOOK",
      "login": "form",
      "summary": "KOOK 机器人：填写开发者中心的 Bot Token。",
      "notQrReason": "KOOK 机器人需要开发者中心的 Bot Token，无法通过二维码登录。",
      "requires": []
    },
    "wechat_selkies": {
      "label": "微信桌面版",
      "login": "external",
      "summary": "需要 Docker Desktop 与 wechat-selkies 容器；容器桌面启动后用手机微信扫码。当前 Docker 未运行时为人工环境。",
      "requires": [
        {
          "id": "docker",
          "label": "Docker Desktop（运行中）",
          "detect": { "type": "docker" },
          "manual": {
            "reason": "需要启动 Docker Desktop，并按 AllBot 说明准备 wechat-selkies 容器（npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>）"
          }
        }
      ]
    }
  }
}
```
