# wechat-selkies 微信 automation 渠道设计与实施计划

> **状态**：设计草案（未实现，待评审）。
> **日期**：2026-12-10。
> **适用**：AllBot 单用户 Web 收件箱；一个部署一个实例所有者。
> **事实源**：[AMS v1](../ams-v1-protocol.md) · [账号接入契约](../account-connection.md) · [代码组织](../code-organization.md) · [渠道矩阵](../channel-matrix.md) · [验证台账](../verification.md)。
> **外部项目**：`F:\work\wechat\project\wechat-selkies`（nickrunning/wechat-selkies，MIT；底座 Selkies MPL-2.0；官方微信 Linux 客户端为腾讯专有软件）。
>
> **变更（2026-12-11）**：已移除登录后的自动数据库密钥抓取（`wxexport capture --attach`）。登录只负责立即绑定账号，不再用 ptrace 冻结微信窗口；发送与窗口可用，DB 入站需要容器中已有密钥。详见 [wechat-selkies 接入文档](../channel-setup/wechat-selkies.md)。
>
> **变更（2026-12-11，纯 UI 入站）**：新增 `inboundMode:"ui"`（`enableExport:false` 时自动启用）。不读数据库密钥、不调导出 API，改为轮询 Pelorus 主窗口大纲：会话预览变化后按坐标打开会话、读取 `label` 与 `list "消息"`，用显示名作 `sessionId`、合成的 `ui:<显示名>:<序号>` 作 `messageId`。出站可直接按显示名发送，不查导出 `/chats`。限制（界面切换、仅可见消息、非原生 ID）见接入文档 §3.7。代码：`src/ui-inbound.js`。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 AllBot 中新增 `wechat_selkies` 渠道：按需下载并启动官方微信 Linux 容器，登录前完成运行环境准备，登录后通过只读导出 API 收文本消息、通过 Pelorus 桌面 API 发文本消息。

**Architecture:** 运行环境作为外部进程管理：`scripts/wechat-selkies-runtime.mjs` 负责检测 Docker、拉取镜像、创建数据目录和启动容器；provider 只连接容器暴露的本地 HTTP API。入站轮询 `/api/export/{chats,messages}`，用 `server_id` 作为平台消息 ID；出站调用 `/api/pelorus/` 的 `look/click/type/key` 操作微信桌面。镜像、容器和微信客户端都不进入 AllBot 仓库。

**Tech Stack:** Node ≥ 22.18 / ESM / `node:test` / `node:assert/strict`；零运行时依赖；Docker CLI（外部进程）；`node:child_process`、`node:http`、`node:fetch`。

**Spec:** 本文档 §1–§10；消息字段以 [AMS v1](../ams-v1-protocol.md) 为准，账号流程以 [account-connection.md](../account-connection.md) 为准，目录与依赖边界以 [code-organization.md](../code-organization.md) 为准。

## Global Constraints

- 零运行时依赖；不新增 npm 包；Docker 只通过 `node:child_process` 调用。
- 运行环境不打包进 AllBot：镜像、容器、微信客户端、容器数据都在仓库外；仓库只保留脚本和 provider 代码。
- `messageId` / `nativeId` 拿不到就拒收并计数，不编造、不用正文哈希代替。
- provider 不写配置文件；配置写回由 `packages/server/src/accounts.js` 负责。容器启动只走 `accounts.launch`、`login.start` 的快速启动（与 onebot 拉起 NapCat 同模式）或独立准备脚本；`inbound.start` 不得自动启动容器。
- 测试放各包 `tests/`，不碰网络、不需要凭据、不启动真实 Docker；假 Docker 与假 HTTP 服务必须可注入。
- 中文注释与文档，英文标识符。
- 第一版只声明文本收发的真实能力；不宣称图片、文件、语音、视频、引用、mention、thread。
- 新增渠道进入矩阵前先完成复用评估；`wechat-selkies`、Selkies、Pelorus 的许可证和复用方式必须登记到 [reuse-registry.md](../reuse-registry.md)。
- 提交前跑受影响测试与 `node --test --test-force-exit` 全量门；渠道状态变化同步 [channel-matrix.md](../channel-matrix.md)、[channel-task-progress.md](../channel-task-progress.md)、[verification.md](../verification.md)。

---

## 0. 结论与范围

| 项 | 结论 | 说明 |
|---|---|---|
| 运行环境按需准备 | ✅ 可行 | 照 onebot 的 NapCat 模式：下载/复用外部运行时，数据放仓库外 |
| 文本单聊收/发 | ✅ 可行 | 导出 API 收，Pelorus 发 |
| 文本群聊收 | ✅ 可行 | 导出 API 有 `@chatroom` 和发送者 |
| 文本群聊发 | ⚠️ 有条件 | UI 只能按显示名定位；同名群/联系人必须人工映射或拒绝 |
| 图片/文件/语音/视频 | ❌ 第一版不支持 | 导出只给元数据；Pelorus 只示范文本输入 |
| 引用 / mention / thread | ⚠️ 出站文本引用块 / 入站引用不支持 | 出站把 `wechat-selkies.quote.v1` 引用段渲染成文本引用块；mention/thread 不做 |
| 实时性 | ⚠️ 秒级到分钟级 | 没有推送，只能轮询；导出 DB 变化可能触发重新解密 |
| 登录 | ⚠️ 人工扫码 | 二维码在容器桌面里，必须打开浏览器扫码 |
| 无人值守 | ⚠️ 有条件 | 首次扫码、掉线重登、Docker 常驻都需要人 |
| 替代 `wechat_ipad` | ❌ 不建议 | `wechat_ipad` 已是 L4，有 WS 推送、原生 ID、图文收发；本渠道是补充 |

**2026-12-10 本机探测**：Docker CLI `29.9.2` 已安装；`Docker Desktop.exe` 存在但 daemon 未运行（`npipe:////./pipe/dockerDesktopLinuxEngine` 连接失败），因此镜像与容器状态暂不可知。实施前先完成 §12 Task 0 的探针。

---

## 1. 背景与复用评估

`wechat-selkies` 把官方微信 Linux 客户端跑在 Docker 容器里，通过 Selkies WebRTC 提供浏览器桌面，并额外提供两块可编程能力：

1. **Pelorus 桌面 API**：`/api/pelorus/desktop`、`/window/{id}/tree`、`/tools`、`/tool`；工具包含 `look`、`click`、`type`、`key`。没有推送、SSE、长轮询；单窗口最多读 1500 个控件；节点只有临时 `[e…]` 引用，没有稳定消息 ID。
2. **只读导出 API**：端口 3003，`/api/export/chats`、`/messages`、`/moments`、`/download`。消息含 `local_id`、`server_id`、`create_time`、`type`、`sender_id`、`is_self`。需要 `ENABLE_WECHAT_EXPORT=true`、首次启动 `--cap-add SYS_PTRACE` 抓数据库密钥；密钥抓取目前只支持 Linux x86-64；接口是明文 HTTP + Basic。

