# wechat_selkies 交接（2026-12-11）

> 本文是 `wechat_selkies` 渠道本轮真机联调的交接文档：当前状态、根因、修复、验证证据、
> 已知限制与运维注意事项。事实源仍是渠道矩阵、验证台账、AMS 协议与渠道映射；本文只做交接。
>
> - 分支：`feature/wechat-selkies`
> - 工作区：`.claude/worktrees/fervent-bhaskara-251243`
> - 本轮代码已提交（`2386dfc`），并已合并 main（`176224b`）
> - 本轮测试：`packages/provider-wechat-selkies/tests/*.test.mjs` → **247 pass / 0 fail**
> - 全量门（合并 main 后）：`node --test --test-force-exit --test-concurrency=1` → **1640 pass / 0 fail**
>   （默认并行在并发会话下偶发端口/临时库争用；失败用例单独重跑均通过。）
> - 8794 实例：`http://127.0.0.1:8794/`，账号 `wechat-selkies-main` `online`
> - **2026-12-11 台账已升 L4**（文本/原生引用/群聊 @/出站图片/入站图片与群成员目录均真机通过）

## 1. 当前能力与状态

| 项 | 状态 | 结论 |
| --- | --- | --- |
| 二维码登录 | ✅ | AllBot 账号页出二维码，手机扫码后主窗口出现即绑定 |
| 入站文本 | ✅ | 外部真实消息入库；当前打开的会话每轮增量读取；群聊 @ 解析成 mention 段 |
| 入站引用 | ✅ | 解析成 `wechat-selkies.quote.v1` custom 段，页面显示引用块 |
| 入站图片 | ✅ | 先读微信 ImageTemp 解密副本并按副本数补齐；副本缺失才右键复制原图/截图 |
| 出站文本 | ✅ | DM 与群聊真机 `submitted` |
| 出站原生引用 | ✅ | 文本消息、引用消息、图片目标均可引用 |
| 出站群聊 @ | ⚠️ | 页面 `@` 按钮弹结构化成员目录（可搜索），输入框保持连字 `@名字`，mention 段带 nativeId/kind；微信选择器在本容器渲染空白，实际以纯文本 `@名字` 发送 |
| 出站图片 | ✅ | 剪贴板粘贴 + 发送按钮，真机出现内联图片 |
| 群成员目录 | ✅ | 读群信息面板「聊天成员」，页面 @ 列表使用 |
| 媒体能力声明 | ✅ | `media.inbound = ['image']`、`media.outbound = ['image']` |

## 2. 运行环境

- 容器：`allbot-wechat-selkies-qr`（镜像 `allbot-wechat-selkies:local`）
- Pelorus HTTP：`http://127.0.0.1:39300`（容器内 `:3000`）
- AllBot 测试实例：`http://127.0.0.1:8794/`
- 配置：`temp/wechat-selkies-qr/allbot-8794.config.json`
- 数据库：`temp/wechat-selkies-qr/allbot2.db`
- 账号：`wechat-selkies-main`；`inboundMode: 'ui'`；`uiPollMs: 3000`

启动 8794：

```bash
node packages/cli/index.js serve \
  --config temp/wechat-selkies-qr/allbot-8794.config.json \
  --db temp/wechat-selkies-qr/allbot2.db \
  --port 8794 --host 127.0.0.1
```

测试：

```bash
node --test --test-force-exit packages/provider-wechat-selkies/tests/*.test.mjs
node --test --test-force-exit --test-concurrency=1
```

## 3. 数据流（纯 UI 模式）

```text
Pelorus outline（主窗口无障碍大纲）
  ├─ 会话列表：显示名 + 预览 + 时间；群聊标题「群名 (N)」
  ├─ 当前打开会话：每 3s 读消息列表（先滚到底部）
  │    ├─ 文本 → text 段
  │    ├─ 引用气泡「正文 引用 人 的消息 : 内容」→ quote custom 段 + text 段
  │    └─ 「图片」→ 原图/副本/截图 → uploadId → image 段
  └─ 会话预览变化 → 点击其他会话读取增量
```

- 合成 `messageId`：`ui:<dm|group>:<显示名>:<轮询会话令牌>:<序号>`。
  令牌每次服务启动不同，避免重启后序号归零与旧库去重键碰撞。
- 入站状态只在内存；服务停机期间的消息不会自动补录（需要补录脚本或让外部再发）。
- 出站发送前登记「最近出站文本/图片」，轮询读到相同内容时跳过自己的回显（窗口 10 分钟）。

## 4. 本轮已修问题（按根因归类）

### 4.1 入站丢消息

