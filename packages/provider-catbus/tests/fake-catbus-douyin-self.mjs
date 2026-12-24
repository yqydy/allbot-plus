// 假 catbus CLI（抖音自消息）：用于验证 selfId 识别，只有 listen 输出两行。
const argv = process.argv.slice(2);
const action = argv[2];

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (action === 'listen') {
  writeLine({
    id: 'self-1',
    conversation_id: '0:1:peer:3430000000000000',
    from: { id: '3430000000000000' },
    type: 'text',
    text: '自己发的',
    media: [],
    created_at: '2026-11-14T03:00:00.000Z',
  });
  writeLine({
    id: 'peer-1',
    conversation_id: '0:1:peer:3430000000000000',
    from: { id: 'peer' },
    type: 'text',
    text: '对方发的',
    media: [],
    created_at: '2026-11-14T03:00:01.000Z',
  });
  process.exit(0);
}

process.exit(2);