**复用结论**：

- `wechat-selkies`：MIT，外部 Docker 镜像/容器，不复制源码。
- Selkies / Pelorus：MPL-2.0，只通过 HTTP API 调用，不修改、不复制源码；若未来修改其代码，修改文件必须按 MPL-2.0 开源。
- 微信 Linux 客户端：腾讯专有软件，随官方镜像运行；自动化操作属于平台条款灰区，风险按 `high` 登记。
- 不采用「把微信客户端或镜像打进 AllBot」的方案；不采用「用正文哈希伪造消息 ID」的方案。

---

## 2. 设计决策

| 编号 | 决策 | 状态 | 理由 |
|---|---|---|---|
| D1 | 渠道 id 用 `wechat_selkies`，label「微信桌面版（Selkies）」 | 建议 | 明确运行依赖；避免与 `wechat_ipad`、`mp` 混淆 |
| D2 | `way: automation`，`risk: high` | 决定 | UI 自动化 + 非官方操作；官方客户端降低协议风险但不消除条款风险 |
| D3 | 运行环境外部化，镜像默认由 wechat-selkies 源码**本地构建**（`allbot-wechat-selkies:local`），数据目录在仓库外 | 决定 | 用户要求不打包；Docker Hub 的 `1.0.6`/`latest`/`edge` 不含导出 API，`docker pull` 得到的是无法入站的镜像 |
| D4 | 入站轮询导出 API，出站用 Pelorus | 决定 | 纯 UI 拿不到稳定 messageId；导出 API 提供 `server_id` |
| D5 | `nativeMessageId = String(server_id)`；`server_id` 缺失/为 0 时拒收并计数 | 硬约束 | AGENTS §6.1.6；不伪造 |
| D6 | 第一版媒体能力为空；非文本消息映射为 `unsupported` 段 | 决定 | 导出 API 不给媒体字节，Pelorus 只支持文本输入 |
| D7 | 登录流程 `kind: 'browser'`，打开 `https://127.0.0.1:<httpsPort>` | 决定 | 二维码在容器桌面里，AllBot 无法直接显示 QR |
| D8 | 不自动安装 Docker；只检测并引导 | 决定 | 安装需要管理员/WSL2/可能重启，不能安全自动化 |
| D9 | 容器生命周期由独立脚本/`accounts.launch` 管理；`inbound.start` 不启动容器 | 决定 | provider 不得启动/重启渠道 |
| D10 | 一个账号一个容器；第一版先做单账号，配置结构预留多账号 | 建议 | 多账号资源翻倍；先验证单账号闭环 |
| D11 | 出站接受 `text` 与 `wechat-selkies.quote.v1` 引用段（渲染为文本引用块）；`image`/`file`/原生 `replyTo` 显式拒绝 | 决定 | 入站引用不支持，出站用文本引用块保证规则真实；拒绝优于静默降级 |
| D12 | 同名会话默认拒绝发送；允许 `chatNameOverrides` 人工映射 | 决定 | UI 只能按显示名搜索，不能可靠区分同名 |

**待评审/待取证**：

- 登录成功检测：Pelorus 窗口标题/控件标记是否足够稳定；若不稳定，退化为「登录后点检测」的 `external` 流程。
- 导出 API 轮询成本：每次源 DB 变化可能整库解密；需要 Task 0 实测。若过慢，另立 sidecar/`docker exec + sqlcipher` 增量查询方案。
- 文本长度上限：微信输入框的真实上限待真机核实；未核实前不拆分、不宣称上限。
- Docker Desktop 自动启动：默认只提示；是否增加显式 `--start-docker-desktop` 由用户决定。
- 多账号是否进入第一版：默认先单账号，配置结构不阻碍后续扩展。

---

## 3. 总体架构

```text
AllBot serve (Node)
├── packages/provider-wechat-selkies
│   ├── src/runtime.js       → docker CLI（检测/拉镜像/启停/健康）
│   ├── src/export-client.js → http://127.0.0.1:<exportPort>/api/export/*
│   ├── src/pelorus.js       → http://127.0.0.1:<httpPort>/api/pelorus/*
│   ├── src/inbound.js       → 轮询 + 水位 + 去重
│   ├── src/mapper.js        → 导出消息 → AMS 草稿
│   └── src/outbound.js      → 打开会话 + 输入 + 发送 + 确认
└── scripts/wechat-selkies-runtime.mjs
    └── 调用 provider 的 runtime 模块，提供 prepare/status/start/stop/logs/update/remove

Docker 容器（仓库外）
├── 官方微信 Linux 客户端
├── Selkies WebRTC 桌面
├── Pelorus（/api/pelorus/）
└── 只读导出服务（/api/export/）
    └── /config 挂载到 <dataDir>
```

---

## 4. 运行环境管理

### 4.1 状态机

```text
absent
  → cli_missing        docker 命令不存在
  → daemon_down        CLI 存在但 docker info / version 失败
  → image_missing      daemon 可用但镜像不存在
  → container_absent   镜像存在但容器未创建
  → container_stopped  容器存在但未运行
  → unhealthy          容器运行但 /api/health 不通
  → ready              容器健康，但微信未登录
  → logged_in          微信主窗口可用
```

### 4.2 命令

```text
npm run wechat-selkies-setup    # prepare：检测 + 拉镜像 + 建目录 + 启容器 + 等健康
npm run wechat-selkies-status   # 输出 docker / 镜像 / 容器 / 健康 / 登录态
npm run wechat-selkies-start    # docker start
npm run wechat-selkies-stop     # docker stop
```

脚本还支持：

```text
node scripts/wechat-selkies-runtime.mjs prepare [选项]
  --image <ref>             镜像 tag，默认 allbot-wechat-selkies:local（本地构建）
  --build-context <path>    从 wechat-selkies 源码本地构建镜像（推荐）
  --data-dir <path>         默认仓库外目录（见 §4.3）
  --container <name>        默认 allbot-wechat-selkies-<accountId>
  --http-port <port>        默认 39000（容器内 3000）
  --https-port <port>       默认 39001（容器内 3001）
  --export-port <port>      默认 39002（容器内 3003）
  --no-export               不启用导出 API，入站不可用（仅用于排障）
  --password <value>        不传则生成随机密码
  --image-tar <path>        离线镜像，走 docker load（优先于构建）
  --registry <mirror>       覆盖镜像 tag 的 registry 前缀
  --docker <path>           覆盖 docker 可执行文件路径，默认 docker
  --start-docker-desktop    显式请求启动 Docker Desktop（Windows）
  --dry-run                 只打印将执行的 docker 命令
  --force                   镜像/容器已存在时仍重新准备（不删除数据）
  --recreate                配置变化时重建容器（保留数据卷）
  --purge-data              仅 remove 时可用；删除数据前必须二次确认
```

### 4.3 默认路径

