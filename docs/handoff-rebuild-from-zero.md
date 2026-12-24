# AllBot 交接：从零复刻的演进清单

> **代码基线**：2026-10-27，第 9 轮收口（commit `e687863`，`main`，共 9 个提交）
> **交接整理**：2026-11-12
> **给谁**：一台全新电脑上的接手人，或代他执行的 AI Agent
> **前提**：本项目**没有远端仓库**（`git remote -v` 为空），你拿不到 `git clone`。
> 本文是唯一规格：照 §3 的顺序做，每轮的「门」过了再进下一轮，最终应得到与 §2 快照一致的系统。

---

## 0. 30 秒版

| 问题 | 答案 |
|---|---|
| 这是什么 | 自用的「多渠道消息聚合底座」：把 QQ / 微信 / 飞书 / 钉钉、闲鱼 / 淘宝 / 小红书 / 抖音 / 京东等平台的私信，收进一个统一入口 |
| 现在做到哪 | 登记 20 个渠道、**实现 13 个**、**127 条测试全绿**、1 条真进程 E2E；**真机（接真实账号）0 个** |
| 复刻需要什么 | 一台装了 Node ≥ 22.18 的机器；**零 npm 依赖**（不用 `npm install`）；39 个文件、约 6.8k 行（含空行） |
| 要借鉴谁 | catbus（MIT，走 CLI 子进程）、AstrBot（AGPL，只借设计）、OneBot 11 规范、官方文档五套（QQ / 企微 / 公众号 / 飞书 / 钉钉）、工作区内的 dsh-channels（只借契约形态） |
| 一句话铁律 | **一律不复制三方代码**，只走「官方 API / 协议 / CLI 子进程」三种缝；provider 只做翻译，去重与路由归 core |
| 干到什么时候停 | 原目标 40 轮上限、6 条完成判据；**第 9 轮已全部达成**，所以停了。想更"能用"看 §8 |
| 复刻难度 | 一个熟练开发者约 2–3 天；有全程指导的 AI Agent 约 9 轮、每轮 30–90 分钟 |

---

## 1. 定位与边界（先纠正三个前提，否则从第一天就做错）

### 1.1 它是什么 / 不是什么

| 是 | 不是 |
|---|---|
| **渠道注册表 + 统一消息模型 + 事件总线 + 去重** | 不是又一个「从零逆向每个平台」的项目 |
| 每一类接入方式一个 provider：官方 API / 协议端 / 逆向 CLI / 通用 webhook | 不是把 AstrBot、catbus、NapCat 的源码合进一个仓（许可不允许合并） |
| 站在巨人肩膀：catbus(MIT) + OneBot 11 规范 + 官方开放平台 | 不是合规商业产品（账号控制类渠道有封号风险，代码与文档都明写） |
| 自用玩具 / 内部工具，**不考虑封号与平台合规风险** | 不是多租户 SaaS |

### 1.2 两种接入范式（整个项目的第一性划分）

| | **A · 官方身份**（`WAY.official`） | **B · 账号控制**（`protocol` / `cli` / `automation`） |
|---|---|---|
| 凭什么 | 平台发给你的机器人/应用/客服号凭证 | 用户自己的登录态 + 逆向签名 |
| 能做什么 | 收「用户发给机器人/客服」的消息；不能读用户自己的会话 | 能力≈该账号本身，能读自己的全部会话 |
| 封号风险 | 无 | 高（必须 `risk: high` + 控制台红标 + 默认关闭） |
| 平台改版影响 | 小 | 大 |
| 本项目归属 | qqbot / wecom_kf / wecom / mp / feishu / dingtalk | onebot / catbus 五平台 / planned 的 milky 等 |

### 1.3 现实边界（写进验收标准，别承诺做不到的事）

- 「所有开源项目的所有渠道」按字面做会失败：**真正可得的是 14 个左右**，其余要么上游仍是 `planned`，要么无 LICENSE，要么平台侧关门。
- **个人统一收件箱**（读用户自己的 QQ/微信/抖音私信）只能走 B 范式；**微信个人号**在 2026 年逆向生态基本崩塌（WeChatFerry 已归档、wxauto 退化为引流壳、itchat 停在 2018）⇒ 只登记 `wechat_auto` 为 planned，不实现。
- 官方通道只覆盖「机器人/客服账号」视角，「全平台 + 全合规 + 读用户自己的会话」不存在。

### 1.4 明确不做（附依据，避免接手人以为漏了）

| 项 | 原因 |
|---|---|
| 推送聚合（Apprise / Novu / Bark / Server酱） | 语义相反：把消息**发出去**到多通道，不是把多平台消息**收进来** |
| webview 客户端聚合（Ferdium / Rambox） | 只能拿未读计数，拿不到消息内容，无法 API 级自动化 |
| 开源客服系统（Chatwoot / Zammad / FreeScout）当产品 | 渠道清单全是有官方 API 的平台，**没有一个国产平台插件**；只借鉴数据模型 |
| B站私信 | 无官方 IM；上游 catbus `msg` 仍 planned；2026-01 有律师函先例 |
| 快手私信 | 仅小程序客服能力，无 ISV IM API；上游只有直播间监听 |
| 拼多多私信 | 唯一现成实现 Customer-Agent **无 LICENSE**，不可引用 |
| TikTok / X 私信 | 自用范围外；X 端到端加密只给占位消息 |

---

## 2. 当前状态快照（2026-10-27，本机实测）

### 2.1 仓库与工具链

| 项 | 值 |
|---|---|
| 形态 | 独立 git 仓（`main`，9 个提交，**无 remote**），npm workspaces + pnpm-workspace.yaml 声明 |
| 运行时 | **零外部依赖**；`engines.node >= 22.18`（实测 Node **v24.9.0**） |
| 包管理 | 只做声明（`packages/*` + `linkWorkspacePackages: true`）；**不需要 install**，包间用相对路径 import |
| 许可 | MIT（`package.json`），但**不含任何三方代码**，见 §4 |
| 测试 | `node --test --test-force-exit` → **127 pass / 0 fail**（约 0.6s）；E2E 需 `--test-timeout=20000` |
| 体量 | 39 个跟踪文件，6755 行（含空行；不含空行 6140） |

### 2.2 目录与体量

```
allbot/
├── package.json                  # type:module, engines>=22.18, scripts: test / test:e2e / platforms / doctor
├── pnpm-workspace.yaml           # 只声明，不 install
├── allbot.config.example.json    # 9 段渠道配置样例（照它填 allbot.config.json）
├── AGENTS.md                     # 9 条纪律 + 3 条强制实现约束
├── README.md                     # 面向使用者
├── docs/
│   ├── architecture.md           # 为什么这么设计 + 踩过的坑
│   ├── channel-matrix.md         # 平台 × 方式 × 状态 × 来源 × 许可（进度事实源）
│   └── verification.md           # 逐渠道 L0~L4 验证台账
└── packages/
    ├── core/                     # 统一消息模型 + 注册表 + 总线 + 去重（零依赖）
    ├── shared/                   # conformance 一致性检查 + 企业微信加解密
    ├── planned/                  # planned/unavailable 渠道登记表（唯一事实源）
    ├── provider-catbus/          # 一个包 5 个平台（闲鱼/淘宝/小红书/抖音/京东），CLI 子进程
    ├── provider-onebot/          # OneBot 11 协议端（真实 QQ 号）
    ├── provider-http/            # 通用 HTTP webhook 兜底
    ├── provider-qqbot/           # QQ 官方机器人
    ├── provider-wecom-kf/        # 微信客服
    ├── provider-wecom/           # 企业微信自建应用
    ├── provider-mp/              # 微信公众号
    ├── provider-feishu/          # 飞书自建应用
    ├── provider-dingtalk/        # 钉钉 Stream
    └── cli/                      # 命令行入口（platforms / doctor / listen / send）
```

