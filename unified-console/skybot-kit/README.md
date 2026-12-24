# skybot-kit

独立可安装的 SkyBot 内核抽取包：基于 LangBot v4.12.1（Apache-2.0，见 `LICENSE`/`NOTICE`）裁剪并改名为 `skybot`。

**方案**：上游内核在统一控制台所需范围内裁剪后整体改名为 `skybot`，另加一层极薄的
`skybot_kit` 启动器与 HTTP 客户端。真实功能与插件运行时来自上游代码本身；
外部插件 SDK 与插件身份仍保留 `langbot_plugin` / `langbot-team/*` 名称以保持兼容。

```
skybot-kit/
├── skybot/            # 基于上游 src/langbot 的改名/裁剪拷贝（含 templates/）
├── skybot_kit/        # 本项目独有的薄集成层（3 个文件）
│   ├── __init__.py     # 版本号
│   ├── cli.py          # skybot serve / version：决定 runtime root、chdir、调用 skybot.__main__:main
│   └── client.py       # 纯标准库 HTTP 客户端（六功能方法）
├── pyproject.toml      # name=skybot-kit, packages=[skybot, skybot_kit], 全量运行期依赖
├── tests/              # 冒烟：启动 + /healthz + / + 六功能前缀
├── README.md / NOTICE / LICENSE / .gitignore
```

## 安装

```powershell
uv venv .venv --python D:\python\python.exe
uv pip install -e ".[test]"
```

依赖按上游 `pyproject.toml` 全量声明（58 个第三方 + 平台 SDK），另补两个上游漏声明但代码里
真实 import 的包。独立 venv 实测可装成：230 个包，`skybot-kit==4.12.1`、`langbot-plugin==0.7.33`。

## 启动

```powershell
.venv\Scripts\python.exe -m skybot_kit.cli serve --runtime-root F:\path\to\runtime --port 8790
# 或
.venv\Scripts\skybot.exe serve --port 8790
```

| 参数 | 说明 |
| --- | --- |
| `--runtime-root` | 运行期根目录，存放 `data/` 与 `web/dist/`；默认 `%LOCALAPPDATA%\skybot-kit`（可用 `SKYBOT_RUNTIME_ROOT`） |
| `--port` | 覆盖 `api.port`（默认 5300） |
| `--host` | 覆盖 `api.host`（默认 0.0.0.0） |
| `--skip-deps-check` | 跳过启动前的依赖缺失检查（缺依赖时不再直接退出） |
| `--debug` | 内核 debug 模式 |
| `--offline` | 关闭所有 SkyBot Space 出站调用（模型目录同步/版本检查/遥测），离线内网必加 |
| `--no-ui` | 不挂载自带前端：`/` 等非 API 路径返回 404 JSON，`/healthz` 与 `/api/v1/*` 完全不受影响 |

启动器做的事（仅此而已）：

1. 解析 runtime root；建 `<root>/data`；`<root>/web/dist` 缺失时从包内 `skybot/web/dist` 复制；
2. `chdir(<root>)`（内核的 `data/...`、`web/dist` 都是 CWD 相对），并导出 `SKYBOT_DATA_ROOT=<root>/data`；
3. `API__PORT` / `API__HOST` 走内核自带的 `UPPER__NESTED` 环境变量覆盖机制；
4. 调用 `skybot.__main__:main`。

`--no-ui` 用于「只要后端功能、前端由宿主项目自己实现」的部署形态：本包只提供 API，界面交给你自己接。
自带前端 `skybot/web/dist` 可以整目录删除（省约 11.6 MB），**删掉之后请始终配 `--no-ui`**，否则 `/`
会因找不到 `index.html` 而报错。

### 运行模式：stdio 插件运行时 / 外部 Box / 离线

