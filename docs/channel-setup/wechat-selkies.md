# 微信桌面版（Selkies）`wechat_selkies` 接入

> 状态：**L1（代码就绪、待真机）**。契约测试与运行环境脚本已完成，真实扫码、后台消息同步与 UI 发送确认尚未在真机验证；完成 [Task 9](../../docs/plans/2026-12-10-wechat-selkies-channel.md) 的 L4 后再升等级。
> 事实源：渠道状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)，复用登记见 [reuse-registry.md](../reuse-registry.md)。

## 1. 这是什么

`wechat_selkies` 在本机用 **Docker 容器**运行「官方微信 Linux 客户端 + Selkies 浏览器桌面」，AllBot 通过两条只读/自动化路径收发：

- **入站**：有两种模式。
  - **`export`（默认）**：轮询容器内微信的**只读导出 API**（默认 `http://127.0.0.1:39002`），读取会话与消息；19 位 `server_id` 按字符串保留，作为平台 `messageId`。这需要容器里已有数据库密钥。
  - **`ui`（无需数据库密钥）**：轮询 **Pelorus 主窗口大纲**（`window/{id}/outline`），检测会话预览变化，按坐标打开会话并读取 `list "消息"` 正文。会话用显示名作 `sessionId`，消息用合成的 `ui:<显示名>:<序号>` 作 `messageId`（不是平台原生 ID）。详见 §3.7。
- **出站**：调用 **Pelorus 桌面 API**（默认 `http://127.0.0.1:39000`）在 Selkies 桌面里按会话显示名定位并输入、发送文本。定位使用 `window/{id}/outline` 的**纯文本控件大纲**（一行一个控件、带 `@x,y`），按坐标点击控件；真实容器的 `look` 只返回文本、不返回控件树。

