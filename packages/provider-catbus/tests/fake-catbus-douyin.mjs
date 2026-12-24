// 假 catbus CLI（抖音）：按 catbus 现行 Message 契约输出 JSONL。
// 契约来源：https://github.com/cv-cat/catbus/blob/master/AGENTS.md §6.2/§6.3
//   Message = { id, conversation_id, from { id,name,url,avatar }, type, text, media[], created_at }
//   Media   = { id, type, url, width, height, duration }（duration 单位秒）
const argv = process.argv.slice(2);
const platform = argv[0];
const action = argv[2];
const rest = argv.slice(3);

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const SENDER = {
  id: 'MS4wLjABAAAA-demo-sec-uid',
  name: '抖音客户',
  url: 'https://www.douyin.com/user/MS4wLjABAAAA-demo-sec-uid',
  avatar: 'https://example.com/avatar.jpg',
};

if (action === 'listen') {
  writeLine({
    id: 'dy-1',
    conversation_id: '0:1:uid-a:uid-a',
    from: SENDER,
    type: 'text',
    text: '在吗',
    media: [],
    created_at: '2026-11-14T10:00:00.000Z',
  });
  writeLine({
    id: 'dy-2',
    conversation_id: '0:1:uid-a:uid-a',
    from: SENDER,
    type: 'image',
    text: null,
    media: [{
      id: 'media-1',
      type: 'image',
      url: 'https://example.com/photo.jpg',
      width: 720,
      height: 1280,
      duration: null,
    }],
    created_at: '2026-11-14T10:00:01.000Z',
  });
  writeLine({
    id: 'dy-3',
    conversation_id: '0:1:uid-a:uid-a',
    from: SENDER,
    type: 'video',
    text: '看这个',
    media: [{
      id: 'media-2',
      type: 'video',
      url: 'https://example.com/clip.mp4',
      width: 1080,
      height: 1920,
      duration: 12.5,
    }],
    created_at: '2026-11-14T10:00:02.000Z',
  });
  writeLine({
    id: 'dy-4',
    conversation_id: '0:1:uid-b:uid-b',
    from: SENDER,
    type: 'card',
    text: '商品卡片',
    media: [],
    created_at: '2026-11-14T10:00:03.000Z',
  });
  // 平台类型不在既有映射内：写 unsupported 段，仍要入库
  writeLine({
    id: 'dy-5',
    conversation_id: '0:1:uid-b:uid-b',
    from: SENDER,
    type: 'other',
    text: '',
    media: [],
    created_at: '2026-11-14T10:00:04.000Z',
  });
  // 缺 id：必须由 core 拒收，不编造 messageId
  writeLine({
    conversation_id: '0:1:uid-c:uid-c',
    from: SENDER,
    type: 'text',
    text: '没有消息 id',
    media: [],
    created_at: '2026-11-14T10:00:05.000Z',
  });
  process.exit(0);
}

if (action === 'send') {
  const text = rest[0];
  const conversation = rest[rest.indexOf('--conversation') + 1];
  if (text === 'risk') {
    writeLine({ ok: false, error: { code: 'RISK_CONTROL', message: '抖音风控' } });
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
      id: 'sent-dy-1',
      conversation_id: conversation,
      from: SENDER,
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