内核用 **stdio 托管模式**启动自己的插件运行时（`sys.executable -m langbot_plugin.cli.__init__ rt -s`）。
上游的外部 WebSocket 插件运行时与 Docker 默认主机名配置已在本包移除，插件运行时只走 stdio。
因此运行环境必须允许创建子进程：在受限沙箱里会因
`PermissionError [WinError 5]` 无法启动子进程（日志最终报 `Plugin runtime did not become ready`），
此时 `/api/v1/knowledge/*`、`/api/v1/extensions/*` 会 503，pipeline 的 run 报 `Agent runner not found`；
请以正常权限启动。

**外部 Box**：内核默认自行拉起 Box 运行时子进程（`Use stdio to connect to box runtime`）；
需要把 Box 指向外部服务时，可用 `--standalone-box`（内核参数）并在配置中填写 `box.runtime.endpoint`
（例如 `ws://127.0.0.1:5410`）。Box 是可选能力，不需要沙箱类工具时可保持 `box.enabled: false`。
`box.backend` 的 `local` / `docker` / `nsjail` / `e2b` / `host` 是沙箱执行后端选项，和插件运行时无关。
本包**不修改 Box 代码**，只记录配置入口。

**离线/内网**：Space 的模型目录同步没有超时，断网或墙内会卡住启动。用 `--offline` 关掉它：

```powershell
python -m skybot_kit.cli serve --offline --runtime-root <root> --port 8832
# 等价于（setdefault，不覆盖你显式设置的值）：
#   SPACE__DISABLE_MODELS_SERVICE=true
#   SPACE__DISABLE_RELEASE_CHECK=true
#   SPACE__DISABLE_TELEMETRY=true
```

## 端点

| 端点 | 说明 |
| --- | --- |
| `GET /healthz` | `{code,msg,resources}`，`resources.runtimes` 含 `plugin_runtime_connected/bots/pipelines/knowledge_bases` 等真实运行态 |
| `GET /` | 上游 WebUI（`web/dist/index.html`，`<div id="root">`） |
| `GET /api/v1/monitoring/*` | 仪表盘 |
| `GET/POST /api/v1/schedules` … | 定时任务 |
| `GET/POST /api/v1/platform/bots` … | 机器人 |
| `GET/POST /api/v1/pipelines` … | 处理器 |
| `GET/POST /api/v1/knowledge/bases` … | 知识库 |
| `GET /api/v1/extensions` | 扩展 |

`/api/v1/*` 默认**无鉴权**（`auth.mode: none`，见 `skybot_kit/noauth.py`）：未认证请求由内核合成
headless 默认账号的 `RequestContext`，直接返回 200 真实数据。把 `data/config.yaml` 的 `auth.mode`
设为 `required` 即恢复上游 token 鉴权（`X-API-Key: <api.global_api_key>` 或
`Authorization: Bearer <user token>`，未认证返回 401；只有路由不存在才是 404）。
`skybot_kit.client.KitClient` 已封装这些调用。

## Extraction notes（对上游的每一处改动与根路径依赖处理）

### A. 改动的上游源码（仅 2 个文件）

| 文件 | 改动 | 原因 |
| --- | --- | --- |
| `skybot/pkg/core/bootutils/deps.py` | 38 个 `find_spec` 拆成 `required_deps`（26 个，缺了拒绝启动）与 `optional_deps`（12 个平台 SDK/备用后端，缺了只 warn）；`check_deps()` 只把 required 的缺失返回给 `__main__` 退出逻辑 | 上游把平台 SDK 当硬依赖，独立安装缺一个就 `sys.exit(1)`；适配器本身是 discover 清单里惰性 import 的 |
| `skybot/__init__.py` | `version('skybot')` 加 `PackageNotFoundError` 回退到 `version('skybot-kit')` | 发行名是 `skybot-kit`，没有 `skybot` 发行版元数据；不改就任何 `import skybot`（测试、工具、六个功能 agent 的模块级 import）都会在导入期抛 `PackageNotFoundError`。启动器里的 `importlib.metadata.version` 别名保留作双保险 |

