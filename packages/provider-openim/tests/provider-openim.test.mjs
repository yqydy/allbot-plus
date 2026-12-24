import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHub } from '../../core/index.js';
import { createOpenimProviders } from '../index.js';

const ACCOUNT = {
  id: 'openim-main',
  userId: 'allbot',
  token: 'token-1',
  nickname: 'AllBot',
};

function setup({
  accounts = [ACCOUNT],
  fetchImpl = async () => { throw new Error('不应调用 HTTP'); },
  config = {},
} = {}) {
  const provider = createOpenimProviders({
    apiUrl: 'http://127.0.0.1:10002',
    webhook: { host: '127.0.0.1', port: 0, path: '/openim/secret' },
    accounts,
    ...config,
  }, { fetchImpl })[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function waitForInboundAddress(provider, accountId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const address = provider.inbound.address(accountId);
    if (address?.port) return address;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('OpenIM webhook 未在预期时间内启动');
}

async function postCallback(provider, command, payload) {
  const address = await waitForInboundAddress(provider, 'openim-main');
  return fetch(`http://127.0.0.1:${address.port}/openim/secret/${command}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

test('openim：群聊 directory 读取成员', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({
        errCode: 0,
        data: { members: [{ userID: 'u1', nickname: '张三' }, { userID: 'u2' }] },
      }),
    };
  };
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list('openim-main', {
    messageType: 'group',
    id: 'group-1',
  });
  assert.deepEqual(directory.users, [
    { id: 'u1', name: '张三' },
    { id: 'u2', name: 'u2' },
  ]);
  assert.deepEqual(directory.roles, []);
  assert.deepEqual(directory.special, ['all']);
  assert.equal(calls[0].url, 'http://127.0.0.1:10002/group/get_group_member_list');
  assert.deepEqual(calls[0].body, {
    groupID: 'group-1',
    pagination: { pageNumber: 1, showNumber: 100 },
  });
});

test('openim：成员目录分页合并', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    const page = body.pagination.pageNumber;
    const members = page === 1
      ? Array.from({ length: 100 }, (_, index) => ({ userID: `u${index}` }))
      : [{ userID: 'u100', nickname: '最后一位' }];
    return {
      ok: true,
      json: async () => ({ errCode: 0, data: { members } }),
    };
  };
  const { provider } = setup({ fetchImpl });

  const directory = await provider.directory.list('openim-main', {
    messageType: 'group',
    id: 'group-1',
  });
  assert.equal(directory.users.length, 101);
  assert.equal(directory.users[100].name, '最后一位');
  assert.deepEqual(calls.map((body) => body.pagination.pageNumber), [1, 2]);
  assert.equal(directory.truncated, undefined);
});

test('openim：私聊 directory 为空', async () => {
  const { provider } = setup({});
  const directory = await provider.directory.list('openim-main', {
    messageType: 'dm',
    id: 'u1',
  });
  assert.deepEqual(directory, { users: [], roles: [], special: [] });
});

test('openim：单聊文本回调转 AMS', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  const response = await postCallback(provider, 'callbackAfterSendSingleMsgCommand', {
    sendID: 'u1',
    recvID: 'allbot',
    sessionType: 1,
    serverMsgID: 's1',
    clientMsgID: 'c1',
    contentType: 101,
    content: '{"content":"你好"}',
    sendTime: 1762900000000,
    senderNickname: '小明',
    msgFrom: 100,
  });

  assert.equal(response.status, 200);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, 'dm');
  assert.equal(messages[0].sessionId, 'u1');
  assert.equal(messages[0].messageStr, '你好');
  assert.equal(messages[0].sender.id, 'u1');
  assert.equal(messages[0].sender.name, '小明');
  assert.equal(messages[0].direction, 'inbound');
  assert.equal(messages[0].isSelf, false);

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：群聊图片回调转 AMS', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendGroupMsgCommand', {
    sendID: 'u1',
    groupID: 'g1',
    sessionType: 3,
    serverMsgID: 's2',
    clientMsgID: 'c2',
    contentType: 102,
    content: JSON.stringify({
      sourcePicture: {
        uuid: 'p1', type: 'image/png', size: 1024, width: 10, height: 20, url: 'https://example.com/a.png',
      },
      bigPicture: {
        uuid: 'p1', type: 'image/png', size: 2048, width: 10, height: 20, url: 'https://example.com/big.png',
      },
      snapshotPicture: {
        uuid: 'p1', type: 'image/png', size: 256, width: 5, height: 10, url: 'https://example.com/thumb.png',
      },
    }),
    sendTime: 1762900000001,
    senderNickname: '小明',
    msgFrom: 100,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageType, 'group');
  assert.equal(messages[0].sessionId, 'g1');
  assert.equal(messages[0].segments[0].type, 'image');
  assert.equal(messages[0].segments[0].media.kind, 'url');
  assert.equal(messages[0].segments[0].media.url, 'https://example.com/a.png');
  assert.equal(messages[0].segments[0].media.mime, 'image/png');
  assert.equal(messages[0].segments[0].media.size, 1024);
  assert.equal(messages[0].segments[0].media.width, 10);
  assert.equal(messages[0].segments[0].media.height, 20);
  assert.equal(messages[0].segments[0].media.thumbnail.url, 'https://example.com/thumb.png');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：自发单聊回显标记 outbound 且会话取对方', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', {
    sendID: 'allbot',
    recvID: 'u1',
    sessionType: 1,
    serverMsgID: 's3',
    clientMsgID: 'c3',
    contentType: 101,
    content: '{"content":"已收到"}',
    sendTime: 1762900000002,
    senderNickname: 'AllBot',
    msgFrom: 100,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].sessionId, 'u1');
  assert.equal(messages[0].direction, 'outbound');
  assert.equal(messages[0].isSelf, true);

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：自定义消息转 custom 段并保留 schema', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', {
    sendID: 'u1',
    recvID: 'allbot',
    sessionType: 1,
    serverMsgID: 's4',
    clientMsgID: 'c4',
    contentType: 110,
    content: JSON.stringify({
      data: '{"productId":"1"}',
      description: '商品卡片',
      extension: '{"schema":"demo.product.v1"}',
    }),
    sendTime: 1762900000003,
    senderNickname: '小明',
    msgFrom: 100,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].segments[0].type, 'custom');
  assert.equal(messages[0].segments[0].platform, 'openim');
  assert.equal(messages[0].segments[0].schema, 'demo.product.v1');
  assert.equal(messages[0].segments[0].description, '商品卡片');
  assert.equal(messages[0].segments[0].payload.productId, '1');
  assert.equal(messages[0].segments[0].fallbackText, '商品卡片');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：@ 消息使用 webhook 顶层 atUserList', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', {
    sendID: 'u1',
    recvID: 'allbot',
    sessionType: 1,
    serverMsgID: 's8',
    clientMsgID: 'c8',
    contentType: 106,
    content: '{"text":"@小明 你好"}',
    atUserList: ['u2'],
    sendTime: 1762900000005,
    senderNickname: '小明',
    msgFrom: 100,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].segments[0].type, 'text');
  assert.equal(messages[0].segments[1].type, 'mention');
  assert.equal(messages[0].segments[1].nativeId, 'u2');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：引用消息映射 replyTo', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', {
    sendID: 'u1',
    recvID: 'allbot',
    sessionType: 1,
    serverMsgID: 's9',
    clientMsgID: 'c9',
    contentType: 114,
    content: JSON.stringify({
      text: '收到',
      quoteMessage: { serverMsgID: 's1', clientMsgID: 'c1' },
    }),
    sendTime: 1762900000006,
    senderNickname: '小明',
    msgFrom: 100,
  });

  assert.equal(messages.length, 1);
  assert.equal(messages[0].replyTo.nativeMessageId, 's1');
  assert.equal(messages[0].replyTo.fallbackText, undefined);
  assert.equal(messages[0].messageStr, '收到');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：出站文本调用 send_msg', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          errCode: 0,
          errMsg: '',
          errDlt: '',
          data: { serverMsgID: 's5', clientMsgID: 'c5', sendTime: 1762900000004 },
        };
      },
    };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('openim', 'openim-main', { messageType: 'dm', id: 'u1' }, { text: 'hi' });

  assert.equal(result.ok, true);
  assert.equal(result.platformMessageId, 's5');
  assert.equal(calls[0].url, 'http://127.0.0.1:10002/msg/send_msg');
  assert.equal(calls[0].options.headers.token, 'token-1');
  assert.ok(calls[0].options.headers.operationID, 'send_msg 必须带 operationID');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.sendID, 'allbot');
  assert.equal(body.recvID, 'u1');
  assert.equal(body.sessionType, 1);
  assert.equal(body.contentType, 101);
  assert.deepEqual(body.content, { content: 'hi' });
});

test('openim：出站群图片映射 contentType 102', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { errCode: 0, data: { serverMsgID: 's6', clientMsgID: 'c6' } };
      },
    };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'openim',
    'openim-main',
    { messageType: 'group', id: 'g1' },
    {
      segments: [{
        type: 'image',
        media: {
          kind: 'url',
          url: 'https://example.com/a.png',
          mime: 'image/png',
          size: 1024,
          width: 10,
          height: 20,
        },
      }],
      text: '[图片]',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.sessionType, 3);
  assert.equal(body.groupID, 'g1');
  assert.equal(body.contentType, 102);
  assert.equal(body.content.sourcePicture.url, 'https://example.com/a.png');
  assert.equal(body.content.sourcePicture.type, 'image/png');
  assert.equal(body.content.sourcePicture.width, 10);
  assert.equal(body.content.sourcePicture.height, 20);
});

test('openim：出站引用映射 contentType 114', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { errCode: 0, data: { serverMsgID: 's10', clientMsgID: 'c10' } };
      },
    };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'openim',
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{ type: 'text', text: '收到' }],
      text: '收到',
      replyTo: { messageId: 's1', nativeMessageId: 's1', mode: 'quote' },
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 114);
  assert.equal(body.content.text, '收到');
  assert.equal(body.content.quoteMessage.serverMsgID, 's1');
});

test('openim：出站引用段编码为文本引用块', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          errCode: 0,
          errMsg: '',
          errDlt: '',
          data: { serverMsgID: 's6', clientMsgID: 'c6', sendTime: 1762900000005 },
        };
      },
    };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send('openim', 'openim-main', { messageType: 'dm', id: 'u1' }, {
    segments: [
      {
        type: 'custom',
        platform: 'openim',
        schema: 'openim.quote.v1',
        description: '引用消息',
        payload: { senderName: '张三', text: '原文' },
        fallbackText: '「引用 张三」原文',
      },
    ],
    text: '',
  });

  assert.equal(result.ok, true);
  const sendCall = calls.find((call) => call.url.includes('/msg/send_msg'));
  const body = JSON.parse(sendCall.options.body);
  assert.equal(body.contentType, 101);
  assert.equal(body.content.content, '「引用 张三」原文');
});

test('openim：出站 @ 映射 contentType 106', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { errCode: 0, data: { serverMsgID: 's11', clientMsgID: 'c11' } };
      },
    };
  };
  const { hub } = setup({ fetchImpl });

  const result = await hub.send(
    'openim',
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{ type: 'mention', nativeId: 'u2' }, { type: 'text', text: ' 你好' }],
      text: '@u2 你好',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 106);
  assert.equal(body.content.text, '@u2 你好');
  assert.deepEqual(body.content.atUserList, ['u2']);
});

test('openim：native 媒体出站返回 MEDIA_UNRESOLVED', async () => {
  const { hub } = setup();
  const result = await hub.send(
    'openim',
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{
        type: 'image',
        media: {
          kind: 'native',
          native: { platform: 'openim', connectionId: 'openim|openim-main', id: 'uuid-1' },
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
  assert.equal(result.code, 'MEDIA_UNRESOLVED');
});

test('openim：卡片出站返回 UNSUPPORTED_SEGMENT', async () => {
  const { hub } = setup();
  const result = await hub.send(
    'openim',
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{ type: 'card', fallbackText: '卡片', blocks: [], actions: [] }],
      text: '卡片',
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.code, 'UNSUPPORTED_SEGMENT');
});

test('openim：状态探测调用用户信息接口', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { errCode: 0, data: { userID: 'allbot', nickname: 'AllBot' } };
      },
    };
  };
  const { provider } = setup({ fetchImpl });

  const status = await provider.accounts.status('openim-main');
  assert.equal(status.state, 'online');
  assert.match(status.detail, /allbot/);
  assert.equal(calls[0].url, 'http://127.0.0.1:10002/user/get_users_info');
  assert.ok(calls[0].options.headers.operationID, '状态探测必须带 operationID');
  assert.deepEqual(JSON.parse(calls[0].options.body), { userIDs: ['allbot'] });
});

test('openim：seq 回补拉取漏掉的消息', async () => {
  const calls = [];
  const state = { newest: 5, pulled: [] };
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith('/msg/newest_seq')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { errCode: 0, data: { maxSeqs: { si_allbot_u1: state.newest } } };
        },
      };
    }
    if (url.endsWith('/msg/pull_msg_by_seq')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            errCode: 0,
            data: {
              msgs: {
                si_allbot_u1: {
                  Msgs: state.pulled.map((message) => ({
                    ...message,
                    content: Buffer.from(message.content, 'utf8').toString('base64'),
                  })),
                },
              },
            },
          };
        },
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  const { provider, hub, messages } = setup({
    fetchImpl,
    config: { seqPollMs: 0, seqInitialLookback: 0 },
  });
  const result = hub.startChannel('openim', 'openim-main');

  await provider.inbound.pullNow('openim-main');
  assert.equal(messages.length, 0);

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', {
    sendID: 'u1',
    recvID: 'allbot',
    sessionType: 1,
    serverMsgID: 's5',
    clientMsgID: 'c5',
    contentType: 101,
    content: '{"content":"seq 5"}',
    sendTime: 1762900000500,
    senderNickname: '小明',
    msgFrom: 100,
    seq: 5,
  });
  assert.equal(messages.length, 1);

  state.newest = 7;
  state.pulled = [
    {
      sendID: 'u1', recvID: 'allbot', sessionType: 1, serverMsgID: 's6', clientMsgID: 'c6',
      contentType: 101, content: '{"content":"漏 1"}', sendTime: 1762900001000, seq: 6,
      senderNickname: '小明', msgFrom: 100,
    },
    {
      sendID: 'u1', recvID: 'allbot', sessionType: 1, serverMsgID: 's7', clientMsgID: 'c7',
      contentType: 101, content: '{"content":"漏 2"}', sendTime: 1762900002000, seq: 7,
      senderNickname: '小明', msgFrom: 100,
    },
  ];
  await provider.inbound.pullNow('openim-main');

  assert.equal(messages.length, 3);
  assert.deepEqual(messages.slice(1).map((message) => message.messageStr), ['漏 1', '漏 2']);
  const pull = calls.find((call) => call.url.endsWith('/msg/pull_msg_by_seq'));
  assert.deepEqual(pull.body, {
    userID: 'allbot',
    seqRanges: [{ conversationID: 'si_allbot_u1', begin: 6, end: 7, num: 2 }],
    order: 1,
  });

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：能力声明支持 seq 回补', () => {
  const { provider } = setup();
  assert.equal(provider.capabilities.reliability.eventReplay, true);
  assert.equal(provider.capabilities.reliability.readReceipt, false);
});

test('openim：webhook 错误路径不接收消息', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');
  const address = await waitForInboundAddress(provider, 'openim-main');

  const response = await fetch(`http://127.0.0.1:${address.port}/openim/wrong/callbackAfterSendSingleMsgCommand`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sendID: 'u1', recvID: 'allbot', sessionType: 1, serverMsgID: 's7', contentType: 101, content: '{"content":"不应入库"}' }),
  });

  assert.equal(response.status, 404);
  assert.equal(messages.length, 0);

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

function baseCallback(overrides = {}) {
  return {
    sendID: 'u1',
    recvID: 'allbot',
    sessionType: 1,
    serverMsgID: 's-media',
    clientMsgID: 'c-media',
    sendTime: 1762900001000,
    senderNickname: '小明',
    msgFrom: 100,
    ...overrides,
  };
}

test('openim：语音回调转 audio 段并保留时长', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 103,
    content: JSON.stringify({
      sourceUrl: 'https://example.com/a.amr',
      soundType: 'audio/amr',
      dataSize: 1234,
      duration: 3,
    }),
  }));

  assert.equal(messages.length, 1);
  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'audio');
  assert.equal(segment.audioKind, 'voice');
  assert.equal(segment.media.kind, 'url');
  assert.equal(segment.media.url, 'https://example.com/a.amr');
  assert.equal(segment.media.mime, 'audio/amr');
  assert.equal(segment.media.size, 1234);
  assert.equal(segment.media.durationMs, 3000);

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：视频回调转 video 段并保留封面与尺寸', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 104,
    content: JSON.stringify({
      videoUrl: 'https://example.com/v.mp4',
      videoType: 'video/mp4',
      videoSize: 2048,
      duration: 5,
      snapshotUrl: 'https://example.com/s.jpg',
      snapshotWidth: 1280,
      snapshotHeight: 720,
    }),
  }));

  assert.equal(messages.length, 1);
  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'video');
  assert.equal(segment.media.url, 'https://example.com/v.mp4');
  assert.equal(segment.media.mime, 'video/mp4');
  assert.equal(segment.media.size, 2048);
  assert.equal(segment.media.durationMs, 5000);
  assert.equal(segment.media.width, 1280);
  assert.equal(segment.media.height, 720);
  assert.equal(segment.media.thumbnail.url, 'https://example.com/s.jpg');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：文件回调转 file 段并保留文件名', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 105,
    content: JSON.stringify({
      sourceUrl: 'https://example.com/report.pdf',
      fileType: 'application/pdf',
      fileSize: 3000,
      fileName: 'report.pdf',
    }),
  }));

  assert.equal(messages.length, 1);
  const segment = messages[0].segments[0];
  assert.equal(segment.type, 'file');
  assert.equal(segment.filename, 'report.pdf');
  assert.equal(segment.media.url, 'https://example.com/report.pdf');
  assert.equal(segment.media.mime, 'application/pdf');
  assert.equal(segment.media.size, 3000);
  assert.equal(segment.media.filename, 'report.pdf');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：入站图片 URL 落盘为 uploadId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'allbot-openim-media-'));
  const previous = process.env.ALLBOT_MEDIA_DIR;
  process.env.ALLBOT_MEDIA_DIR = dir;
  const fetchImpl = async (url) => {
    if (String(url) === 'https://example.com/a.png') {
      return {
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        async arrayBuffer() { return Uint8Array.from(Buffer.from('openim-image')).buffer; },
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  try {
    const { provider, hub, messages } = setup({ fetchImpl });
    const result = hub.startChannel('openim', 'openim-main');

    await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
      contentType: 102,
      content: JSON.stringify({
        sourcePicture: {
          uuid: 'p1', type: 'image/png', size: 1024, width: 10, height: 20, url: 'https://example.com/a.png',
        },
      }),
    }));

    assert.equal(messages.length, 1);
    const media = messages[0].segments[0].media;
    assert.equal(media.kind, 'uploadId');
    assert.match(media.uploadId, /^upl_/);
    assert.equal(media.mime, 'image/png');
    assert.equal(media.width, 10);
    assert.equal(media.height, 20);
    assert.equal(existsSync(join(dir, `${media.uploadId}.bin`)), true);

    hub.stopChannel('openim', 'openim-main');
    await result.promise;
  } finally {
    if (previous === undefined) delete process.env.ALLBOT_MEDIA_DIR;
    else process.env.ALLBOT_MEDIA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openim：入站媒体下载失败保留 url 媒体', async () => {
  const fetchImpl = async () => { throw new Error('network down'); };
  const { provider, hub, messages } = setup({ fetchImpl });
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 105,
    content: JSON.stringify({
      sourceUrl: 'https://example.com/report.pdf',
      fileType: 'application/pdf',
      fileSize: 3000,
      fileName: 'report.pdf',
    }),
  }));

  assert.equal(messages.length, 1);
  const segment = messages[0].segments[0];
  assert.equal(segment.media.kind, 'url');
  assert.equal(segment.media.url, 'https://example.com/report.pdf');
  assert.equal(segment.filename, 'report.pdf');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：位置回调转 location 段', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 109,
    content: JSON.stringify({ latitude: 31.23, longitude: 121.47, description: '上海' }),
  }));

  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].segments[0], {
    type: 'location',
    latitude: 31.23,
    longitude: 121.47,
    address: '上海',
  });

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：AtAllTag 回调转 mention_all 段', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 106,
    content: JSON.stringify({ text: '@所有人 开会', atUserList: ['AtAllTag', 'u2'] }),
  }));

  assert.equal(messages.length, 1);
  assert.deepEqual(
    messages[0].segments.map((segment) => segment.type),
    ['text', 'mention_all', 'mention'],
  );
  assert.equal(messages[0].segments[2].nativeId, 'u2');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

