// 假 catbus CLI：四平台入站昵称/媒体样本与出站信封。
const argv = process.argv.slice(2);
const platform = argv[0];
const action = argv[2];
const rest = argv.slice(3);

function line(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (action === 'listen') {
  const sender = {
    xianyu: { id: 'peer-xianyu', name: '闲鱼昵称' },
    taobao: { id: 'peer-taobao', name: '淘宝昵称' },
    xhs: { id: 'peer-xhs', nickname: '小红书昵称' },
    jd: { id: 'peer-jd', nickName: '京东昵称' },
  }[platform] ?? { id: 'peer', name: '昵称' };
  const conversation = {
    xianyu: 'conv-xianyu',
    taobao: 'conv-taobao',
    xhs: 'peer-xhs',
    jd: 'vender-jd',
  }[platform] ?? 'conv';
  const base = {
    conversation_id: conversation,
    from: sender,
    created_at: '2026-11-14T15:00:00.000Z',
  };

  line({ ...base, id: `${platform}-text`, type: 'text', text: '你好', media: [] });
  line({
    ...base,
    id: `${platform}-card`,
    type: 'card',
    text: '订单卡片',
    card: { title: '订单', orderId: '202611140001' },
    media: [],
  });
  line({
    ...base,
    id: `${platform}-image`,
    type: 'image',
    text: null,
    media: [{
      id: 'img-1',
      type: 'image',
      url: 'https://example.com/image.png',
      width: 800,
      height: 600,
      duration: null,
    }],
  });
  if (platform === 'xhs') {
    line({
      ...base,
      id: 'xhs-video',
      type: 'video',
      text: null,
      media: [{
        id: 'vid-1',
        type: 'video',
        url: 'https://example.com/video.mp4',
        width: 640,
        height: 360,
        duration: 12.5,
      }],
    });
  }
  line({
    ...base,
    id: `${platform}-file`,
    type: 'file',
    text: '文件',
    media: [],
  });
  process.exit(0);
}

if (action === 'send') {
  const text = rest[0];
  if (text === 'risk') {
    line({ ok: false, error: { code: 'RISK_CONTROL', message: '风控' } });
    process.exit(5);
  }
  line({ ok: true, data: { id: 'sent-media' } });
  process.exit(0);
}

process.exit(2);
