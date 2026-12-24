// 导出消息 → AMS 草稿的纯函数测试：不碰网络、不启动容器。
import test from 'node:test';
import assert from 'node:assert/strict';

import { mapExportMessage } from '../src/mapper.js';

const DM_CHAT = { chat_id: 'wxid_friend', name: '张三', is_group: false };
const GROUP_CHAT = { chat_id: '123456789@chatroom', name: '项目群', is_group: true };

function messageOf(overrides = {}) {
  return {
    local_id: '101',
    server_id: '1740000000000000001',
    timestamp: '1763600000',
    type: 'text',
    sender: '张三',
    sender_id: 'wxid_friend',
    is_self: false,
    text: '你好',
    ...overrides,
  };
}

test('文本单聊：dm、text 段、nativeMessageId=server_id', () => {
  const message = messageOf();
  const result = mapExportMessage(DM_CHAT, message);

  assert.equal(result.ok, true);
  const { draft } = result;
  assert.equal(draft.messageId, '1740000000000000001');
  assert.equal(draft.nativeMessageId, '1740000000000000001');
  assert.equal(draft.messageType, 'dm');
  assert.equal(draft.sessionId, 'wxid_friend');
  assert.deepEqual(draft.sender, { id: 'wxid_friend', name: '张三' });
  assert.deepEqual(draft.segments, [{ type: 'text', text: '你好' }]);
  assert.equal(draft.segmentsFormat, 'ams');
  assert.equal(draft.direction, 'inbound');
  assert.equal(draft.isSelf, false);
  assert.equal(draft.threadId, null);
  assert.equal(draft.timestamp, new Date(1763600000 * 1000).toISOString());
  assert.equal(draft.raw, message);
});

test('群聊 @chatroom：messageType=group，sender 用 sender_id', () => {
  const message = messageOf({
    server_id: '2002',
    sender: '李四',
    sender_id: 'wxid_member',
    text: '收到',
  });
  const result = mapExportMessage(GROUP_CHAT, message);

  assert.equal(result.ok, true);
  assert.equal(result.draft.messageType, 'group');
  assert.equal(result.draft.sessionId, '123456789@chatroom');
  assert.deepEqual(result.draft.sender, { id: 'wxid_member', name: '李四' });
});

test('19 位 server_id 全程保持字符串，不被转成 Number', () => {
  const serverId = '1740000000000000001';
  const result = mapExportMessage(DM_CHAT, messageOf({ server_id: serverId }));

  assert.equal(result.ok, true);
  assert.equal(typeof result.draft.messageId, 'string');
  assert.equal(typeof result.draft.nativeMessageId, 'string');
  assert.equal(result.draft.messageId, serverId);
  assert.notEqual(result.draft.messageId, '1740000000000000000');
});

test('is_self=true 默认跳过；includeSelf=true 时作为 outbound 展示', () => {
  const message = messageOf({ is_self: true, sender: '我', sender_id: 'wxid_self' });

  const skipped = mapExportMessage(DM_CHAT, message);
  assert.equal(skipped.ok, false);
  assert.equal(skipped.code, 'SELF_MESSAGE');

  const shown = mapExportMessage(DM_CHAT, message, { includeSelf: true });
  assert.equal(shown.ok, true);
  assert.equal(shown.draft.isSelf, true);
  assert.equal(shown.draft.direction, 'outbound');
  assert.deepEqual(shown.draft.sender, { id: 'wxid_self', name: '我' });
});

test('server_id 缺失、空串或 0 时拒收，code=MISSING_MESSAGE_ID', () => {
  for (const serverId of [undefined, null, '', '0', 0, '   ']) {
    const result = mapExportMessage(DM_CHAT, messageOf({ server_id: serverId }));
    assert.equal(result.ok, false, `server_id=${String(serverId)} 应被拒收`);
    assert.equal(result.code, 'MISSING_MESSAGE_ID');
    assert.equal(typeof result.detail, 'string');
  }
});

test('非文本消息映射为 unsupported 段，summary 与实际类型一致', () => {
  const cases = [
    ['image', 'image', '[图片]'],
    ['voice', 'voice', '[语音]'],
    ['video', 'video', '[视频]'],
    ['file', 'file', '[文件]'],
    ['link', 'link', '[链接]'],
    ['card', 'card', '[卡片]'],
  ];

  for (const [type, nativeType, summary] of cases) {
    const result = mapExportMessage(DM_CHAT, messageOf({ type, text: '' }));
    assert.equal(result.ok, true, `${type} 应生成草稿`);
    assert.deepEqual(result.draft.segments, [{ type: 'unsupported', nativeType, summary }]);
  }
});

test('app 消息按 sub_type 区分文件与链接', () => {
  const file = mapExportMessage(DM_CHAT, messageOf({ type: 'app', sub_type: '6' }));
  assert.deepEqual(file.draft.segments, [{ type: 'unsupported', nativeType: 'file', summary: '[文件]' }]);

  const link = mapExportMessage(DM_CHAT, messageOf({ type: 'app', sub_type: '5' }));
  assert.deepEqual(link.draft.segments, [{ type: 'unsupported', nativeType: 'link', summary: '[链接]' }]);

  const card = mapExportMessage(DM_CHAT, messageOf({ type: 'app', sub_type: '33' }));
  assert.deepEqual(card.draft.segments, [{ type: 'unsupported', nativeType: 'card', summary: '[卡片]' }]);
});

test('system 消息映射为 text；正文为空时用「系统消息」', () => {
  const withText = mapExportMessage(DM_CHAT, messageOf({ type: 'system', text: '对方已添加你为好友' }));
  assert.deepEqual(withText.draft.segments, [{ type: 'text', text: '对方已添加你为好友' }]);

  const empty = mapExportMessage(DM_CHAT, messageOf({ type: 'system', text: '' }));
  assert.deepEqual(empty.draft.segments, [{ type: 'text', text: '系统消息' }]);
});

test('正文兼容导出 API 的 text 与假服务的 content 字段', () => {
  const withText = mapExportMessage(DM_CHAT, messageOf({ text: '来自 text' }));
  assert.deepEqual(withText.draft.segments, [{ type: 'text', text: '来自 text' }]);

  const { text: _text, ...withoutText } = messageOf({ content: '来自 content' });
  const withContent = mapExportMessage(DM_CHAT, withoutText);
  assert.deepEqual(withContent.draft.segments, [{ type: 'text', text: '来自 content' }]);
});

test('数字 type 兼容导出 DB 的低 32 位类型码', () => {
  const text = mapExportMessage(DM_CHAT, messageOf({ type: 1 }));
  assert.deepEqual(text.draft.segments, [{ type: 'text', text: '你好' }]);

  const image = mapExportMessage(DM_CHAT, messageOf({ type: 3, text: '' }));
  assert.deepEqual(image.draft.segments, [{ type: 'unsupported', nativeType: 'image', summary: '[图片]' }]);
});

test('缺少 chat_id 时拒绝而不是生成错误会话', () => {
  const result = mapExportMessage({ name: '坏会话' }, messageOf());
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVALID_CHAT');
});