各包行数（含空行）：core 679（含测试）· cli 559 · catbus 553 · qqbot 560 · wecom-kf 645 ·
feishu 624 · mp 523 · dingtalk 511 · onebot 408 · http 316 · wecom 481 · planned 163 · shared 308 · docs 194 · 根 231。

> 以上为**基线快照**（39 个文件）。本文 `docs/handoff-rebuild-from-zero.md` 是 2026-11-12 交接时新增的
> 第 40 个文件，不属于基线，也不参与测试。

### 2.3 渠道注册表（20 个，`allbot platforms` 的实际输出）

| # | id | 平台 | 方式 | 状态 | 风险 | 来源 / 许可 |
|---|---|---|---|---|---|---|
| 1 | `qqbot` | QQ 官方机器人 | official | ✅ 实现 | none | QQ 开放平台 |
| 2 | `wecom_kf` | 微信客服 | official | ✅ 实现 | none | 企业微信开放平台 |
| 3 | `wecom` | 企业微信应用 | official | ✅ 实现 | none | 企业微信开放平台 |
| 4 | `mp` | 微信公众号 | official | ✅ 实现 | none | 微信公众平台（仅服务号） |
| 5 | `feishu` | 飞书 | official | ✅ 实现 | none | 飞书开放平台 |
| 6 | `dingtalk` | 钉钉 | official | ✅ 实现 | none | 钉钉开放平台（Stream） |
| 7 | `onebot` | QQ 真实号 | protocol | ✅ 实现 | high | OneBot 11 规范（自建 NapCat/Lagrange） |
| 8 | `xianyu` | 闲鱼 | cli | ✅ 实现 | high | catbus / MIT |
| 9 | `taobao` | 淘宝千牛 | cli | ✅ 实现 | high | catbus / MIT |
| 10 | `xhs` | 小红书 | cli | ✅ 实现 | high | catbus / MIT |
| 11 | `douyin` | 抖音 | cli | ✅ 实现 | high | catbus / MIT |
| 12 | `jd` | 京东咚咚 | cli | ✅ 实现 | high | catbus / MIT |
| 13 | `http` | 任意系统 | webhook | ✅ 实现 | none | 自研（通用兜底） |
| 14 | `milky` | Milky 协议端 | protocol | ⏳ planned | high | Milky 规范（MIT） |
| 15 | `bilibili` | B站私信 | cli | ⏳ planned | high | catbus `msg` 仍 planned |
| 16 | `kuaishou` | 快手私信 | cli | ⏳ planned | high | catbus `msg` planned |
| 17 | `weibo` | 微博私信 | cli | ⏳ planned | high | catbus `msg` planned |
| 18 | `pinduoduo` | 拼多多客服 | cli | ⏳ planned | high | Customer-Agent 无 LICENSE |
| 19 | `wechat_auto` | 微信个人号 | automation | ⏳ planned | high | wxauto 形态（自研） |
| 20 | `douyin_im` | 抖音企业号 IM | official | ⛔ unavailable | none | 官方「内测名额已满」 |

统计：**实现 13（L3 1 / L2 4 / L1 8）· planned 6 · unavailable 1 · 真机 L4 = 0**。
按方式：`official 7 · protocol 2 · cli 9 · automation 1 · webhook 1`。

### 2.4 验证台账（`docs/verification.md` 的口径）

| 档 | 含义 | 判据 | 当前数量 |
|---|---|---|---|
| **L0** | 只有代码/只有登记 | — | 7（6 planned + 1 unavailable） |
| **L1** | 契约测试（假平台 + 无凭据） | 该 provider 的 `tests/*.test.mjs` 全绿 | 8（onebot、5×catbus、qqbot、dingtalk） |
| **L2** | 加解密回环（回调类） | `encryptForTest` → `decrypt*` → 明文一致 | 4（wecom_kf、wecom、mp、feishu） |
| **L3** | 真进程 E2E（真 CLI 子进程 + 真 HTTP） | `packages/cli/tests/e2e.test.mjs` | 1（http） |
| **L4** | **真机**（接真实平台账号收发） | 有真实收发记录 | **0 —— 最大的缺口** |

### 2.5 CLI 实测输出（复刻后必须一模一样）

```text
$ node packages/cli/index.js doctor                     # 用 allbot.config.example.json 复制出的配置
已装配渠道: 20（实现 13 / planned 6 / unavailable 1）
按方式: {"official":7,"protocol":2,"cli":9,"automation":1,"webhook":1}
已实现里的高风险渠道: xianyu, taobao, xhs, douyin, jd, onebot
尚未实现的高风险渠道: milky, bilibili, kuaishou, weibo, pinduoduo, wechat_auto
未实现: douyin_im(unavailable), milky(planned), bilibili(planned), kuaishou(planned), weibo(planned), pinduoduo(planned), wechat_auto(planned)

$ node packages/cli/index.js doctor                     # 没有配置文件时（注意这个坑）
已装配渠道: 7（实现 0 / planned 6 / unavailable 1）
```

> ⚠️ **没有 `allbot.config.json` 时只注册 planned 渠道**（=7 个）。这是设计使然（"没配置就零渠道"），
> 但很容易被误判成"实现全丢了"。验收时必须先 `cp allbot.config.example.json allbot.config.json`。

### 2.6 配置样例结构（`allbot.config.example.json`，9 段）

| 配置段 | 账号字段 | 说明 |
|---|---|---|
| `catbus` | `binPath` + `accounts[{id, platform, account, binPath?, script?}]` | 只注册配置了账号的平台 |
| `onebot` | `accounts[{id, wsUrl, httpUrl, accessToken}]` | 入站 WS 客户端，出站 HTTP API |
| `http` | `accounts[{id, port, path, token, replyUrl}]` | 本地 HTTP 监听 + 回发地址 |
| `qqbot` | `accounts[{id, appId, appSecret, sandbox, paths:{fallback:{dm,group}}}]` | `paths` 是发送端点的配置位（见 §5.5） |
| `wecomKf` | `accounts[{id, corpId, corpSecret, token, encodingAesKey, openKfId, port, path}]` | `openKfId` 发消息必填 |
| `wecom` | `accounts[{id, corpId, corpSecret, agentId, token, encodingAesKey, port, path}]` | 自建应用 |
| `mp` | `accounts[{id, appId, appSecret, token, encodingAesKey, port, path}]` | 安全模式需要 `encodingAesKey` |
| `feishu` | `accounts[{id, appId, appSecret, encryptKey, verificationToken, port, path}]` | 配了 `encryptKey` 就必须验签 |
| `dingtalk` | `accounts[{id, clientId, clientSecret}]` | Stream 主动连出，**不需要公网回调** |

