import test from 'node:test';
import assert from 'node:assert/strict';

import { createWechatIpadProviders } from '../index.js';
import { toDraft } from '../src/inbound-mapper.js';
import { createFakeGateway } from './fake-gateway.mjs';

const quiet = { warn() {}, error() {} };

function accountOf(fake) {
  return {
    id: 'ipad-main',
    deviceKey: fake.state.deviceKey,
    gatewayBase: fake.origin,
    selfWxid: fake.state.selfWxid,
    reconnectDelaysMs: [10, 20],
    pullFallbackMs: 0,
  };
}

test('wechat_ipad：群聊 directory 读取成员', async () => {
  const fake = await createFakeGateway({
    memberResponse: {
      Code: 200,
      Data: {
        chatroom_member_list: [
          { UserName: 'wxid_a', NickName: '张三' },
          { userName: 'wxid_b', NicknameInChatroom: '李四' },
        ],
      },
      Text: 'ok',
    },
  });
  try {
    const [provider] = createWechatIpadProviders(
      { accounts: [accountOf(fake)] },
      { logger: quiet },
    );
    const directory = await provider.directory.list('ipad-main', {
      messageType: 'group',
      id: '123@chatroom',
    });
    assert.deepEqual(directory.users, [
      { id: 'wxid_a', name: '张三' },
      { id: 'wxid_b', name: '李四' },
    ]);
    assert.deepEqual(directory.roles, []);
    assert.deepEqual(directory.special, ['all']);
    assert.equal(fake.state.memberRequests[0].ChatRoomId, '123@chatroom');
  } finally {
    await fake.close();
  }
});

test('wechat_ipad：群聊 directory 失败时给出原因', async () => {
  const fake = await createFakeGateway({
    memberResponse: { Code: -2, Data: null, Text: '该链接不存在' },
  });
  try {
    const [provider] = createWechatIpadProviders(
      { accounts: [accountOf(fake)] },
      { logger: quiet },
    );
    const directory = await provider.directory.list('ipad-main', {
      messageType: 'group',
      id: '123@chatroom',
    });
    assert.deepEqual(directory.users, []);
    assert.equal(directory.error, 'DIRECTORY_UNAVAILABLE');
    assert.match(directory.message, /该链接不存在/);
  } finally {
    await fake.close();
  }
});

test('wechat_ipad：出站 mention 编码为 @昵称 + AtUserList', async () => {
  const fake = await createFakeGateway();
  try {
    const [provider] = createWechatIpadProviders(
      { accounts: [accountOf(fake)] },
      { logger: quiet },
    );
    const result = await provider.outbound.send(
      'ipad-main',
      { messageType: 'group', id: '123@chatroom' },
      {
        segments: [
          { type: 'mention', kind: 'user', nativeId: 'wxid_a', name: '张三' },
          { type: 'text', text: ' 你好' },
        ],
        text: '@张三 你好',
      },
    );
    assert.equal(result.ok, true);
    const body = fake.state.textSends[0];
    assert.equal(body.MsgItem[0].AtUserList, 'wxid_a');
    assert.match(body.MsgItem[0].TextContent, /@张三/);
  } finally {
    await fake.close();
  }
});

test('wechat_ipad：mention_all 发送为 @所有人 文本', async () => {
  const fake = await createFakeGateway();
  try {
    const [provider] = createWechatIpadProviders(
      { accounts: [accountOf(fake)] },
      { logger: quiet },
    );
    const result = await provider.outbound.send(
      'ipad-main',
      { messageType: 'group', id: '123@chatroom' },
      {
        segments: [
          { type: 'mention_all' },
          { type: 'text', text: ' 大家好' },
        ],
        text: '@所有人 大家好',
      },
    );
    assert.equal(result.ok, true);
    const body = fake.state.textSends[0];
    assert.match(body.MsgItem[0].TextContent, /@所有人/);
    assert.equal(body.MsgItem[0].AtUserList, undefined);
  } finally {
    await fake.close();
  }
});

test('wechat_ipad：能力声明包含成员目录与 mention', async () => {
  const fake = await createFakeGateway();
  try {
    const [provider] = createWechatIpadProviders(
      { accounts: [accountOf(fake)] },
      { logger: quiet },
    );
    assert.deepEqual(provider.capabilities.mentions, {
      users: true,
      all: true,
      requiresGroup: true,
    });
    assert.ok(provider.capabilities.segments.send.includes('mention'));
    assert.ok(provider.directory?.list);
  } finally {
    await fake.close();
  }
});