test('openim：未知 contentType 转 unsupported 段', async () => {
  const { provider, hub, messages } = setup();
  const result = hub.startChannel('openim', 'openim-main');

  await postCallback(provider, 'callbackAfterSendSingleMsgCommand', baseCallback({
    contentType: 118,
    content: '{}',
  }));

  assert.equal(messages.length, 1);
  assert.equal(messages[0].segments[0].type, 'unsupported');
  assert.equal(messages[0].segments[0].nativeType, 'openim.contentType.118');

  hub.stopChannel('openim', 'openim-main');
  await result.promise;
});

function outboundSetup() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      async json() {
        return { errCode: 0, data: { serverMsgID: 's-out', clientMsgID: 'c-out' } };
      },
    };
  };
  return { ...setup({ fetchImpl }), calls };
}

test('openim：出站语音映射 contentType 103', async () => {
  const { provider, calls } = outboundSetup();

  const result = await provider.outbound.send(
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{
        type: 'audio',
        audioKind: 'voice',
        media: {
          kind: 'url',
          url: 'https://example.com/a.amr',
          mime: 'audio/amr',
          size: 1234,
          durationMs: 3000,
        },
      }],
      text: '[语音]',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 103);
  assert.deepEqual(body.content, {
    sourceUrl: 'https://example.com/a.amr',
    duration: 3,
    dataSize: 1234,
    soundType: 'audio/amr',
  });
});

