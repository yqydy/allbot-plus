import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createOnebotProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const ACCOUNT = {
  id: 'qq-main',
  wsUrl: 'ws://127.0.0.1:3001',
  httpUrl: 'http://127.0.0.1:3000',
  accessToken: 'secret',
};

function setup({ fetchImpl, accounts = [ACCOUNT], deps = {} } = {}) {
  FakeWebSocket.instances = [];
  const provider = createOnebotProviders(
    { accounts },
    { WebSocketImpl: FakeWebSocket, fetchImpl, ...deps },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  const events = [];
  hub.onMessage((message) => messages.push(message));
  hub.onEvent((event) => events.push(event));
  return { provider, hub, messages, events };
}

async function connect(hub) {
  const result = hub.startChannel('onebot', 'qq-main');
  assert.equal(result.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  const socket = FakeWebSocket.instances[0];
  assert.ok(socket, '应该建立 WebSocket 连接');
  return { result, socket };
}

test('onebot：没有配置账号时仍注册渠道，便于页面绑定第一个账号', () => {
  const providers = createOnebotProviders({ accounts: [] });
  assert.equal(providers.length, 1);
  assert.equal(providers[0].id, 'onebot');
  assert.deepEqual(providers[0].accounts.listAccountIds(), []);
});

test('onebot：私聊事件转统一草稿', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 101,
    user_id: 42,
    sender: { user_id: 42, nickname: '小明' },
    message: [{ type: 'text', data: { text: '你好' } }],
    time: 1762900000,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageId, '101');
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionKey, 'onebot:dm:42');
  assert.equal(messages[0].sender.name, '小明');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：群聊事件用 group_id 作会话 id', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'group',
    message_id: 102,
    group_id: 888,
    user_id: 42,
    sender: { user_id: 42, nickname: '小明', card: '群名片' },
    message: [{ type: 'text', data: { text: '群里见' } }],
    time: 1762900001,
  });

  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, '888');
  assert.equal(messages[0].sender.name, '群名片');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：段链降级为 messageStr', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 103,
    user_id: 42,
    sender: { user_id: 42 },
    message: [
      { type: 'text', data: { text: '看这个' } },
      { type: 'image', data: { file: 'a.png' } },
      { type: 'face', data: { id: '1' } },
      { type: 'at', data: { qq: '123', name: '张三' } },
    ],
    time: 1762900002,
  });

  assert.equal(messages[0].messageStr, '看这个[图片][表情]@张三');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：段链转成 AMS 段与 replyTo', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 104,
    user_id: 42,
    sender: { user_id: 42 },
    message: [
      { type: 'reply', data: { id: 99 } },
      { type: 'at', data: { qq: '123', name: '张三' } },
      { type: 'text', data: { text: '看图' } },
      {
        type: 'image',
        data: {
          file: 'a.png',
          url: 'https://example.com/a.png',
          file_size: 1024,
        },
      },
    ],
    time: 1762900003,
  });

  assert.equal(messages[0].segments[0].type, 'mention');
  assert.equal(messages[0].segments[0].nativeId, '123');
  assert.equal(messages[0].segments[2].type, 'image');
  assert.equal(messages[0].segments[2].media.kind, 'native');
  assert.equal(messages[0].segments[2].media.native.id, 'a.png');
  assert.deepEqual(messages[0].replyTo, { messageId: '99', nativeMessageId: '99', mode: 'quote' });
  assert.equal(messages[0].direction, 'inbound');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：CQ 码字符串解析为 AMS 段与 replyTo', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 105,
    user_id: 42,
    sender: { user_id: 42, nickname: '小明' },
    message: '[CQ:reply,id=99][CQ:at,qq=123,name=张三] 看图[CQ:image,file=a.png,url=https://example.com/a.png,file_size=1024]',
    time: 1762900004,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].segments[0].type, 'mention');
  assert.equal(messages[0].segments[0].nativeId, '123');
  assert.equal(messages[0].segments[0].name, '张三');
  assert.equal(messages[0].segments[1].type, 'text');
  assert.equal(messages[0].segments[1].text, ' 看图');
  assert.equal(messages[0].segments[2].type, 'image');
  assert.equal(messages[0].segments[2].media.kind, 'native');
  assert.equal(messages[0].segments[2].media.native.id, 'a.png');
  assert.equal(messages[0].segments[2].media.size, 1024);
  assert.deepEqual(messages[0].replyTo, { messageId: '99', nativeMessageId: '99', mode: 'quote' });
  assert.equal(messages[0].messageStr, '@张三 看图[图片]');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：CQ 码字符串处理转义、at all 与未闭合 CQ', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 106,
    user_id: 42,
    sender: { user_id: 42, nickname: '小明' },
    message: '你好&#91;不是 CQ&#93; &amp; [CQ:at,qq=all][CQ:face,id=1] 结尾[CQ:image,file=b.png',
    time: 1762900005,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].segments[0].text, '你好[不是 CQ] & ');
  assert.equal(messages[0].segments[1].type, 'mention_all');
  assert.equal(messages[0].segments[2].type, 'sticker');
  assert.equal(messages[0].segments[2].id, '1');
  assert.equal(messages[0].segments[3].text, ' 结尾[CQ:image,file=b.png');
  assert.equal(messages[0].messageStr, '你好[不是 CQ] & @所有人[表情] 结尾[CQ:image,file=b.png');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：只有 reply 的 CQ 消息不把 reply 写入正文', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 107,
    user_id: 42,
    sender: { user_id: 42 },
    message: '[CQ:reply,id=99]',
    time: 1762900006,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageStr, '');
  assert.equal(messages[0].segments.length, 0);
  assert.deepEqual(messages[0].replyTo, { messageId: '99', nativeMessageId: '99', mode: 'quote' });

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：message_sent 私聊按 target_id 建会话并标记 outbound', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message_sent',
    message_type: 'private',
    sub_type: 'friend',
    message_id: 201,
    user_id: 999,
    target_id: 42,
    self_id: 999,
    sender: { user_id: 999, nickname: '机器人' },
    message: [{ type: 'text', data: { text: '已收到' } }],
    time: 1762900007,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, '42');
  assert.equal(messages[0].direction, 'outbound');
  assert.equal(messages[0].isSelf, true);
  assert.equal(messages[0].sender.id, '999');
  assert.equal(messages[0].sender.name, '机器人');
  assert.equal(messages[0].messageStr, '已收到');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：message_sent 群聊按 group_id 建会话', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message_sent',
    message_type: 'group',
    message_id: 202,
    group_id: 888,
    user_id: 999,
    self_id: 999,
    sender: { user_id: 999, nickname: '机器人' },
    message: [{ type: 'text', data: { text: '群里回复' } }],
    time: 1762900008,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, '888');
  assert.equal(messages[0].direction, 'outbound');
  assert.equal(messages[0].isSelf, true);

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：message_sent 私聊缺 target_id 交给 core 拒收', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message_sent',
    message_type: 'private',
    message_id: 203,
    user_id: 999,
    self_id: 999,
    sender: { user_id: 999, nickname: '机器人' },
    message: [{ type: 'text', data: { text: '不知道发给谁' } }],
    time: 1762900009,
  });

  assert.equal(messages.length, 0);
  assert.equal(hub.stats().rejected, 1);

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：缺 message_id 的消息交给 core 拒收', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    user_id: 42,
    sender: { user_id: 42 },
    message: [{ type: 'text', data: { text: '没有 id' } }],
  });

  assert.equal(messages.length, 0);
  assert.equal(hub.stats().rejected, 1);

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：群聊 directory 读取成员列表', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({
        status: 'ok',
        data: [
          { user_id: 1, nickname: '张三', card: '小张' },
          { user_id: 2, nickname: '李四' },
        ],
      }),
    };
  };
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list('qq-main', { messageType: 'group', id: 'group-1' });
  assert.deepEqual(directory.users, [
    { id: '1', name: '小张' },
    { id: '2', name: '李四' },
  ]);
  assert.deepEqual(directory.roles, []);
  assert.deepEqual(directory.special, ['all']);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/get_group_member_list');
  assert.deepEqual(calls[0].body, { group_id: 'group-1' });
});