容器镜像与控制入口由 [wechat-selkies](https://github.com/nickrunning/wechat-selkies)（MIT）提供，桌面自动化由 [Selkies / Pelorus](https://github.com/selkies-project/selkies)（MPL-2.0）提供。AllBot **只把镜像当作外部容器、把两个服务当作外部 HTTP API**，不复制任何源码。

> **无需在 AllBot 绑定/登录**：`prepare` 写入 `wechatSelkies.runtime` 后，只要容器在运行且微信已登录，账号 `wechat-selkies-main` 会自动出现并开始轮询。账号页的扫码流程只在容器未登录（首次使用、掉线）或换号时作为恢复手段，正常情况下无需点击。

限制（第一版）：

- **只收发文本**；图片、文件、语音、视频、引用、mention 一律显式拒绝，不做假映射。
- 入站靠轮询（`export` 默认 5 秒，`ui` 默认 3 秒），不是实时推送。
- `export` 入站需要容器内已有数据库密钥；`ui` 入站不需要密钥，但只能看到界面里可见的消息，且合成 `messageId` 不是平台原生 ID。
- 出站只能按**会话显示名**定位；同名会话无法区分，必须用 `chatNameOverrides` 人工映射，否则拒绝发送。
- 高风险（`risk: high`）：UI 自动化，账号风控与平台条款灰区。

## 2. 前置条件

| 项 | 要求 |
|---|---|
| Docker | 本机安装 **Docker Desktop**（Windows/macOS）或 **Docker Engine**（Linux），并确保 daemon 已运行。AllBot **不自动安装 Docker**。 |
| 磁盘 | 约 8 GB 可用空间（镜像 + 微信数据）。 |
| CPU 架构 | **x86_64**。导出 API 依赖 `SYS_PTRACE` 在容器内解密消息，仅在导出启用时添加。其它架构可能无法同步消息。 |
| Node | ≥ 22.18（跑 AllBot 与准备脚本）。 |
| 微信账号 | 需要一个可扫码登录的微信账号；首次登录必须在浏览器桌面里用手机微信扫码。 |

> 端口只绑定 `127.0.0.1`：`39000`（桌面 HTTP）、`39001`（桌面 HTTPS）、`39002`（导出 API）。如与本机其它服务冲突，用 `--http-port/--https-port/--export-port` 覆盖（见 §6）。

## 3. 步骤

### 3.0 镜像（必读）

已发布镜像 `nickrunning/wechat-selkies:1.0.6`、`latest`、`edge` **不含只读导出 API**（没有 `/scripts/wechat/wechat-export.sh` 与 `/opt/wechat-export`），用它们无法入站，容器起来后也只会得到 `EXPORT_API_MISSING`。

请二选一：

- **本地构建（推荐）**：从 [wechat-selkies 源码](https://github.com/nickrunning/wechat-selkies) 构建默认镜像 `allbot-wechat-selkies:local`：

  ```bash
  docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false -t allbot-wechat-selkies:local <wechat-selkies源码目录>
  ```

  也可以让准备脚本代跑：

  ```bash
  npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>
  ```

- **已有含导出 API 的镜像**：把 `wechatSelkies.runtime.image` 改成该镜像，或传 `--image <ref>`。准备脚本**不会自动 pull 发布镜像**。

`prepare` 在镜像缺失且没有 `--build-context` 时返回 `IMAGE_MISSING`；容器启动后会执行 `docker exec <容器> test -f /scripts/wechat/wechat-export.sh`，缺失则返回 `EXPORT_API_MISSING`，并保留容器供 `docker logs` 排查。

### 3.1 准备运行环境（构建/复用镜像 + 起容器）

```bash
npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>
```

已有 `allbot-wechat-selkies:local`（或其它含导出 API 的镜像）时可省略 `--build-context`，直接复用。等价于 `node scripts/wechat-selkies-runtime.mjs prepare`。它会：

1. 检测 `docker` 与 daemon；Windows 上可显式加 `--start-docker-desktop` 启动 Docker Desktop（最多等 180 秒）。
2. 准备镜像：`--image-tar` 走 `docker load`；有 `--build-context` 时本地 `docker build`（见 §3.0）；镜像已存在则复用（`--force` 可强制重新构建/加载）。不会自动拉取发布镜像。
3. 在**仓库外**创建数据目录并写入 `runtime.env`（权限 `0600`，含随机桌面密码，**不打印**）。
4. 启动容器，确认镜像内含导出 API，再等待健康检查。
5. 原子写回 `./allbot.config.json` 的 `wechatSelkies.runtime`。

> 数据目录默认位置：Windows `%LOCALAPPDATA%\AllBot\runtime\wechat-selkies\<account>`；Linux `${XDG_DATA_HOME:-~/.local/share}/allbot/runtime/wechat-selkies/<account>`；macOS `~/Library/Application Support/AllBot/runtime/wechat-selkies/<account>`。可用 `--data-dir` 覆盖。
>
> `--config` 默认 `./allbot.config.json`（按当前目录解析），`prepare/status/start/stop/logs/update/remove` 都读取其中的 `wechatSelkies.runtime` 作为基础配置；文件不存在时按默认值执行，`prepare` 成功后会创建/写入该文件。命令行显式选项优先于配置。

### 3.2 无需在 AllBot 绑定/登录（正常路径）

`prepare` 成功后会原子写入 `wechatSelkies.runtime`（含随机生成的桌面密码）。从这时起，只要**容器在运行且微信已登录**：

- AllBot 会**自动出现账号 `wechat-selkies-main`**，并直接开始轮询收消息；
- 不需要在账号页点「绑定」或「扫码登录」，也不需要手动填端口/密码；
- 账号页的「状态」直接反映容器与微信登录状态（`online` / `expired` / `offline`）。

**这就是正常使用路径。** 登录/二维码流程只在**容器尚未登录**（首次使用、微信掉线）或**更换微信账号**时才需要，见 §3.3。

> 自动绑定只使用 `prepare` 已写入 `wechatSelkies.runtime` 的密码；如果配置里没有密码（例如手工编辑过配置），不会自动合成账号，需要重新运行 `prepare` 或走 §3.3 的恢复流程。

> **关于数据库密钥与入站**：provider 已**移除登录后的自动密钥抓取**。登录（扫码或已登录）只负责把账号立即绑定，不再在容器里启动 `wxexport capture`，因此不会用 ptrace 冻结微信窗口、拖慢扫码。发送消息与微信窗口本身不依赖数据库密钥，照常可用。入站有两种选择：**`export` 模式需要容器中已有可用密钥**（新账号不会自动抓取）；**`ui` 模式不需要密钥**，直接轮询 Pelorus 主窗口大纲（见 §3.7）。当 `enableExport:false` 或显式 `inboundMode:"ui"` 时自动使用 UI 入站。

### 3.3 扫码登录（可选恢复：容器未登录或换号）

> 仅当容器未登录或要换号时使用；正常路径无需操作。

发起登录后，**二维码会直接显示在 AllBot 的账号页**：只截取登录窗口区域，画面最多每 **4 秒**刷新一次（页面每 2.5 秒轮询，命中缓存时直接复用上一帧，不会每次都执行截图），用手机微信扫码即可。扫码成功后**账号立即绑定**，AllBot **不再自动抓取数据库密钥**（此前的自动 `wxexport capture` 已移除，避免 ptrace 冻结窗口、拖慢扫码）。发送消息与微信窗口照常可用；`export` 入站需要容器中已有可用密钥，新账号不会自动抓取；`ui` 入站不需要密钥（见 §3.7）。

- **二维码在 AllBot 页面显示（推荐）**：直接扫码，登录状态与消息同步由 AllBot 自动处理。
- **浏览器桌面兜底**：如果二维码抓取失败（例如容器刚启动、桌面尚未就绪），页面会回退到浏览器桌面 <https://127.0.0.1:39001>（自签名证书，浏览器会提示，继续访问即可），在容器桌面里扫码。

二维码由容器内的 `ffmpeg` 对 X11 显示（`x11grab`）**只截取登录窗口区域**（`-video_size <w>x<h> -i :20+<x>,<y>`）得到，失败时才回退整屏裁剪；同一帧按 `qrRefreshMs`（默认 `4000`ms）缓存复用。截图经 `base64` 读回后以 data URL 交给页面；**截图只在容器与本机进程内存中流转，不会上传、不离开本机**。登录成功后保持容器运行。

### 3.4 确认状态

```bash
npm run wechat-selkies-status
```

输出四行：`docker`、`image`、`container`、`health`。四项都正常后账号会自动可用，无需再手动绑定。

### 3.5 在 AllBot「渠道账号」查看 / 恢复

1. 启动 Web 收件箱：`node packages/cli/index.js serve --config ./allbot.config.json --db ./allbot.db --port 8788`。
2. 打开 `http://127.0.0.1:8788/` →「渠道账号」→「微信桌面版（Selkies）」：正常情况下已有账号 `wechat-selkies-main`，可直接查看状态与收发。只有容器未登录或换号时，才点「重新登录/扫码」走 §3.3 的恢复流程。
3. 页面会显示从容器登录窗口区域抓取的**二维码**（最多约每 4 秒刷新，命中缓存时复用上一帧）；扫码成功后**账号立即绑定**，账号配置写回 `wechatSelkies.accounts`。登录不再自动抓取数据库密钥：发送与微信窗口可用；`export` 入站需要容器中已有密钥，`ui` 入站不需要。若二维码抓取失败，页面回退为打开容器桌面（`https://127.0.0.1:39001`）让你手动扫码。

> 登录检测：容器/桌面健康，且出现微信主窗口（或导出服务报告微信正在运行）即视为已登录并绑定；消息同步在后台自动进行，用户无需干预。

### 3.6 配置样例

`prepare` 写入的 `runtime` 已足够，`accounts` 可以省略——provider 会自动生成账号 `wechat-selkies-main` 并开始轮询：

```json
{
  "wechatSelkies": {
    "runtime": {
      "image": "allbot-wechat-selkies:local",
      "containerName": "allbot-wechat-selkies",
      "httpPort": 39000,
      "httpsPort": 39001,
      "exportPort": 39002,
      "enableExport": true,
      "username": "abc",
      "password": "<由 prepare 生成并写入，示例占位符>",
      "shmSize": "1g",
      "restartPolicy": "unless-stopped"
    }
  }
}
```

> 只有需要多账号或覆盖默认值时，才在 `accounts` 中显式配置；一旦配置了 `accounts`，就只使用这些账号，不再自动合成 `wechat-selkies-main`。

补充字段（按需）：

- `pollIntervalMs`：入站轮询间隔，默认 `5000`。
- `perChatLimit` / `maxPages`：每个会话/分页的拉取上限，默认由 provider 内部决定。
- `chatNameOverrides`：`{ "<chatId>": "<桌面显示名>" }`，用于同名会话人工映射；没有映射时同名会话会拒绝发送。
- `includeSelf`：是否把自发消息也当作入站，默认 `false`。
- `initialLookbackMs`：`export` 模式首次启动会回看最近 `initialLookbackMs` 内的消息；默认 0，只收启动后的新消息。
- `inboundMode`：`"export"`（默认）或 `"ui"`。未显式配置时，`enableExport:false` 自动使用 `"ui"`，否则 `"export"`。
- `uiPollMs`：`ui` 模式轮询主窗口大纲的间隔，默认 `3000`。
- `uiMaxChats`：`ui` 模式单轮最多打开多少个预览变化的会话，默认 `10`，避免一次切换过多窗口。
- `groupNames`：`ui` 模式下视为群聊的显示名数组；不在其中的会话按单聊 `dm` 处理（UI 大纲没有群/单聊字段）。
- `targetMode`：出站目标解析方式；设为 `"ui"` 时即使入站走 `export`，出站也直接按显示名发送，不查导出 `/chats`。
- 账号级 `runtime`：覆盖顶层 `runtime`（多账号可各用一容器/端口）。
- `autoBind`：默认 `true`。设为 `false` 时，即使 `runtime` 已有密码也不自动合成 `wechat-selkies-main`，账号列表保持为空——适合只想通过二维码手动绑定账号的「纯扫码」配置：账号页会显示「绑定新账号」和二维码，登录成功后由 `login.start` 写回账号。
- `qrRefreshMs`（账号级）：二维码截图缓存间隔，默认 `4000`；页面轮询更频繁时，只有缓存过期才会重新执行 ffmpeg。

> `password` 由 `prepare` 生成随机值并写入 `runtime.env` 与配置；自动绑定依赖配置里的这个密码，**不要手工清空**。**不要把真实密码、Cookie 或 token 写进文档或提交**。`allbot.config.json` 已被 `.gitignore` 忽略。

### 3.7 纯 UI 入站（无需数据库密钥）

如果容器里没有可用的数据库密钥，或不想启用导出 API，可以让入站走**主窗口大纲**，完全不需要密钥、不调用 `/api/export/*`：

```json
{
  "wechatSelkies": {
    "accounts": [
      {
        "id": "wechat-selkies-main",
        "inboundMode": "ui",
        "uiPollMs": 3000,
        "uiMaxChats": 10,
        "groupNames": ["项目群"]
      }
    ]
  }
}
```

也可以只把 `runtime.enableExport` 设为 `false`，不写 `inboundMode`，provider 会自动选择 `ui`。

工作方式：

1. 每 `uiPollMs`（默认 3000ms）读取一次主窗口大纲的 `list "会话"`。
2. 首次轮询只记录每个会话项的完整文字（显示名 + 最后预览 + 时间）作基线，**不点击、不发消息**。
3. 之后只有会话项文字变化的会话才会被按坐标打开（单轮最多 `uiMaxChats` 个），等界面刷新后读取 `label`（精确显示名）与 `list "消息"`。
4. 首次打开某个会话时，用上一次会话预览作锚点，锚点之后的可见消息才算新增；之后按已见消息集合去重。
5. 自己刚发出的文本会在 `outbound` 时记入「最近出站」集合，入站轮询看到相同正文（60 秒内、同一会话）时跳过，避免回显被当成新消息。

需要知道的限制：

- **`sessionId` 是显示名**，不是 `wxid`/`chat_id`；同名会话无法区分，`groupNames` 需要人工配置才能把群聊标成 `group`。
- **`messageId` 是合成的** `ui:<显示名>:<序号>`，不是平台原生消息 ID；重启后序号从 1 重新开始，跨重启只能靠 `(channel, accountId, messageId)` 之外的去重（本模式内存 `seen` 不持久）。
- **会切换界面**：每发现一个变化的会话就会点击打开它，用户正在看的窗口可能被切走；单轮最多打开 `uiMaxChats` 个。
- **只能看到界面里可见的消息**：消息列表如果有懒加载/滚动截断，未渲染的旧消息不会被读到；重复正文会被视为同一条（按正文去重）。
- **API 稳定性**：UI 大纲只给纯文本，没有发送者/方向字段；单聊按「对方即发送者」处理，群聊发送者名称拿不到。
- 出站保持原有行为；`ui` 模式下直接按 `peer.name` 定位，不查询导出 `/chats`，因此同名会话同样需要人工保证唯一，或改用导出模式。

## 4. 验证

- L1：`node --test --test-force-exit packages/provider-wechat-selkies/tests/` 全绿（假 Docker / 假导出 / 假 Pelorus，不碰网络与真实容器）。
- L4（真机，待完成）：真实好友发一条文本 → 收件箱出现 `direction=inbound`、`nativeMessageId=server_id`；从 AllBot 回复一条文本 → 对方收到；群聊各一条；重启容器后确认自动登录/重连。证据放 `output/artifacts/<批次>-wechat-selkies-l4/`，并把 [verification.md](../verification.md) 改为 L4。

## 5. 限制

- **仅文本**：媒体、引用、mention 显式拒绝。
- **轮询**：入站有秒级延迟；`export` 模式长历史账号的整库解密可能拖慢轮询，provider 有超时与退避。
- **UI 入站**：不需要数据库密钥，但会切换界面、只能看到已渲染的消息、`messageId` 为合成值、会话以显示名标识；详见 §3.7。
- **同名会话**：UI 只能按显示名定位，同名时必须 `chatNameOverrides`，否则拒绝发送，不赌第一个搜索结果。
- **发送结果不明**：UI 返回成功但界面未确认时，不自动重发（`outcomeKnown:false`）。
- **Docker daemon**：必须常驻；daemon 未运行或镜像缺失时，登录流程快速失败并给出可操作错误，不会偷偷拉镜像。
- **镜像必须含导出 API**：Docker Hub 的 `1.0.6`/`latest`/`edge` 不含，需本地构建或使用含导出 API 的镜像；`prepare` 启动容器后会显式检查，缺失时返回 `EXPORT_API_MISSING`。
- **`SYS_PTRACE`**：仅导出启用时添加；`--no-export` 可用于排障，但此时无法收消息。
- **首次登录**：容器内首次仍需扫码一次；`AUTO_START_WECHAT` / `ENABLE_WECHAT_AUTO_LOGIN` 只在容器内自动拉起与自动登录，仍需首次真实扫码。扫码完成后 AllBot 会自动出现 `wechat-selkies-main`，**无需再在账号页绑定**；仅换号或掉线时用扫码恢复。
- **不自动安装 Docker**：`prepare` 只检测，不代替用户安装。

## 6. 排障

| 症状 / 错误码 | 原因 | 处理 |
|---|---|---|
| `DOCKER_DAEMON_DOWN` | Docker daemon 未运行 | 启动 Docker Desktop / `systemctl start docker`；Windows 可 `npm run wechat-selkies-setup -- --start-docker-desktop` |
| `DOCKER_NOT_FOUND` | 未找到 `docker` 命令 | 安装 Docker Desktop/Engine，或 `--docker <path>` 指定可执行文件 |
| `IMAGE_MISSING` | 本机没有默认镜像 `allbot-wechat-selkies:local`，且未给 `--build-context` | 本地构建：`docker build --build-arg INSTALL_QQ=false --build-arg INSTALL_PCMANFM=false -t allbot-wechat-selkies:local <源码目录>`，或 `npm run wechat-selkies-setup -- --build-context <目录>`；离线环境用 `--image-tar <path>` 走 `docker load` |
| `EXPORT_API_MISSING` | 镜像里没有 `/scripts/wechat/wechat-export.sh`（发布镜像 1.0.6/latest/edge 都没有） | 换用本地构建的 `allbot-wechat-selkies:local` 或其它含导出 API 的镜像；`--recreate` 让容器使用新镜像。容器会保留，可用 `docker logs` 排查 |
| `BUILD_FAILED` | `docker build` 失败（源码目录/网络/基础镜像问题） | 检查 `--build-context` 是否指向 wechat-selkies 源码根目录（含 `Dockerfile`）；按终端输出定位失败步骤 |
| `HEALTH_TIMEOUT` | 容器起来了但桌面服务未就绪 | `docker logs --tail 200 <容器名>`（或 `npm run wechat-selkies-status` 后查日志）；检查端口/内存/`shmSize` |
| `EXPORT_KEY_NOT_READY` / 入站长时间收不到消息 | 登录后不再自动抓取数据库密钥，容器里还没有可用密钥 | 改用纯 UI 入站（`inboundMode:"ui"` 或 `enableExport:false`，见 §3.7），无需密钥；若必须用导出模式，确认 `enableExport` 为 `true` 且在 **x86_64** 上运行，并查看容器日志。AllBot 不会自动启动 `wxexport capture` |
| UI 入站频繁切换界面 / 收不到某会话 | 每轮只打开 `uiMaxChats` 个变化会话；消息列表只含可见项 | 调大 `uiMaxChats`、调小 `uiPollMs`；同名会话配置 `groupNames`；确认容器桌面里该会话未被折叠 |
| 账号状态「导出 API 未启用」 | `enableExport:false` | 去掉 `--no-export` 或配置为 `true` 后重建容器 |
| 端口被占用 | `39000/39001/39002` 冲突 | 用 `--http-port/--https-port/--export-port` 换端口，并同步 `accounts[].baseUrl/exportUrl`；`--recreate` 重建容器 |
| 扫码后仍显示未登录 | 登录窗口/主窗口识别失败 | 确认在 `https://127.0.0.1:39001` 完成了扫码；查看 `npm run wechat-selkies-status` 与容器日志 |
| 同名会话发送被拒 | 无法按显示名唯一确定会话 | 在 `chatNameOverrides` 中把 `chatId` 映射到唯一的桌面显示名 |

常用命令：

```bash
node scripts/wechat-selkies-runtime.mjs status
node scripts/wechat-selkies-runtime.mjs logs --tail 200
node scripts/wechat-selkies-runtime.mjs start
node scripts/wechat-selkies-runtime.mjs stop
node scripts/wechat-selkies-runtime.mjs update --recreate --build-context <源码目录>   # 先重新构建镜像，再用新镜像重建容器，保留数据
node scripts/wechat-selkies-runtime.mjs remove              # 删容器，保留数据目录
```

> `update` 默认用当前镜像重建容器并保留数据；只有带 `--build-context`/`--image-tar`（或 `--force` 配合它们）时才会重新构建/加载镜像，不会自动拉取新镜像。
>
> `remove --purge-data` 会删除数据目录，必须再加 `--confirm` 才会执行；且数据目录必须带 `prepare`/`start` 写入的标记文件 `.allbot-wechat-selkies`，否则拒绝删除。删除数据不可恢复。

## 7. 安全与合规

- 端口只绑 `127.0.0.1`；密码只用于 HTTP Basic 与写回账号配置，不进入 `describe`/`status`/日志。
- 不要把真实密码、Cookie、token 写进文档、对话或提交。
- UI 自动化可能违反平台条款，账号有风控风险；`risk: high`，仅个人使用，不承诺无风险。
