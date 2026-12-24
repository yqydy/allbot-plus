# 统一控制台专用分支说明（unified-console）

> 分支：`unified-console`
> 用途：把 AllBot、统一控制台（控制台/适配层/UI/脚本）与 LangBot kit 整合成一个单项目仓库。
> 分支类型：专用整合分支，**不是 AllBot 上游主干**。

## 1. 强制规则

1. **不要把这个分支合并回 AllBot 的 `main`**，也不要把 AllBot 的日常渠道提交直接放到这里。
2. **不要随意修改或删除** `unified-console/` 与 `unified-console/skybot-kit/`（原 `langbot-kit/`）；修改前先确认属于统一控制台项目。
3. 该分支包含真实运行配置、数据库与日志的本地路径，但这些内容必须留在 gitignore 范围，**禁止提交凭据、真实会话或运行数据**。
4. 不要触碰 `F:\work\news` 主工作区中其他分支的未提交改动；本分支的工作位置是独立 worktree。

## 2. 目录结构

```text
<AllBot 仓库根>/
├── packages/                    # AllBot 源码（保持原结构）
├── scripts/                     # AllBot 辅助脚本
├── docs/                        # AllBot 文档
├── AGENTS.md                    # 根规范；顶部有统一控制台分支说明
├── README.md                    # 根说明
└── unified-console/             # 统一控制台子项目
    ├── adapter/                 # Chatwoot 兼容 API + /api/console/*
    ├── ui/                      # 控制台 UI（Chatwoot 独立 UI 副本 + 控制台页面）
    ├── scripts/                 # 启动、停止、健康检查、UI 构建等
    ├── tests/                   # 控制台测试
    ├── seed/                    # SkyBot 种子库（含内置 LangRAG / LocalAgent 插件）
    ├── skybot-kit/              # SkyBot kit 源码（基于 LangBot 4.12.1，内嵌，Apache-2.0）
    ├── runtime/                 # 运行数据（gitignored，真实数据另行迁移/挂载）
    └── logs/                    # 控制台日志（gitignored）
```

`skybot-kit/`（原 `langbot-kit/`）是统一控制台子项目的一部分，不是独立的兄弟项目。它保留上游 `LICENSE` 和 `NOTICE`，不包含 `.venv`。

## 3. 来源快照

- AllBot：基于 AllBot `main` `dcef161`（Merge branch `feat/channel-media-fix`，已包含多渠道修复与官方电商渠道）。
- 统一控制台：来自原 `project/unified-console` 的 `main` `c45af7e`（修复多渠道媒体、引用语义与实时刷新）。
- LangBot kit：来自 `project/langbot-extract` 的 `de56319:langbot-kit`（Apache-2.0）。

这是源码快照整合，不导入上游 Git 历史；后续要与 AllBot/LangBot 上游同步时人工移植差异。

## 4. 路径与依赖

- AllBot 根目录默认取 `unified-console/` 的上一级目录；可用 `CONSOLE_ALLBOT_DIR` / `CONSOLE_ALLBOT_ROOT` 覆盖。
- SkyBot kit 默认取本子项目内的 `skybot-kit/`；`CONSOLE_KIT_DIR` 可覆盖。
- 控制台启动脚本、RPA、渠道环境与测试中的旧绝对路径已改为相对本项目的默认值。
- UI 依赖应安装在 `unified-console/ui/node_modules/`（gitignored），不再引用外部 Chatwoot 仓库的 node_modules。
- SkyBot 虚拟环境应位于 `unified-console/skybot-kit/.venv/`（gitignored）；不能用提交依赖目录的方式代替安装。
- 运行数据默认位于 `unified-console/runtime/`（gitignored）。真实数据迁移前，可通过 `CONSOLE_RUNTIME_DIR` 指向已有运行数据目录；`ALLBOT_MEDIA_DIR`、`WXIPAD_GATEWAY_DIR` 可按需指向已有数据目录。

## 5. 常用入口

```powershell
cd F:\work\wechat\project\unified-console-app\unified-console
node scripts/health.mjs
node scripts/start-all.mjs
node scripts/stop-all.mjs
```

## 6. 维护提示

- 根 `package.json` 的 AllBot 测试入口只覆盖 `packages/`，避免误扫 `unified-console/` 的控制台测试。
- 修改统一控制台代码时，优先在 `unified-console/` 内按其 README 与脚本执行。
- 本分支的本地依赖目录（`.venv`、`node_modules`、`runtime`、`logs`）不得提交。