test('onebot：私聊 directory 为空', async () => {
  const { provider } = setup({});
  const directory = await provider.directory.list('qq-main', { messageType: 'dm', id: 42 });
  assert.deepEqual(directory, { users: [], roles: [], special: [] });
});

test('onebot：出站私聊调用 send_private_msg 并带 Bearer', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9001 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('onebot', 'qq-main', { messageType: 'dm', id: 42 }, { text: 'hi' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, '9001');
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_private_msg');
  assert.equal(calls[0].options.headers.authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(calls[0].options.body), { user_id: 42, message: 'hi' });
});

test('onebot：出站引用段编码为文本引用块', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9002 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('onebot', 'qq-main', { messageType: 'dm', id: 42 }, {
    segments: [
      {
        type: 'custom',
        platform: 'onebot',
        schema: 'onebot.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
      },
    ],
    text: '',
  });

  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(calls[0].options.body).message, [
    { type: 'text', data: { text: '「引用 张三」原文' } },
  ]);
});

test('onebot：出站群聊调用 send_group_msg', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9002 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('onebot', 'qq-main', { messageType: 'group', id: 888 }, { text: '大家好' });

  assert.equal(result.ok, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_group_msg');
  assert.deepEqual(JSON.parse(calls[0].options.body), { group_id: 888, message: '大家好' });
});

test('onebot：出站把 AMS 段转成 OneBot 段数组', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9003 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const segments = [
    { type: 'mention', nativeId: '123', name: '张三' },
    { type: 'text', text: ' 看图' },
    {
      type: 'image',
      media: {
        kind: 'url',
        url: 'https://example.com/a.png',
        mime: 'image/png',
        size: 1024,
        width: 10,
        height: 10,
      },
    },
  ];
  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'group', id: 888 },
    { segments, text: '@张三 看图[图片]' },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.group_id, 888);
  assert.equal(body.message[0].type, 'at');
  assert.equal(body.message[0].data.qq, '123');
  assert.equal(body.message[1].type, 'text');
  assert.equal(body.message[2].type, 'image');
  assert.equal(body.message[2].data.file, 'https://example.com/a.png');
});