| 平台 | 数据目录 |
|---|---|
| Windows | `%LOCALAPPDATA%\AllBot\runtime\wechat-selkies\<accountId>` |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/allbot/runtime/wechat-selkies/<accountId>` |
| macOS | `~/Library/Application Support/AllBot/runtime/wechat-selkies/<accountId>` |

数据目录保存微信登录态、聊天数据、导出密钥和 `runtime.env`，权限设为仅当前用户可读。不得放进仓库，不得提交。

### 4.4 容器启动参数

```text
docker run -d
  --name <containerName>
  --restart unless-stopped
  --shm-size 1g
  -p 127.0.0.1:<httpPort>:3000
  -p 127.0.0.1:<httpsPort>:3001
  -p 127.0.0.1:<exportPort>:3003
  -v <dataDir>:/config
  --env-file <dataDir>/runtime.env
  [--cap-add SYS_PTRACE]        # 仅 enableExport=true
  <image>
```

`runtime.env` 至少包含：

```dotenv
PUID=<host uid，Linux/macOS 取 id -u；Windows 默认 1000>
PGID=<host gid，Linux/macOS 取 id -g；Windows 默认 100>
TZ=Asia/Shanghai
LC_ALL=zh_CN.UTF-8
CUSTOM_USER=abc
PASSWORD=<generated>
AUTO_START_WECHAT=true
ENABLE_WECHAT_AUTO_LOGIN=true
ENABLE_WECHAT_EXPORT=true
WECHAT_EXPORT_PORT=3003
```

密码不打印到终端、不写日志、不出现在 `describe`/`status`；`docker inspect` 能看到容器环境变量，因此只在本机可信环境运行。

Pelorus/导出客户端优先走容器的 HTTP 端口（3000 / 3003）。如果某个镜像只在 HTTPS 3001 暴露 Pelorus，客户端使用 `node:https` 并只对 `127.0.0.1` 关闭证书校验；不要把该开关用于远程地址。

### 4.5 按需下载规则

| 资源 | 策略 |
|---|---|
| Docker CLI / Desktop | 不自动安装；检测不到时给官方下载入口；Windows 可显式请求启动已安装的 Desktop |
| 容器镜像 | 默认从 wechat-selkies 源码本地 `docker build`（`allbot-wechat-selkies:local`）；已存在则复用；支持 `--image-tar` 离线 `docker load`；不自动 pull 发布镜像（1.0.6/latest/edge 不含导出 API） |
| 微信客户端 | 已包含在镜像中，不单独下载 |
| 数据目录 | 不存在时创建；存在时复用；不自动清空 |
| 镜像更新 | 显式 `update`：用当前镜像重建容器并保留数据；提供 `--build-context`/`--image-tar` 时才重新构建/加载镜像，不自动拉取新镜像 |

**失败处理**：

- daemon 未运行：返回 `DOCKER_DAEMON_DOWN`，提示启动 Docker Desktop；`--start-docker-desktop` 才尝试启动。
- 镜像拉取失败：保留已下载层，返回 registry/网络错误；支持重试和镜像源。
- 端口被占用：`prepare` 在启动前检测；冲突时要求改端口，不静默换端口。
- 容器已存在但配置不同：返回 `RECREATE_REQUIRED`，要求显式 `--recreate`；不自动 `docker rm`。
- 健康检查超时：保留容器，输出 `docker logs --tail` 提示；不自动删除。

---

## 5. AllBot 接入契约

### 5.1 provider 元数据

```js
{
  id: 'wechat_selkies',
  label: '微信桌面版（Selkies）',
  platform: '微信',
  way: WAY.automation,
  status: STATUS.implemented,
  risk: RISK.high,
  login: { kind: 'external', hint: '先运行 npm run wechat-selkies-setup，再在浏览器桌面扫码。' },
  capabilities: {
    chatTypes: ['dm', 'group'],
    media: { inbound: [], outbound: [] },
    segments: {
      receive: ['text', 'unsupported'],
      send: ['text', 'custom'],
    },
    custom: ['wechat-selkies.quote.v1'],
    reply: { quote: false, thread: false, passive: false },
  },
}
```

### 5.2 账号状态与启动

| 方法 | 行为 | 超时 |
|---|---|---|
| `accounts.listAccountIds()` | 返回配置中的账号 id | — |
| `accounts.resolveAccount(id)` | 找不到时抛错 | — |
| `accounts.describe(id)` | 只返回 id、label、baseUrl/container 状态；不含密码 | — |
| `accounts.status(id)` | 容器状态 + `/api/health` + 微信登录标记；快速失败 | 框架 6s |
| `accounts.launch(id)` | 镜像已存在时 `docker start`；返回 `{ok, alreadyRunning, message}` | 框架 15s |
| `accounts.login.start({accountId})` | 读顶层 `wechatSelkies.runtime`；镜像缺失/daemon 未运行时返回 `external` 指引；容器停止时可快速 `docker start` 后返回 `browser` | 框架 15s |
| `accounts.login.poll(flowId)` | 检查健康 + 登录标记 + 导出 `/status` 的 `key_state.keys_ready`；成功写回账号 | 框架 10s |
| `accounts.logout(id)` | 清缓存；不停止/不删除容器和数据 | — |
| `accounts.resolvePeerName(id,{nativeId})` | 从导出 `/chats` 缓存取 `name`；未知返回 null | 框架 6s |

### 5.3 登录流程

**未准备环境**：`login.start` 返回：

```js
{
  flowId,
  kind: 'external',
  state: 'pending',
  title: '先准备微信运行环境',
  instructions: '在项目目录运行 npm run wechat-selkies-setup；完成后点「检测」。',
  helpUrl: 'https://github.com/nickrunning/wechat-selkies',
}
```

**容器已存在但停止**：`login.start` 可以调用 `docker start`（快速返回），再返回 `browser` 流程；与 onebot 的 `login.start` 拉起 NapCat 同一模式。只有镜像缺失、daemon 未运行或容器不存在时才返回 `external` 指引。`inbound.start` 仍然不得自动启动容器。

**已准备环境**：返回：

```js
{
  flowId,
  kind: 'browser',
  state: 'pending',
  title: '扫码登录微信',
  instructions: '点击「打开登录页面」，在容器桌面里用手机微信扫码。',
  url: 'https://127.0.0.1:39001',
  pollMs: 3000,
}
```

二维码截图只取登录窗口区域（x11grab `-video_size <w>x<h> -i :20+<x>,<y>`，失败回退整屏 `-vf crop`），并按 `qrRefreshMs`（默认 4000ms）缓存复用；`login.poll` 先查窗口，登录窗口仍在时不跑 Docker / 导出探测。`login.poll` 检测到微信主窗口可用、且导出 `/api/export/status` 的 `key_state.keys_ready=true` 后返回 `state:'success'` 和 `result.config`，由框架写回 `wechatSelkies.accounts[]`。如果 `passphrase_missing`，保持 pending 并提示「需要重启容器并重新登录以抓取数据库密钥」；如果 `key_derivation_failed`，返回 failed 并提示查看容器日志。账号对象至少包含：

```json
{
  "id": "wechat-selkies-main",
  "runtime": {
    "image": "allbot-wechat-selkies:local",
    "dataDir": "<absolute path>",
    "containerName": "allbot-wechat-selkies-wechat-selkies-main",
    "httpPort": 39000,
    "httpsPort": 39001,
    "exportPort": 39002,
    "enableExport": true,
    "username": "abc",
    "password": "<generated>"
  },
  "baseUrl": "http://127.0.0.1:39000",
  "exportUrl": "http://127.0.0.1:39002",
  "pollIntervalMs": 5000,
  "includeSelf": false,
  "chatNameOverrides": {}
}
```

顶层 `wechatSelkies.runtime` 用于「还没有账号」时的环境准备和登录引导，结构与账号内 `runtime` 相同。

### 5.4 时间限制

| 阶段 | 限制 | 设计后果 |
|---|---|---|
| `login.start` / `login.submit` | 15s | 不能 `docker pull`；只能检查/启动已存在镜像 |
| `login.poll` | 10s | 只能查状态；不能等长任务 |
| 登录流程 TTL | 10min | 慢网络拉镜像必须放在 `prepare`，不能放在登录流程 |
| `accounts.launch` | 15s | 只 `docker start`；缺镜像返回 `IMAGE_MISSING` 并指引 prepare |

---

## 6. 收消息

### 6.1 数据源

只使用导出 API：

```text
GET /api/export/status
GET /api/export/chats
GET /api/export/messages?chat=<chat_id>&limit=<n>&before=<timestamp>
```

认证：HTTP Basic（`CUSTOM_USER` / `PASSWORD`）或 `WECHAT_EXPORT_TOKEN` Bearer。只绑定 `127.0.0.1`。

### 6.2 水位与去重

- 每个 `chat_id` 维护 `lastLocalId`（导出 DB 的 `local_id`）。
- 启动时先拉最新一页，把水位设为当前最大 `local_id`，默认不回补历史；`backlog: true` 时才逐页回补。
- 每轮只处理 `local_id > lastLocalId` 的消息；处理后推进水位。
- 去重键：`connectionId | chat_id | nativeMessageId`；`nativeMessageId = String(server_id)`。
- `server_id` 缺失或为 `0`：不发送草稿，记录拒收计数和日志；不拿 `local_id` 冒充平台 ID。
- `local_id` 只作为游标，不作为 AMS 的 `nativeMessageId`。

### 6.3 字段映射

| AMS | 导出字段 |
|---|---|
| `nativeMessageId` | `server_id`（必须非 0） |
| `messageId` | 同 `nativeMessageId`（入站暂用平台 ID 通过 schema） |
| `messageType` | `chat_id.endsWith('@chatroom')` → `group`；否则 `dm` |
| `sessionId` | `chat_id` |
| `sender.id` | `sender_id` |
| `sender.name` | `sender`（导出 API 已解析昵称） |
| `direction` | `is_self` → `outbound`；否则 `inbound` |
| `isSelf` | `is_self` |
| `timestamp` | `timestamp`（Unix 秒 → ISO） |
| `segments` | `type=text` → `text`；`type=system` → `text`（正文或「系统消息」）；其它 → `unsupported`，`summary` 用 `[图片]`、`[语音]`、`[视频]`、`[文件]`、`[链接]`、`[卡片]` 等 |
| `segmentsFormat` | `ams` |
| `threadId` | `null` |
| `raw` | 原始导出消息（不含媒体字节） |

默认 `includeSelf=false`：`is_self=true` 的消息不进入收件箱；需要回显时显式开启。

### 6.3.1 大整数精度（必须处理）

导出 API 的 `server_id` / `local_id` 是 JSON 数字，可能是 19 位 64 位整数。直接 `JSON.parse` 会丢精度，导致去重键错误或消息 ID 变形；`wechat_ipad` 的 19 位 `new_msg_id` 已经踩过同类问题。

- `export-client` 必须使用能保留大整数的 JSON 解析器：逐字符扫描响应，尊重字符串/转义，把 JSON 数字字面量按字符串返回；不要用全局正则替换，避免误伤正文里的 `"server_id": ...` 文本。
- 断言：`1740000000000000001` 读出来必须是字符串 `"1740000000000000001"`，不能是 `1740000000000000000`。
- 需要数值的字段（`timestamp`、`type`、`unread` 等）在 mapper 里显式 `Number()`；`nativeMessageId`/`local_id` 始终按字符串处理，不要转 `Number`。
- Task 0 必须记录真实入站消息的 `server_id` 位数；若超过 15 位，必须启用该处理。

### 6.4 轮询循环

```text
createInboundPoller({ client, emit, signal, intervalMs, perChatLimit, logger, now })
```

流程：

1. `GET /chats`，得到会话列表和 `last_timestamp`。
2. 只对「上次轮询后 `last_timestamp` 变化」或「未初始化水位」的会话拉消息。
3. `GET /messages?chat=&limit=<perChatLimit>`；过滤 `local_id > lastLocalId`。
4. 逐条 `mapExportMessage()`；`emit(draft)` 交给 core 去重/入库。
5. 推进水位；失败按指数退避，不阻塞其它会话。
6. `signal.aborted` 时退出。

限制：

- 导出服务没有 `after` 参数，只能拉最新页再按 `local_id` 过滤；单页上限 500。
- 单页最多 `perChatLimit` 条（默认 100，上限 500）。如果本页最早一条的 `local_id` 仍大于水位，说明两轮之间新增超过一页：用 `before=<本页最早 timestamp + 1>` 继续向前翻页，按 `local_id` 去重，直到覆盖水位或达到 `maxPages`（默认 10）。
- `chats` 的 `last_timestamp` 相同秒内可能有多条新消息：除了 `last_timestamp`/`unread` 变化，最近 5 分钟内活跃的会话也进入本轮「热集合」，避免同秒漏收。
- 源 DB 变化可能触发重新解密；轮询间隔默认 5s，可在账号配置覆盖。
- 同一账号只允许一个轮询循环；`inbound.start` 被重复调用时先停旧循环。

---

## 7. 发消息

### 7.1 目标解析

- `peer.id` 必须是导出 `/chats` 里的 `chat_id`。
- 从 `chatMap` 取显示名 `name`；同名会话标记 `ambiguous`。
- 若 `chatNameOverrides[chat_id]` 存在，以人工映射为准。
- `ambiguous` 且无 override：返回 `AMBIGUOUS_TARGET`，不发送。
- 找不到 `chat_id`：返回 `TARGET_NOT_FOUND`。

### 7.2 UI 操作序列

```text
look(window)                          # 找到微信主窗口并带前台
if chat header != target:
  click(searchBoxRef)
  type(displayName)
  look()                              # 读搜索结果
  click(exactMatchRef)                # 精确匹配会话名
  look()                              # 核对聊天区标题
