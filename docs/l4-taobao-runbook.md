# 淘宝（`taobao`）真机接入与 L4 验证手册

> 适用：个人单用户把自己的淘宝账号接进 AllBot，收到私信并在 Web 收件箱回复。
> 实现方式：**catbus CLI 子进程**（MIT，外部可执行文件，不复制代码）。
> 取证与升级依据：[taobao-catbus-msg-contract.md](research/taobao-catbus-msg-contract.md)。
> 代码：`packages/provider-catbus/src/taobao.js`；测试：`packages/provider-catbus/tests/provider-catbus-taobao*.test.mjs`。

---

## 1. 链路

```text
买家/卖家发淘宝私信
  → catbus（本机子进程，Cookie 登录）`msg listen -o jsonl`
  → AllBot provider 解析 conversation_id / from / text / media
  → SQLite 入库 → Web 收件箱
  → 页面回复 → `catbus taobao msg send` → `--conversation`（已有会话）或 `--item`（商品）
```

- 淘宝只支持**私聊**；没有按用户 ID 发起会话的接口（`--to` 不支持）。
- 只支持文字 + 图片；视频不支持。
- 账号控制类渠道，有风控/封号风险；建议用小号。

---

## 2. 准备

1. 淘宝账号（建议小号），并保持浏览器登录。
2. 另一个淘宝账号（或卖家），用来发真实私信；L4 必须有真实入站。
3. catbus CLI（当前验证版本 `0.3.0`，Node 22.22.2+）：

   ```bash
   npm i -g catbus-cli
   catbus --version
   ```

4. Windows 上如果 `catbus` 不在 PATH，在 `allbot.config.json` 的 `catbus.binPath` 写绝对路径：
   `C:/Users/<你>/AppData/Roaming/npm/catbus.cmd`。

---

## 3. 导入 Cookie（只支持 Cookie 登录）

1. 浏览器打开 <https://www.taobao.com> 并登录。
2. F12 → Network → 刷新 → 任选一个请求 → 复制完整 `Cookie` 请求头。
3. **不要把 Cookie 发到聊天/文档/日志里**。存到已 gitignore 的临时文件：

   ```bash
   # temp/ 已 gitignore；导入后立即删除
   catbus taobao auth login --cookie @temp/taobao-cookie.txt -a default
   rm -f temp/taobao-cookie.txt
   catbus taobao auth status -o json
   ```

   必须包含 `unb`、`_m_h5_tk`、`cookie2`；缺任何一个都会报 `USAGE`。

4. `auth status` 的 `data.logged_in` 应为 `true`。

---

## 4. AllBot 配置

```json
{
  "catbus": {
    "binPath": "C:/Users/<你>/AppData/Roaming/npm/catbus.cmd",
    "accounts": [
      { "id": "taobao-main", "platform": "taobao", "account": "default" }
    ]
  }
}
```

只保留要接的渠道段；真实配置 `allbot.config.json` 已 gitignore。

---

## 5. 启动

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 应显示淘宝渠道已装配；`serve` 启动后 catbus 子进程会保持长连接。

---

## 6. L4 入站验证

1. 用**另一个淘宝账号**给该账号发一条私信（例如「淘宝接入测试」）。
2. 在 `listen --jsonl` 下应看到一条 JSONL；在 `serve` 下收件箱出现该会话。
3. 记录证据：页面截图 + 入站 JSONL / 日志，放 `output/artifacts/<YYYYMMDD-HHmmss>-taobao-l4/`。

## 7. L4 出站验证

- 回复已有会话：在页面直接回复，Outbox 应变为 `submitted`；对方淘宝收到。
- 商品发起（可选）：页面「新会话」输入纯数字商品 ID 或淘宝/天猫/`m.tb.cn` 链接，走 `--item`。

## 8. 收口

1. 证据目录：`output/artifacts/<批次>-taobao-l4/`（截图、日志、`summary.md`）。
2. `docs/verification.md` 第 9 行改为 **L4**，写清真实收发内容。
3. `docs/channel-task-progress.md` 淘宝行改为 `■■■■■■ 6/6`、状态「✅ 真机可用」，同步看板计数。
4. `docs/channel-matrix.md` 状态改为「✅ 实现」，同步顶部 L4 数量。
5. 跑 `node --test --test-force-exit`，确认文档一致性门通过。

---

## 9. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `AUTH_REQUIRED` / `账号 default 不存在` | Cookie 未导入或已过期 | 重新从浏览器复制并 `auth login` |
| `USAGE` 且提示缺 cookie | 缺 `unb` / `_m_h5_tk` / `cookie2` | 复制完整请求头，不要用 `document.cookie` |
| 退出码 5 `RISK_CONTROL` | 触发风控 | **停止连续重试**，过一段时间再试 |
| 收不到消息 | 登录态失效 / catbus 子进程退出 | `catbus taobao auth status`；重启 `serve` |
| 发送失败 `--to` | 淘宝不支持按用户发起 | 用 `--conversation` 或 `--item` |
| 中文昵称乱码 | 上游不解码 `_nk_` | 仅影响显示，不影响收发 |

---

## 10. 2026-11-14 真机结论（L4 已通过）

- **账号**：`tb569995425636`（catbus 账号名 `rpa`）；Cookie 从已登录浏览器导入，`auth status` 为 `logged_in:true`。
- **入站**：自研 IMPaaS 唤醒收到加密推送 → 用 catbus `decrypt` 解码拿会话 ID → 让出连接后 `catbus taobao msg history` 拉正文；真实荣耀官方旗舰店客服消息「感激不尽」`4407499621815.PNM` 进入 AllBot。
- **出站**：AllBot `send` → Outbox `submitted`；`catbus taobao msg send --conversation <cid>` 返回平台 `platformMessageId=4404465280199.PNM`（「淘宝 AllBot 出站测试」）。
- **关键实现**：`src/taobao-im.js` 的唤醒 + 历史补拉；token 借用 catbus 内部 `core/http.js` 的浏览器指纹 `HttpClient`（Node 原生 fetch 会被 `SESSION_EXPIRED` 拒绝）；出站前暂停唤醒 15 秒并等 1.2 秒让出连接，避免同账号 IM 连接被 reset。
- **已知限制**：手机 App 在线时可能抢推送；`RISK_CONTROL`/滑块不可连续重试；`--item` 主动发起仍可能触发商品页滑块。
- **证据**：`output/artifacts/20261114-153350-taobao-l4/summary.md` 与 `db-evidence.json`。