test('openim：出站视频映射 contentType 104', async () => {
  const { provider, calls } = outboundSetup();

  const result = await provider.outbound.send(
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{
        type: 'video',
        media: {
          kind: 'url',
          url: 'https://example.com/v.mp4',
          mime: 'video/mp4',
          size: 2048,
          width: 1280,
          height: 720,
          durationMs: 5000,
          thumbnail: { kind: 'url', url: 'https://example.com/s.jpg' },
        },
      }],
      text: '[视频]',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 104);
  assert.deepEqual(body.content, {
    videoUrl: 'https://example.com/v.mp4',
    videoType: 'video/mp4',
    videoSize: 2048,
    duration: 5,
    snapshotUrl: 'https://example.com/s.jpg',
    snapshotWidth: 1280,
    snapshotHeight: 720,
  });
});

test('openim：出站文件映射 contentType 105', async () => {
  const { provider, calls } = outboundSetup();

  const result = await provider.outbound.send(
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{
        type: 'file',
        filename: 'report.pdf',
        media: {
          kind: 'url',
          url: 'https://example.com/report.pdf',
          mime: 'application/pdf',
          size: 3000,
          filename: 'report.pdf',
        },
      }],
      text: '[文件]',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 105);
  assert.deepEqual(body.content, {
    sourceUrl: 'https://example.com/report.pdf',
    fileName: 'report.pdf',
    fileSize: 3000,
    fileType: 'application/pdf',
  });
});