click(inputBoxRef)
type(text)
look()                                # 回读输入框正文
key('Return')                         # 或 click(sendButtonRef)
look()                                # 确认末条消息是己方且正文一致
```

- 工具调用使用 Pelorus 的 `POST /tool`：`{"name":"look","arguments":{"window":7}}`、`{"name":"click","arguments":{"ref":"e41"}}`、`{"name":"type","arguments":{"text":"…"}}`、`{"name":"key","arguments":{"keys":"Return"}}`。
- HTTP 200 也可能带 `failed`/`text` 错误；必须检查。
- 每次界面变化后重新 `look`，不复用旧 ref。
- 发送前确认微信窗口在前台、目标输入框为空且已聚焦。
- 同一账号的出站串行执行；不与人工操作并发（文档明确提示）。

### 7.3 结果与确认

- UI 确认成功：返回 `{ok:true, confirmed:true}`；平台 ID 可回查导出 DB 补齐 `platformMessageId`，查不到则不返回。
- UI 无法确认：返回 `{ok:false, retryable:false, outcomeKnown:false, code:'SEND_UNCONFIRMED'}`，避免自动重发造成重复。
- 输入框已有草稿：不覆盖；返回 `INPUT_NOT_EMPTY`，让用户处理。
- 空文本：`EMPTY_MESSAGE`。
- `replyTo`：`UNSUPPORTED_REPLY`。
- `image`/`file`/`audio`/`video`/`mention`/未知 `custom` schema：`UNSUPPORTED_SEGMENT`；`wechat-selkies.quote.v1` 引用段渲染为文本引用块。
- 目标同名：`AMBIGUOUS_TARGET`。

---

## 8. 状态与错误

### 8.1 `status` 映射

| 条件 | state | detail |
|---|---|---|
| Docker CLI 不存在 | `offline` | `未找到 docker 命令` |
| daemon 未运行 | `offline` | `Docker daemon 未运行` |
| 容器不存在/未运行 | `offline` | `容器未启动` |
| 容器运行但 health 不通 | `offline` | `桌面服务未就绪` |
| 登录窗口标记存在 | `expired` | `微信未登录，请在浏览器桌面扫码` |
| `enableExport=false` | `offline` | `导出 API 未启用，无法收消息` |
| 主窗口可用但 `key_state.keys_ready=false` | `expired` | `数据库密钥未就绪，请重启容器并重新登录` |
| 主窗口可用 + 导出密钥就绪 | `online` | — |
| 无法判断 | `unknown` | `无法确认微信登录状态` |

`status` 必须快速失败；任何子检查超时都不能拖过框架的 6 秒。

### 8.2 错误码

```text
DOCKER_NOT_FOUND
DOCKER_DAEMON_DOWN
IMAGE_MISSING
CONTAINER_START_FAILED
RECREATE_REQUIRED
HEALTH_TIMEOUT
LOGIN_REQUIRED
EXPORT_UNAVAILABLE
EXPORT_KEY_NOT_READY
MISSING_MESSAGE_ID
AMBIGUOUS_TARGET
TARGET_NOT_FOUND
UI_WINDOW_NOT_FOUND
UI_ACTION_FAILED
INPUT_NOT_EMPTY
SEND_UNCONFIRMED
UNSUPPORTED_SEGMENT
UNSUPPORTED_REPLY
EMPTY_MESSAGE
```

## 9. 安全、许可与合规

- 端口只绑 `127.0.0.1`；不暴露到局域网。
- 密码随机生成，写入 `allbot.config.json` 和 `runtime.env`，权限 0600；不打印、不写日志、不出现在 `describe`/`status`。
- `SYS_PTRACE` 只在启用导出 API 时添加；这是抓微信数据库密钥所需，必须告知用户。
- 导出 API 是明文 HTTP + Basic；只允许本机访问。
- Docker socket 等价 root；AllBot 不把 docker socket 挂进容器，也不提供远程 Docker 控制。
- 官方微信客户端仍受腾讯用户协议约束；UI 自动化属于灰区，账号风险由用户承担。
- 许可证：wechat-selkies MIT；Selkies/Pelorus MPL-2.0（只调 HTTP，不改源码）；微信客户端专有。复用登记见 §11 Task 8。

## 10. 测试策略

| 等级 | 内容 | 是否碰真实 Docker/网络 |
|---|---|---|
| L1 | 纯函数 + provider 契约 + 假 Docker 命令 + 假 HTTP 服务 | 否 |
| L3 | 真进程 E2E：启动 provider 进程 + 假 Pelorus/导出 HTTP 服务，完成一次收/发 | 否（只用本地假服务） |
| L4 | 真实 Docker 容器 + 真实微信账号扫码 + 真实收发 | 是；人工执行，证据入 `output/artifacts/` |

**假平台**：

- `tests/fake-docker.mjs`：注入 `execFile`/`spawn`，返回预设 stdout/stderr，记录调用参数。
- `tests/fake-wechat-selkies.mjs`：`node:http` 本地服务，模拟 Pelorus 和导出 API；支持 `/desktop`、`/window/{id}/tree`、`/tool`、`/chats`、`/messages`。
- 测试服务器必须在 `after()` 中 `closeAllConnections()`；全量门使用 `--test-force-exit`。

**必测输入**：

- Docker 缺失、daemon 未运行、镜像缺失、容器已存在、端口冲突、健康超时。
- 登录前未准备环境、已准备环境、登录成功、登录窗口未消失。
- 文本单聊/群聊、自发消息、`server_id=0`、图片/文件/系统消息。
- 同名会话、override、目标不存在。
- UI 工具返回 `failed`、输入框非空、发送未确认。

## 11. 文件结构与同步项

**Create**

- `packages/provider-wechat-selkies/index.js` — provider 定义与装配。
- `packages/provider-wechat-selkies/src/runtime.js` — Docker 生命周期与健康检查。
- `packages/provider-wechat-selkies/src/runtime-spec.js` — 配置规范化、docker 参数/环境变量构造。
- `packages/provider-wechat-selkies/src/runtime-cli.js` — prepare/status/start/stop 的命令逻辑（可测试）。
- `packages/provider-wechat-selkies/src/export-client.js` — 导出 API 客户端。
- `packages/provider-wechat-selkies/src/pelorus.js` — Pelorus API 客户端。
- `packages/provider-wechat-selkies/src/mapper.js` — 导出消息 → AMS 草稿。
- `packages/provider-wechat-selkies/src/inbound.js` — 轮询、水位、去重。
- `packages/provider-wechat-selkies/src/outbound.js` — 目标解析、UI 操作、确认。
- `packages/provider-wechat-selkies/tests/fake-docker.mjs`
- `packages/provider-wechat-selkies/tests/fake-wechat-selkies.mjs`
- `packages/provider-wechat-selkies/tests/runtime-spec.test.mjs`
- `packages/provider-wechat-selkies/tests/runtime.test.mjs`
- `packages/provider-wechat-selkies/tests/runtime-cli.test.mjs`
- `packages/provider-wechat-selkies/tests/clients.test.mjs`
- `packages/provider-wechat-selkies/tests/mapper.test.mjs`
- `packages/provider-wechat-selkies/tests/inbound.test.mjs`
- `packages/provider-wechat-selkies/tests/outbound.test.mjs`
- `packages/provider-wechat-selkies/tests/provider-wechat-selkies.test.mjs`
- `scripts/wechat-selkies-runtime.mjs` — CLI 入口，调用 `src/runtime-cli.js`。
- `docs/channel-setup/wechat-selkies.md` — 环境准备、扫码、配置、排障。
- `docs/research/wechat-selkies-export-api.md` — 导出/Pelorus 接口取证与限制（可选，接口细节可并入设计文档）。

**Modify**

- `packages/cli/index.js` — import 并注册 `createWechatSelkiesProviders(config.wechatSelkies ?? {})`。
- `allbot.config.example.json` — 增加 `wechatSelkies` 段。
- `package.json` — 增加 `wechat-selkies-setup/status/start/stop` scripts。
- `docs/channel-matrix.md` — 新增 `wechat_selkies` 行（G0 起）。
- `docs/channel-task-progress.md` — 新增任务行与阶段记录。
- `docs/verification.md` — L0→L1→L3→L4 记录。
- `docs/reuse-registry.md` — 登记 wechat-selkies、Selkies、Pelorus、微信客户端。
- `README.md` — 渠道进度表与接入说明（受影响时）。

---

## 12. 实施任务

### Task 0: 可行性探针（不写代码，门禁）

**目的**：在实现前确认导出 API 与 Pelorus 能满足文本收发和消息 ID 约束。

**步骤**

- [ ] 启动 Docker Desktop（用户确认），运行 `docker version --format '{{.Server.Version}}'`，确认 daemon 可用。
- [ ] 从源码构建镜像：`docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false -t allbot-wechat-selkies:local <wechat-selkies源码目录>`（Docker Hub 的 `1.0.6`/`latest`/`edge` 不含导出 API）。
- [ ] 用 §4.4 参数启动容器；打开 `https://127.0.0.1:39001` 扫码登录。
- [ ] 验证 Pelorus：`GET http://127.0.0.1:39000/api/pelorus/desktop` 能看到微信窗口；`GET /window/{id}/tree` 能读到会话列表和消息。
- [ ] 验证导出：`GET http://127.0.0.1:39002/api/export/chats`、`GET http://127.0.0.1:39002/api/export/messages?chat=<id>&limit=5`；记录真实入站消息的 `server_id` 是否非 0、位数、重复读取是否稳定。
- [ ] 验证群聊：找一条群消息，确认 `chat_id` 以 `@chatroom` 结尾、`sender_id` 可用。
- [ ] 验证发送：用 Pelorus 打开一个唯一名称会话，输入并发送一条测试消息；确认末条消息和输入框状态。
- [ ] 验证同名：构造两个同名会话（或找现有同名），确认 UI 无法区分；记录是否需要 `chatNameOverrides`。
- [ ] 测量导出轮询：连续 10 次 `/chats` + 目标会话 `/messages`，记录延迟、CPU、是否触发整库解密。
- [ ] 验证登录检测：记录登录窗口与主窗口的标题/控件差异。

