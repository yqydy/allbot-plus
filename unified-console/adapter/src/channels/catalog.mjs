// 20 渠道目录元数据：只描述「页面怎么展示、怎么引导用户去平台侧创建」。
// 实现状态、登录流、账号状态一律以 AllBot 运行时接口为准，这里不硬编码「已实现」。
//
// 事实源：unified-console-channel-matrix.md §1/§2/§6、channel-integration-guide.md §2。
// 字段 key 必须与 AllBot 的 allbot.config.json / 登录流字段一致。

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const WARNING_ACCOUNT = '账号控制类渠道，存在封号风险；建议小号并遵守平台协议';
const WARNING_UNOFFICIAL = '非官方接口，Cookie/登录态会过期，高频操作触发风控';
const WARNING_WECOM_CALLBACK = '需要公网 HTTPS 回调到本机端口；出口 IP 需加入企业可信 IP';
const WARNING_HIDDEN = '不在 Web 渠道列表展示，仅 CLI/API 可用';

// 当前统一控制台运行库（project/rt/allbot.db）中已完成真实登录/收发测试的渠道：
// 存在真实连接以及入站/出站消息记录（2026-12-23 核对）。其余渠道标记为「未测试」；
// 以后完成真机登录/收发验证后，把渠道 id 补进这里。
export const TESTED_CHANNEL_IDS = new Set([
  'qqbot',
  'dingtalk',
  'feishu',
  'onebot',
  'douyin',
  'wechat_ipad',
  'wecom_aibot',
  'kook',
]);

// QQ 官方机器人图文绑定指南。帮助中心「渠道绑定指南」与绑定抽屉共用同一套
// 步骤文案；截图位于 unified-console/ui/public/channel-guides/qqbot/，均已
// 裁剪并脱敏（二维码、账号名、机器人昵称、AppID 等不作展示）。
const QQBOT_GUIDE = {
  title: 'QQ 官方机器人图文绑定指南',
  intro:
    '在 QQ 开放平台创建机器人并取得 AppID / AppSecret，再回到绑定抽屉提交；截图中的账号、机器人名称、AppID 与二维码均已脱敏。',
  steps: [
    {
      title: '打开绑定入口',
      text:
        '打开 Sky智能客服的「渠道账号」，找到「QQ 官方机器人」并点击「绑定账号」，再点击抽屉里的「打开 QQ 开放平台」。',
      images: [
        {
          src: '/channel-guides/qqbot/step-1-bind.jpg',
          alt: 'QQ 官方机器人绑定抽屉，红框标出「打开 QQ 开放平台」按钮',
          maxWidth: 360,
        },
      ],
    },
    {
      title: '扫码登录 QQ 开放平台',
      text: '在 QQ 开放平台登录页使用要创建机器人的 QQ 账号扫码登录。',
      images: [
        {
          src: '/channel-guides/qqbot/step-2-login.jpg',
          alt: 'QQ 开放平台登录页，红框标出扫码登录区域（二维码已脱敏）',
          maxWidth: 520,
        },
      ],
    },
    {
      title: '进入「机器人」',
      text: '登录后点击左侧或首页的「机器人」入口。',
      images: [
        {
          src: '/channel-guides/qqbot/step-3-robots-entry.jpg',
          alt: 'QQ 开放平台首页，红框标出「机器人」入口',
          maxWidth: 1100,
        },
      ],
    },
    {
      title: '创建机器人',
      text:
        '在「我的机器人」页点击「去创建或管理我的 QQ 机器人」，填写头像、昵称和简介并点击「创建机器人」；创建完成后点击「稍后接入」。',
      images: [
        {
          src: '/channel-guides/qqbot/step-4-robots-page.jpg',
          alt: 'QQ 开放平台「我的机器人」页，红框标出「去创建或管理我的 QQ 机器人」按钮',
          maxWidth: 1100,
        },
        {
          src: '/channel-guides/qqbot/step-5-create.jpg',
          alt: 'QQ 开放平台「创建机器人账号」表单',
          maxWidth: 520,
        },
      ],
    },
    {
      title: '进入「开发设置」',
      text: '在机器人列表中点击刚创建好的机器人，再点击左侧菜单中的「开发设置」。',
      images: [
        {
          src: '/channel-guides/qqbot/step-6-robot-list.jpg',
          alt: 'QQ 开放平台机器人列表，红框标出创建好的机器人（昵称与数据已脱敏）',
          maxWidth: 560,
        },
        {
          src: '/channel-guides/qqbot/step-7-dev-settings.jpg',
          alt: '机器人详情页，红框标出左侧「开发设置」菜单',
          maxWidth: 480,
        },
      ],
    },
    {
      title: '复制凭据并完成绑定',
      text:
        '在「开发设置」复制 AppID，并生成或复制 AppSecret；回到 Sky智能客服的绑定抽屉填写 AppID 与 AppSecret，点击「提交绑定」。',
      images: [
        {
          src: '/channel-guides/qqbot/step-8-credentials.jpg',
          alt: '「开发设置」中的 AppID 与 AppSecret 区域（AppID 已脱敏）',
          maxWidth: 480,
        },
        {
          src: '/channel-guides/qqbot/step-9-bind-form.jpg',
          alt: '回到 Sky智能客服绑定抽屉，在红框标出的 AppID 与 AppSecret 输入区填写后点击「提交绑定」',
          maxWidth: 360,
        },
      ],
    },
  ],
  tips: [
    'AppID 与 AppSecret 均为必填；AppSecret 只写入运行配置，不会在页面回显。',
    '默认 WebSocket 模式不需要公网回调；使用 Webhook 模式时才需要公网 HTTPS 回调与 BotSecret。',
    '截图为操作位置示意；页面改版或按钮位置变化时以 QQ 开放平台实际页面为准。',
  ],
};