| 根因 | 修复 |
| --- | --- |
| 只按显示名维护状态，同名单聊/群聊互相污染 | 状态键改为 `kind + '\0' + 显示名`；同名项逐条比较预览 |
| 首次访问无锚点时整屏标已读 | 无锚点只取最后一条；之后用「上次可见列表尾部重叠」识别新增 |
| 服务重启后 `messageId` 序号归零，撞旧库去重键 | messageId 加入每次启动不同的轮询会话令牌 |
| 只在预览文字变化时读消息，连续图片/同一分钟重复预览被跳过 | 当前打开的会话每轮直接读消息列表；先滚到最底部 |
| 切换会话/滚动导致视窗跳转，旧消息被当新消息 | 无重叠或尾部未变（出现次数没增加）时只重建基线、不入库 |
| 日期分隔行（`12月11日 星期五 14:12`）被当消息 | `isTimeOnlyText` 覆盖日期分隔行 |
| 轮询告警被静默吞掉 | `serve` 的 logger 增加 `warn` 输出 |

### 4.2 出站失败 / 草稿残留

| 根因 | 修复 |
| --- | --- |
| 发送确认只读一次、时间行干扰、入站轮询并发 | 轮询确认 6s；过滤时间行；每账号 UI 互斥锁 |
| 图片点击发送偶尔落空，输入框残留 U+FFFC，后续 `INPUT_NOT_EMPTY` | 2.5s 后补按一次回车；确认失败时回读输入框，仍是本次内容就清理并返回可重试的 `SEND_NOT_TRIGGERED` |
| 失败清理在输入框未聚焦时无效 | mention 回退/失败路径先恢复输入框焦点再清理 |
| 上次失败的图片对象（只剩 U+FFFC）永久挡住后续发送 | 发送前若草稿只含 U+FFFC/空白（或与本次正文一致）自动 `ctrl+a` + `BackSpace` 清理；用户其它草稿仍拒绝覆盖 |

### 4.3 原生引用

- **可见性**：消息列表大纲只暴露可视区几条；搜索从每次 1 格/10 次改为 8 格/40 次。
- **右键菜单**：当前微信版本文本菜单 9 项，「引用」是第 9 项（Down×9）；
  图片菜单是第 7 项（Down×7）。菜单顺序随版本可能变化，失败时不发送。
- **点击点**：大纲里的 `y` 是整行顶部，`x=0.43` 可能落在头像边缘；优先读控件树里
  这一行的真实 `bounds`，取收发方向对应的气泡内部点（入站 `x+120`、出站 `x+w-120`，
  `y+h*0.45`），再按行内上下几个点重试。
- **图片目标**：整行 bounds 含头像/昵称，图片本体横向位置随收发方向不同；
  按 120/200/280/居中 几个横向偏移依次重试。
- **引用一条引用消息**：入库文本是 `[引用 X] 内容正文`，大纲是 `正文 引用 X 的消息 : 内容`；
  `findQuoteTarget` 会把大纲项还原成入库形式再匹配。
- **`[图片]` 与「图片」**：比较前统一去掉方括号。
- 被引用消息不在可视区 → `QUOTE_TARGET_NOT_FOUND`，不静默降级。

### 4.4 出站图片

- `mediaBytes()` → 主机临时文件 → `docker cp` 到容器 → `xclip` 写剪贴板 →
  `ctrl+v` 粘贴 → 输入框出现 U+FFFC 才发送。
- 发送按钮在无障碍树里 disabled/no position，用右下角坐标兜底；
  2.5s 未清空输入框时补按回车。
- 图片消息的 `planned.text` 为空，发送前单独登记「图片」回显，避免被轮询当入站。

### 4.5 入站图片（副本优先、按副本数补齐）

1. **ImageTemp 副本（首选）**：`cache/*/Message/*/ImageTemp/*_mid_temp_convert`
   （最近 3 分钟、未消费），按 mtime **从旧到新**逐张消费；不操作界面，速度快，
   同屏多张时也不会都点到同一张。
   - 副本常是微信的 `wxgf`（HEVC）容器，浏览器不能直接显示；入库前用容器内
     `ffmpeg` 转成 PNG。未知格式不落盘（`saveInboundImage` 返回 null），避免存成坏图。
   - 已入库的 wxgf 图片可用同一方式批量转 PNG 修复（见 `temp/wechat-selkies-qr/repair-wxgf-media.mjs`）。
   - 连续图片在消息列表里都是「图片」，无法按正文区分张数；
     解密副本数量才是这一批真正到达的图片数，轮询按副本数补齐图片草稿。
   - 图片气泡滚出视窗时微信不会生成副本：轮询会向上补扫把图片重新渲染出来（见 4.7）。
