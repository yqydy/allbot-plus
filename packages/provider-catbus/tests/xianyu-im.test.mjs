import test from 'node:test';
import assert from 'node:assert/strict';

import { decodeEntry, sessionIdOf, wakeTimeOf } from '../src/xianyu-im.js';

const AROUSE = {
  chatType: 1,
  incrementType: 1,
  operation: {
    content: {
      contentType: 8,
      sessionArouse: {
        sessionArouseInfo: { residentFunctions: [], arouseTimeStamp: 1794636484434 },
      },
    },
    sessionInfo: { sessionId: '68900000001' },
  },
  sessionId: '68900000001',
};

test('xianyu 唤醒：base64 JSON 解出 sessionId', () => {
  const encoded = Buffer.from(JSON.stringify(AROUSE), 'utf8').toString('base64');
  const payload = decodeEntry(encoded);
  assert.equal(payload.sessionId, '68900000001');
  assert.equal(sessionIdOf(payload), '68900000001');
  assert.equal(wakeTimeOf(payload), 1794636484434);
});

test('xianyu 唤醒：普通 JSON 状态推送不产生 sessionId', () => {
  const payload = decodeEntry(JSON.stringify({ chatType: 1, sessionId: '123' }));
  assert.equal(payload.sessionId, '123');
  assert.equal(sessionIdOf(payload), '');
});

test('xianyu 唤醒：坏数据返回 null', () => {
  assert.equal(decodeEntry('not-json-not-base64'), null);
});
