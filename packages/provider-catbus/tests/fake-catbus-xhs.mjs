// 假 catbus xhs CLI：按上游现行 Message 契约输出 JSONL。
// 契约：{ id, conversation_id, from:UserRef, type, text, media:Media[], created_at }
const argv = process.argv.slice(2);
const action = argv[2];

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const base = {
  type: 'text',
  media: [],
};

if (action === 'listen') {
  writeLine({
    ...base,
    id: 'xhs-1',
    conversation_id: 'user-a',
    from: { id: 'user-a', name: '小红书客户', avatar: null, url: 'https://www.xiaohongshu.com/user/profile/user-a' },
    text: '你好',
    created_at: '2026-11-14T10:00:00.000Z',
  });
  process.stdout.write('这不是 JSON\n');
  writeLine({
    ...base,
    conversation_id: 'user-missing-id',
    from: { id: 'user-missing-id', name: '没有 id 的客户' },
    text: '没有消息 id',
    created_at: '2026-11-14T10:00:01.000Z',
  });
  writeLine({
    ...base,
    id: 'xhs-2',
    conversation_id: 'user-b',
    from: { id: 'self-1', name: '我' },
    text: '我发出的消息',
    created_at: '2026-11-14T10:00:02.000Z',
  });
  writeLine({
    ...base,
    id: 'xhs-3',
    conversation_id: 'group:g-1',
    from: { id: 'user-c', name: '群友' },
    text: '群消息',
    created_at: '2026-11-14T10:00:03.000Z',
  });
  writeLine({
    ...base,
    id: 'xhs-4',
    conversation_id: 'user-d',
    from: { id: 'user-d', name: '图片客户' },
    type: 'image',
    text: '',
    created_at: '2026-11-14T10:00:04.000Z',
  });
  writeLine({
    ...base,
    id: 'xhs-5',
    conversation_id: 'user-e',
    from: { id: 'user-e', name: '卡片客户' },
    type: 'card',
    text: '商品卡片',
    created_at: '2026-11-14T10:00:05.000Z',
  });
  writeLine({
    ...base,
    id: 'xhs-6',
    conversation_id: 'group:g-1',
    from: { id: 'self-1', name: '我' },
    text: '我在群里发的',
    created_at: '2026-11-14T10:00:06.000Z',
  });
  process.exit(0);
}

if (action === 'send') {
  const text = argv[3];
  if (text === 'risk') {
    writeLine({ ok: false, error: { code: 'RISK_CONTROL', message: '风控（xhs）' } });
    process.exit(5);
  }
  if (text === 'network') {
    writeLine({ ok: false, error: { code: 'NETWORK', message: '网络错误' } });
    process.exit(1);
  }
  writeLine({
    ok: true,
    platform: 'xhs',
    data: {
      id: 'sent-xhs-1',
      conversation_id: argv[argv.indexOf('--conversation') + 1] ?? null,
      from: { id: 'self-1', name: '我' },
      type: 'text',
      text,
      media: [],
      created_at: '2026-11-14T10:01:00.000Z',
    },
  });
  process.exit(0);
}

process.exit(2);
