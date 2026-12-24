# `taobao`：淘宝私信接入配置

> 状态：✅ **L4 真机可用（2026-11-14）**。接入方式：catbus CLI 子进程（MIT）+ 自研 IMPaaS 唤醒/历史补拉。
> L4 证据：[summary](../output/artifacts/20261114-153350-taobao-l4/summary.md)：真实客服入站「感激不尽」`4407499621815.PNM` → AllBot 出站 `4404465280199.PNM`；步骤见 [L4 runbook §10](../l4-taobao-runbook.md#10-20261114-真机结论l4-已通过)。
> 风险：**high**；账号控制类，风控/封号风险自担。
> 上游：[cv-cat/catbus](https://github.com/cv-cat/catbus)；取证与升级依据见 [taobao-catbus-msg-contract.md](../research/taobao-catbus-msg-contract.md)。

---

## 1. 官方路线为什么不用

淘宝开放平台的「千牛消息」是 ISV 往商家客户端推**系统通知**，不是买卖双方聊天；旺旺旧接口只有历史只读记录。**没有面向个人自用账号的私信收发公开 API**。因此本渠道使用 catbus（MIT）作为进程外适配器，只调用它的可执行文件，不复制、不内嵌它的代码。

## 2. 要准备什么

1. 一个**淘宝账号**（建议小号）。
2. 本机安装 **catbus**（Node 22.22.2+）：
   ```bash
   npm i -g catbus-cli
   catbus --help
   ```
3. 浏览器登录后的 **Cookie**（不是账号密码）。Cookie 只放本机 `~/.catbus/`，AllBot 不保存。

## 3. 登录：只支持 Cookie

1. 浏览器打开 <https://www.taobao.com> 并登录。
2. F12 → Network → 刷新页面 → 任选一个请求 → 复制完整的 `Cookie` 请求头。
3. 存成文件（避免进 shell 历史）并导入：
   ```bash
   catbus taobao auth login --cookie @taobao-cookie.txt
   catbus taobao auth status
   ```
4. 登录态位置：`~/.catbus/auth/taobao/web/<account>.json`；可用 `CATBUS_HOME` 覆盖。
5. 失效后 `catbus taobao auth logout`，重新从浏览器导入。

必须包含的 Cookie：

| Cookie | 用途 |
|---|---|
| `unb` | 当前用户 id；缺失直接报 `USAGE` |
| `_m_h5_tk` | mtop 签名 |
| `cookie2` | mtop 签名 |

> 不要用 `document.cookie` 复制：HttpOnly 的 Cookie 看不到。必须复制请求头。

## 4. AllBot 配置

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      {
        "id": "taobao-main",
        "platform": "taobao",
        "account": "default",
        "conversationIds": ["<会话 ID，如 123.1-456.1#11001>"],
        "lookbackMs": 86400000
      }
    ]
  }
}
```

| 字段 | 说明 |
|---|---|
| `binPath` | `catbus` 可执行文件路径；不在 PATH 时写绝对路径 |
| `accounts[].id` | AllBot 账号 id，页面与 CLI 用 |
| `accounts[].platform` | 固定 `taobao` |
| `accounts[].account` | catbus 里的账号名，默认 `default`（对应 `-a`） |
| `accounts[].conversationIds` | 可选；启动时用 `catbus msg history` 同步这些会话的历史，重启后收件箱直接显示已有对话 |
| `accounts[].lookbackMs` | 可选；历史同步回看窗口，默认 `86400000`（24 小时） |
| `accounts[].historyLimit` | 可选；每次历史同步拉取条数，默认 `50` |
| `accounts[].script` | 仅测试/自定义包装用；正常接真机不要填 |

## 5. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用另一个淘宝账号给该账号发一条私信（或从商品页联系卖家）。
2. 收件箱出现会话；页面回复文字或图片。
3. 回复已有会话走 `--conversation`；从页面「新会话」输入纯数字商品 ID 或淘宝/天猫/`m.tb.cn` 链接时走 `--item`。

## 6. 能力与限制

- 仅私聊；支持文字 + 图片，**不支持视频**。
- **不支持按用户主动发起**：淘宝没有 `--to`，只能用商品（`--item`）或已有会话（`--conversation`）。
- 会话 ID 形如 `<我的用户id>.1-<对方用户id>.1#11001`，是平台私有串；入站原样回填。
- 文字和多张图片按「先文字、后每张图片」依次发送。
- 风控：退出码 5 `RISK_CONTROL` 不要连续重试；会加重风控。
- Cookie 会过期；平台改版后可能需要重新登录或升级 catbus。
- 上游文档标注 **`msg send` 尚未真机验证**；本机代码已按契约实现，但 L4 仍以真实收发为准。

## 7. 上游文档

- catbus：<https://github.com/cv-cat/catbus>
- 淘宝平台说明：<https://github.com/cv-cat/catbus/blob/master/docs/platforms/taobao.md>
- 能力矩阵：<https://github.com/cv-cat/catbus/blob/master/docs/capabilities.md>
- 输出契约：<https://github.com/cv-cat/catbus/blob/master/docs/guide/output.md>
- 本渠道取证：[taobao-catbus-msg-contract.md](../research/taobao-catbus-msg-contract.md)