// KOOK 机器人图文绑定指南。帮助中心「渠道绑定指南」与绑定抽屉共用同一套
// 步骤文案；截图位于 unified-console/ui/public/channel-guides/kook/，账号头像、
// 应用 ID 中的凭据与 Bot Token 均已脱敏。
const KOOK_GUIDE = {
  title: 'KOOK 机器人图文绑定指南',
  intro:
    '在 KOOK 开发者中心创建应用并添加机器人，复制 Bot Token 后回到 Sky 智能客服绑定；截图中的账号信息与 Bot Token 均已脱敏。',
  steps: [
    {
      title: '打开绑定入口',
      text:
        '打开 Sky 智能客服的「渠道账号」，找到「KOOK」并点击「绑定账号」，再点击抽屉里的「打开 KOOK 开发者中心」。',
      images: [
        {
          src: '/channel-guides/kook/step-1-bind.jpg',
          alt: 'Sky 智能客服 KOOK 绑定抽屉，红框标出「打开 KOOK 开发者中心」按钮',
          maxWidth: 360,
        },
      ],
    },
    {
      title: '新建应用',
      text:
        '登录 KOOK 开发者中心（developer.kookapp.cn）后进入「应用」，点击右上角「新建应用」；在弹窗中填写应用名称并点击「确定」。',
      images: [
        {
          src: '/channel-guides/kook/step-2-apps.jpg',
          alt: 'KOOK 开发者中心应用页，红框标出右上角「新建应用」按钮',
          maxWidth: 1100,
        },
        {
          src: '/channel-guides/kook/step-3-create.jpg',
          alt: 'KOOK 新建应用弹窗，红框标出应用名称输入框与「确定」按钮',
          maxWidth: 480,
        },
      ],
    },
    {
      title: '进入「机器人」并复制 Token',
      text:
        '回到应用列表点击刚创建的应用，在左侧设置中打开「机器人」；连接模式保持 websocket，点击 Token 右侧的「复制」。不要点击「重新生成」，否则旧 Token 会立即失效。',
      images: [
        {
          src: '/channel-guides/kook/step-4-bot.jpg',
          alt: 'KOOK 应用设置的机器人页，红框标出 websocket 连接模式与 Token 的「复制」按钮（Token 已脱敏）',
          maxWidth: 1100,
        },
      ],
    },
    {
      title: '确认消息过滤',
      text:
        '打开「消息过滤」，确认「频道消息相关事件」和「私聊消息相关事件」已勾选；新建应用默认全选，未勾选时补选这两项即可。',
      images: [
        {
          src: '/channel-guides/kook/step-5-intents.jpg',
          alt: 'KOOK 机器人消息过滤器页，红框标出频道消息相关事件与私聊消息相关事件',
          maxWidth: 1100,
        },
      ],
    },
    {
      title: '邀请机器人加入服务器',
      text:
        '打开「邀请链接」，至少勾选「查看文字、语音频道」和「发布消息」，点击右侧「复制」复制邀请链接，在浏览器打开并把机器人加入你的 KOOK 服务器。',
      images: [
        {
          src: '/channel-guides/kook/step-6-invite.jpg',
          alt: 'KOOK 邀请链接页，红框标出邀请链接和右侧「复制」按钮',
          maxWidth: 1100,
        },
        {
          src: '/channel-guides/kook/step-7-invite-perms.jpg',
          alt: 'KOOK 邀请链接权限设置，红框标出已勾选的「查看文字、语音频道」与「发布消息」',
          maxWidth: 1100,
        },
      ],
    },
    {
      title: '回到 Sky 提交 Bot Token',
      text:
        '回到 Sky 智能客服的 KOOK 绑定抽屉，粘贴 Bot Token 并点击「提交绑定」。首次绑定必须填写；已有账号时 Token 可留空，沿用已保存的值。',
      images: [
        {
          src: '/channel-guides/kook/step-8-bind-form.jpg',
          alt: 'Sky 智能客服 KOOK 绑定抽屉，红框标出 Bot Token 输入框与「提交绑定」按钮',
          maxWidth: 360,
        },
      ],
    },
  ],
  tips: [
    'Bot Token 等同于机器人密码，只填写到 Sky 智能客服；不要发到群聊、文档或截图里。',
    '用另一个 KOOK 账号私聊机器人，或在机器人已加入的频道发消息，网页收件箱出现会话并回复成功即接入完成。',
    '同一开发者账号下所有机器人每天共 10,000 条消息，单条文本最多 8000 字符；系统消息和其他机器人消息会被过滤。',
    '如果 KOOK 开发者中心提示需要实名认证，请先按页面要求完成认证，否则机器人功能可能受限。',
    '截图为操作位置示意；KOOK 开发者中心改版时以实际页面为准。',
  ],
};

