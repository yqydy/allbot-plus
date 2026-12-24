import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeEntry,
  historyDraftOf,
  rememberSentMessageId,
  sessionIdsOf,
  sessionIdsOfFrame,
} from '../src/taobao-im.js';

const CID = '100001.1-200002.1#11001';
const CID2 = '100001.1-300003.1#11001';

test('taobao wake：decodeEntry 支持 JSON 与 base64 JSON', () => {
  assert.deepEqual(decodeEntry(JSON.stringify({ hello: 'world' })), { hello: 'world' });
  assert.deepEqual(
    decodeEntry(Buffer.from(JSON.stringify({ sessionId: CID }), 'utf8').toString('base64')),
    { sessionId: CID },
  );
  assert.equal(decodeEntry('不是 JSON'), null);
  assert.equal(decodeEntry(null), null);
});

test('taobao wake：sessionIdsOf 从嵌套对象/字符串里提取会话 ID', () => {
  const ids = sessionIdsOf({
    sessionId: CID,
    operation: { content: { text: `会话 ${CID2}` } },
    list: [CID, CID],
  });
  assert.deepEqual(ids.sort(), [CID, CID2].sort());
  assert.deepEqual(sessionIdsOf({ nothing: true }), []);
});

test('taobao wake：sessionIdsOfFrame 解析 syncPushPackage 的 JSON 与 base64 载荷', () => {
  const frame = {
    body: {
      syncPushPackage: {
        data: [
          { data: JSON.stringify({ sessionId: CID }) },
          { data: Buffer.from(JSON.stringify({ operation: { content: { sessionArouse: { sessionArouseInfo: { sessionId: CID2 } } } } }), 'utf8').toString('base64') },
        ],
      },
    },
  };
  assert.deepEqual(sessionIdsOfFrame(frame).sort(), [CID, CID2].sort());
});

test('taobao wake：sessionIdsOfFrame 也能从帧头/明文里找到会话 ID', () => {
  const frame = { headers: { sid: CID }, body: { other: CID2 } };
  assert.deepEqual(sessionIdsOfFrame(frame).sort(), [CID, CID2].sort());
});

test('taobao wake：加密推送经 decrypt 后提取会话 ID', () => {
  const frame = { body: { syncPushPackage: { data: [{ data: 'ENCRYPTED' }] } } };
  const decrypt = (value) => {
    assert.equal(value, 'ENCRYPTED');
    return JSON.stringify({ sessionId: CID });
  };
  assert.deepEqual(sessionIdsOfFrame(frame, decrypt), [CID]);
  assert.deepEqual(sessionIdsOfFrame(frame, () => { throw new Error('bad'); }), []);
});

test('taobao wake：历史里自己发的消息作为 outbound 入库，AllBot 已发送的跳过', () => {
  const self = '2223185995407';
  const peer = { id: '4410000000001.PNM', from: { id: '1110000001' }, text: '你好' };
  assert.equal(historyDraftOf(peer, self), peer);

  const selfMessage = { id: '4410000000002.PNM', from: { id: self }, text: '在吗' };
  assert.deepEqual(historyDraftOf(selfMessage, self), { ...selfMessage, isSelf: true });

  rememberSentMessageId('4410000000002.PNM');
  assert.equal(historyDraftOf(selfMessage, self), null);

  const noId = { from: { id: self }, text: '缺 id' };
  assert.equal(historyDraftOf(noId, self), null);
});
