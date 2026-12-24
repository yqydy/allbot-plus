// 假 catbus CLI：user get（xhs）与 msg history（四平台）补名样本。
const argv = process.argv.slice(2);
const platform = argv[0];
const resource = argv[1];
const action = argv[2];
const rest = argv.slice(3);
const id = rest[0];

const NAMES = {
  xianyu: '闲鱼历史昵称',
  taobao: '淘宝历史昵称',
  xhs: '小红书用户',
  jd: '京东历史昵称',
};

function line(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (resource === 'user' && action === 'get') {
  if (id === 'fail') {
    line({ ok: false, error: { code: 'UPSTREAM', message: '用户查询失败' } });
    process.exit(7);
  }
  if (id === 'empty') {
    line({ ok: true, data: { id } });
    process.exit(0);
  }
  line({ ok: true, data: { id, name: NAMES.xhs } });
  process.exit(0);
}

if (resource === 'msg' && action === 'history') {
  if (id === 'slow') {
    setTimeout(() => process.exit(0), 10_000);
    await new Promise(() => {});
  }
  if (id === 'fail') {
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code: 'NETWORK', message: '历史查询失败' } })}\n`);
    process.exit(6);
  }
  if (id === 'empty') {
    process.exit(0);
  }
  line({
    id: 'm-peer',
    conversation_id: id,
    from: { id: 'peer-1', name: NAMES[platform] ?? '对方昵称' },
    type: 'text',
    text: '你好',
    media: [],
    created_at: '2026-11-14T15:00:00.000Z',
  });
  line({
    id: 'm-self',
    conversation_id: id,
    from: { id: 'self-1', name: '本账号' },
    type: 'text',
    text: '我回复',
    media: [],
    created_at: '2026-11-14T15:00:01.000Z',
  });
  process.exit(0);
}

process.exit(2);