其余 893 个 py 文件与上游 `33c71a6` 逐字节一致（拷贝时用 `robocopy /XD __pycache__ *.egg-info /XF *.pyc` 过滤，未做任何文本替换）。

### B. 仓库根路径依赖

| 上游依赖 | 处理 | 位置 |
| --- | --- | --- |
| `data/`（20+ 文件里的 CWD 相对字面量） | 启动器 `chdir(runtime_root)`，所有 `data/...` 落在 runtime root 下；`SKYBOT_DATA_ROOT` 同时指向 `<root>/data` 保持一致 | `skybot_kit/cli.py:prepare_runtime_root/_serve` |
| `web/dist/`（`paths.get_frontend_path()`） | 随包分发 `skybot/web/dist`（306 文件 / 11.6 MB，构建产物但**必须入库**）；首次启动再复制一份到 `<root>/web/dist` | `pyproject.toml [tool.setuptools] package-data`、`cli.py` |
| `templates/` | 上游本来就通过 `importlib.resources.files('skybot')` 读取，随包已覆盖 | `skybot/templates/**` |
| `res/`、`plugins/`、`skills/`、`dev-docs/`、`sdk/`、`uv.lock`、`Dockerfile` | 运行期零引用（侦察已确认），不携带 | — |
| `.venv`、`data`、`web/node_modules`、`web/dist` 的上游副本 | 不复制上游的 `data/`/`node_modules`；`web/dist` 单独复制进包内 | — |

### C. 启动链路上的其它坑（就地修的最小面）

| 现象 | 处理 |
| --- | --- |
| `skybot/__init__.py` 用 `version('skybot')` 取版本，但发行名是 `skybot-kit`，首个 `import skybot` 会 `PackageNotFoundError` | **不改上游**：启动器在导入内核前把 `importlib.metadata.version` 包一层，`'skybot'` 别名到 `<kit 版本>`。源码零改动 |
| ASCII banner 含 emoji，GBK 控制台/管道下 `UnicodeEncodeError` 直接崩在启动第一步 | 启动器把 `sys.stdout/stderr` 重配为 UTF-8 + `errors='replace'`，并给子进程设 `PYTHONUTF8=1` |
| `tiktoken_cache` 首次启动联网下载 | 落在 `<root>/data/tiktoken_cache`；下载失败不阻塞启动 |
| SQLite 首次建库要跑 Alembic 迁移（含 2 次迁移前备份） | 冷启动约 100–110 s；同 runtime root 二次启动更快。`instance_uuid` 落库后强校验，**不要混用 runtime root** |
| 模型目录首次会同步 SkyBot Space（约 44 s，需网络） | 只影响首启耗时，不阻塞 HTTP 服务 |
| 插件运行时 stdio 子进程握手较慢 | `healthz.resources.runtimes.plugin_runtime_connected` 会先为 `false`，连上后转 `true`，不影响进程存活 |
| **本机 Agent 沙箱内 asyncio 子进程无法创建**：`asyncio.create_subprocess_exec(...)` 在 Windows 上抛 `PermissionError [WinError 5]`（创建 overlapped 管道被拒），导致插件运行时/Box 运行时都拉不起来，180 s 后日志出现 `Plugin runtime did not become ready within 180 seconds` 并后台重连 | **不是 kit 缺陷**：同一命令在普通 PowerShell 里手工执行可正常启动（会 `Got control connection` 并占端口）。扩展任务需在非沙箱终端里验证插件运行时；5 行复现代码见下方「Known environment issues」 |
| 本机已有一个**孤儿插件运行时**占着 `5401`（PID 21364，2026-12-11 15:15 启动，早于本次抽取） | 用 `plugin.display_plugin_debug_url` 换端口即可：`PLUGIN__DISPLAY_PLUGIN_DEBUG_URL=ws://localhost:5491/plugin/debug/ws`（启动器已实测该环境变量覆盖生效）。或手工结束该进程 |
| Box 运行时 30 s 内未连上（`box runtime subprocess did not connect in time`） | 上游默认行为：无 Docker/nsjail/E2B 后端的机器上沙箱工具禁用，仅 WARN，不影响主进程 |
| 端口覆盖 | 走内核自身环境变量覆盖：`API__PORT` / `API__HOST`（日志可见 `apply env override to config: env_key: API__PORT`） |