test('onebot：网络错误标记为可重试', async () => {
  const fetchImpl = async () => {
    throw new TypeError('fetch failed');
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('onebot', 'qq-main', { messageType: 'dm', id: 42 }, { text: 'hi' });

  assert.equal(result.ok, false);
  assert.equal(result.retryable, true);
});

test('onebot：状态检测识别在线与昵称', async () => {
  const fetchImpl = async (url, options) => {
    assert.match(url, /\/get_login_info$/);
    assert.equal(options.headers.authorization, 'Bearer secret');
    return {
      ok: true,
      status: 200,
      async json() {
        return { status: 'ok', data: { user_id: 12345, nickname: '小号' } };
      },
    };
  };
  const { provider } = setup({ fetchImpl });

  const status = await provider.accounts.status('qq-main');
  assert.equal(status.state, 'online');
  assert.equal(status.detail, 'QQ 12345 · 小号');
});

test('onebot：Token 失效映射为 expired', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, async json() { return {}; } });
  const { provider } = setup({ fetchImpl });

  const status = await provider.accounts.status('qq-main');
  assert.equal(status.state, 'expired');
  assert.equal(status.detail, 'HTTP 401');
});

test('onebot：表单绑定成功后返回配置写入结构', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { status: 'ok', data: { user_id: 777, nickname: '机器人' } };
    },
  });
  const { provider } = setup({ fetchImpl });

  const flow = await provider.accounts.login.start({ accountId: null });
  assert.equal(flow.kind, 'form');
  assert.deepEqual(flow.fields.map((field) => field.name), ['httpUrl', 'wsUrl', 'accessToken']);

  const result = await provider.accounts.login.submit(flow.flowId, {
    httpUrl: 'http://127.0.0.1:3000/',
    wsUrl: 'ws://127.0.0.1:3001',
    accessToken: 'token-1',
  });
  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['onebot', 'accounts']);
  const account = result.result.config.account;
  assert.match(account.id, /^onebot-[0-9a-f]{8}$/);
  assert.equal(account.httpUrl, 'http://127.0.0.1:3000/');
  assert.equal(account.accessToken, 'token-1');
});

test('onebot：重新登录沿用原账号 id，连接失败返回 failed', async () => {
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  const { provider } = setup({ fetchImpl: offline });
  const flow = await provider.accounts.login.start({ accountId: 'qq-main' });

  const failed = await provider.accounts.login.submit(flow.flowId, {
    httpUrl: 'http://127.0.0.1:3000',
    wsUrl: 'ws://127.0.0.1:3001',
  });
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /无法连接协议端/);

  const online = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { status: 'ok', data: { user_id: 1 } };
    },
  });
  const second = createOnebotProviders({ accounts: [ACCOUNT] }, { WebSocketImpl: FakeWebSocket, fetchImpl: online })[0];
  const retry = await second.accounts.login.start({ accountId: 'qq-main' });
  const ok = await second.accounts.login.submit(retry.flowId, {
    httpUrl: 'http://127.0.0.1:3000',
    wsUrl: 'ws://127.0.0.1:3001',
  });
  assert.equal(ok.state, 'success');
  assert.equal(ok.result.config.account.id, 'qq-main');
});

test('onebot：有顶层 launch 时绑定直接启动协议端并显示二维码', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-onebot-login-'));
  mkdirSync(join(dir, 'cache'), { recursive: true });
  const launched = [];
  const spawnImpl = (command, args) => {
    launched.push({ command, args });
    return { pid: 4321, unref() {}, once() {} };
  };
  let online = false;
  const fetchImpl = async () => {
    if (!online) throw new TypeError('fetch failed');
    return { ok: true, status: 200, async json() { return { status: 'ok', data: { user_id: 777 } }; } };
  };
  const provider = createOnebotProviders({
    accounts: [],
    launch: { command: 'napcat.exe', args: [], cwd: dir },
  }, { fetchImpl, spawnImpl })[0];

  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    assert.equal(flow.kind, 'qr');
    assert.equal(flow.state, 'pending');
    assert.equal(launched.length, 1);
    assert.equal(launched[0].command, 'napcat.exe');

    writeFileSync(join(dir, 'cache', 'qrcode.png'), Buffer.from('png'));
    const pending = await provider.accounts.login.poll(flow.flowId);
    assert.equal(pending.state, 'pending');
    assert.match(pending.qr.image, /^data:image\/png;base64,/);

    online = true;
    const success = await provider.accounts.login.poll(flow.flowId);
    assert.equal(success.state, 'success');
    const account = success.result.config.account;
    assert.equal(account.id, 'qq-main');
    assert.equal(account.httpUrl, 'http://127.0.0.1:3000');
    assert.equal(account.wsUrl, 'ws://127.0.0.1:3001');
    assert.equal(account.launch.command, 'napcat.exe');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('onebot：首次绑定地址留空使用本地默认值', async () => {
  const online = async () => ({
    ok: true,
    status: 200,
    async json() { return { status: 'ok', data: { user_id: 777 } }; },
  });
  const { provider } = setup({ fetchImpl: online });

  const flow = await provider.accounts.login.start({ accountId: null });
  assert.equal(flow.fields.find((field) => field.name === 'httpUrl').required, false);
  assert.equal(flow.helpUrl, 'https://im.qq.com/pcqq/index.shtml');

  const result = await provider.accounts.login.submit(flow.flowId, {});
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.httpUrl, 'http://127.0.0.1:3000');
  assert.equal(result.result.config.account.wsUrl, 'ws://127.0.0.1:3001');
});