`allbot.config.json` 已在 `.gitignore` 里（含密钥，绝不入库）。

---

## 3. 演进清单（9 轮 + 1 轮前置，照做即复刻）

**通用规则**（每一轮都适用）：
1. 一轮 = 一个 git 提交，提交信息格式 `feat|test: round N — <做了什么>（N 条测试）`。
2. 每轮的「门」= `node --test --test-force-exit` 全绿，且测试总数达到该轮的累计值。
3. 每个 provider 先立「假平台」（假 fetch / 假 WS / 假 CLI / 真本地 HTTP），再写实现；每条行为都要有断言，**不要**先写完实现再"顺带"补测试。
4. 每轮同步改三处文档：`README.md` 进度表、`docs/channel-matrix.md`、`allbot.config.example.json`。
5. 每轮结束 `git status` 必须干净（`allbot.config.json` 已被 ignore）。

### 第 0 轮（前置，不在 git 历史里）—— 调研与拍板

| 项 | 内容 |
|---|---|
| 干什么 | 只读取证 11 个开源仓 + 官方文档，产出 1 份主报告 + 8 张证据卡 + 1 份蓝图（原机路径 `_deliverables/msg-aggregation-2026-10-27/`、`_deliverables/allbot-2026-10-27/`，**这些不入交接包，你按 §4 重新核实即可**） |
| 关键结论 | ① 渠道现实总量 ≈14，不是 50+；② 许可不可合并 ⇒ 不复制代码；③ 六条赛道要分清（客服收件箱/协议框架/逆向 CLI/webview/推送/SCRM）；④ 会话键必须三元组；⑤ 必须有通用 webhook 兜底 |
| 拍板 | **新建独立 AllBot 仓**（蓝图原本建议并入 `dsh-channels`，用户最终选择独立仓：要的是零依赖可单跑的底座，不是宿主插件）；层②渠道进产品但**默认关闭 + 风险标注** |
| 门 | 能逐平台回答「能不能接 / 怎么接 / 什么许可 / 风险多大」，并落成矩阵 |

### 第 1 轮 —— 骨架：core + catbus/onebot/http + CLI（46 条）

- **新增 20 个文件**：`package.json`、`pnpm-workspace.yaml`、`.gitignore`、`AGENTS.md`、`README.md`、`allbot.config.example.json`、`docs/architecture.md`、`docs/channel-matrix.md`、`packages/core`（index + 测试）、`packages/provider-catbus`（index + `src/client.js` + 假 catbus + 测试）、`packages/provider-onebot`、`packages/provider-http`、`packages/cli`（index + 测试）。
- **关键决定**：三层结构（provider 只翻译 → core 去重/会话键/总线 → CLI/未来的 UI）；`messageId` 必填；`raw` 只许审计；catbus 走 **CLI 子进程**而不是 npm 依赖。
- **这一轮必须同时修掉 4 个坑**（否则后面每轮都会撞）：
  1. `startChannel` **不能 await** provider 的长任务 → 同步返回 + 给 `promise`（否则 120s 挂起）。
  2. `stopChannel` 可能早于 provider 启动 → 启动前判 `signal.aborted`（否则「停了又起来」的僵尸连接）。
  3. HTTP `server.close()` 被 fetch keep-alive 卡住 → `closeAllConnections()` + 测试加 `--test-force-exit`。
  4. provider 不许私自吞掉非法消息 → 非法 draft 也交给 core，由 core 统一拒收计数。
- **借鉴**：catbus CLI 契约（§4.2）、AstrBot 的三元组会话键与 `message_str`（§4.3）、OneBot 11 规范（§4.5）、Chatwoot `Channel::Api` 的兜底形态（§4.7）。
- **门**：`node --test --test-force-exit` → **46 pass**；用样例配置跑 `platforms` 应看到 **7 个渠道**（catbus 5 个平台 + onebot + http；此时还没有 planned 登记表）。没有配置文件时是 0 个（"没配置就零渠道"）。
- **常见失败**：把 `inbound.start` 写成 `await`；漏 `--test-force-exit` 导致测试进程不退出。

### 第 2 轮 —— QQ 官方机器人 + planned 登记表（61 条）

- **新增**：`packages/provider-qqbot`（token → 网关 → WS → 事件映射 → 出站全链路）、`packages/planned`（11 planned + 1 unavailable 的登记表 + 「id 必须出现在矩阵文档里」的一致性测试）。
- **关键决定**：**未实现的渠道也必须注册进注册表**，否则 `platforms` 里根本看不到它们，用户会以为漏了；`defineProvider` 对非 implemented 状态允许缺 inbound/outbound。
- **借鉴**：`tencent-connect/bot-docs`（官方文档仓，取 token 地址、正式/沙箱域名、事件位掩码、频道/频道私信发送端点、限频原文）。
- **门**：**61 pass**；`platforms` 输出 20 行（8 实现 / 11 planned / 1 unavailable）。
- **常见失败**：QQ 群/单聊的发送端点未取到官方正文 ⇒ **不要硬编码**，做成 `config.paths` 配置位（本仓就是这么处理的）。

### 第 3 轮 —— 微信客服 `wecom_kf`（75 条）

- **新增**：`provider-wecom-kf`（回调验签 + AES 解密 → `sync_msg` 拉取 → `send_msg` 出站）。
- **关键决定**：回调**先回 200 再异步拉**（企业微信要求 5 秒内响应）；`sync_msg` 必须回传回调里的 `Token`；**只转 `origin=5`（客户发的）**，否则机器人自己的回复会被当新消息收回来形成自环。
- **借鉴**：企业微信官方文档 `developer.work.weixin.qq.com/document/path/94670` + 加解密方案（AES-256-CBC、key=Base64(EncodingAESKey+'=')、IV=key[:16]、明文=random16+len+msg+corpid、PKCS7 块长 32、签名=sha1(sort(token,timestamp,nonce,encrypt))）。
- **门**：**75 pass**（含「本地加密 → provider 解密」的回环 = 第一个 L2）。
- **常见失败**：把 `origin` 判断漏掉 → 自环；先拉消息再回 200 → 平台超时重试。

### 第 4 轮 —— 飞书 `feishu`（87 条）

- **新增**：`provider-feishu`（事件订阅 v2 `im.message.receive_v1` + `im/v1/messages` 出站）。
- **关键决定**：签名 `sha256(timestamp+nonce+encryptKey+rawBody)` **只在配了 Encrypt Key 时才校验**；回调解密 `key=sha256(encryptKey)`（不是直接用 Encrypt Key）、IV 取**密文前 16 字节**；`content` 是 **JSON 字符串**；**只收 `sender_type=user`**（防自环）。
- **借鉴**：官方 SDK 源码（`lark_oapi` / `oapi-sdk-nodejs`）——文档站是 SPA 抓不到正文，源码里的常量与算法反而更权威。
- **门**：**87 pass**（签名 + AES 回环）。

