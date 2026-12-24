// 假 douyin bridge：listen 输出 ready + 若干 message，send 按文本返回不同信封。
const argv = process.argv.slice(2);
const command = argv[0];

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (command === 'listen') {
  writeLine({ type: 'ready', uid: '3430000000000000' });
  writeLine({
    type: 'message',
    id: 'dy-1',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625268',
    text: '您好',
    content: { kind: 'text', text: '您好' },
  });
  writeLine({
    type: 'message',
    id: 'dy-2',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    createTime: '1794625269',
    text: '[图片]',
    content: {
      kind: 'image',
      text: '[图片]',
      imageUrl: 'https://example.com/photo.jpg',
      width: 720,
      height: 1280,
      size: 2048,
    },
  });
  writeLine({
    type: 'message',
    id: 'dy-3',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: '3430000000000000',
    createTime: '1794625270',
    text: '自己发的',
    content: { kind: 'text', text: '自己发的' },
  });
  writeLine({
    type: 'message',
    id: 'dy-4',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625272',
    text: '[视频]',
    content: {
      kind: 'video',
      text: '[视频]',
      width: 1080,
      height: 1920,
      posterUrl: 'https://example.com/poster.jpg',
    },
  });
  writeLine({
    type: 'message',
    id: 'dy-5',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625273',
    text: '[文件: 报告.pdf]',
    content: {
      kind: 'file',
      text: '[文件: 报告.pdf]',
      fileName: '报告.pdf',
      fileSize: 1234,
      fileUri: 'tok_file_1',
    },
  });
  writeLine({
    type: 'message',
    id: 'dy-6',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625274',
    text: '商品',
    content: {
      kind: 'link',
      text: '商品',
      linkUrl: 'https://example.com/item/1',
      linkTitle: '商品链接',
    },
  });
  writeLine({
    type: 'message',
    id: 'dy-7',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625275',
    text: '[语音]',
    content: { kind: 'audio', text: '[语音]' },
  });
  writeLine({
    type: 'message',
    id: 'dy-8',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625276',
    text: '[用户名片]',
    content: {
      kind: 'user',
      text: '[用户名片]',
      userUid: 'peer',
      userName: '抖音客户',
    },
  });
  // 非 http(s) 链接不能落 AMS link 段，降级 custom 并保留原始文本。
  writeLine({
    type: 'message',
    id: 'dy-9',
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    senderName: '抖音客户',
    createTime: '1794625277',
    text: '分享标题',
    content: {
      kind: 'link',
      text: '分享标题',
      linkUrl: 'ftp://example.com/item/1',
    },
  });
  writeLine({
    type: 'message',
    id: null,
    conversationId: '0:1:peer:3430000000000000',
    conversationType: 1,
    senderUid: 'peer',
    createTime: '1794625271',
    text: '没有消息 id',
    content: { kind: 'text', text: '没有消息 id' },
  });
  process.exit(0);
}

if (command === 'send') {
  const index = argv.indexOf('--text');
  const text = index >= 0 ? argv[index + 1] : '';
  const imageIndex = argv.indexOf('--image');
  const fileIndex = argv.indexOf('--file');
  const mediaValue = imageIndex >= 0 ? argv[imageIndex + 1] : (fileIndex >= 0 ? argv[fileIndex + 1] : '');
  if (typeof mediaValue === 'string' && mediaValue.includes('unresolved')) {
    writeLine({ ok: false, code: 'MEDIA_UNRESOLVED', error: '下载媒体失败：HTTP 404' });
    process.exit(1);
  }
  if (text === 'risk') {
    writeLine({ ok: false, code: 'UPSTREAM', error: '抖音风控' });
    process.exit(1);
  }
  if (text === 'network') {
    writeLine({ ok: false, code: 'NETWORK', error: '网络错误' });
    process.exit(1);
  }
  if (text === 'auth') {
    writeLine({ ok: false, code: 'AUTH_REQUIRED', error: '登录态失效' });
    process.exit(1);
  }
  if (text === 'statusfail') {
    // 模拟真实 SDK 的非零 statusCode：没有 code/error，只有 statusMsg/statusCode。
    writeLine({ ok: false, statusCode: 12345, statusMsg: '发送被拒', checkCode: 7 });
    process.exit(1);
  }
  if (text === 'statusok') {
    writeLine({ ok: false, statusCode: 3, statusMsg: 'OK', checkCode: 10509 });
    process.exit(1);
  }
  if (text === 'silent') {
    process.exit(1);
  }
  if (text === 'stderr') {
    process.stderr.write('bridge 内部异常：会话地址解析失败\n');
    process.exit(1);
  }
  writeLine({ ok: true, statusCode: 0, platformMessageId: 'sdk-msg-1' });
  process.exit(0);
}

if (command === 'status') {
  writeLine({ ok: true, account: { uid: '3430000000000000' } });
  process.exit(0);
}

if (command === 'resolve-name') {
  const uid = argv[argv.indexOf('--uid') + 1];
  if (uid === '111111111111111') {
    writeLine({ ok: true, uid, name: '好友甲' });
    process.exit(0);
  }
  if (uid === '222222222222222') {
    writeLine({ ok: true, uid, name: '陌生人乙' });
    process.exit(0);
  }
  if (uid === '444444444444444') {
    writeLine({ ok: false, code: 'UPSTREAM', error: 'boom' });
    process.exit(1);
  }
  writeLine({ ok: true, uid, name: null });
  process.exit(0);
}

process.exit(2);