export const CHANNEL_CATALOG = deepFreeze([
  {
    id: 'qqbot',
    label: 'QQ 官方机器人',
    platform: 'QQ',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/qqbot.md',
    callback: { publicRequired: false, port: null, path: '/qqbot' },
    fields: [
      {
        key: 'appId',
        label: 'AppID',
        required: true,
        secret: false,
        placeholder: 'QQ 开放平台机器人 AppID',
        help: 'QQ 开放平台 → 机器人 → 开发设置',
      },
      {
        key: 'appSecret',
        label: 'AppSecret',
        required: true,
        secret: true,
        help: '应用密钥，仅写入 runtime/allbot.config.json，不会回显',
      },
    ],
    steps: QQBOT_GUIDE.steps.map((step) => step.text),
    guide: QQBOT_GUIDE,
    notes: '默认 websocket 主动连出，不需要公网；webhook 模式才需要公网 HTTPS。被动回复必须带 msg_id；C2C 60 分钟/4 次、群 5 分钟/5 次。群/C2C 无撤回事件。',
  },
  {
    id: 'wecom_kf',
    label: '微信客服',
    platform: '企业微信',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/wecom-kf.md',
    callback: { publicRequired: true, port: 8790, path: '/wecom-kf' },
    fields: [
      {
        key: 'corpId',
        label: '企业 ID（CorpID）',
        required: true,
        secret: false,
        placeholder: 'ww 开头',
        help: '企业微信管理后台 → 我的企业 → 企业信息',
      },
      {
        key: 'corpSecret',
        label: '微信客服 Secret',
        required: true,
        secret: true,
        help: '微信客服 → 开发配置 → 企业内部接入',
      },
      {
        key: 'token',
        label: '回调 Token',
        required: true,
        secret: true,
        help: '开发配置里自定义的 Token',
      },
      {
        key: 'encodingAesKey',
        label: 'EncodingAESKey',
        required: true,
        secret: true,
        placeholder: '43 位',
        help: '开发配置里生成的 43 位 EncodingAESKey',
      },
      {
        key: 'openKfId',
        label: '客服账号 OpenKfId',
        required: true,
        secret: false,
        placeholder: 'wk 开头',
        help: '微信客服 → 客服账号 → 账号详情',
      },
    ],
    steps: [
      '打开 https://work.weixin.qq.com/ 登录企业微信管理后台',
      '应用管理 → 微信客服 → 创建客服账号，记录 wk 开头的 OpenKfId',
      '打开 https://kf.weixin.qq.com/ → 开发配置 → 企业内部接入，复制 CorpID、Secret、Token、EncodingAESKey',
      '把回调 URL 指向公网 HTTPS 反代到本机 8790 端口的 /wecom-kf',
      '回到本页提交 5 个字段，成功后账号出现在列表并开始监听',
    ],
    notes: '只转 origin=3 的客户消息；48 小时/5 条回复限制；sync_msg 可拉 3 天；语音只支持 AMR；link 必须带缩略图；撤回事件已接入。',
    warning: WARNING_WECOM_CALLBACK,
  },
  {
    id: 'wecom',
    label: '企业微信自建应用',
    platform: '企业微信',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/wecom.md',
    callback: { publicRequired: true, port: 8792, path: '/wecom' },
    fields: [
      {
        key: 'corpId',
        label: '企业 ID（CorpID）',
        required: true,
        secret: false,
        placeholder: 'ww 开头',
        help: '企业微信管理后台 → 我的企业 → 企业信息',
      },
      {
        key: 'corpSecret',
        label: '自建应用 Secret',
        required: true,
        secret: true,
        help: '应用管理 → 自建应用 → 应用详情',
      },
      {
        key: 'agentId',
        label: 'AgentId',
        required: true,
        secret: false,
        placeholder: '1000002',
        help: '自建应用详情页的 AgentId',
      },
      {
        key: 'token',
        label: '回调 Token',
        required: true,
        secret: true,
        help: '接收消息 → API 接收 → Token',
      },
      {
        key: 'encodingAesKey',
        label: 'EncodingAESKey',
        required: true,
        secret: true,
        placeholder: '43 位',
        help: '接收消息 → API 接收 → EncodingAESKey',
      },
    ],
    steps: [
      '打开 https://work.weixin.qq.com/ 登录企业微信管理后台',
      '应用管理 → 自建 → 创建应用，记录 AgentId',
      '进入应用详情 → 接收消息 → 设置 API 接收，记录 Token 与 EncodingAESKey',
      '把回调 URL 指向公网 HTTPS 反代到本机 8792 端口的 /wecom',
      '回到本页提交 5 个字段，成功后账号出现在列表并开始监听',
    ],
    notes: '只收 MsgType≠event；文本 2048 字节分片；错误码 60020 表示出口 IP 不在「企业可信 IP」；无入站撤回事件。',
    warning: WARNING_WECOM_CALLBACK,
  },
  {
    id: 'feishu',
    label: '飞书',
    platform: '飞书',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/feishu.md',
    callback: { publicRequired: false, port: 8791, path: '/feishu' },
    fields: [
      {
        key: 'appId',
        label: 'AppID',
        required: true,
        secret: false,
        placeholder: 'cli_ 开头',
        help: '飞书开放平台 → 开发者后台 → 应用详情',
      },
      {
        key: 'appSecret',
        label: 'AppSecret',
        required: true,
        secret: true,
        help: '应用详情 → 凭证与基础信息',
      },
    ],
    steps: [
      '打开 https://open.feishu.cn/ → 开发者后台 → 创建企业自建应用',
      '添加「机器人」能力，并在「事件订阅」选择长连接或 Webhook',
      '在「凭证与基础信息」复制 AppID 与 AppSecret',
      '仅 webhook 模式需要公网 HTTPS 反代到本机 8791 端口的 /feishu',
      '回到本页提交表单，成功后 AllBot 会热加载该渠道',
    ],
    notes: '默认 mode=ws 长连接，不需要公网；webhook 模式需要公网 HTTPS 8791/feishu。只收 sender_type=user；content 是 JSON 字符串；文本上限 150 KB。',
  },
  {
    id: 'dingtalk',
    label: '钉钉',
    platform: '钉钉',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/dingtalk.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'clientId',
        label: 'ClientID',
        required: true,
        secret: false,
        placeholder: 'ding 开头',
        help: '钉钉开放平台 → 应用开发 → 企业内部应用',
      },
      {
        key: 'clientSecret',
        label: 'ClientSecret',
        required: true,
        secret: true,
        help: '应用详情 → 凭证与基础信息',
      },
      {
        key: 'robotCode',
        label: 'RobotCode',
        required: true,
        secret: false,
        help: '机器人配置页的 RobotCode',
      },
    ],
    steps: [
      '打开 https://open-dev.dingtalk.com/ → 应用开发 → 企业内部应用',
      '创建应用并添加机器人，消息接收模式选择 Stream',
      '在凭证与基础信息复制 ClientID 与 ClientSecret，在机器人配置复制 RobotCode',
      'Stream 主动连出，不需要公网回调',
      '回到本页提交表单，成功后账号出现在列表并开始监听',
    ],
    notes: 'Stream 主动连出，不需要公网回调。sessionWebhook 会过期，代码会走 OpenAPI 兜底；出站机器人接口不支持原生引用；无入站撤回推送。',
  },
  {
    id: 'onebot',
    label: 'QQ 真实号',
    platform: 'QQ',
    group: 'protocol',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/onebot.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'wsUrl',
        label: 'WebSocket 地址',
        required: false,
        secret: false,
        placeholder: 'ws://127.0.0.1:3001',
        help: '协议端 WebSocket 地址；扫码流程可留空',
      },
      {
        key: 'httpUrl',
        label: 'HTTP API 地址',
        required: false,
        secret: false,
        placeholder: 'http://127.0.0.1:3000',
        help: '协议端 HTTP API 地址；扫码流程可留空',
      },
      {
        key: 'accessToken',
        label: 'Access Token',
        required: false,
        secret: true,
        help: '协议端开启鉴权时填写',
      },
    ],
    steps: [
      '本机需要腾讯 QQ；首次登录会自动准备 NapCat 协议端、写入 onebot.launch，并开启 HTTP 3000 / WebSocket 3001（大文件自动下载）',
      '准备完成会重启 AllBot；首次拉起协议端可能弹出 UAC，请点「是」',
      '回到本页点「扫码登录」，二维码出现后用手机 QQ 扫码并按提示确认',
      '登录成功后账号出现在列表；私聊/群聊发消息验证收发',
    ],
    notes: '协议端登录态会过期；建议用小号。NapCat 注入 QQ 需要管理员权限。message_sent 自环已按 self_id 过滤；媒体出站仅支持 native file_id。',
    warning: WARNING_ACCOUNT,
  },
  {
    id: 'xianyu',
    label: '闲鱼',
    platform: '闲鱼',
    group: 'catbus',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/xianyu.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'account',
        label: 'catbus 账号别名',
        required: false,
        secret: false,
        placeholder: 'default',
        help: 'catbus 登录时使用的 -a 别名；扫码流程可留空',
      },
    ],
    steps: [
      '安装 catbus：npm i -g catbus-cli',
      '执行 catbus xianyu auth login -a default，或在本页直接扫码',
      '登录态保存在 catbus 目录，AllBot 不保存 Cookie/密码',
      '回到本页发起扫码，成功后 AllBot 自动监听唤醒并拉取历史',
      '用另一个闲鱼号发私聊验证收发',
    ],
    notes: '非官方接口；私聊文字/图片；catbus 会跳过会话唤醒，AllBot 用自研唤醒 + msg history 补齐；高频拉取会触发滑块，代码自动退避 5 分钟。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'taobao',
    label: '淘宝千牛',
    platform: '淘宝',
    group: 'catbus',
    risk: 'high',
    webVisible: true,
    loginKind: 'browser',
    docs: 'channel-setup/taobao.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'account',
        label: 'catbus 账号别名',
        required: false,
        secret: false,
        placeholder: 'default',
        help: 'catbus 登录时使用的 -a 别名；浏览器登录流程可留空',
      },
    ],
    steps: [
      '安装 catbus：npm i -g catbus-cli',
      '回到本页点「浏览器登录」，按提示拉起淘宝网页登录并完成扫码/账号密码登录',
      '也可在终端执行 catbus taobao auth login --cookie @taobao-cookie.txt -a default',
      '登录态保存在 catbus 目录，AllBot 不保存 Cookie/密码',
      '建议 AllBot 使用专用淘宝账号，避免与手机淘宝 App 抢消息',
    ],
    notes: '仅私聊；不支持按用户 --to 主动发起；文字/图片。会与手机淘宝 App 抢消息：建议使用专用淘宝账号，或在收到新会话时把 App 切后台。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'xhs',
    label: '小红书',
    platform: '小红书',
    group: 'catbus',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/xhs.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'account',
        label: 'catbus 账号别名',
        required: false,
        secret: false,
        placeholder: 'default',
        help: 'catbus 登录时使用的 -a 别名；扫码流程可留空',
      },
    ],
    steps: [
      '安装 catbus：npm i -g catbus-cli',
      '在终端执行 catbus xhs auth login -a default，或在本页直接扫码',
      '登录态保存在 catbus 目录，AllBot 不保存 Cookie/密码',
      '回到本页发起扫码，成功后账号出现在列表',
      '用另一个小红书号发单聊验证',
    ],
    notes: '非官方接口；单聊文字；group: 群聊只读；图片/视频无 URL 时降级；登录态会过期。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'douyin',
    label: '抖音',
    platform: '抖音',
    group: 'protocol',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/douyin.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'selfId',
        label: '抖音号（可选）',
        required: false,
        secret: false,
        help: '留空时由 bridge 登录后自动识别',
      },
    ],
    steps: [
      '准备一个抖音小号（账号控制类渠道，存在风控/封号风险）',
      '安装 bridge 依赖：npm install --prefix scripts/douyin-bridge',
      '执行 node scripts/douyin-bridge/index.mjs login，或在本页扫码（bridge login --force）',
      '登录态默认保存在 ~/.allbot/douyin/accounts',
      '用另一个抖音号发私信验证收发',
    ],
    notes: '仅私聊；出站文本/图片/文件，视频出站未接入；高频主动发送触发风控。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'jd',
    label: '京东咚咚',
    platform: '京东',
    group: 'catbus',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/jd.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'account',
        label: 'catbus 账号别名',
        required: false,
        secret: false,
        placeholder: 'default',
        help: 'catbus 登录时使用的 -a 别名；扫码流程可留空',
      },
    ],
    steps: [
      '安装 catbus：npm i -g catbus-cli',
      '执行 catbus jd auth login -a default，或在本页直接扫码',
      '登录态保存在 catbus 目录，AllBot 不保存 Cookie/密码',
      '回到本页发起扫码，成功后账号出现在列表',
      '用买家侧咚咚发消息验证；完整商家客服链路需 ISV 凭证',
    ],
    notes: '买家侧咚咚；只发文本；不支持 --to；完整商家客服链路需 ISV 凭证。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'http',
    label: '任意系统',
    platform: 'HTTP',
    group: 'generic',
    risk: 'none',
    webVisible: false,
    loginKind: 'external',
    docs: 'channel-setup/http.md',
    callback: { publicRequired: false, port: 8787, path: '/inbound' },
    fields: [
      {
        key: 'port',
        label: '监听端口',
        required: true,
        secret: false,
        placeholder: '8787',
        help: '对端 POST 到 http://127.0.0.1:<port><path>',
      },
      {
        key: 'path',
        label: '入站路径',
        required: true,
        secret: false,
        placeholder: '/inbound',
        help: '默认 /inbound',
      },
      {
        key: 'token',
        label: '鉴权 Token',
        required: false,
        secret: true,
        help: '可选；填写后对端需带相同的 token',
      },
      {
        key: 'replyUrl',
        label: '回复回调 URL',
        required: false,
        secret: false,
        placeholder: 'http://127.0.0.1:8791/reply',
        help: '出站消息 POST 到该地址',
      },
    ],
    steps: [
      '在 runtime/allbot.config.json 的 http.accounts 中增加账号（本页不在 Web 列表展示）',
      '启动 AllBot 后，对端系统向 http://127.0.0.1:<port><path> POST JSON',
      '入站字段可用 id/messageId、conversationId、from、content、attachments',
      '出站消息会 POST 到 replyUrl；外部访问需要反向代理',
      '用 curl 或测试对端验证往返，再在收件箱查看会话',
    ],
    notes: '不在 Web 渠道列表展示，仅 CLI/API 可用。入站字段可用 id/messageId、conversationId/sessionId/chatId、from/sender、content/text、attachments；出站 POST 到 replyUrl。外部访问需反代。',
    warning: WARNING_HIDDEN,
  },
  {
    id: 'bilibili',
    label: 'B 站私信',
    platform: 'B站',
    group: 'cli',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/bilibili.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [],
    steps: [
      '首次登录会自动检测并安装 bili-cli（uv tool install bili-agent），写入 bilibili.binPath 后重启 AllBot',
      '环境就绪后回到本页点「扫码登录」，用 B 站 App 扫码并在手机端确认',
      '页面每 2 秒检测登录态；二维码过期可点「刷新二维码」重试',
      '登录态由 bili-cli 管理，AllBot 不保存 Cookie/密码',
      '用另一个 B 站账号发私信验证；默认只能回复联系过你/互关的人',
    ],
    notes: '非官方 Web IM，账号与合规风险高；文本 500 字、最多 3 图；默认只能回复联系过你/互关的人；撤回事件不带目标消息 ID，只能显示占位。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'weibo',
    label: '微博个人机器人',
    platform: '微博',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/weibo.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'appId',
        label: 'AppID',
        required: true,
        secret: false,
        help: '私信 @微博龙虾助手 发送「连接龙虾」后由回复提供',
      },
      {
        key: 'appSecret',
        label: 'AppSecret',
        required: true,
        secret: true,
        help: '仅写入 runtime/allbot.config.json，不会回显',
      },
    ],
    steps: [
      '用微博账号私信 @微博龙虾助手，发送「连接龙虾」',
      '按机器人回复获取 Open IM 的 AppID 与 AppSecret',
      '回到本页提交表单，成功后账号出现在列表',
      '用所有者本人账号给 @微博龙虾助手 发消息验证',
      '注意：该渠道只覆盖所有者本人与助手的会话，不接收第三方私信',
    ],
    notes: '官方 Open IM 仅覆盖所有者本人 ↔ @微博龙虾助手，不接收第三方用户私信；好友/互关私信请用「微博好友私信」（weibo_web）；无发送 ACK；入站媒体降级。',
    warning: '官方 Open IM 仅覆盖所有者本人 ↔ @微博龙虾助手',
  },
  {
    id: 'weibo_web',
    label: '微博好友私信',
    platform: '微博',
    group: 'automation',
    risk: 'high',
    webVisible: true,
    loginKind: 'browser',
    docs: 'channel-setup/weibo-web.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'cookie',
        label: '网页 Cookie',
        required: true,
        secret: true,
        placeholder: '包含 SUB / SUBP / SCF',
        help: '浏览器登录 weibo.com 后从开发者工具复制，或运行 npm run weibo-login 自动写入',
      },
    ],
    steps: [
      '在浏览器登录 weibo.com',
      '打开开发者工具 → Network，复制任意请求的 Cookie（含 SUB/SUBP/SCF）',
      '也可运行 npm run weibo-login 自动拉起浏览器并写 Cookie',
      '回到本页点「浏览器登录」，或直接粘贴 Cookie 提交',
      '用好友/互关账号发单聊验证；群聊会被跳过',
    ],
    notes: '仅好友/互关单聊，群聊跳过；2000 字符/块；Cookie 会过期；无官方发送 ACK；recall_status=1 会尽量转撤回事件。',
    warning: WARNING_UNOFFICIAL,
  },
  {
    id: 'wechat_ipad',
    label: '微信 iPad 网关',
    platform: '微信',
    group: 'protocol',
    risk: 'high',
    webVisible: true,
    loginKind: 'qr',
    docs: 'channel-setup/wechat-ipad.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'deviceKey',
        label: '设备 Key',
        required: false,
        secret: true,
        help: '网关在线扫码时自动生成；手填时从网关获取',
      },
      {
        key: 'gatewayBase',
        label: '网关地址',
        required: false,
        secret: false,
        placeholder: 'http://127.0.0.1:8099',
        help: '本机 iPad 协议网关地址；扫码流程可留空',
      },
    ],
    steps: [
      '启动本机 iPad 协议网关：npm run wxipad-status / npm run wxipad-gateway',
      '确认 Redis 6379 已运行，并在 iPad 微信扫码登录',
      '网关在线时回到本页点「扫码登录」，自动出二维码；也可手填设备 key',
      '同一设备 key 只允许一个 WS 消费者；网关与 Redis 必须常驻',
      '用真实微信发消息验证收发',
    ],
    notes: '依赖本机 iPad 协议网关（stay-windows-amd64.exe）与 Redis；同一设备 key 只允许一条 WS；网关与 Redis 必须常驻；无撤回/已读事件。',
    warning: WARNING_ACCOUNT,
  },
  {
    id: 'wecom_aibot',
    label: '企业微信智能机器人',
    platform: '企业微信',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/wecom-aibot.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'botId',
        label: 'Bot ID',
        required: true,
        secret: false,
        help: '企业微信 → 智能机器人 → 机器人详情',
      },
      {
        key: 'secret',
        label: 'Secret',
        required: true,
        secret: true,
        help: '仅写入 runtime/allbot.config.json，不会回显',
      },
    ],
    steps: [
      '企业微信客户端 → 工作台 → 智能机器人 → 创建机器人（或管理后台 → 管理工具 → 智能机器人）',
      '选择 API 模式，并使用长连接',
      '复制 Bot ID 与 Secret',
      '回到本页提交表单，提交时会先做一次 WS 鉴权，成功才写回',
      '企业成员私聊机器人验证；群聊只有被 @ 才推送',
    ],
    notes: '群聊只有被 @ 才推送；出站仅文本；官方无入站 ACK / 断线重放；同一机器人只应有一个长连接。',
  },
  {
    id: 'openim',
    label: 'OpenIM Server',
    platform: 'OpenIM',
    group: 'generic',
    risk: 'low',
    webVisible: false,
    loginKind: 'external',
    docs: 'channel-setup/openim.md',
    callback: { publicRequired: false, port: 8798, path: '/openim' },
    fields: [
      {
        key: 'apiUrl',
        label: 'OpenIM API 地址',
        required: true,
        secret: false,
        placeholder: 'http://127.0.0.1:10002',
        help: 'OpenIM Server 的 REST API 地址',
      },
      {
        key: 'token',
        label: '管理员 Token',
        required: true,
        secret: true,
        help: 'OpenIM 管理员 token，仅写入 runtime/allbot.config.json',
      },
      {
        key: 'userId',
        label: 'OpenIM 用户 ID',
        required: false,
        secret: false,
        placeholder: 'allbot',
        help: '默认 allbot',
      },
    ],
    steps: [
      '自建 OpenIM Server（Docker 或二进制）并创建 allbot 用户与管理员 token',
      '在 OpenIM 的 config/webhooks.yml 打开 afterSendSingleMsg / afterSendGroupMsg',
      '把 webhook URL 指向 http://<allbot-host>:8798/openim',
      '在 runtime/allbot.config.json 的 openim.accounts 填入 userId/token',
      '本页不在 Web 渠道列表展示，仅 CLI/API 可用；用另一个 OpenIM 用户私聊验证',
    ],
    notes: '不在 Web 渠道列表展示，仅 CLI/API 可用。webhook 可能丢，靠 seq 回补；撤回/已读未映射；出站媒体只支持 URL；OpenIM 是 AGPL-3.0/商业双许可，只能进程外调用。',
    warning: WARNING_HIDDEN,
  },
  {
    id: 'kook',
    label: 'KOOK',
    platform: 'KOOK',
    group: 'official',
    risk: 'none',
    webVisible: true,
    loginKind: 'form',
    docs: 'channel-setup/kook.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [
      {
        key: 'token',
        label: 'Bot Token',
        required: true,
        secret: true,
        help: 'KOOK 开发者中心 → 应用 → 机器人 → Bot Token',
      },
    ],
    steps: KOOK_GUIDE.steps.map((step) => step.text),
    guide: KOOK_GUIDE,
    notes: '每天 10,000 条/开发者账号；单条 8000 字符；系统/其他机器人消息过滤；出站图片需先上传；无入站撤回事件。',
  },
  {
    id: 'wechat_selkies',
    label: '微信桌面版',
    platform: '微信',
    group: 'automation',
    risk: 'high',
    webVisible: true,
    loginKind: 'external',
    docs: 'channel-setup/wechat-selkies.md',
    callback: { publicRequired: false, port: null, path: null },
    fields: [],
    steps: [
      '准备 Docker 容器：npm run wechat-selkies-setup -- --build-context <wechat-selkies源码目录>',
      '启动并确认容器在线：npm run wechat-selkies-status',
      '在容器桌面登录微信；AllBot 会自动出账号',
      '容器未登录或换号时，在本页扫码恢复或打开容器桌面扫码',
      '用真实微信发消息验证；文件/语音/视频会被显式拒绝',
    ],
    notes: '文件/语音/视频显式拒绝；轮询不是实时；export 入站需要容器内数据库密钥，ui 模式不需要；同名会话必须用 chatNameOverrides；发布镜像不含导出 API，需本地构建或使用含导出 API 的镜像。',
    warning: WARNING_ACCOUNT,
  },
]);