**Go/No-Go**

- Go：`server_id` 稳定非 0；文本发送可确认；轮询延迟可接受；同名会话有可接受的映射方案。
- No-Go：大量消息 `server_id=0`；UI 无法稳定定位会话；导出轮询不可用。此时回到 `wechat_ipad` 或另立 sidecar 方案。

**证据**：命令输出、接口样例、截图/截图说明放 `output/artifacts/<批次>-wechat-selkies-probe/`；不记录真实密码、Cookie、密钥。

---

### Task 1: 运行配置规范化与 Docker 参数

**Files**
- Create: `packages/provider-wechat-selkies/src/runtime-spec.js`
- Test: `packages/provider-wechat-selkies/tests/runtime-spec.test.mjs`

**Interfaces**
- `normalizeRuntimeSpec(raw, { platform = process.platform, env = process.env, home = os.homedir() }): NormalizedRuntimeSpec`
- `buildDockerRunArgs(spec): string[]`
- `buildRuntimeEnv(spec): Record<string,string>`
- `defaultDataDir({ platform, env, home, accountId }): string`
- `assertPort(port, name): number`

`NormalizedRuntimeSpec` 字段：`image`、`dataDir`、`containerName`、`httpPort`、`httpsPort`、`exportPort`、`enableExport`、`username`、`password`、`shmSize`、`restartPolicy`。

