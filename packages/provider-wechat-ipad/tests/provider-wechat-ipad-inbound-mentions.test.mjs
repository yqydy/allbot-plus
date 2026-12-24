import test from 'node:test';
import assert from 'node:assert/strict';

import { toDraft } from '../src/inbound-mapper.js';

test('wechat_ipad：群聊文本中的 @昵称 解析为 mention 段', () => {
  const draft = toDraft({
    msg_id: 'm-1',
    new_msg_id: 2,
    msg_type: 1,
    from_user_name: { str: '123@chatroom' },
    to_user_name: { str: 'wxid_self' },
    content: { str: 'wxid_a:\n@氧气邮递员 你好' },
    create_time: 1763600000,
  }, { selfWxid: 'wxid_self' });

  assert.deepEqual(draft.segments, [
    { type: 'mention', name: '氧气邮递员' },
    { type: 'text', text: ' 你好' },
  ]);
});

test('wechat_ipad：群聊 push_content 提取发送者昵称', () => {
  const draft = toDraft({
    msg_id: 'm-3',
    new_msg_id: 4,
    msg_type: 1,
    from_user_name: { str: '123@chatroom' },
    to_user_name: { str: 'wxid_self' },
    content: { str: 'wxid_a:\n@氧气邮递员 你好' },
    push_content: { str: '张三 : @氧气邮递员 你好' },
    create_time: 1763600002,
  }, { selfWxid: 'wxid_self' });

  assert.equal(draft.sender.id, 'wxid_a');
  assert.equal(draft.sender.name, '张三');
});

test('wechat_ipad：群聊文本中的 @所有人 解析为 mention_all', () => {
  const draft = toDraft({
    msg_id: 'm-2',
    new_msg_id: 3,
    msg_type: 1,
    from_user_name: { str: '123@chatroom' },
    to_user_name: { str: 'wxid_self' },
    content: { str: 'wxid_a:\n@所有人 大家好' },
    create_time: 1763600001,
  }, { selfWxid: 'wxid_self' });

  assert.deepEqual(draft.segments, [
    { type: 'mention_all' },
    { type: 'text', text: ' 大家好' },
  ]);
});
