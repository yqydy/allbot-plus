# `xianyu`：闲鱼接入配置

> 状态：✅ **L4 真机**（2026-11-14）。接入方式：catbus CLI 子进程（MIT，npm 包 `catbus-cli` 0.3.0）负责登录/出站；入站由 AllBot 自研 IMPaaS 唤醒监听 + `msg history` 拉正文（catbus 会跳过会话唤醒帧）。
> 风险：**high**；账号控制类，风控/封号风险自担。高频拉取会触发滑块，代码自动退避 5 分钟。
> 协议取证：[xianyu-catbus-msg-contract.md](../research/xianyu-catbus-msg-contract.md)、[channel-protocols-protocol-cli.md](../research/channel-protocols-protocol-cli.md)
> 上游维护地址：<https://github.com/cv-cat/catbus>（升级后先复核 JSONL 字段，再跑 `packages/provider-catbus/tests/provider-catbus-xianyu.test.mjs`）

---

## 1. 要创建什么

1. 一个**闲鱼账号**（建议小号）。
2. 本机安装 catbus CLI（MIT，<https://github.com/cv-cat/catbus>）：
   ```bash
   npm i -g catbus-cli
   catbus xianyu auth status -a default
   ```
   确保 `catbus` 在 PATH，或配置 `catbus.binPath`。
3. 完成闲鱼登录（二选一）：
   ```bash
   # 扫码（推荐）
   catbus xianyu auth login -a default

   # 或导入浏览器 cookie（必须包含 unb、_m_h5_tk、cookie2）
   catbus xianyu auth login --method cookie --cookie @goofish-cookie.txt -a default
   ```
   登录态落在 catbus 自己的目录：`~/.catbus/auth/xianyu/<endpoint>/<account>.json`（可用 `CATBUS_HOME` 覆盖），AllBot 不保存 Cookie。

> AllBot 只把 catbus 当外部可执行文件调用，**不复制 catbus 源码、不引入其依赖**。

## 2. 本机配置

| 项 | 位置 | 说明 |
|---|---|---|
| catbus 可执行文件 | PATH 或 `catbus.binPath` | 示例值 `catbus` |
| 闲鱼登录态 | `~/.catbus/auth/xianyu/...` | 由 catbus 登录命令生成，AllBot 不管理 |
| 账号名 | catbus `-a <account>` | 默认 `default` |

## 3. AllBot 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      {
        "id": "xianyu-main",
        "platform": "xianyu",
        "account": "default",
        "watchConversations": [],
        "lookbackMs": 0
      }
    ]
  }
}
```

- `platform` 必须是 `xianyu`；`account` 是 catbus 的本地账号名，不是闲鱼用户名。
- 五个 catbus 平台共用一个配置段，用 `accounts[].platform` 区分。
- `watchConversations`（可选）：固定会话 ID 列表。实时唤醒不可用时，按 30 秒低频拉这些会话的历史，
  适合先把已知买家会话接进来；会话 ID 来自 `msg history` / 唤醒日志 / 发送结果。
- `lookbackMs`（可选）：启动时回看多少毫秒内的历史；默认 0，只收启动后的新消息。回看会多拉历史，
  风控风险更高，只建议首次接入或调试时短期使用。

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用另一个闲鱼账号给该账号发一条私信。
2. 收件箱出现会话；页面回复文字或图片。
3. 如需指定商品/会话，出站会使用 catbus 的 `--item` / `--conversation` / `--to` 参数。

## 5. 能力与限制

- 仅私聊；支持文本 + 图片，**不支持视频**。
- `--to <用户>` 不带 `--item` 时，catbus 会用一个写死的默认商品建会话，不是真正的“任意用户私聊”。
- `conversation_id` 是平台私有串，不等于用户 ID。
- 风控：catbus 退出码 5 `RISK_CONTROL`（验证码/限流/封禁）**不要连续重试**，会加重风控。
- `msg send` 已真机验证：`--conversation 68900000001` 回复成功，平台返回 `4390000000001.PNM`。
- 入站实现：catbus 0.3.0 会跳过 `contentType:8` 的 `sessionArouse`；AllBot 用自研唤醒监听
  （`packages/provider-catbus/src/xianyu-im.js` + `ws.js`）捕获 `sessionId`，再调 `catbus xianyu msg history` 拉正文。
  不需要额外配置，但必须保留 catbus 登录态（默认 `~/.catbus/auth/xianyu/web/<account>.json`）。
- 历史轮询也会读到本账号在闲鱼 App/网页里发的消息，AllBot 会标为 `outbound` 入库，页面能看到完整双向会话。
- 高频拉取会触发 `FAIL_SYS_USER_VALIDATE`（RGV587 滑块）；代码已改为唤醒即拉一次、默认低频、风控自动暂停 5 分钟。
  触发后需在闲鱼 App/网页完成滑块验证，**不要连续重试**。
- 账号控制类渠道，页面会标红。

## 6. 上游文档

- catbus：<https://github.com/cv-cat/catbus>（npm `catbus-cli`，当前验证版本 `0.3.0`）
- 能力矩阵：<https://raw.githubusercontent.com/cv-cat/catbus/master/docs/capabilities.md>
- 闲鱼平台说明：<https://github.com/cv-cat/catbus/blob/master/docs/platforms/xianyu.md>
- 输出契约：<https://github.com/cv-cat/catbus/blob/master/AGENTS.md>
- 本项目取证与字段映射：[xianyu-catbus-msg-contract.md](../research/xianyu-catbus-msg-contract.md)
- 自研入站实现：`packages/provider-catbus/src/xianyu-im.js`（唤醒监听）、`ws.js`（RFC6455 客户端）、
  `xianyu-poll.js`（session.sync + history 轮询/退避）

> 升级 catbus 后，先核对 JSONL 的 `conversation_id` / `from` / `created_at` / `media` 字段，再运行
> `node --test --test-force-exit packages/provider-catbus/tests/provider-catbus-xianyu.test.mjs`。
