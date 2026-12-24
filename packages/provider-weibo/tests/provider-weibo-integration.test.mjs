import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createWeiboProviders } from '../index.js';
import { startWeiboTestServer } from './fake-weibo-server.mjs';

const ACCOUNT = Object.freeze({
  id: 'weibo-main',
  appId: 'app-1',
  appSecret: 'secret-1',
});

function waitFor(check, timeoutMs = 3000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error('等待超时'));
        return;
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('weibo：真实 HTTP token + 真实 WebSocket 收发', { timeout: 10000 }, async (t) => {
  const server = await startWeiboTestServer();
  t.after(() => server.close());

  const provider = createWeiboProviders(
    { accounts: [{ ...ACCOUNT, tokenUrl: server.tokenUrl, wsUrl: server.wsUrl }] },
    {
      logger: { error() {} },
      pingIntervalMs: 100,
      pongTimeoutMs: 1000,
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      sendChunkDelayMs: 1,
    },
  )[0];

  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));

  const started = hub.startChannel('weibo', 'weibo-main');
  await waitFor(() => server.connections.length === 1);
  const connection = server.connections[0];

  assert.deepEqual(server.tokenRequests[0], {
    app_id: 'app-1',
    app_secret: 'secret-1',
  });
  assert.equal(new URL(connection.url).searchParams.get('app_id'), 'app-1');
  assert.equal(new URL(connection.url).searchParams.get('token'), 'tok-1');

  connection.sendText({
    type: 'message',
    payload: {
      messageId: 'real-m-1',
      fromUserId: 'u-real',
      text: '真实 WebSocket 入站',
      timestamp: 1750000000,
    },
  });
  await waitFor(() => messages.length === 1);
  assert.equal(messages[0].messageId, 'real-m-1');
  assert.equal(messages[0].sessionId, 'u-real');
  assert.equal(messages[0].messageStr, '真实 WebSocket 入站');

  const result = await hub.send('weibo', 'weibo-main', { id: 'u-real' }, { text: '真实 WebSocket 出站' });
  assert.equal(result.ok, true);
  await waitFor(() => connection.frames.some((frame) => frame.type === 'send_message'));
  const outbound = connection.frames.find((frame) => frame.type === 'send_message');
  assert.equal(outbound.payload.toUserId, 'u-real');
  assert.equal(outbound.payload.text, '真实 WebSocket 出站');
  assert.equal(outbound.payload.done, true);

  hub.stopChannel('weibo', 'weibo-main');
  await started.promise;
  await waitFor(() => connection.closed === true);
});