2. **原图（副本缺失时）**：右键图片气泡 → 菜单第一项「复制」→ 读剪贴板
   `text/uri-list`，微信把解密原图写到 `temp/RWTemp/...`；`docker cp` 该文件即原图。
   - 右键必须点在图片本体上；同一行多偏移重试（120/200/280/居中）。
   - 实测 64×64 蓝图为 **174 字节原文件**。
3. **截图兜底**：无障碍树图片气泡 bounds → 容器内 ffmpeg 截取该区域。
4. 字节按 iPad 相同格式落盘为 `uploadId`（`.bin` + `.json`），消息段引用 uploadId；
   `capabilities.media.inbound` 为 `['image']`。

### 4.6 消息列表视窗与批量补扫

微信主窗口的无障碍树只暴露**当前可视**的消息；图片气泡高 281px，
消息区约 418px，一屏只能容纳一张图片。三张图片连续到达时，
更早的图片会滚出视窗：既读不到正文，也不会生成解密副本。

修复：

- **整屏被替换不再当跳转丢弃**：滚动到底部后若与上一次列表完全无重叠，
  按新批次接收（单批上限 30 条）；只有滚动失败时才保留「视窗跳转」保护。
- **向上补扫**：末尾是图片且上一次列表没有完整落在当前视窗内时，
  向上逐屏滚动（最多 8 屏）并合并视图，直到与上一次列表重新接上；
  补扫同时让微信渲染出滚出视窗的图片并生成 ImageTemp 副本。
- **本轮回点开过别的会话时跳过「当前会话」读取**：会话列表来自点击前的大纲，
  界面已经切走，继续用旧 selected 项会把新会话消息记到旧会话名下。
- 滚动工具成功时也可能返回 `failed: []`，按空数组/空对象/空串视为成功。

### 4.7 群聊 @（页面与 provider，对齐 `claude/quizzical-satoshi-a99caf`）

- **页面**：点 `@` 按钮打开可搜索的成员/角色菜单（`directory-state.js` 管理
  请求序号与截断）；选中后写入零宽 token `​@名字​`，输入框显示仍是连字 `@名字`；
  发送时按 token 还原成 `{ type: 'mention', kind: 'user', nativeId, name }` 段，顺序不变。
  页面统一把 mention 段画成蓝色 `seg-mention` chip（含 `@所有人` 黄色 chip）。
- **入站 @**：微信原生提及在大纲里是零宽空格包裹的 token；手工输入的纯文本
  `@名字`（群聊，名字到空白为止）也按提及处理。两种形式都解析成 mention 段，
  引用气泡的正文同样解析，页面显示为蓝色 chip 而不是普通正文。
- **provider**：`type('@')` + 成员名 → 找成员选择器弹窗点中心。
  本容器微信的选择器渲染成**空白弹层**（无障碍树里没有成员项），此时保留已输入的
  「@名字」作为纯文本继续发送，不吞内容。
- 限制：微信里是纯文本 `@名字`，不是可点击的提及对象；选择器恢复正常后走原生弹窗点选。

## 5. 验证证据（2026-12-11）

出站（均通过 8794 服务的 outbox）：

- 文本 `123`（13:23:32）、`AllBot 服务端收发验证 11:33:38` → `submitted`。
- 群聊 @ `@不瘦二十斤不改名 AllBot 群聊@程序验证 11:33:54` → `submitted`。
- 原生引用 `AllBot 原生引用验证 11:36:46`、`AllBot 引用恢复验证 13:26:48` → `submitted`，
  微信显示真正的引用气泡。
- 嵌套引用 `AllBot 嵌套引用验证 14:01:14`（引用一条引用消息）→ `submitted`。
- 图片引用 `AllBot 图片引用验证 14:47:08`（引用图片消息）→ `submitted`。
- 图片 `5fc05ac4-…` → `submitted`，微信群出现内联图片。
- @ 连字 `AllBot 连字@验证 14:39:52 @氧气邮递员 收到吗` → `submitted`，
  微信显示连字的 `@氧气邮递员`（纯文本提及）。

入站：

- 外部群消息 / 引用：`算哈 引用 氧气邮递员 的消息 : AllBot 服务端收发验证 11:33:38`
  → 入库 `ui:group:不瘦二十斤不改名:3`。