test('onebot：重新登录可留空地址与 Token 沿用原值', async () => {
  const online = async () => ({
    ok: true,
    status: 200,
    async json() { return { status: 'ok', data: { user_id: 777 } }; },
  });
  const { provider } = setup({ fetchImpl: online });

  const flow = await provider.accounts.login.start({ accountId: 'qq-main' });
  const httpField = flow.fields.find((field) => field.name === 'httpUrl');
  assert.equal(httpField.required, false);
  assert.equal(httpField.placeholder, ACCOUNT.httpUrl);

  const result = await provider.accounts.login.submit(flow.flowId, {});
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.httpUrl, ACCOUNT.httpUrl);
  assert.equal(result.result.config.account.wsUrl, ACCOUNT.wsUrl);
  assert.equal(result.result.config.account.accessToken, ACCOUNT.accessToken);
});

test('onebot：取消后流程失效', async () => {
  const { provider } = setup({ fetchImpl: async () => ({ ok: true, status: 200, async json() { return {}; } }) });
  const flow = await provider.accounts.login.start({});
  await provider.accounts.login.cancel(flow.flowId);
  const polled = await provider.accounts.login.poll(flow.flowId);
  assert.equal(polled.state, 'failed');
});

test('onebot：能力声明覆盖可收发的媒体类型', () => {
  const { provider } = setup();
  assert.deepEqual(provider.capabilities.media.inbound, ['image', 'video', 'audio', 'file']);
  assert.deepEqual(provider.capabilities.media.outbound, ['image', 'video', 'audio', 'file']);
  assert.ok(provider.capabilities.segments.send.includes('image'));
  assert.ok(provider.capabilities.segments.send.includes('file'));
});

test('onebot：resolvePeerName 解析好友备注与群名', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/get_friend_list')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { status: 'ok', data: [{ user_id: 42, nickname: '小明', remark: '同学' }] };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { status: 'ok', data: { group_id: 888, group_name: '测试群' } };
      },
    };
  };
  const { provider } = setup({ fetchImpl });

  assert.equal(await provider.accounts.resolvePeerName('qq-main', { kind: 'dm', nativeId: '42' }), '同学');
  assert.equal(await provider.accounts.resolvePeerName('qq-main', { kind: 'group', nativeId: '888' }), '测试群');
  assert.equal(await provider.accounts.resolvePeerName('qq-main', { kind: 'dm', nativeId: '404' }), null);
  assert.equal(calls.length, 3);
});

test('onebot：resolvePeerName 网络错误返回 null', async () => {
  const { provider } = setup({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.equal(await provider.accounts.resolvePeerName('qq-main', { kind: 'group', nativeId: '888' }), null);
});

function fakeLauncher() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    return { pid: 4321, unref() {}, once() {} };
  };
  return { calls, spawnImpl };
}

const OFFLINE = async () => { throw new TypeError('fetch failed'); };
const ONLINE = async () => ({
  ok: true,
  status: 200,
  async json() { return { status: 'ok', data: { user_id: 777 } }; },
});

test('onebot：未配置 launch 时返回明确错误', async () => {
  const { provider } = setup({ fetchImpl: OFFLINE });
  assert.deepEqual(await provider.accounts.launch('qq-main'), {
    ok: false,
    code: 'LAUNCH_NOT_CONFIGURED',
    error: '该账号未配置协议端启动命令',
  });
});

test('onebot：launch 按账号配置拉起外部协议端，不内嵌 NapCat', async () => {
  const launcher = fakeLauncher();
  const account = {
    ...ACCOUNT,
    launch: {
      command: 'NapCatWinBootMain.exe',
      args: ['E:\\qq\\QQ.exe', 'hook.dll'],
      cwd: 'F:\\napcat',
      env: { NAPCAT_MAIN_PATH: 'F:\\napcat\\napcat.mjs' },
    },
  };
  const { provider } = setup({ accounts: [account], fetchImpl: OFFLINE, deps: { spawnImpl: launcher.spawnImpl } });

  const result = await provider.accounts.launch('qq-main');
  assert.equal(result.ok, true);
  assert.equal(result.pid, 4321);
  assert.match(result.message, /已启动协议端/);
  assert.equal(launcher.calls.length, 1);
  assert.equal(launcher.calls[0].command, 'NapCatWinBootMain.exe');
  assert.deepEqual(launcher.calls[0].args, ['E:\\qq\\QQ.exe', 'hook.dll']);
  assert.equal(launcher.calls[0].options.cwd, 'F:\\napcat');
  assert.equal(launcher.calls[0].options.detached, true);
  assert.equal(launcher.calls[0].options.windowsHide, true);
  assert.equal(launcher.calls[0].options.env.NAPCAT_MAIN_PATH, 'F:\\napcat\\napcat.mjs');
  assert.ok(Object.keys(launcher.calls[0].options.env).length > 1, '应继承 serve 的进程环境');
});

