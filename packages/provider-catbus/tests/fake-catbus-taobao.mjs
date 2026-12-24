// 假 catbus CLI（淘宝契约样本）：按 catbus v0.3.0 的归一化 Message 输出。
// listen 输出 text / image / card / other、缺 id 与坏行；send 成功返回一条 Message。
import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const platform = argv[0];
const action = argv[2];
const conversation = '100001.1-200002.1#11001';

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (action === 'listen') {
  writeLine({
    id: 'tb1',
    conversation_id: conversation,
    from: { id: '200002', name: '买家小号', url: null, avatar: null },
    type: 'text',
    text: '在吗',
    media: [],
    created_at: '2026-11-14T02:00:00.000Z',
  });
  process.stdout.write('这不是 JSON\n');
  writeLine({
    conversation_id: conversation,
    from: { id: '200002', name: '买家小号', url: null, avatar: null },
    type: 'text',
    text: '缺 id 的消息',
    media: [],
    created_at: '2026-11-14T02:00:01.000Z',
  });
  writeLine({
    id: 'tb2',
    conversation_id: conversation,
    from: { id: '200002', name: '买家小号', url: null, avatar: null },
    type: 'image',
    text: null,
    media: [{
      id: 'img-1',
      type: 'image',
      url: 'https://example.com/taobao.png',
      width: 800,
      height: 600,
      duration: null,
    }],
    created_at: '2026-11-14T02:00:02.000Z',
  });
  writeLine({
    id: 'tb3',
    conversation_id: conversation,
    from: { id: '200002', name: '买家小号', url: null, avatar: null },
    type: 'card',
    text: '订单卡片摘要',
    media: [],
    created_at: '2026-11-14T02:00:03.000Z',
  });
  writeLine({
    id: 'tb4',
    conversation_id: conversation,
    from: { id: '200002', name: '买家小号', url: null, avatar: null },
    type: 'other',
    text: null,
    media: [],
    created_at: '2026-11-14T02:00:04.000Z',
  });
  process.exit(0);
}

if (action === 'send') {
  if (process.env.CATBUS_FAKE_LOG) {
    appendFileSync(process.env.CATBUS_FAKE_LOG, `${JSON.stringify({ platform, args: argv })}\n`);
  }
  writeLine({
    ok: true,
    platform,
    endpoint: 'web',
    resource: 'msg',
    action: 'send',
    account: 'default',
    data: {
      id: 'tb-sent-1',
      conversation_id: conversation,
      from: { id: '100001', name: '我', url: null, avatar: null },
      type: 'text',
      text: argv[3] ?? '',
      media: [],
      created_at: '2026-11-14T02:00:05.000Z',
    },
    page: null,
    error: null,
  });
  process.exit(0);
}

process.exit(2);