- [ ] **Step 1: 写失败测试**

```js
test('buildDockerRunArgs 只绑 127.0.0.1，并在启用导出时才加 SYS_PTRACE', () => {
  const spec = normalizeRuntimeSpec({ image: 'img:1', containerName: 'c', dataDir: '/tmp/d', password: 'p' });
  const args = buildDockerRunArgs(spec);
  assert.ok(args.includes('127.0.0.1:39000:3000'));
  assert.ok(args.includes('--cap-add'));
  assert.ok(args.includes('SYS_PTRACE'));
  assert.ok(!args.some((a) => a === 'p' || a.startsWith('PASSWORD=')));
});
```

同时覆盖：默认端口、`--no-export` 不加 SYS_PTRACE、端口越界抛错、Windows 默认数据目录、`--env-file` 指向数据目录。

- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现上述函数**；密码只进 `buildRuntimeEnv`，不进 `buildDockerRunArgs`。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add runtime spec`

---

### Task 2: Docker 生命周期

**Files**
- Create: `packages/provider-wechat-selkies/src/runtime.js`
- Create: `packages/provider-wechat-selkies/tests/fake-docker.mjs`
- Test: `packages/provider-wechat-selkies/tests/runtime.test.mjs`

**Interfaces**
- `createDockerRunner({ execFile, spawn }): { run(args, opts), stream(args, opts) }`
- `detectDocker({ runner }): Promise<{ ok, cliVersion?, daemonRunning, detail? }>`
- `inspectImage({ runner, image }): Promise<{ exists, id?, size? }>`
- `pullImage({ runner, image, onLine, signal }): Promise<{ ok, error? }>`
- `inspectContainer({ runner, name }): Promise<{ exists, running, status, image? }>`
- `startContainer({ runner, spec }): Promise<{ ok, alreadyRunning?, containerId?, code?, error? }>`
- `stopContainer({ runner, name }): Promise<{ ok, error? }>`
- `waitHealthy({ fetchImpl, baseUrl, timeoutMs, signal }): Promise<{ ok, detail? }>`

- [ ] **Step 1: 写失败测试**

覆盖：
- `detectDocker`：CLI 不存在 → `ok:false`；`docker info` 失败 → `daemonRunning:false`。
- `inspectImage`：不存在 → `exists:false`；存在解析 ID/Size。
- `pullImage`：调用 `docker pull <image>`，逐行回调，失败保留错误。
- `startContainer`：容器 running 且 image 一致 → `alreadyRunning:true`；stopped → `docker start`；image 不同 → `RECREATE_REQUIRED`。
- `waitHealthy`：第一次 503、第二次 200 → ok；超时 → `HEALTH_TIMEOUT`。

- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**；所有命令用参数数组，不开 shell；`pullImage` 用 `spawn` 流式输出；捕获子进程 `error`，避免 unhandled rejection。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add docker lifecycle`