test('onebot：launch.elevate 在 Windows 通过 UAC 提权启动', { skip: process.platform !== 'win32' }, async () => {
  const launcher = fakeLauncher();
  const account = {
    ...ACCOUNT,
    launch: {
      command: 'C:\\nap\\NapCatWinBootMain.exe',
      args: ['E:\\QQ.exe', 'hook.dll', '-q', '123'],
      cwd: 'C:\\nap',
      env: { NAPCAT_MAIN_PATH: 'C:\\nap\\napcat.mjs' },
      elevate: true,
    },
  };
  const { provider } = setup({ accounts: [account], fetchImpl: OFFLINE, deps: { spawnImpl: launcher.spawnImpl } });

  const result = await provider.accounts.launch('qq-main');
  assert.equal(result.ok, true);
  assert.match(result.message, /管理员/);
  assert.equal(launcher.calls[0].command, 'powershell.exe');
  assert.deepEqual(launcher.calls[0].args.slice(0, 4), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command']);
  const script = launcher.calls[0].args[4];
  assert.match(script, /-Verb RunAs/);
  assert.match(script, /\$env:NAPCAT_MAIN_PATH='C:\\nap\\napcat\.mjs';/);
  assert.match(script, /-FilePath 'C:\\nap\\NapCatWinBootMain\.exe'/);
  assert.match(script, /-ArgumentList @\('E:\\QQ\.exe','hook\.dll','-q','123'\)/);
  assert.match(script, /-WorkingDirectory 'C:\\nap'/);
  assert.match(script, /-WindowStyle Hidden/);
  assert.equal(launcher.calls[0].options.windowsHide, false, '提权路径必须保留 UAC 弹窗可见');
});

test('onebot：协议端已在线时 launch 不重复拉起', async () => {
  const launcher = fakeLauncher();
  const account = { ...ACCOUNT, launch: { command: 'napcat.exe' } };
  const { provider } = setup({ accounts: [account], fetchImpl: ONLINE, deps: { spawnImpl: launcher.spawnImpl } });

  const result = await provider.accounts.launch('qq-main');
  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, true);
  assert.equal(launcher.calls.length, 0);
});

async function waitForInboundAddress(provider, accountId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const address = provider.inbound.address(accountId);
    if (address?.port) return address;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('入站服务未在预期时间内启动');
}

test('onebot：HTTP POST 入站接收事件并校验 token', async () => {
  const account = {
    ...ACCOUNT,
    inbound: { mode: 'http', port: 0, path: '/onebot', token: 'post-secret' },
  };
  const { provider, hub, messages } = setup({ accounts: [account] });
  const result = hub.startChannel('onebot', 'qq-main');
  const address = await waitForInboundAddress(provider, 'qq-main');
  const url = `http://127.0.0.1:${address.port}/onebot`;
  const event = {
    post_type: 'message',
    message_type: 'private',
    message_id: 301,
    user_id: 42,
    sender: { user_id: 42, nickname: '小明' },
    message: '[CQ:face,id=1]你好',
    time: 1762900010,
  };

  const accepted = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer post-secret' },
    body: JSON.stringify(event),
  });
  assert.equal(accepted.status, 204);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].segments[0].type, 'sticker');
  assert.equal(messages[0].segments[1].text, '你好');

  const rejected = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...event, message_id: 302 }),
  });
  assert.equal(rejected.status, 401);
  assert.equal(messages.length, 1);

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：反向 WebSocket 入站接收事件并校验 token', async () => {
  const account = {
    ...ACCOUNT,
    inbound: { mode: 'ws-server', port: 0, path: '/onebot', token: 'ws-secret' },
  };
  const { provider, hub, messages } = setup({ accounts: [account] });
  const result = hub.startChannel('onebot', 'qq-main');
  const address = await waitForInboundAddress(provider, 'qq-main');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/onebot?access_token=ws-secret`);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true });
  });

  socket.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    message_id: 401,
    group_id: 888,
    user_id: 42,
    sender: { user_id: 42, nickname: '小明' },
    message: '[CQ:at,qq=123,name=张三] 在吗',
    time: 1762900011,
  }));
  for (let attempt = 0; attempt < 100 && messages.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].segments[0].type, 'mention');

  const denied = new WebSocket(`ws://127.0.0.1:${address.port}/onebot?access_token=wrong`);
  const deniedOutcome = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 1000);
    const settle = (value) => { clearTimeout(timer); resolve(value); };
    denied.addEventListener('open', () => settle('open'), { once: true });
    denied.addEventListener('error', () => settle('error'), { once: true });
    denied.addEventListener('close', () => settle('close'), { once: true });
  });
  assert.notEqual(deniedOutcome, 'open');

  socket.close();
  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：OneBot 12 消息事件映射为 AMS', async () => {
  const { hub, messages } = setup({ accounts: [{ ...ACCOUNT, version: 12 }] });
  const { result, socket } = await connect(hub);

  socket.emit({
    type: 'message',
    detail_type: 'private',
    sub_type: '',
    message_id: 'm-1',
    user_id: '42',
    message: [
      { type: 'text', data: { text: '你好' } },
      { type: 'mention', data: { user_id: '123' } },
      { type: 'image', data: { file_id: 'img-1' } },
      { type: 'reply', data: { message_id: 'm-0' } },
    ],
    alt_message: '你好@123[图片]',
    time: 1762900100.5,
    self: { platform: 'qq', user_id: '999' },
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, '42');
  assert.equal(messages[0].segments[0].type, 'text');
  assert.equal(messages[0].segments[1].type, 'mention');
  assert.equal(messages[0].segments[1].nativeId, '123');
  assert.equal(messages[0].segments[2].type, 'image');
  assert.equal(messages[0].segments[2].media.kind, 'native');
  assert.equal(messages[0].segments[2].media.native.id, 'img-1');
  assert.equal(messages[0].replyTo.nativeMessageId, 'm-0');
  assert.equal(messages[0].timestamp, '2025-11-11T22:28:20.500Z');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：OneBot 12 出站调用 send_message 动作', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { status: 'ok', retcode: 0, data: { message_id: 'm-2' }, message: '' };
      },
    };
  };
  const { hub } = setup({ accounts: [{ ...ACCOUNT, version: 12 }], fetchImpl });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'group', id: 888 },
    {
      segments: [
        { type: 'text', text: '收到' },
        { type: 'mention', nativeId: '123' },
        {
          type: 'image',
          media: {
            kind: 'native',
            native: { platform: 'onebot', connectionId: 'onebot|qq-main', id: 'img-1' },
            mime: 'image/png',
            size: 1,
            width: 1,
            height: 1,
          },
        },
      ],
      text: '收到@123[图片]',
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 'm-2');
  // OneBot 12：根路径 + {action, params, echo}。
  assert.equal(calls[0].url, 'http://127.0.0.1:3000');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.action, 'send_message');
  assert.equal(typeof body.echo, 'string');
  assert.equal(body.params.detail_type, 'group');
  assert.equal(body.params.group_id, '888');
  assert.equal(body.params.message[0].type, 'text');
  assert.equal(body.params.message[1].type, 'mention');
  assert.equal(body.params.message[1].data.user_id, '123');
  assert.equal(body.params.message[2].type, 'image');
  assert.equal(body.params.message[2].data.file_id, 'img-1');
});

