// 假 catbus CLI（闲鱼）：按 catbus 0.3.0 现行 Message 契约输出 JSONL。
// 契约来源：https://github.com/cv-cat/catbus/blob/master/AGENTS.md
//   Message = { id, conversation_id, from { id,name,url }, type, text, media[], created_at }
//   Media   = { id, type, url, width, height, duration }（duration 单位秒）
// 命令来源：https://github.com/cv-cat/catbus/blob/master/docs/platforms/xianyu.md
const argv = process.argv.slice(2);
const platform = argv[0];
const action = argv[2];
const rest = argv.slice(3);

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const BUYER = {
  id: '2202640918079',
  name: '闲鱼买家',
  url: 'https://www.goofish.com/personal?userId=2202640918079',
};

if (action === 'listen') {
  // 文本：catbus 归一化后的现行字段
  writeLine({
    id: 'xy-1',
    conversation_id: '47983389096',
    from: BUYER,
    type: 'text',
    text: '这个还在吗',
    media: [],
    created_at: '2026-11-14T10:00:00.000Z',
  });
  // 图片：catbus 只给 url/宽高，没有 mime/size
  writeLine({
    id: 'xy-2',
    conversation_id: '47983389096',
    from: BUYER,
    type: 'image',
    text: null,
    media: [{
      id: 'img-1',
      type: 'image',
      url: 'https://img.alicdn.com/bao/uploaded/i1/demo.jpg',
      width: 800,
      height: 600,
      duration: null,
    }],
    created_at: '2026-11-14T10:00:01.000Z',
  });
  // 交易卡片：catbus 归为 card，text 是摘要，作为兜底文字
  writeLine({
    id: 'xy-3',
    conversation_id: '47983389096',
    from: BUYER,
    type: 'card',
    text: '卖家已发货，待付款',
    media: [],
    created_at: '2026-11-14T10:00:02.000Z',
  });
  // 缺 id：必须由 core 拒收，不编造 messageId
  writeLine({
    conversation_id: '47983389096',
    from: BUYER,
    type: 'text',
    text: '没有消息 id',
    media: [],
    created_at: '2026-11-14T10:00:03.000Z',
  });
  process.stdout.write('这不是 JSON\n');
  process.exit(0);
}

if (action === 'send') {
  const text = rest[0];
  const conversation = rest[rest.indexOf('--conversation') + 1];
  if (text === 'risk') {
    writeLine({ ok: false, error: { code: 'RISK_CONTROL', message: '闲鱼风控' } });
    process.exit(5);
  }
  if (text === 'network') {
    writeLine({ ok: false, error: { code: 'NETWORK', message: '网络错误' } });
    process.exit(6);
  }
  writeLine({
    ok: true,
    platform,
    action: 'send',
    data: {
      id: 'sent-xy-1',
      conversation_id: conversation,
      from: { id: 'self-1', name: '卖家' },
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
