import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { createOnebotProviders } from '../index.js';
import { FakeWebSocket } from './fake-websocket.mjs';

const ACCOUNT = {
  id: 'qq-main',
  wsUrl: 'ws://127.0.0.1:3001',
  httpUrl: 'http://127.0.0.1:3000',
};

function setup() {
  FakeWebSocket.instances = [];
  const provider = createOnebotProviders({ accounts: [ACCOUNT] }, { WebSocketImpl: FakeWebSocket })[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((message) => messages.push(message));
  return { provider, hub, messages };
}

async function connect(hub) {
  const result = hub.startChannel('onebot', 'qq-main');
  assert.equal(result.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  return { result, socket: FakeWebSocket.instances[0] };
}

test('onebot：图片没有 file id 时才回退 url', async () => {
  const { hub, messages } = setup();
  const { result, socket } = await connect(hub);

  socket.emit({
    post_type: 'message',
    message_type: 'private',
    message_id: 106,
    user_id: 42,
    sender: { user_id: 42 },
    message: [
      { type: 'image', data: { file: '', url: 'https://example.com/b.png' } },
    ],
    time: 1762900005,
  });

  assert.equal(messages[0].segments[0].media.kind, 'url');
  assert.equal(messages[0].segments[0].media.url, 'https://example.com/b.png');

  hub.stopChannel('onebot', 'qq-main');
  await result.promise;
});