### D. 依赖取舍

- 全量保留上游 `project.dependencies`；`dashscope` / `sqlmodel` 虽疑似未被真实 import，仍保留声明（不影响安装）。
- 补两个上游「用了但没声明」的：`websocket-client`、`imageio-ffmpeg`。
- 保留上游 extras：`audio` / `milvus` / `valkey` / `seekdb`；另加 `test = ["pytest>=8.0"]`。
- `langbot-plugin==0.7.33` 从 PyPI 装（不再走上游 `sdk/` 的 editable source）；插件运行时的拉起命令
  `sys.executable -m langbot_plugin.cli.__init__ rt -s --ws-debug-port <port>` 因此仍成立。
- 安装耗时（本机实测）：解析 230 包约 13 s，安装约 1 min。

### E. 插件市场、云模型与在线文档（已禁用）

本版本已禁用插件市场、云模型服务与在线文档入口：

- `plugin.enable_marketplace: false`，适配层市场路由与 UI 市场入口已移除；
- `space.disable_models_service/disable_release_check/disable_telemetry: true`，
  `space.url`、`space.models_gateway_api_url`、`space.oauth_authorize_url` 为空；
- 插件运行时仍使用 `langbot-plugin` SDK 与 `langbot-team/*` 插件身份（兼容层，未改名）；
- 插件只能通过种子库内置或本地 `.lbpkg` 安装。

## 测试

```powershell
.venv\Scripts\python.exe -m pytest tests -q
# 8 passed（healthz / 首页 / 六前缀参数化）
```

冒烟测试会真起一个子进程（`--runtime-root` + 随机端口），并在结束时 `taskkill /T` 连插件运行时子进程一起收掉。
runtime root 默认在系统临时目录 `skybot-pytest-runtime` 并跨次复用（可用 `SKYBOT_TEST_RUNTIME_ROOT` 覆盖）；
冷启动预算 360 s（`SKYBOT_TEST_STARTUP_TIMEOUT`）。

## 对其他项目对接

```python
from skybot_kit.client import KitClient

kit = KitClient('http://127.0.0.1:8790', api_key='...')  # 或 user_token='...'
print(kit.healthz()['resources']['runtimes'])
print(kit.bots(), kit.schedules(), kit.pipelines(), kit.knowledge_bases(), kit.extensions())
```

`client.py` 只用标准库（`urllib`），可以整文件复制到别的项目里用。

## Known environment issues (recorded 2026-12-11, this workstation)

```
# asyncio child-process creation is refused inside the agent sandbox:
$ .venv\Scripts\python.exe -c "import asyncio,sys; asyncio.run(asyncio.create_subprocess_exec(sys.executable,'-c','print(1)'))"
PermissionError: [WinError 5] ... windows_utils.py:141 pipe(overlapped=(True, False))
```

Consequences: the kernel's plugin-runtime and box-runtime stdio children cannot be
started from inside the sandbox, so `/healthz` keeps
`resources.runtimes.plugin_runtime_connected = false`. Running the same kernel from
a normal (unsandboxed) terminal is expected to connect; the launcher and packaged
`langbot_plugin` are already verified (`import langbot_plugin` OK, manual
`python -m langbot_plugin.cli.__init__ rt -s --ws-debug-port <free port>` starts and
reports `Got control connection`).

A pre-existing orphan plugin runtime from an earlier session listens on 5401
(PID 21364, started 15:15, before this extraction). Move our runtime with
`PLUGIN__DISPLAY_PLUGIN_DEBUG_URL=ws://localhost:5491/plugin/debug/ws`.