### 第 5 轮 —— 企业微信应用 `wecom` + 抽出共享加解密（97 条）

- **新增**：`provider-wecom` + `packages/shared/wecom-crypto.js`（企微应用与微信客服**同一套**方案，只抽一次）。
- **关键决定**：**能参数化的差异不要复制代码**（这是调研里 E-SP-Line2 的反面教训）；`wecom` 只收 `MsgType≠event`；出站 `message/send` 带 `agentid`；`errcode=45009` 可重试。
- **门**：**97 pass**（累计 11 个渠道实现）。
- **常见失败**：把企微加解密在两个 provider 里各写一份 → 后续改一处漏一处。

### 第 6 轮 —— 微信公众号 `mp`（108 条）

- **新增**：`provider-mp`（客服消息出站 + 回调入站，**明文与安全模式都支持**）。
- **关键决定**：与企微同一套 AES，**唯一差别是校验后缀用 appid 而非 corpid**；但**签名有两条**：明文模式 `sha1(sort(token,timestamp,nonce))`、安全模式把 `echostr/Encrypt` 一起排 —— 最初只算了一条，明文模式 URL 校验直接 401（**测试抓到的**）。另有 **48 小时客服消息窗口**，超出 `errcode=45015` 且**不可重试**。
- **借鉴**：`silenceper/wechat`（Go SDK，Apache-2.0）里的 URL 常量与结构体；微信官方文档站是 SPA，只能这样取证据。
- **门**：**108 pass**（累计 12 个渠道实现）。
- **常见失败**：只支持安全模式 → 明文配置下 401。

### 第 7 轮 —— CLI 真进程 E2E（110 条）

- **新增**：`packages/cli/tests/e2e.test.mjs`；CLI 补 `SIGTERM`；`package.json` 加 `test:e2e`。
- **关键决定**：E2E 用 **`http` 渠道**（零凭据），这是唯一能被真进程验证的完整链路：
  `子进程 node cli listen --jsonl → 真 HTTP 监听 → 真 POST → Hub 规范化+去重 → stdout JSONL`。
- **两个真环境坑**：① Windows 上 `child.kill()` 是强制终止，进程来不及跑 handler，退出码是 `null` 而非 `0` ⇒ 断言写 `code === 0 || code === null`；② `listen` 必须同时接 `SIGINT` 与 `SIGTERM`，否则 Windows 下停不下来。
- **门**：**110 pass**；`npm run test:e2e` 单独可跑（`--test-timeout=20000`）。
- **为什么要这一轮**：前 6 轮的测试都只调 `assemble()`/`hub.*`，从没验证过 CLI 这个「壳」本身。

### 第 8 轮 —— 钉钉 Stream `dingtalk`（121 条，官方矩阵收齐）

- **新增**：`provider-dingtalk`（gateway 换 endpoint+ticket → WS → SYSTEM/CALLBACK 帧 + ACK → 回复走 `sessionWebhook`）。
- **三个非显然细节**：① `POST /v1.0/gateway/connections/open` **必须带 `Accept: application/json`**，否则钉钉回 XML；② **SYSTEM 帧（CONNECTED/ping）也要回 ACK**；③ 回复不是调固定 API，而是 **POST 到消息体里的 `sessionWebhook`**（per-message，带过期时间）。
- **借鉴**：`open-dingtalk/dingtalk-stream-sdk-nodejs` 源码（ACK 形状、topic 常量、帧类型）。
- **门**：**121 pass**；累计 13 个渠道实现，官方侧只剩 unavailable 的抖音 IM。
- **未核实项**：`conversationType` 的取值语义（SDK 只声明 string）⇒ `'2'` 当群聊是社区约定，代码里必须标注。

### 第 9 轮 —— conformance 套件 + 验证台账（127 条，收口）

- **新增**：`packages/shared/conformance.js`（元数据层面的机器校验）、`packages/shared/tests/conformance.test.mjs`、`docs/verification.md`。
- **关键决定**：13 个 provider 各自写测试，但**没有任何东西保证它们遵守同一套规则**。conformance 对**全量注册表**校验：`id/label/platform/source` 非空、`way/status/risk/login.kind/chatTypes/media` 取值合法、**未实现必须有 `note`**、id 唯一、会话三元组能区分群聊/私聊。
- **门**：**127 pass**；"全量 20 渠道 100% 通过"是一条被测试守护的断言；台账逐渠道标 L0~L4。
- **为什么停**：6 条完成判据（§7.1）全部达成，剩余轮次（原上限 40）没有继续使用。

---

## 4. 要借鉴的项目：借什么、不借什么

### 4.1 许可红黑榜（决定能不能搬代码）

| 许可 | 项目 | 能搬代码吗 |
|---|---|---|
| MIT | catbus、All-IN-ONE、myfish、Wechaty、chatgpt-on-wechat、matterbridge | ✅ |
| Apache-2.0 | LangBot、silenceper/wechat | ✅ 保留 NOTICE |
| AGPL-3.0 | **AstrBot**、go-cqhttp | ❌ 只能进程间调用/只借设计 |
| GPL-2.0 | LLOneBot | ❌ |
| 自定义 / 无许可 | **NapCat**（禁止未经授权衍生）、**Lagrange.Core**（无 LICENSE）、XianYuApis、TaoBaoApis、DouYin_Spider、**Customer-Agent**、**E-SP-Line2**（source-available，禁二次分发） | ❌ 默认保留所有权利 |

> **本仓取舍：一律不复制任何三方代码。** catbus 走 CLI 子进程、OneBot/Milky 走协议、官方走 HTTP/WS API —— 这样 20 个渠道可以共存而互不污染许可。

### 4.2 catbus（MIT，最有价值的一个）

| 项 | 内容 |
|---|---|
| 是什么 | cv-cat 的 TypeScript CLI（`catbus-cli`，11 平台），`msg` 资源覆盖 7 个平台的私信，562 份逐字节对拍数据兜底 |
| 借什么 | ① `msg listen -o jsonl` 的**每行一个归一化 Message**；② `msg send <text> --conversation <id> -o json` 的**信封** `{ok,data,page,error}`；③ `Conversation`/`Message` 数据模型；④ 各平台能力矩阵（哪些平台真有私信、群聊前缀 `group:`、`--item` / `--conversation` 的差异）；⑤ 退出码语义（`5 = RISK_CONTROL` ⇒ 可退避重试） |
| **不要** | ❌ 不要 fork；❌ **不要当 npm 依赖**（带 `assets-jd`/`assets-ocr` 约 115 MB onnx 模型，会把"每个渠道都拖 100MB"带进来）；✅ 只当**外部可执行文件**，stdout 就是稳定契约 |
| 复刻时 | `spawn('catbus', [platform,'msg','listen','-o','jsonl',...])` + readline 逐行解析；坏行**不毁整条流**，但单条缺 `id` 必须交给 core 拒收 |

### 4.3 AstrBot（AGPL-3.0，只借设计）