// 官方平台 / 安装页跳转：登录抽屉在步骤下方渲染为可点击链接，
// 用户点击后即可去平台获取 AppID/Secret 等凭据再回来填写。
export const CHANNEL_LINKS = deepFreeze({
  qqbot: [{ label: 'QQ 开放平台', url: 'https://q.qq.com/' }],
  wecom_kf: [
    { label: '企业微信管理后台', url: 'https://work.weixin.qq.com/' },
    { label: '微信客服开发配置', url: 'https://kf.weixin.qq.com/' },
  ],
  wecom: [{ label: '企业微信管理后台', url: 'https://work.weixin.qq.com/' }],
  feishu: [{ label: '飞书开放平台', url: 'https://open.feishu.cn/' }],
  dingtalk: [{ label: '钉钉开放平台', url: 'https://open-dev.dingtalk.com/' }],
  onebot: [
    { label: '下载腾讯 QQ', url: 'https://im.qq.com/pcqq/index.shtml' },
    { label: 'NapCat 项目', url: 'https://github.com/NapNeko/NapCatQQ' },
  ],
  xianyu: [{ label: 'catbus（npm）', url: 'https://www.npmjs.com/package/catbus-cli' }],
  taobao: [{ label: '淘宝登录页', url: 'https://www.taobao.com/' }],
  xhs: [],
  douyin: [],
  jd: [],
  http: [],
  bilibili: [{ label: 'bili-cli 项目', url: 'https://github.com/kukemc/bili-cli' }],
  weibo: [{ label: '微博（私信 @微博龙虾助手）', url: 'https://weibo.com/' }],
  weibo_web: [{ label: '微博网页版登录', url: 'https://weibo.com/' }],
  wechat_ipad: [],
  wecom_aibot: [{ label: '企业微信管理后台', url: 'https://work.weixin.qq.com/' }],
  openim: [{ label: 'OpenIM 项目', url: 'https://github.com/openimsdk/open-im-server' }],
  kook: [{ label: 'KOOK 开发者中心', url: 'https://developer.kookapp.cn/' }],
  wechat_selkies: [
    { label: 'Docker Desktop 下载', url: 'https://www.docker.com/products/docker-desktop/' },
  ],
});

export const catalogById = deepFreeze(Object.fromEntries(
  CHANNEL_CATALOG.map((channel) => [channel.id, channel]),
));

export default CHANNEL_CATALOG;
