import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TAOBAO_SOURCE,
  isTaobaoConversationId,
  isTaobaoItemRef,
  taobaoPlatformMeta,
  taobaoSendError,
  taobaoSendTarget,
} from '../src/taobao.js';

const CONVERSATION = '100001.1-200002.1#11001';

test('taobao：会话 ID 识别带不带 @cntaobao 后缀都可以', () => {
  assert.equal(isTaobaoConversationId(CONVERSATION), true);
  assert.equal(isTaobaoConversationId(`${CONVERSATION}@cntaobao`), true);
  assert.equal(isTaobaoConversationId('654321'), false);
});

test('taobao：商品 ID、淘宝/天猫/tb.cn 链接识别为 --item', () => {
  assert.equal(isTaobaoItemRef('654321'), true);
  assert.equal(isTaobaoItemRef('https://item.taobao.com/item.htm?id=654321'), true);
  assert.equal(isTaobaoItemRef('https://detail.tmall.com/item.htm?id=654321'), true);
  assert.equal(isTaobaoItemRef('https://m.tb.cn/h.abc'), true);
  assert.equal(isTaobaoItemRef('https://example.com/item?id=654321'), false);
  assert.equal(isTaobaoItemRef(CONVERSATION), false);
  assert.equal(isTaobaoItemRef(''), false);
});

test('taobao：会话走 --conversation，商品走 --item', () => {
  assert.deepEqual(taobaoSendTarget(CONVERSATION), { conversation: CONVERSATION });
  assert.deepEqual(taobaoSendTarget('654321'), { item: '654321' });
  assert.deepEqual(taobaoSendTarget(null), { conversation: '' });
});

test('taobao：空目标与视频/文件/链接段提前拒绝', () => {
  const empty = taobaoSendError('', [{ type: 'text', text: 'hi' }]);
  assert.equal(empty?.code, 'INVALID_TARGET');
  assert.equal(empty?.retryable, false);

  for (const type of ['video', 'file', 'link', 'card', 'custom']) {
    const result = taobaoSendError(CONVERSATION, [{ type }]);
    assert.equal(result?.code, 'UNSUPPORTED_SEGMENT', type);
    assert.equal(result?.retryable, false, type);
  }

  assert.equal(taobaoSendError(CONVERSATION, [{ type: 'text' }, { type: 'image' }]), null);
});

test('taobao：能力与上游地址', () => {
  assert.deepEqual(taobaoPlatformMeta.segments.send, ['text', 'image']);
  assert.deepEqual(taobaoPlatformMeta.segments.receive, ['text', 'image', 'custom', 'unsupported']);
  assert.match(taobaoPlatformMeta.loginHint, /cookie/i);
  assert.match(TAOBAO_SOURCE, /github\.com\/cv-cat\/catbus/);
});