test('openim：出站位置映射 contentType 109', async () => {
  const { provider, calls } = outboundSetup();

  const result = await provider.outbound.send(
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{ type: 'location', latitude: 31.23, longitude: 121.47, address: '上海' }],
      text: '[位置]',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 109);
  assert.deepEqual(body.content, { latitude: 31.23, longitude: 121.47, description: '上海' });
});

test('openim：出站自定义消息映射 contentType 110', async () => {
  const { provider, calls } = outboundSetup();

  const result = await provider.outbound.send(
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [{
        type: 'custom',
        platform: 'openim',
        schema: 'demo.product.v1',
        description: '商品卡片',
        payload: { productId: '1' },
        fallbackText: '商品卡片',
      }],
      text: '[商品卡片]',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 110);
  assert.equal(body.content.data, '{"productId":"1"}');
  assert.equal(body.content.description, '商品卡片');
  assert.deepEqual(JSON.parse(body.content.extension), { schema: 'demo.product.v1', platform: 'openim' });
});

test('openim：出站 mention_all 映射 AtAllTag', async () => {
  const { provider, calls } = outboundSetup();

  const result = await provider.outbound.send(
    'openim-main',
    { messageType: 'dm', id: 'u1' },
    {
      segments: [
        { type: 'mention_all' },
        { type: 'text', text: ' 开会' },
      ],
      text: '@所有人 开会',
    },
  );

  assert.equal(result.ok, true);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.contentType, 106);
  assert.equal(body.content.text, '@所有人 开会');
  assert.deepEqual(body.content.atUserList, ['AtAllTag']);
});