| 借什么 | 出处 | 为什么 |
|---|---|---|
| **三元组会话键** `platform:message_type:session_id` | `MessageSession`（`message_session.py:19`） | 二元组（平台+会话 id）在「群聊与私聊 id 空间重叠」的平台上会串会话 |
| **`message_str` 纯文本降级字段** | `AstrBotMessage.message_str`（`:63`） | 段链做命令匹配太难；OneBot12 `alt_message`、NoneBot `MessageSegment.__str__` 同证 |
| **`raw` 保留 + 禁入提示** | `raw_message` | 平台改版时不丢字段；但原文会污染上下文，显式禁止进提示 |
| **`PlatformMetadata` + 能力位 + 热插拔注册表** | `platform_metadata.py`、`register.py` | 渠道自描述（`login/capabilities/risk/note`）的设计来源 |
| **不要** | ❌ 禁止 `import` 其源码（AGPL 传染）；❌ 不要其 pipeline/agent/知识库（属宿主职责）；❌ 不要其"平台加载硬编码 match 表" | |

### 4.4 LangBot（Apache-2.0）

借 **SDK 分层**：消息模型与基类独立成包、宿主只依赖 SDK；manifest 四层（身份 / 能力位 / config schema / 实现入口）。可搬代码但必须保留 NOTICE —— 本仓实际只借了分层思路。

### 4.5 OneBot 11 规范（协议，不是某个实现）

- 借：事件上报 / API 调用的形状、消息段数组、`send_private_msg` / `send_group_msg`、`Authorization: Bearer`。
- **红线**：对接 QQ 只能走 **OneBot/Milky 协议**，**不能内嵌 NapCat / Lagrange / LLOneBot 的任何代码**（许可各异/无许可）。

### 4.6 官方文档源（a.k.a. 一手证据怎么找）

| 平台 | 权威源 | 为什么用它 |
|---|---|---|
| QQ 机器人 | `github.com/tencent-connect/bot-docs`（文档站 `bot.q.qq.com/wiki`） | 文档站/开放平台是 SPA，抓不到正文；文档仓可 clone |
| 企业微信（客服/应用） | `developer.work.weixin.qq.com/document/path/94670`（客服）、`/90236`、`/90239`、`/90307`（加解密） | SSR 页面可抓原文 |
| 微信公众号 | 官方文档是 SPA ⇒ 用 `silenceper/wechat`（Go SDK）的常量与结构体取 URL/字段 | 一手不可得时的**替代证据**，需标注 |
| 飞书 | `open.feishu.cn` + `lark_oapi` / `oapi-sdk-nodejs` 源码 | 签名/解密算法在 SDK 源码里是权威 |
| 钉钉 | `open-dingtalk/dingtalk-stream-sdk-nodejs` 源码 | Stream 的 ACK 形状、topic、帧类型只在源码里写清 |

> 取证纪律：每条接口细节都要能指到「官方文档原句」或「官方 SDK 源码 `文件:行号`」；拿不到就写**未核实**，不要用记忆补。

### 4.7 Chatwoot（混合许可，只借数据模型与兜底通道）

- `Channel::Api`：`identifier` + `hmac` + `webhook_url` ⇒ 本仓 `http` provider 的形态来源（"抖音/小红书永远等不到官方 adapter，所以必须有通用兜底通道"）。
- `conversation / contact / inbox` 数据模型；"adapter 必须无状态、限流判定权给 adapter、状态与调度给宿主"。
- **不借**：`enterprise/` 目录（另按 enterprise LICENSE）；它没有一个国产平台插件。

### 4.8 Apprise（注册表范式）

"丢一个文件就多一个通道"的 provider 注册表设计 + 统一 payload 自描述。**不要**它的推送语义（方向相反）。

### 4.9 E-SP-Line2（source-available，只借设计）

- `MessageEnvelope`（含 `trace_id`、幂等键、HMAC 签名）与 **命令 7 态状态机**（created/queued/sending/sent/failed/retrying/expired）—— 是现成的投递追踪模型，适合做未来的出站队列。
- 双模式接入器网关（server/client + key 鉴权 + 先鉴权再 upgrade）。
- **不借**：代码（许可禁止二次分发/SaaS）；它本身就是"电商客服消息中间件"，不是通用聚合器。

### 4.10 同工作区内部参考：`dsh-channels`（**有远端**，但你没权限也不影响复刻）

- 它是 AllBot 的设计祖先：`docs/channel-contract.md` v1（约 711 行，冻结的渠道契约）、5 个原生 provider 真机验过、`docs/shared-pitfalls.md`（坑合集）、`docs/new-platform-guide.md`（新平台写法）。
- **借形态不借代码**：它是 Cordis/DSH 宿主插件体系（`apply(ctx)`、控制台、docker 门禁、pnpm），AllBot 要的是零依赖可单跑，两者只共享设计。
- 如果拿得到：优先读 `channel-contract.md` 的 §0/§1/§2b/§4/§6（纪律 / 消息模型 / 自描述 / 重试分类 / 假平台约定）。

### 4.11 明确不借（有据可查）

| 对象 | 为什么 |
|---|---|
| Ferdium / Rambox | 只能拿未读计数，拿不到消息内容 |
| Apprise / Novu / Bark（当产品） | 推送语义相反 |
| Chatwoot / Zammad / FreeScout（当产品） | 无国产平台插件 |
| Customer-Agent | 无 LICENSE |
| XianYuApis / TaoBaoApis / DouYin_Spider / Spider_XHS | 无许可 |
| Wechaty | puppet 需付费 token（`padlocal.io` 已不可达） |
| WeChatFerry / itchat | 已归档 / 停在 2018 |
| NapCat / Lagrange.Core / LLOneBot | 自定义/无许可/GPL —— 只能**进程外**对接 |

---

## 5. 从零动手：包契约与实现规格

### 5.1 先定 10 条设计决定（ADR）

| # | 决定 | 理由 |
|---|---|---|
| 1 | 零运行时依赖，Node ≥ 22.18 | 自带 WebSocket/fetch/node:http；clone 下来直接跑，小工具不该有安装门槛 |
| 2 | 一个 provider 包**可以**注册多个渠道（catbus 5 平台共用一个包） | 共享传输层与登录态目录，平台差异只在「平台 id + 群聊前缀 + 能力」⇒ 能参数化就不要复制 |
| 3 | provider 只做翻译 | 去重/重试/会话键/串行/路由归 Hub，否则同一件事每个 provider 结论不同 |
| 4 | `messageId` 必填，拿不到就拒收计数 | 去重与幂等的事实源；编 id 会让统计失真 |
| 5 | 会话键三元组 | 见 §4.3 |
| 6 | 非法消息也交给 core 拒收 | provider 私吞会让 `rejected` 永远是 0 |
| 7 | planned/unavailable 必须显式注册 | 否则用户以为漏了；矩阵是唯一进度事实源 |
| 8 | 未实现渠道必须有 `note` | 由 conformance 机器校验 |
| 9 | 每个 provider 必须有假平台测试，`node --test` 不碰网络不要凭据 | 无凭据可跑是硬要求 |
| 10 | `raw` 只许审计，禁入模型提示 | 平台改版不丢字段，但不能污染上下文 |

### 5.2 `core` 契约（核心 API，照这个形状实现）