---

### Task 3: 环境准备 CLI

**Files**
- Create: `packages/provider-wechat-selkies/src/runtime-cli.js`
- Create: `scripts/wechat-selkies-runtime.mjs`
- Modify: `package.json`
- Test: `packages/provider-wechat-selkies/tests/runtime-cli.test.mjs`

**Interfaces**
- `parseRuntimeArgs(argv): { command, options }`
- `prepare({ runtime, deps }): Promise<{ ok, spec?, status?, error? }>`
- `status({ runtime, deps }): Promise<RuntimeStatus>`
- `start/stop({ runtime, deps })`

`deps` 注入 `runner`、`fetchImpl`、`randomBytes`、`now`、`stdout`、`stderr`。

- [ ] **Step 1: 写失败测试**
  - `prepare` 在 daemon 未运行时返回 `DOCKER_DAEMON_DOWN`，不拉镜像。
  - 镜像不存在且给 `--build-context` 时调用 `buildImage`（固定 `INSTALL_QQ=false` / `INSTALL_PCMANFM=false`），不 pull；镜像已存在时复用。
  - 镜像不存在且无 `--build-context` 时返回 `IMAGE_MISSING`，消息带本地构建命令与 `npm run wechat-selkies-setup -- --build-context` 入口。
  - 容器启动后检查导出 API：缺失返回 `EXPORT_API_MISSING`，保留容器不删除。
  - 生成密码但不打印；`runtime.env` 写入 0600（测试用临时目录）。
  - `--dry-run` 只打印命令；带 `--build-context` 时打印 `docker build` 而不是 `docker pull`。
  - `--recreate` 才重建容器；默认不删容器。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**；脚本只做参数解析和输出格式化，逻辑在 `runtime-cli.js`。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add runtime setup cli`

---

### Task 4: Pelorus 与导出 API 客户端

**Files**
- Create: `packages/provider-wechat-selkies/src/pelorus.js`
- Create: `packages/provider-wechat-selkies/src/export-client.js`
- Create: `packages/provider-wechat-selkies/tests/fake-wechat-selkies.mjs`
- Test: `packages/provider-wechat-selkies/tests/clients.test.mjs`

**Interfaces**
- `createPelorusClient({ baseUrl, username, password, fetchImpl, timeoutMs })`
  - `listWindows(): Promise<{ windows: WindowInfo[] }>`
  - `readTree(windowId): Promise<Tree>`
  - `look(windowId)`, `click(ref)`, `type(text)`, `key(keys)`
  - `invokeTool(name, args): Promise<ToolResult>`
- `createExportClient({ baseUrl, username, password, token, fetchImpl, timeoutMs })`
  - `status()`, `chats()`, `messages(chatId, { limit, before })`

- [ ] **Step 1: 写失败测试**
  - Basic 头正确；Bearer 优先于 Basic。
  - 401/403/409/503 映射为可读错误。
  - Pelorus `POST /tool` 返回 HTTP 200 但 `failed` 非空 → 抛 `UI_ACTION_FAILED`。
  - 导出 `/messages` 返回 `messages[]`；空列表不报错。
  - `server_id`/`local_id` 为 19 位整数时按字符串保留（`1740000000000000001` 不变形）。
  - 超时按 `timeoutMs` 失败。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**；使用 `fetch`，不引第三方 HTTP 库；假服务用 `node:http`。导出响应先 `text()`，用 `parseExportJson()` 逐字符扫描并把所有 JSON 数字字面量按字符串保留；然后再按字段显式转数值。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add pelorus and export clients`

---

### Task 5: 入站映射与轮询

**Files**
- Create: `packages/provider-wechat-selkies/src/mapper.js`
- Create: `packages/provider-wechat-selkies/src/inbound.js`
- Test: `packages/provider-wechat-selkies/tests/mapper.test.mjs`
- Test: `packages/provider-wechat-selkies/tests/inbound.test.mjs`

**Interfaces**
- `mapExportMessage(chat, message, { includeSelf }): Draft | Rejection`
- `createInboundPoller({ client, emit, signal, intervalMs, perChatLimit, logger, now }): { start(), stop() }`

- [ ] **Step 1: 写失败测试**
  - 文本单聊 → `dm`、`text`、`nativeMessageId=server_id`。
  - 群聊 `@chatroom` → `group`，sender 用 `sender_id`。
  - `is_self=true` 默认不 emit。
  - `server_id=0` → 拒收，rejection code `MISSING_MESSAGE_ID`。
  - `type=image/file/voice/video` → `unsupported` 段，summary 正确。
  - `type=system` → `text`。
  - 重复 `server_id` 不重复 emit。
  - 两轮之间新增超过一页时，回补所有新消息，不漏收。
  - 水位推进；`signal.aborted` 退出；请求失败退避。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**；水位用 `local_id`，去重用 `server_id`；首次启动不回补历史。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add inbound polling`

---

### Task 6: 目标解析与出站

**Files**
- Create: `packages/provider-wechat-selkies/src/outbound.js`
- Test: `packages/provider-wechat-selkies/tests/outbound.test.mjs`

**Interfaces**
- `buildChatMap(chats): Map<chatId, { name, isGroup, ambiguous }>`
- `resolveTarget({ chatId, chatMap, overrides }): { ok, name? , error? }`
- `planOutbound(outgoing): { text } | { error }`
- `sendText({ pelorus, target, text, signal }): Promise<SendResult>`

- [ ] **Step 1: 写失败测试**
  - 唯一名称 → ok；同名无 override → `AMBIGUOUS_TARGET`；override → ok。
  - 空文本 → `EMPTY_MESSAGE`；`image`/`file`/`custom` → `UNSUPPORTED_SEGMENT`；`replyTo` → `UNSUPPORTED_REPLY`。
  - 成功路径按顺序调用 `look`、`click`、`type`、`key`，参数正确。
  - 工具返回 `failed` → `UI_ACTION_FAILED`。
  - 输入框非空 → `INPUT_NOT_EMPTY`。
  - 发送后回读不到己方消息 → `SEND_UNCONFIRMED`，`outcomeKnown:false`。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**；UI 调用串行；每次界面变化后重新 `look`；不复用旧 ref。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add text outbound`

---

### Task 7: provider 装配

