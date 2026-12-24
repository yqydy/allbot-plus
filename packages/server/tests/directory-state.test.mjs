import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyDirectoryResult,
  beginDirectoryRequest,
  eventRefreshTarget,
  stripMentionMarkers,
  takeMentionItems,
} from '../public/directory-state.js';

test('directory-state：旧会话的迟到响应不覆盖新会话', () => {
  const state = { directory: null, directoryFor: null, directorySeq: 0 };
  const first = beginDirectoryRequest(state, 'conv-a');
  const second = beginDirectoryRequest(state, 'conv-b');

  assert.equal(applyDirectoryResult(state, first, { users: [{ id: 'a' }] }), false);
  assert.equal(state.directory, null);
  assert.equal(state.directoryFor, 'conv-b');

  assert.equal(applyDirectoryResult(state, second, { users: [{ id: 'b' }] }), true);
  assert.deepEqual(state.directory, { users: [{ id: 'b' }] });
});

test('directory-state：同一会话的新请求也能压过旧响应', () => {
  const state = { directory: null, directoryFor: null, directorySeq: 0 };
  const first = beginDirectoryRequest(state, 'conv-a');
  const second = beginDirectoryRequest(state, 'conv-a');

  assert.equal(applyDirectoryResult(state, first, { users: [{ id: 'old' }] }), false);
  assert.equal(applyDirectoryResult(state, second, { users: [{ id: 'new' }] }), true);
  assert.deepEqual(state.directory, { users: [{ id: 'new' }] });
});

test('directory-state：清理残留的零宽提及标记', () => {
  assert.equal(stripMentionMarkers('​@张三​ 你好'), '@张三 你好');
  assert.equal(stripMentionMarkers('正常文本'), '正常文本');
  assert.equal(stripMentionMarkers(null), '');
});

test('directory-state：大群渲染按上限截断', () => {
  assert.deepEqual(takeMentionItems([1, 2, 3], 2), [1, 2]);
  assert.deepEqual(takeMentionItems([1, 2], 0), []);
  assert.deepEqual(takeMentionItems(null, 2), []);
});

test('directory-state：SSE 只对消息/命令/连接状态刷新', () => {
  assert.equal(eventRefreshTarget('message.created'), 'conversation');
  assert.equal(eventRefreshTarget('message.deleted'), 'conversation');
  assert.equal(eventRefreshTarget('command.status'), 'conversation');
  assert.equal(eventRefreshTarget('connection.status'), 'accounts');
  assert.equal(eventRefreshTarget('reaction.created'), 'none');
  assert.equal(eventRefreshTarget('platform.event'), 'none');
  assert.equal(eventRefreshTarget(''), 'none');
});