```js
// 枚举
WAY      = { official, protocol, cli, automation, webhook }
STATUS   = { implemented, planned, unavailable }
RISK     = { none, low, medium, high }

// 定义并校验 provider（缺字段直接抛，防止半成品混进注册表）
defineProvider(spec) -> provider

// spec 字段
{
  id, label, platform, way, status?, risk?,
  login: { kind: 'qr'|'credentials'|'external', hint, portalUrl? },
  capabilities: { chatTypes: ['dm'|'group'], media: { inbound[], outbound[] } },
  accounts: { listAccountIds(), resolveAccount(accountId) },   // implemented 必填
  inbound:  { start(accountId, emit, signal), address?() },    // implemented 必填
  outbound: { sendText(accountId, peer, {text, media?}, signal) }, // implemented 必填
  note?, source?,
}

// 统一消息模型（normalizeInbound 的产出）
{
  platform, channel, way, accountId,
  messageType: 'dm'|'group',
  sessionId,
  sessionKey: 'platform:messageType:sessionId',
  messageId,                       // 必填
  sender: { id, name? },
  messageStr,                      // 纯文本降级，给不出就 ''
  segments: [],                    // 可选段链
  media: [{ kind:'image'|'voice'|'video'|'file', url|path }],
  timestamp,                       // ISO8601
  raw,                             // 只许审计
}

// Hub
createHub({ dedupeTtlMs = 600000, dedupeMax = 20000, now, logger }) -> {
  register(provider) -> unregister(),
  channels() -> 渠道自描述数组（矩阵/CLI/UI 的唯一数据源）,
  onMessage(listener) -> off(),
  ingest(provider, accountId, draft) -> { ok, message?, problem? }, // 非法 → rejected+1
  startChannel(channelId, accountId) -> { ok, promise, alreadyRunning? }, // 同步返回！
  stopChannel(...), startAll(), stopAll(),
  send(channelId, accountId, peer, message, signal),
  stats() -> { inbound, rejected, deduped, outbound, failed, running, channels },
}

// 去重：键 = `${channel}|${accountId}|${messageId}`，TTL + 上限 LRU；命中 → deduped+1
```

**四条实现约束（血泪，必须遵守）**：
1. `startChannel` 必须**同步返回**（provider 的 `inbound.start` 是跑到 abort 的长任务，await 会死锁）。
2. `stopChannel` 可能早于 provider 启动 ⇒ 启动前判 `signal.aborted`，已 abort 就不启动。
3. HTTP server 关闭必须 `closeAllConnections()`。
4. 长任务的 promise 必须挂 `.catch()`，否则 unhandled rejection 会杀掉进程。

### 5.3 一个 provider 的最小写法（伪代码）

```js
export function createXxxProviders({ accounts = [] }) {
  if (accounts.length === 0) return []        // 没配账号就不注册（默认关闭）
  return [defineProvider({
    id: 'xxx', label: '…', platform: '…', way: WAY.official, risk: RISK.none,
    source: '官方开放平台',
    login: { kind: 'credentials', hint: '去 …拿 appId/appSecret' },
    capabilities: { chatTypes: ['dm'], media: { inbound: [], outbound: [] } },
    accounts: {
      listAccountIds: () => accounts.map(a => a.id),
      resolveAccount: (id) => { /* 找不到就抛 */ },
    },
    inbound: {
      async start(accountId, emit, signal) {
        // 建立长监听/起本地 HTTP server；
        // 每条平台消息 → emit(draft)（draft 没有 messageId 也照发，让 core 拒收计数）
        // signal.abort 时清理并 resolve
      },
    },
    outbound: {
      async sendText(accountId, peer, message, signal) {
        // 调平台 API → { ok, platformMessageId?, error?, retryable? }
      },
    },
  })]
}
```

**出站返回值约定**：`{ ok:true, platformMessageId? }` 或 `{ ok:false, error, retryable:boolean }`。
可重试的分类依据：网络错误 / 频率限制（如企微 `45009`、catbus `RISK_CONTROL`）可重试；
参数错、窗口过期（公众号 `45015`）、空文本**不可重试**。

### 5.4 CLI 契约（4 个命令，参数照抄）

```text
allbot platforms [--json]                         # 列出注册表（含 planned，带 note）
allbot doctor [--json]                            # 渠道数/实现数/按方式/high-risk 清单/未实现清单
allbot listen [--jsonl]                           # 启动全部已实现渠道，入站打到 stdout
allbot send <channel> <account> <dm|group> <peerId> <text...>   # 出站，输出 JSON 结果
公共选项：--config <path>（默认 ./allbot.config.json）、--json/--jsonl
```

`listen` 必须同时接 `SIGINT` 与 `SIGTERM`（Windows 上 `child.kill()` 走 SIGTERM），
退出前 `hub.stopAll()`。`assemble(config)` 要能被测试 import（**被 import 时不许自动执行 main**，
用 `import.meta.url === pathToFileURL(process.argv[1]).href` 判断）。

### 5.5 13 个渠道的实现要点

| 渠道 | 入站 | 出站 | 账号字段 | 必须知道的坑 |
|---|---|---|---|---|
| `http` | `node:http` 监听 `port/path`，收宽松 JSON（兼容 `text/content/from/conversationId/id` 等别名）；配了 `token` 时校验请求头 `x-allbot-token` 或 `?token=` | `POST replyUrl`，body `{conversationId, messageType, text, messageId?}` | `port/path/token/replyUrl` | `closeAllConnections()`；这是唯一 L3/E2E 渠道 |
| `onebot` | 作为客户端连 `wsUrl`（OneBot 11 正向 WS），把事件段链转草稿 | `POST ${httpUrl}/send_private_msg` 或 `/send_group_msg`，可选 Bearer | `wsUrl/httpUrl/accessToken` | 段链→`messageStr` 要有降级文案（`[图片]`/`@某人`）；协议端版本漂移 |
| `catbus`×5 | 子进程 `catbus <platform> msg listen -o jsonl -a <account>` 逐行读 | 子进程 `catbus <platform> msg send <text> --conversation <id> -o json -a <account>`，解析 `{ok,data,error}` | `binPath` + `{id,platform,account,binPath?,script?}` | 坏行不毁流；缺 `id` 拒收；`RISK_CONTROL`/`NETWORK` 可重试；xhs 才有 `group:` 群聊；淘宝/京东不支持 `--to` |
| `qqbot` | `POST bots.qq.com/app/getAppAccessToken` → 网关 → WS；`AT_MESSAGE_CREATE`/`DIRECT_MESSAGE_CREATE` 转草稿 | `POST /channels/{channel_id}/messages`、`/dms/{guild_id}/messages`；群/单聊端点走 `config.paths` | `appId/appSecret/sandbox/paths` | 发消息要求机器人 WS 在线；被动回复带 `msg_id` 且 5 分钟有效；频率 1s≤5 条；主动消息每天 20 条 |
| `wecom_kf` | 回调 `Event=kf_msg_or_event`（带 `Token/OpenKfId`）→ **先回 200** → `sync_msg` 拉取 | `kf/send_msg`（带 `open_kfid`） | `corpId/corpSecret/token/encodingAesKey/openKfId/port/path` | **只转 `origin=5`**（防自环）；`sync_msg` 回传 `Token`；5 秒内响应 |
| `wecom` | 被动回调 XML | `message/send`（带 `agentid`） | `corpId/corpSecret/agentId/token/encodingAesKey/port/path` | 只收 `MsgType≠event`；`45009` 可重试；与 wecom_kf 共用加解密 |
| `mp` | 回调 XML（明文/安全双模式） | `cgi-bin/message/custom/send` | `appId/appSecret/token/encodingAesKey/port/path` | 两条签名规则都要实现；**48h 窗口**、`45015` 不可重试；仅服务号 |
| `feishu` | 事件订阅 v2（`url_verification` 挑战 + AES 解密 + sha256 验签） | `POST /open-apis/im/v1/messages?receive_id_type=…` | `appId/appSecret/encryptKey/verificationToken/port/path` | 只在配了 Encrypt Key 时验签；`content` 是 JSON 字符串；**只收 `sender_type=user`** |
| `dingtalk` | `POST gateway/connections/open`（**`Accept: application/json`**）→ WS → SYSTEM/CALLBACK 帧 | **POST 消息体里的 `sessionWebhook`**（per-message，会过期） | `clientId/clientSecret` | SYSTEM 帧也要回 ACK；CALLBACK 的 `data` 是 JSON 字符串；`conversationType='2'` 当群聊属未核实约定 |

