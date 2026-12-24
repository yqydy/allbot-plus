# Workspace Assistant 内置 Skills

目录：`skybot/pkg/api/http/service/assistant_skill_catalog/<skill-name>/SKILL.md`。

该目录随 `skybot` 包发布，是 Workspace Assistant 的只读内置目录，与 Workspace/Agent Skill 持久化目录相互独立。运行时通过 `assistant_skill_list` / `assistant_skill_read` 工具访问打包资源。

## 当前内置

| Skill | 用途 |
| --- | --- |
| `im-bot-setup` | 在 IM 平台上搭建或修改机器人的完整流程 |
| `marketplace` / `docs` 相关公开文档技能 | 已移除（插件市场与在线文档入口已禁用） |

## 添加或更新

1. 在 `assistant_skill_catalog/` 下新建唯一名称子目录，例如 `my-guide/`。
2. 子目录添加 `SKILL.md`，使用 `name`、`description` YAML frontmatter。
3. 参考资料放子目录的 `resources/`，仅允许 `.md` / `.txt`。
4. `skybot-kit/pyproject.toml` 的 `skybot` package-data 已覆盖 `assistant_skill_catalog/**`。
5. 添加/更新相关测试并重新构建/安装包。