test('onebot：OneBot 12 可用 httpActionStyle=path 覆盖非规范实现', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { status: 'ok', retcode: 0, data: { message_id: 'm-3' }, message: '' };
      },
    };
  };
  const { hub } = setup({
    accounts: [{ ...ACCOUNT, version: 12, httpActionStyle: 'path' }],
    fetchImpl,
  });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'group', id: 888 },
    { segments: [{ type: 'text', text: '收到' }], text: '收到' },
  );

  assert.equal(result.ok, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_message');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.detail_type, 'group');
  assert.equal(body.message[0].type, 'text');
});

test('onebot：OneBot 12 拒绝 URL 媒体出站', async () => {
  const fetchImpl = async () => {
    throw new Error('不应该调用动作接口');
  };
  const { hub } = setup({ accounts: [{ ...ACCOUNT, version: 12 }], fetchImpl });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'dm', id: 42 },
    {
      segments: [{
        type: 'image',
        media: {
          kind: 'url',
          url: 'https://example.com/a.png',
          mime: 'image/png',
          size: 1,
          width: 1,
          height: 1,
        },
      }],
      text: '[图片]',
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
});

test('onebot：OneBot 12 状态探测用 get_self_info', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:3000');
    const body = JSON.parse(options.body);
    assert.equal(body.action, 'get_self_info');
    assert.deepEqual(body.params, {});
    assert.equal(typeof body.echo, 'string');
    return {
      ok: true,
      status: 200,
      async json() {
        return { status: 'ok', retcode: 0, data: { user_id: '999', user_name: '机器人' }, message: '' };
      },
    };
  };
  const { provider } = setup({ accounts: [{ ...ACCOUNT, version: 12 }], fetchImpl });

  const status = await provider.accounts.status('qq-main');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /999/);
  assert.match(status.detail, /机器人/);
});

test('onebot：入站连接断开后自动重连', async () => {
  const { hub } = setup({ deps: { reconnectBaseMs: 10, reconnectMaxMs: 10 } });
  const result = hub.startChannel('onebot', 'qq-main');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeWebSocket.instances.length, 1);

  FakeWebSocket.instances[0].close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(FakeWebSocket.instances.length, 2, '断线后应该建立第二条连接');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot 媒体：native 引用通过 get_image / get_file 取回', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const body = JSON.parse(options.body);
    const action = String(url).split('/').pop();
    calls.push({ url: String(url), action, params: body });
    return Response.json({
      status: 'ok',
      retcode: 0,
      data: { base64: Buffer.from('hi').toString('base64'), mime: 'image/png' },
    });
  };
  const { provider } = setup({ fetchImpl });
  const image = await provider.media.fetch({
    accountId: 'qq-main',
    segment: {
      type: 'image',
      media: { kind: 'native', native: { platform: 'onebot', connectionId: 'onebot|qq-main', id: 'file-1' } },
    },
  });
  assert.equal(Buffer.from(image.bytes).toString(), 'hi');
  assert.equal(image.mime, 'image/png');
  assert.equal(calls[0].action, 'get_image');
  assert.equal(calls[0].params.file, 'file-1');

  await provider.media.fetch({
    accountId: 'qq-main',
    segment: {
      type: 'file',
      media: { kind: 'native', native: { platform: 'onebot', connectionId: 'onebot|qq-main', id: 'file-2' } },
    },
  });
  assert.equal(calls[1].action, 'get_file');
});