### 5.6 测试策略（无凭据可跑，这是硬门槛）

| 假平台类型 | 做法 | 用在哪 |
|---|---|---|
| 假 CLI | 测试里把 `binPath` 换成 `node tests/fake-catbus.mjs`，用脚本产出 jsonl/信封 | catbus |
| 假 fetch | 注入 `fetchImpl`，按 URL 返回固定响应 | 官方 6 个 |
| 假 WebSocket | 注入 `WebSocket` 实现（`onopen/onmessage/send` 最小桩） | onebot / qqbot / dingtalk |
| 真本地 HTTP | 测试里真起 `node:http` server，走真 POST/回调 | http / 企业微信 / 公众号 / 飞书 |
| 加解密回环 | 用同一套算法 `encryptForTest` → provider `decrypt` → 断言明文 | wecom_kf / wecom / mp / feishu |
| 真进程 E2E | `spawn(node, cli listen --jsonl)` + 真 HTTP 端口 + 断言 stdout | http（唯一） |

**测试文件的约定**：每个包 `tests/<name>.test.mjs`；假平台文件与测试同包（`tests/fake-*.mjs`）；
`node --test` 不碰网络、不要凭据；有长连接句柄时必须 `--test-force-exit`。

---

## 6. 硬约束与踩过的坑（新仓必须写进 AGENTS.md）

### 6.1 九条纪律

1. 不加运行时依赖。要加先写理由。
2. provider 只做翻译：去重/重试/会话键/串行归 core。
3. 未实现渠道必须登记 `planned`/`unavailable` 到矩阵，并在代码里写原因，**不许静默缺省**。
4. 每个 provider 必须有假平台测试，`node --test` 不碰网络、不要凭据。
5. 新 provider 必须过 conformance（`label/source/login/way/status/risk/note（未实现时）/capabilities`）。
6. `messageId` 必填，拿不到就拒收并计数，不许编。
7. 非法消息也要交给 core 拒收，provider 不许自己吞。
8. 验证等级落到台账：新渠道至少 L1，别把「写了代码」写成「能用」。
9. 中文注释/文档，英文标识符。

### 6.2 四个进程级坑（第 1 轮就要修）

| 坑 | 症状 | 修法 |
|---|---|---|
| `await provider.inbound.start()` | 测试 120s 挂起、CLI 卡死 | 长任务不能 await：同步返回 + 给 `promise` |
| `stopChannel` 早于启动 | 「停了又起来」的僵尸连接 | 启动前判 `signal.aborted` |
| `server.close()` | `node --test` 永不退出 | `closeAllConnections()` + `--test-force-exit` |
| provider 私吞非法消息 | `rejected` 永远 0 | 非法 draft 也交给 core |

### 6.3 平台侧易错点（汇总，细节见 §5.5）

- **自环**：企微客服只转 `origin=5`、企微应用只收 `MsgType≠event`、飞书只收 `sender_type=user`。
- **先回 200 再异步处理**：企业微信 5 秒超时。
- **签名/解密**：企微系两条签名规则（明文/安全）、PKCS7 块长 32 而非 16、飞书 IV 取密文前 16 字节、飞书解密 key=`sha256(encryptKey)`。
- **回复地址不是固定 API**：钉钉 `sessionWebhook`（会过期）、QQ 被动回复 5 分钟。
- **窗口/频控是硬限制，不是边缘 case**：公众号 48h、抖音 3 条/48h、QQ 每天 20 条主动消息。

### 6.4 文档纪律（本仓实际踩过的漂移）

矩阵、台账、README 的进度数字**必须与代码同步**，并用测试守护：
- `packages/planned/tests/planned.test.mjs` 校验 planned id 都在 `docs/channel-matrix.md` 里出现；
- `conformance.test.mjs` 校验全量注册表 100% 合规；
- 每次改渠道就同步三处：README 进度表 / 矩阵 / 配置样例。

---

## 7. 验收：做到什么程度算「复刻完成」

### 7.1 六条完成判据（原目标的验收标准，第 2 轮即已达成，第 7/9 轮升级证据）

| # | 判据 | 现在的证据 | 复刻后怎么验 |
|---|---|---|---|
| 1 | 统一消息模型 | `core.normalizeInbound` + 三元组会话键 + `messageStr` 降级 + `raw` 保留 | `core.test.mjs` 全绿；手写一条 draft 走 `ingest` 看输出字段 |
| 2 | 渠道注册表 + 自描述 | `hub.channels()` 的 `label/way/status/risk/login/capabilities/note/source` | `platforms --json` 有 20 条且字段齐全 |
| 3 | ≥4 类接入方式的 provider | 实际 5 类：official 7 / protocol 2 / cli 9 / automation 1 / webhook 1 | `doctor` 的 `按方式` 行 |
| 4 | 每个 provider 有假平台测试、无凭据可跑 | 13 个实现全有 `tests/*` | 断网 + 无配置跑 `node --test` 全绿 |
| 5 | 全量渠道矩阵（含负向结论） | `docs/channel-matrix.md` 20 渠道 + 不做清单 + 许可红黑榜 | 人工核对 + planned 一致性测试 |
| 6 | 可运行 CLI | `platforms/doctor/listen/send` 四个命令 + 真进程 E2E | `npm run test:e2e` 绿；手动 `listen` 收一条 http 消息 |

### 7.2 复刻完成的三个档位

| 档 | 内容 | 验收 |
|---|---|---|
| **A · 等同于当前状态（推荐）** | 9 轮全做完 | `127 pass`；`doctor` 输出 `20（实现 13 / planned 6 / unavailable 1）`；`按方式` 五行数字一致；conformance 100%；E2E 绿；台账 `docs/verification.md` 13 行 + 真机 0 |
| **B · 最小可用（赶时间）** | 第 1、2、7 轮 + 至少官方 1 条 | core + http + onebot + catbus + CLI + E2E；`platforms` 至少 4 条；测试全绿 |
| **C · 超出当前状态** | 补 L4 真机 / 持久化 / 控制台 | 见 §8，任一项要有真机或真进程证据才知道"能用" |