**Files**
- Create: `packages/provider-wechat-selkies/index.js`
- Test: `packages/provider-wechat-selkies/tests/provider-wechat-selkies.test.mjs`

**Interfaces**
- `createWechatSelkiesProviders(config = {}, deps = {}): Provider[]`

- [ ] **Step 1: 写失败测试**
  - metadata：id、label、way、risk、capabilities 正确。
  - `accounts.listAccountIds/resolve/describe` 正常；`describe` 不含密码。
  - `status`：docker down → offline；容器 stopped → offline；health ok + main window → online；login window → expired。
  - `login.start`：无 runtime → `external`；ready → `browser` 且 url 正确。
  - `login.poll`：登录成功 → `result.config` 含账号；`login.start` 不触发 `docker pull`。
  - `accounts.launch`：容器 stopped → `docker start`；镜像缺失 → `IMAGE_MISSING`。
  - `inbound.start`：假客户端 emit 草稿；`signal` abort 后退出。
  - `outbound.send`：文本调用 `sendText`；不支持的段拒绝。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**；provider 只依赖注入的运行时/客户端；不在 import 时启动容器或读真实配置。
- [ ] **Step 4: 运行测试确认通过**
- [ ] **Step 5: 提交** `feat(wechat-selkies): add provider assembly`

---

### Task 8: 装配、配置样例与事实源

**Files**
- Modify: `packages/cli/index.js`
- Modify: `allbot.config.example.json`
- Modify: `package.json`
- Modify: `docs/channel-matrix.md`
- Modify: `docs/channel-task-progress.md`
- Modify: `docs/verification.md`
- Modify: `docs/reuse-registry.md`
- Create: `docs/channel-setup/wechat-selkies.md`
- Test: `packages/cli/tests/cli.test.mjs`（渠道装配断言）

- [ ] **Step 1: 写失败测试**：`createProviders({})` 包含 `wechat_selkies`；配置样例可解析且含 `wechatSelkies`；矩阵/台账一致性测试通过。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现**：注册 provider；补配置样例；补复用登记（wechat-selkies MIT / Selkies MPL-2.0 / Pelorus MPL-2.0 / 微信客户端专有）；补接入文档；矩阵和任务面板标 G0/G3，验证台账标 L1。
- [ ] **Step 4: 运行受影响测试 + `node --test --test-force-exit` 全量门**
- [ ] **Step 5: 提交** `feat(wechat-selkies): register channel and docs`

---

### Task 9: 真机 L4（人工，代码完成后）

**前置**：Task 0 已 Go；Docker Desktop 可用；真实微信账号可扫码。

- [ ] 运行 `npm run wechat-selkies-setup`，确认容器健康。
- [ ] 在 AllBot「渠道账号」绑定 `wechat_selkies`，浏览器扫码登录。
- [ ] 真实好友发一条文本 → AllBot 收件箱出现 `direction=inbound`，`nativeMessageId=server_id`。
- [ ] 从 AllBot 回复一条文本 → 对方收到；记录 UI 确认与（如可回查）`platformMessageId`。
- [ ] 群聊文本收发各一条；记录群 `chat_id` 与 sender。
- [ ] 重启容器，确认自动登录与重连；掉线场景记录人工重扫步骤。
- [ ] 证据放 `output/artifacts/<批次>-wechat-selkies-l4/`；更新 `docs/verification.md` 为 L4。
- [ ] 记录限制：媒体、引用、同名会话、轮询延迟。

---

## 13. Review Focus

- **消息没有 `server_id`**：必须拒收并计数，不能拿 `local_id` 或正文哈希顶上；否则去重和回复引用会指向错误消息。测试在 Task 5。
- **19 位 `server_id`**：JSON 数字直接解析会丢精度；必须按字符串保留，否则去重键错位、消息 ID 变形。测试在 Task 4/5。
- **同名联系人群聊**：UI 只能按显示名定位，同名时必须拒绝发送，不能赌第一个搜索结果。测试在 Task 6。
- **UI 发送结果不明**：工具返回 200 但界面未确认时，不能自动重发；必须 `outcomeKnown:false`。测试在 Task 6。
- **Docker daemon 未运行 / 镜像缺失**：登录流程不能卡 15 秒或偷偷拉镜像；必须返回可操作错误。测试在 Task 2/3/7。
- **导出 API 轮询触发整库解密**：长历史账号可能超时或拖慢 serve；必须有超时、退避和可观测日志。测试在 Task 5 + Task 0 实测。

## 14. 验收标准

- L1：`packages/provider-wechat-selkies/tests/*.test.mjs` 全绿，不碰真实 Docker/网络。
- L3：假 Pelorus + 假导出 HTTP 服务跑通一次入站 emit 和一次文本出站。
- L4：真实容器 + 真实账号完成文本单聊收发；群聊至少收一条；证据入 `output/artifacts/`。
- 能力声明与实现一致：只声明文本与文本引用块；入站引用、媒体、mention 均显式拒绝，不宣称原生引用。
- 运行环境：`prepare` 能在没有镜像的机器上下载并启动；已有镜像复用；不修改仓库、不打包运行时。
- 安全：端口只绑 `127.0.0.1`；密码不落日志；`SYS_PTRACE` 仅在导出启用时添加。
- 事实源：矩阵、任务面板、验证台账、复用登记、配置样例、接入文档同步更新；`packages/planned/tests/channel-task-progress.test.mjs` 通过。

## 15. 风险与开放问题

| 风险/问题 | 影响 | 缓解 |
|---|---|---|
| 导出 API 需要 `SYS_PTRACE` + 首次抓密钥，且仅 x86-64 | 抓不到密钥就没有稳定 messageId | Task 0 先验证；失败则 No-Go 或另立 sidecar |
| 导出 JSON 的 19 位 `server_id` 丢精度 | 去重键错误 / 消息 ID 变形 | 客户端按字符串保留；Task 4/5 测试 |
| 每次源 DB 变化可能整库解密 | 轮询延迟/CPU 高 | 降低轮询频率；必要时 `docker exec + sqlcipher` 增量查询 |
| UI 只能按显示名定位 | 同名会话无法区分 | `chatNameOverrides` 人工映射；无映射则拒绝 |
| 微信 Linux / AT-SPI / DB schema 升级 | 收或发突然失效 | 固定镜像 tag；升级前跑 Task 0 探针；文档记录版本 |
| Docker Desktop 未安装/未启动 | 环境准备失败 | 检测并给官方入口；显式 `--start-docker-desktop`；不自动安装 |
| 国内网络拉镜像慢/失败 | 首次部署失败 | 镜像源、代理、离线 tar |
| 账号风控/条款灰区 | 账号受限 | `risk: high`；文档提示；不承诺无风险 |
| 多账号资源占用 | 内存/磁盘翻倍 | 第一版单账号；后续一账号一容器 |
| 媒体/引用需求 | 用户期望落空 | 文档明确第一版只做文本；后续单独立项 |