test('onebot：视频/语音/文件段转 AMS 媒体段', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 501,
    user_id: 42,
    sender: { user_id: 42 },
    message: [
      {
        type: 'video',
        data: {
          file: 'v.mp4',
          file_id: 'vid-1',
          url: 'https://example.com/v.mp4',
          file_size: 2048,
          width: 640,
          height: 480,
          duration: 12,
        },
      },
      { type: 'record', data: { file: 'a.amr', file_id: 'rec-1', file_size: 512, duration: 3 } },
      { type: 'file', data: { file: 'doc.pdf', file_id: 'file-1', name: '报告.pdf', file_size: 4096 } },
    ],
    time: 1762900200,
  });

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'video');
  assert.equal(segments[0].media.kind, 'native');
  assert.equal(segments[0].media.native.id, 'vid-1');
  assert.equal(segments[0].media.size, 2048);
  assert.equal(segments[0].media.width, 640);
  assert.equal(segments[0].media.height, 480);
  assert.equal(segments[0].media.durationMs, 12000);

  assert.equal(segments[1].type, 'audio');
  assert.equal(segments[1].audioKind, 'voice');
  assert.equal(segments[1].media.kind, 'native');
  assert.equal(segments[1].media.native.id, 'rec-1');
  assert.equal(segments[1].media.durationMs, 3000);

  assert.equal(segments[2].type, 'file');
  assert.equal(segments[2].filename, '报告.pdf');
  assert.equal(segments[2].media.kind, 'native');
  assert.equal(segments[2].media.native.id, 'file-1');
  assert.equal(segments[2].media.size, 4096);

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：位置/分享/JSON/XML 段转 AMS', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'group',
    message_id: 502,
    group_id: 888,
    user_id: 42,
    sender: { user_id: 42 },
    message: [
      { type: 'location', data: { lat: 39.9042, lon: 116.4074, title: '天安门' } },
      { type: 'share', data: { url: 'https://example.com/news', title: '新闻' } },
      { type: 'json', data: { data: '{"app":"com.tencent.miniapp"}' } },
      { type: 'xml', data: { data: '<msg flag="1"/>' } },
    ],
    time: 1762900201,
  });

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'location');
  assert.equal(segments[0].latitude, 39.9042);
  assert.equal(segments[0].longitude, 116.4074);
  assert.equal(segments[0].title, '天安门');

  assert.equal(segments[1].type, 'link');
  assert.equal(segments[1].url, 'https://example.com/news');
  assert.equal(segments[1].title, '新闻');

  assert.equal(segments[2].type, 'custom');
  assert.equal(segments[2].platform, 'onebot');
  assert.equal(segments[2].schema, 'onebot.json.v1');
  assert.deepEqual(segments[2].payload, { raw: '{"app":"com.tencent.miniapp"}' });
  assert.equal(segments[2].fallbackText, '[JSON 卡片]');

  assert.equal(segments[3].type, 'custom');
  assert.equal(segments[3].schema, 'onebot.xml.v1');
  assert.deepEqual(segments[3].payload, { raw: '<msg flag="1"/>' });

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：未声明段降级为 unsupported', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 503,
    user_id: 42,
    sender: { user_id: 42 },
    message: [
      { type: 'text', data: { text: 'hi' } },
      { type: 'poke', data: { id: '1' } },
    ],
    time: 1762900202,
  });

  assert.equal(messages[0].segments[0].type, 'text');
  assert.equal(messages[0].segments[1].type, 'unsupported');
  assert.equal(messages[0].segments[1].nativeType, 'poke');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：出站视频/语音/文件段映射为 OneBot 媒体段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9101 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'dm', id: 42 },
    {
      segments: [
        {
          type: 'video',
          media: {
            kind: 'url',
            url: 'https://example.com/v.mp4',
            mime: 'video/mp4',
            size: 2048,
            width: 640,
            height: 480,
            durationMs: 12000,
          },
        },
        {
          type: 'audio',
          audioKind: 'voice',
          media: {
            kind: 'url',
            url: 'https://example.com/a.amr',
            mime: 'audio/amr',
            size: 512,
            durationMs: 3000,
          },
        },
        {
          type: 'file',
          filename: '报告.pdf',
          media: {
            kind: 'url',
            url: 'https://example.com/doc.pdf',
            mime: 'application/pdf',
            size: 4096,
          },
        },
      ],
      text: '[视频][语音][文件: 报告.pdf]',
    },
  );

  assert.equal(result.ok, true);
  const message = JSON.parse(calls[0].options.body).message;
  assert.deepEqual(message.map((segment) => segment.type), ['video', 'record', 'file']);
  assert.equal(message[0].data.file, 'https://example.com/v.mp4');
  assert.equal(message[1].data.file, 'https://example.com/a.amr');
  assert.equal(message[2].data.file, 'https://example.com/doc.pdf');
  assert.equal(message[2].data.name, '报告.pdf');
});

test('onebot：出站 @全体/表情/位置/链接段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9102 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'group', id: 888 },
    {
      segments: [
        { type: 'mention_all' },
        { type: 'sticker', kind: 'face', id: '12', alt: '[表情]' },
        { type: 'location', latitude: 39.9042, longitude: 116.4074, title: '天安门' },
        { type: 'link', url: 'https://example.com/news', title: '新闻' },
      ],
      text: '@所有人[表情][位置][新闻]',
    },
  );

  assert.equal(result.ok, true);
  const message = JSON.parse(calls[0].options.body).message;
  assert.equal(message[0].type, 'at');
  assert.equal(message[0].data.qq, 'all');
  assert.equal(message[1].type, 'face');
  assert.equal(message[1].data.id, '12');
  assert.equal(message[2].type, 'location');
  assert.equal(message[2].data.lat, '39.9042');
  assert.equal(message[2].data.lon, '116.4074');
  assert.equal(message[2].data.title, '天安门');
  assert.equal(message[3].type, 'share');
  assert.equal(message[3].data.url, 'https://example.com/news');
  assert.equal(message[3].data.title, '新闻');
});

