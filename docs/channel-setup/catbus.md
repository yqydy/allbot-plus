# catbus 五平台共用步骤

> 适用：`xianyu`、`taobao`、`xhs`、`douyin`、`jd`。
> 方式：CLI 子进程 ｜ 风险：**high**（账号控制类，有风控/封号风险）。
> 事实源：[渠道矩阵](../channel-matrix.md)、[接入指南](../channel-onboarding-guide.md) §3.3。

## 1. 要准备什么

- 本机安装 **catbus**（MIT，外部可执行文件；AllBot 不复制、不内嵌它的代码）。
- 每个平台各自的账号，以及在该平台上的**登录态**。
- 登录态由 catbus 自己保存，AllBot 不存 Cookie、不存密码。

## 2. 在哪安装 / 登录

1. 安装 catbus CLI（MIT，npm 包 `catbus-cli`，当前验证版本 `0.3.0`）：
   ```bash
   npm i -g catbus-cli
   catbus --help
   ```
2. 逐个平台登录（以二维码/扫码为主）。命令以 `catbus <platform> --help` 为准，常见形态是：
   ```bash
   catbus xianyu auth login -a default
   catbus taobao auth login -a default
   catbus xhs auth login -a default
   catbus douyin auth login -a default
   catbus jd auth login -a default
   ```
   闲鱼也支持导入浏览器 cookie（必须含 `unb`、`_m_h5_tk`、`cookie2`）：
   ```bash
   catbus xianyu auth login --method cookie --cookie @goofish-cookie.txt -a default
   ```
   淘宝**只支持 Cookie 登录**（没有扫码/密码/OAuth），必须含 `unb`、`_m_h5_tk`、`cookie2`：
   ```bash
   catbus taobao auth login --cookie @taobao-cookie.txt -a default
   catbus taobao auth status
   ```
   登录态由 catbus 自己保存，通常在 `~/.catbus/auth/<platform>/<endpoint>/<account>.json`（可用 `CATBUS_HOME` 覆盖）。
3. 登录后先用 catbus 自带命令确认能收发一条消息，再接进 AllBot：
   ```bash
   catbus <platform> msg listen -o jsonl -a default
   ```
4. 升级 catbus 后必须复核 JSONL 字段（`conversation_id` / `from` / `created_at` / `media`），并跑对应平台的契约测试。

## 3. AllBot 配置

五个平台共用 `catbus` 一个配置段，用 `accounts[].platform` 区分：

```json
{
  "catbus": {
    "binPath": "catbus",
    "accounts": [
      { "id": "xianyu-main", "platform": "xianyu", "account": "default" },
      { "id": "taobao-main", "platform": "taobao", "account": "default" },
      { "id": "xhs-main", "platform": "xhs", "account": "default", "selfId": "" },
      { "id": "douyin-main", "platform": "douyin", "account": "default" },
      { "id": "jd-main", "platform": "jd", "account": "default", "selfId": "" }
    ]
  }
}
```

| 字段 | 说明 |
|---|---|
| `binPath` | catbus 可执行文件路径；不在 PATH 时写绝对路径 |
| `accounts[].id` | AllBot 账号 id，页面与 CLI 用 |
| `accounts[].platform` | 必须是 `xianyu` / `taobao` / `xhs` / `douyin` / `jd` |
| `accounts[].account` | catbus 里的账号名，默认 `default` |
| `accounts[].selfId` | 可选；小红书群聊 / 京东咚咚识别自己发出的 echoed 消息。小红书单聊已能按 `from.id`/`conversation_id` 自动识别 |
| `binPath` / `script`（账号级） | 可选覆盖，多个 catbus 安装或自定义脚本时用 |

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

页面收件箱出现对应平台会话后，回复一条，确认平台侧收到。

## 5. 风控与限制

- 退出码 **5 / `RISK_CONTROL`**：触发风控，**不要连续重试**，会加重风控。
- 退出码 **6**：没有信封输出，会被归类为 `CATBUS_ERROR`。
- 闲鱼/淘宝只能发文字+图片；小红书/京东只能发文字；抖音支持图片/视频/文件/卡片。
- 闲鱼实时入站：catbus `msg listen` 会跳过 `contentType:8` 会话唤醒；AllBot 自动启用自研唤醒监听 + `msg history`，不需要额外配置。高频拉取会触发滑块，代码自动退避 5 分钟。
- 小红书 `group:` 群聊只读，发送会被 provider 直接拒绝（`UNSUPPORTED`）；单聊自发消息已识别为 outbound，群聊自发消息需要 `selfId`。
- 淘宝、京东不支持按用户 `--to` 主动发起会话，只能基于商品/订单/已有会话回复。
- 京东是**买家侧咚咚**：会话 id 是商家 `venderId`，回复回到该商家客服；需要商家客服工作台请走官方 ISV 路线（见 [JD 取证](../research/jd-catbus-msg-contract.md)）。
- 平台会改版，登录态可能失效；失效后需要重新用 catbus 登录。

## 6. 常见问题

| 现象 | 处理 |
|---|---|
| 只启动了一部分平台 | 五个平台都要写在 `catbus.accounts` 里，用 `platform` 区分 |
| `catbus` 找不到 | `binPath` 写绝对路径 |
| 发送失败 `RISK_CONTROL` | 停止重试，过一段时间再用 |
| 收不到消息 | 用 catbus 自带命令确认登录态与监听是否正常 |