### 7.3 每轮回归门槛（测试数只有一个方向：不减）

`46 → 61 → 75 → 87 → 97 → 108 → 110 → 121 → 127`

任一数字对不上，说明那一轮少做了东西（新增 provider 至少带来 ~10 条测试：入站映射、出站、错误分类、自描述、加解密/签名）。

### 7.4 刻意保持"未完成"的（别当成缺陷）

- **L4 真机 = 0**：没有任何渠道接真实账号收发。这是**已知且明确写在台账与 README 里**的最大缺口，不是遗漏。
- planned 6 个：其中 4 个（B站/快手/微博/拼多多）是上游 catbus `msg` 仍 planned 或平台无可用通道；`milky` 是排期未到；`wechat_auto` 是 2026 年微信逆向生态崩塌、主动不做。都不是缺陷。
- 持久化、Web 控制台、重试队列：**刻意不做**，属于下一阶段（§8）。

---

## 8. 如果继续做：下一步的优先级

| 优先级 | 事项 | 为什么 / 怎么做 | 验收 |
|---|---|---|---|
| **P0** | 打通第一条 **L4 真机** | `dingtalk`（Stream 主动连出，不要公网回调）或 `onebot`（本机 NapCat + 自己的 QQ 号，无需企业资质）是最短路径 | 台账把该渠道改成 L4，附真实收发截图/日志 |
| **P0** | 出站重试队列 + 持久化 | 现在只有**内存去重表**，重启即丢；参考 E-SP-Line2 的命令 7 态状态机做最小实现；SQLite 落库 | 重启后 `deduped` 不重复推送、失败可重投 |
| **P1** | 最小 Web 控制台 | `platforms --json` 已够渲染；展示渠道状态/风险红标/登录入口 | 页面能列出 20 渠道并标红 high-risk |
| **P1** | `milky` 协议端 | OneBot 12 事实让位给 Milky；收发段类型分离是关键改进 | L1 假平台测试 + 台账 |
| **P2** | `automation` 方式（Playwright 网页私信） | 覆盖只有网页版的平台；稳定性差，必须标 high risk | 假页面 + 一条真实网页会话 |
| **P2** | 补齐 catbus 新平台（B站/快手/微博/拼多多） | **只跟踪上游**：catbus 什么时候把 `msg` 从 planned 变 implemented 再做 | 上游 released 后再动，别自写逆向 |
| **P3** | 群聊路由（仅 @ 才回复） | 这是 adapter **之上**的路由层，不要写进 provider | 规则可配 + 单测 |

---

## 9. 已知漂移与待修（交接时别被误导）

| 漂移 | 事实 | 影响 |
|---|---|---|
| `README.md` 标题仍写「当前进度（2026-10-27 第 2 轮）」 | 实际已到第 9 轮 | 只是文案陈旧 |
| `README.md` 里 `doctor` 快照写「实现 12 / planned 7」 | 实际 **13 / 6** | 数字以本文件 §2.5 为准 |
| `allbot.config.example.json` 的 `$schema` 指向 `./docs/config-schema.json` | **该文件不存在** | 编辑器无补全；复刻时要么补 schema 要么删掉这行 |
| 无配置时 `doctor` 只显示 7 个渠道 | 设计使然（没配置就零渠道） | 容易误判"实现丢了"；验收先复制样例配置 |
| `docs/architecture.md` §5 的"下一步"仍是第 1 轮时写的 | 后来 2–9 轮已做掉大部分 | 以 §8 为准 |
| 台账里 L2 的判据是"回调类渠道" | 官方六渠道里 qqbot/dingtalk 是 L1（无加密回调，走 WS 协议形状验证） | 不是漏标 |

---

## 10. 交接物清单

### 10.1 原机上有、但**不需要带走**的

| 路径 | 内容 | 为什么不带走 |
|---|---|---|
| `_deliverables/msg-aggregation-2026-10-27/` | 1 份主报告 + 8 张证据卡（约 200 KB，全部带 URL/源码行号） | 结论已内联到 §4；要复现证据按 §4.6 重新核 |
| `_deliverables/allbot-2026-10-27/` | 蓝图（含 14 渠道矩阵、复用决策记录、三期路线） | 已被 §1/§3/§4 吸收 |
| `_scratch/msgagg-research/` | 11 个浅克隆的取证仓 | 体积大，可随时重 clone |
| `_scratch/allbot-poc/` | 并入 dsh-channels 之前的 catbus provider 契约原型 | 已被 `packages/provider-catbus` 取代 |

### 10.2 建议随交接带走的（3 件）

1. **本文**（`docs/handoff-rebuild-from-zero.md`）—— 唯一规格。
2. **`allbot/` 目录本身**（基线 39 个文件、约 281 KB，含全部测试）—— 如果能直接拷目录，就不必从零重写；拷过去 `node --test` 立刻可验。
3. **`allbot.config.example.json`** —— 渠道配置的字段契约（不含任何真密钥；本仓从未提交过密钥）。

> 三个文件（或一个目录 + 本文）就够。**不要**带走 `allbot.config.json`（含密钥，且被 gitignore）、
> 不要带走 `node_modules`（本仓没有）、不要带走任何平台的 Cookie/登录态（`~/.catbus/` 之类）。

### 10.3 交接前 5 分钟（强烈建议做，否则下次还得再来一遍）

```bash
cd allbot
git init -q && git add -A && git commit -m "chore: import baseline"   # 如果拿不到原 .git
git remote add origin <一个私有仓地址>                                  # ← 这一步当初没做，是这次交接的根因
git push -u origin main
```

> 原项目的唯一教训：**没有远端仓库 = 没有交接能力**。代码、测试、文档都在，但别人拿不到。
> 哪怕只是一个私有 Gitee/Codeup 仓，也比"靠文档复刻"便宜一个数量级。

---

## 附：一页速查（打印用）

```
目标：20 渠道登记 / 13 实现 / 5 类方式 / 127 测试 / 真机 0
顺序：0 调研拍板 → 1 core+catbus+onebot+http+CLI(46) → 2 qqbot+planned(61)
      → 3 wecom_kf(75) → 4 feishu(87) → 5 wecom+共享加解密(97)
      → 6 mp(108) → 7 真进程 E2E(110) → 8 dingtalk(121) → 9 conformance+台账(127)
铁律：零依赖 / 不复制三方代码 / provider 只翻译 / messageId 必填 / planned 必须登记
      / 假平台测试无凭据 / startChannel 同步返回 / closeAllConnections
借：catbus(CLI, MIT) + AstrBot(设计, AGPL) + OneBot11 + 官方文档五套(QQ/企微/公众号/飞书/钉钉) + dsh-channels(契约形态)
停：六条判据达成即停；再往上做就是 L4 真机、持久化、控制台
验：node --test --test-force-exit → 127 pass；doctor → 20（13/6/1）
```