test('onebot：出站 JSON/XML 卡片段', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ status: 'ok', data: { message_id: 9103 } }) };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'dm', id: 42 },
    {
      segments: [
        {
          type: 'custom',
          platform: 'onebot',
          schema: 'onebot.json.v1',
          description: 'OneBot JSON 卡片消息',
          payload: { app: 'com.tencent.miniapp' },
          fallbackText: '[JSON 卡片]',
        },
        {
          type: 'custom',
          platform: 'onebot',
          schema: 'onebot.xml.v1',
          description: 'OneBot XML 卡片消息',
          payload: { raw: '<msg flag="1"/>' },
          fallbackText: '[XML 卡片]',
        },
      ],
      text: '[JSON 卡片][XML 卡片]',
    },
  );

  assert.equal(result.ok, true);
  const message = JSON.parse(calls[0].options.body).message;
  assert.equal(message[0].type, 'json');
  assert.deepEqual(message[0].data.data, { app: 'com.tencent.miniapp' });
  assert.equal(message[1].type, 'xml');
  assert.deepEqual(message[1].data.data, { raw: '<msg flag="1"/>' });
});

test('onebot：OneBot 12 视频/语音/音频/文件/位置/全体入站', async () => {
  const { hub, messages } = setup({ accounts: [{ ...ACCOUNT, version: 12 }] });
  const { result, socket } = await connect(hub);

  socket.emit({
    type: 'message',
    detail_type: 'group',
    message_id: 'm-12-1',
    group_id: '888',
    user_id: '42',
    self: { platform: 'qq', user_id: '999' },
    alt_message: '[视频][语音][音乐][文件][位置]@所有人',
    message: [
      {
        type: 'video',
        data: {
          file_id: 'vid-9',
          url: 'https://example.com/v.mp4',
          file_size: 2048,
          width: 640,
          height: 480,
          duration: 5,
        },
      },
      { type: 'voice', data: { file_id: 'voice-9', file_size: 100, duration: 2 } },
      { type: 'audio', data: { file_id: 'audio-9', file_size: 200, duration: 30 } },
      { type: 'file', data: { file_id: 'file-9', file_name: 'a.pdf', file_size: 300 } },
      { type: 'location', data: { latitude: 31.2, longitude: 121.5, title: '上海', content: '地址' } },
      { type: 'mention_all', data: {} },
    ],
    time: 1762900203,
  });

  const segments = messages[0].segments;
  assert.equal(segments[0].type, 'video');
  assert.equal(segments[0].media.kind, 'native');
  assert.equal(segments[0].media.native.id, 'vid-9');
  assert.equal(segments[0].media.durationMs, 5000);

  assert.equal(segments[1].type, 'audio');
  assert.equal(segments[1].audioKind, 'voice');
  assert.equal(segments[1].media.native.id, 'voice-9');

  assert.equal(segments[2].type, 'audio');
  assert.equal(segments[2].audioKind, 'music');
  assert.equal(segments[2].media.native.id, 'audio-9');

  assert.equal(segments[3].type, 'file');
  assert.equal(segments[3].filename, 'a.pdf');
  assert.equal(segments[3].media.native.id, 'file-9');

  assert.equal(segments[4].type, 'location');
  assert.equal(segments[4].latitude, 31.2);
  assert.equal(segments[4].longitude, 121.5);
  assert.equal(segments[4].title, '上海');
  assert.equal(segments[4].address, '地址');

  assert.equal(segments[5].type, 'mention_all');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});

test('onebot：OneBot 12 出站 @全体/视频/语音/音乐/文件/位置', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { status: 'ok', retcode: 0, data: { message_id: 'm-12-2' }, message: '' };
      },
    };
  };
  const { hub } = setup({ accounts: [{ ...ACCOUNT, version: 12 }], fetchImpl });

  const native = (id) => ({
    kind: 'native',
    native: { platform: 'onebot', connectionId: 'onebot|qq-main', id },
  });

  const result = await hub.send(
    'onebot',
    'qq-main',
    { messageType: 'group', id: 888 },
    {
      segments: [
        { type: 'mention_all' },
        { type: 'video', media: { ...native('vid-1'), mime: 'video/mp4', size: 1, width: 1, height: 1, durationMs: 1000 } },
        { type: 'audio', audioKind: 'voice', media: { ...native('voice-1'), mime: 'audio/amr', size: 1, durationMs: 1000 } },
        { type: 'audio', audioKind: 'music', media: { ...native('audio-1'), mime: 'audio/mpeg', size: 1, durationMs: 1000 } },
        { type: 'file', filename: 'x.pdf', media: { ...native('file-1'), mime: 'application/pdf', size: 1 } },
        { type: 'location', latitude: 1, longitude: 2, title: 't' },
      ],
      text: '@所有人[视频][语音][音乐][文件][位置]',
    },
  );

  assert.equal(result.ok, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.action, 'send_message');
  assert.equal(body.params.detail_type, 'group');
  const message = body.params.message;
  assert.deepEqual(message.map((segment) => segment.type), [
    'mention_all', 'video', 'voice', 'audio', 'file', 'location',
  ]);
  assert.equal(message[1].data.file_id, 'vid-1');
  assert.equal(message[2].data.file_id, 'voice-1');
  assert.equal(message[3].data.file_id, 'audio-1');
  assert.equal(message[4].data.file_id, 'file-1');
  assert.equal(message[4].data.file_name, 'x.pdf');
  assert.deepEqual(message[5].data, { latitude: 1, longitude: 2, title: 't' });
});
