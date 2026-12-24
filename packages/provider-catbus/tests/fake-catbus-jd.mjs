// 假 catbus CLI（京东）：按 catbus 现行 Message 契约输出 JSONL。
// 契约来源：
// - https://github.com/cv-cat/catbus/blob/master/AGENTS.md
// - https://github.com/cv-cat/catbus/blob/master/src/core/schemas.ts
// - https://github.com/cv-cat/catbus/blob/master/src/platforms/jd/web/normalize.ts
// Message = { id, conversation_id, from { id,name,url,avatar }, type, text, media[], created_at }
const argv = process.argv.slice(2);
const platform = argv[0];
const action = argv[2];
const rest = argv.slice(3);

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const WAITER = {
  id: 'shop-waiter-pin',
  name: '京东客服',
  url: null,
  avatar: null,
};
const SELF = {
  id: 'me-pin',
  name: '我',
  url: null,
  avatar: null,
};

if (action === 'listen') {
  writeLine({
    id: 'jd-1',
    conversation_id: '10086',
    from: WAITER,
    type: 'text',
    text: '请问什么时候发货？',
    media: [],
    created_at: '2026-11-14T10:00:00.000Z',
  });
  // 系统消息：catbus 把 sys_msg / 会话建立 / 结束统一输出成 type=other。
  writeLine({
    id: 'jd-2',
    conversation_id: '10086',
    from: null,
    type: 'other',
    text: '会话建立：商家 10086，客服 -',
    media: [],
    created_at: '2026-11-14T10:00:01.000Z',
  });
  // 登录账号自己发出的消息：catbus 不带 is_self，只能靠 account.selfId 识别。
  writeLine({
    id: 'jd-3',
    conversation_id: '10086',
    from: SELF,
    type: 'text',
    text: '我自己发的',
    media: [],
    created_at: '2026-11-14T10:00:02.000Z',
  });
  // 缺 id：必须由 core 拒收，不编造 messageId。
  writeLine({
    conversation_id: '10086',
    from: WAITER,
    type: 'text',
    text: '没有消息 id',
    media: [],
    created_at: '2026-11-14T10:00:03.000Z',
  });
  // 平台若下发图片，适配器仍应落成 AMS image 段（出站仍只允许文本）。
  writeLine({
    id: 'jd-5',
    conversation_id: '10086',
    from: WAITER,
    type: 'image',
    text: '',
    media: [{
      id: 'media-jd-1',
      type: 'image',
      url: 'https://example.com/jd.jpg',
      width: 800,
      height: 600,
      duration: null,
    }],
    created_at: '2026-11-14T10:00:04.000Z',
  });
  process.exit(0);
}

if (action === 'send') {
  const text = rest[0];
  const conversation = rest[rest.indexOf('--conversation') + 1];
  if (text === 'risk') {
    writeLine({ ok: false, error: { code: 'RISK_CONTROL', message: '京东风控' } });
    process.exit(5);
  }
  if (text === 'network') {
    writeLine({ ok: false, error: { code: 'NETWORK', message: '网络错误' } });
    process.exit(6);
  }
  if (text === 'unsupported') {
    writeLine({ ok: false, error: { code: 'UNSUPPORTED', message: '京东咚咚暂只支持发文本' } });
    process.exit(2);
  }
  writeLine({
    ok: true,
    platform,
    action: 'send',
    data: {
      id: 'sent-jd-1',
      conversation_id: conversation,
      from: SELF,
      type: 'text',
      text: text ?? '',
      media: [],
      created_at: '2026-11-14T10:01:00.000Z',
    },
    page: null,
    error: null,
  });
  process.exit(0);
}

process.exit(2);