- `你弄好了吗？ 引用 氧气邮递员 的消息 : asdas`（13:53:38）→ custom 引用段入库。
- 入站图片 8 条（13:44–14:47）均有 uploadId；`/api/media/<id>` 返回 `200 image/*`。
  最新一条 14:47:48 为 **174 字节原图 PNG**。
- 停机窗口（13:23–13:34、14:02–14:06）漏收的消息/图片已用补录脚本写入
  （`ui:backfill:*` / `ui:group:…:backfillimg*`）。

## 6. 改动文件（未提交）

```text
packages/core/index.js                              directory 透传
packages/provider-wechat-selkies/index.js           UI 锁、目录、图片剪贴板、原图解析、入站媒体
packages/provider-wechat-selkies/src/outbound.js    确认轮询、引用、@、图片粘贴、输入清理
packages/provider-wechat-selkies/src/ui-inbound.js  增量轮询、重叠/尾部保护、引用解析、会话令牌
packages/provider-wechat-selkies/src/inbound-media.js  入站图片 uploadId 落盘（新增）
packages/provider-wechat-selkies/tests/*.test.mjs   243 条契约/单元测试
packages/server/index.js                            /api/conversations/:id/directory
packages/server/src/inbox.js                        replyTo 补 senderName/quotedText 等
packages/server/src/static.js                       放行 directory-state.js
packages/server/public/directory-state.js           成员目录请求序号与 token 清洗（新增）
packages/server/public/{app.js,index.html,style.css}  引用块、@ 菜单/nativeId、图片展示
packages/server/tests/directory-state.test.mjs      目录状态单测（恢复）
docs/ams-v1-channel-mapping.md / channel-matrix.md / channel-task-progress.md
docs/verification.md / handoff-current-state.md / 本文
```

## 7. 已知限制

- **UI 模式没有稳定 messageId**：所有 ID 都是合成的；服务重启后靠会话令牌与正文/尾部重叠去重。
- **服务停机期间消息不自动补录**：轮询状态只在内存；需要补录脚本，或停机后让外部再发一条。
- **群聊发送者未知**：UI 大纲没有发送者字段，入站 `sender.name` 用群显示名。
- **同名会话**依赖标题成员数区分；标题不带成员数时显式拒绝发送。
- **@ 选择器空白**：本容器微信的成员选择器不渲染成员项，@ 以纯文本发送。
- **截图兜底**会包含头像/昵称/气泡边缘，仅在前两条路径都失败时使用。
- **视窗补扫上限**：向上补扫最多 8 屏、单批最多 30 条；极端刷屏仍可能漏掉早于补扫范围的消息。
- **连续相同图片**：消息列表无法区分张数，按 ImageTemp 副本数补齐；副本生成失败时退化为一条「[图片]」文本。
- **补扫有额外耗时**：一批新图片会多滚动约 8 屏（约 1.5 秒；图片少时更短），期间持有 UI 锁。
- **Escape / 关窗**：Escape 会把微信主窗口关到托盘；点窗口关闭按钮可能让客户端卡在启动画面。
  卡片/资料卡遮挡时点聊天区空白处或切换会话，不要点标题栏（会打开群信息面板）。
- **容器重启**：数据保留，但窗口位置可能变成 `[884,0]`；provider 按实际 rect 自适应。

## 8. 运维注意事项

1. **不要在有发送进行中时重启 8794**：正在执行的 outbox 会变成 `LEASE_EXPIRED`。
2. 微信卡在启动画面时：`docker restart allbot-wechat-selkies-qr`，等待 20s，
   账号状态应恢复 `online`；如需扫码走 AllBot 账号页。
3. 不要直接改数据库；确需补录时用脚本经 `store.recordInbound` 写入，并同步删除误入库的
   `messages` 与对应 `event_log` 行。
4. 临时探针/补录脚本都在 `temp/wechat-selkies-qr/`，可整体清理。
5. 页面静态文件 `cache-control: no-cache`，改完 app.js 刷新即可（必要时 Ctrl+F5）。

## 9. 下一步

1. 用户刷新页面（Ctrl+F5）后验证：点 `@` 按钮弹出可搜索成员目录、选中后保持连字
   `@名字`，发送一条群聊消息；引用文本/图片/引用消息各一条。
2. **重点复测连续图片**：从外部账号连续发 3 张图片，确认 AllBot 收到 3 条图片消息
   （每张有独立 uploadId），且第 2、3 张不再丢失；观察入库延迟应降到秒级。
3. 观察补扫期间界面会向上滚动再回到底部，属于预期行为。
4. 若微信成员选择器恢复正常，移除「@名字」纯文本回退，改回独立弹窗点选。
5. 复核事实源文档，提交本轮改动（provider + server + docs）。
