# 抖音网页版原生引用发送设计

## 目标

在统一控制台中对抖音消息使用「引用」发送时，不再由 AllBot 抖音 provider 把引用降级成
`「引用 发送者」原文 + 正文` 的纯文本，而是通过浏览器自动化在抖音网页版中：
定位被引用消息 → 右键 → 点击「回复」→ 确认输入框上方出现引用条 → 输入正文 → 发送 → 校验新消息带引用块。

默认优先 Edge，Chrome 作为兼容浏览器（`DOUYIN_RPA_BROWSER=auto|msedge|chrome`）。

## 约束

- 不修改 `F:\work\news`（AllBot 源码）、`langbot-extract`、`chatwoot` 三个源仓库。
- 不修改 AMS 协议/schema；仍由适配层向 AllBot 发送 `replyTo`，AllBot 仍记录 outbox 与命令状态。
- 不向真实会话发送未经确认的测试消息；自动化验证先使用 dry-run（不按发送键）。
- 日志、文档、提交信息不得写入真实聊天正文、真实账号/昵称、真实用户目录名。

## 方案

1. **兼容 AllBot RPA daemon 状态文件的常驻服务** `scripts/douyin-edge-rpa.mjs`
   - 写入 `~/.allbot/douyin/rpa-daemon.json`（含端口/token/pid/浏览器），AllBot provider 的
     `tryDaemonSend()` 会按该文件发现并调用；默认端口 8797，避免与旧 Chrome daemon 冲突。
   - 启动时依次尝试 Edge（`edge-browser-profile`）与 Chrome（`browser-profile`），优先选择已登录者；
     默认无头运行，不弹出窗口。登录失效时返回 `AUTH_REQUIRED`，可用
     `node scripts/douyin-rpa-login.mjs [--browser chrome]` 重新扫码。
   - `/health` 返回 `{ ok, loggedIn, browser, pid, port }`；`/send` 支持 `dryRun: true`。
   - 复制 AllBot 原有网页版文本/媒体发送流程，保证普通发送与媒体兜底不受影响。
   - 引用流程：定位 `[class*="MessageItemTextbubbleTextContent"]` 对应气泡，按
     `job.target.isSelf` 匹配消息方向；右键后点击 `.MessageOperatePopBodybuttonItem` 的「回复」；
     等待 `.MsgInputReferenceref_box`；写入正文后按 Enter；在 `.messageMessageBox` 中校验新发出的
     本侧消息同时含正文与 `MessageBoxRefContainer` 引用块。
2. **引用任务侧信道** `adapter/src/chatwoot/douyin-quote-jobs.mjs`
   - 适配层的 Chatwoot 发送路由在调用 AllBot 前，针对「抖音 + 纯文本 + 可定位引用目标」写入任务：
     会话 peerName、正文 bodyText、目标消息文本/方向/ID、创建时间到 `runtime/douyin-quote-jobs/`。
   - RPA 根据 AllBot 传来的 `{ peerName, text }` 匹配：peerName 去星号忽略大小写，`text` 以
     `「引用` 开头且以 `bodyText` 结尾；任务 5 分钟过期，成功后删除。
   - 没有任务时，RPA 尝试从网页 DOM 中按「引用文本前缀」反推目标与正文；无法确定时明确失败，
     不静默发送降级文本。
3. **AllBot 预加载分派** `scripts/allbot-child-shim.cjs`
   - 当 AllBot provider 启动 `douyin-bridge send` 且存在匹配引用任务（纯文本）时，改为运行
     `douyin-bridge-quote-force-rpa.mjs`，返回 provider 可识别的 10509 风控结果，让发送进入 RPA 路径。
   - AllBot 想启动自带 `scripts/douyin-rpa/daemon.mjs` 时，替换为统一控制台的
     `scripts/douyin-edge-rpa.mjs`，保证兜底使用的始终是 Edge/Chrome RPA。
   - AllBot 一次性 `scripts/douyin-rpa/send.mjs` 遇到引用文本时拒绝静默降级，返回明确失败。
4. **启动/停止**：`start-all.mjs` 增加 `douyin-rpa` 服务（健康地址 `http://127.0.0.1:8797/health`），
   为 AllBot/adapter 注入 `CONSOLE_QUOTE_JOBS_DIR`、`DOUYIN_RPA_PORT`、`DOUYIN_RPA_BROWSER`；
   `stop-all.mjs` 将其纳入停止顺序。

## 非目标与已知限制

- 首版仅支持纯文本引用；带图片/文件的引用沿用原逻辑。
- 目标消息文本重复时按方向取最近一条匹配；若目标不在当前网页加载的历史中会明确失败，不发送。
- Edge 登录态失效时需要运行登录脚本扫码一次（Chrome fallback 同理）。
