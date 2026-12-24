// 假 catbus CLI：listen 输出固定 jsonl（含坏行与缺 id），send 按文本返回不同信封。
const argv = process.argv.slice(2);
const platform = argv[0];
const action = argv[2];

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (action === 'listen') {
  writeLine({
    id: 'x1',
    conversation: 'user-1',
    text: '你好',
    sender: { id: 'user-1', name: '买家' },
    timestamp: '2026-11-12T00:00:00.000Z',
  });
  process.stdout.write('这不是 JSON\n');
  writeLine({
    conversation: 'user-2',
    text: '缺 id 的消息',
    sender: { id: 'user-2', name: '卖家' },
    timestamp: '2026-11-12T00:00:01.000Z',
  });
  writeLine({
    id: 'x3',
    conversation: 'group:g1',
    text: '群消息',
    sender: { id: 'u3', name: '群友' },
    timestamp: '2026-11-12T00:00:02.000Z',
  });
  writeLine({
    id: 'x4',
    conversation: 'user-4',
    type: 'image',
    text: '',
    media: [{
      url: 'https://example.com/a.png',
      mime: 'image/png',
      size: 1024,
      width: 10,
      height: 10,
    }],
    sender: { id: 'user-4', name: '买家' },
    timestamp: '2026-11-12T00:00:03.000Z',
  });
  process.exit(0);
}

if (action === 'send') {
  const text = argv[3];
  if (text === 'risk') {
    writeLine({ ok: false, error: { code: 'RISK_CONTROL', message: `风控（${platform}）` } });
    process.exit(5);
  }
  if (text === 'network') {
    writeLine({ ok: false, error: { code: 'NETWORK', message: '网络错误' } });
    process.exit(1);
  }
  if (text === 'bad') {
    writeLine({ ok: false, error: { code: 'INVALID_ARGUMENT', message: '参数错误' } });
    process.exit(2);
  }
  writeLine({ ok: true, data: { id: 'sent-1' } });
  process.exit(0);
}

process.exit(2);
