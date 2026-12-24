import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

import { NodeWebSocket } from '../src/node-websocket.js';

function acceptKey(key) {
  return createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
}

function encodeServerFrame(payload, opcode = 0x1, { fin = true } = {}) {
  const data = Buffer.from(payload);
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, data]);
}

function decodeClientFrames(buffer, onFrame) {
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (cursor + 2 > buffer.length) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (cursor + 8 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    if (!masked) throw new Error('客户端帧必须带掩码');
    if (cursor + 4 + length > buffer.length) break;
    const mask = buffer.subarray(cursor, cursor + 4);
    cursor += 4;
    const payload = Buffer.alloc(length);
    for (let i = 0; i < length; i += 1) payload[i] = buffer[cursor + i] ^ mask[i % 4];
    onFrame({ opcode, payload });
    offset = cursor + length;
  }
  return buffer.subarray(offset);
}

async function startServer() {
  const sockets = [];
  const frames = [];
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    sockets.push(socket);
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(request.headers['sec-websocket-key'])}`,
      '',
      '',
    ].join('\r\n'));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      buffer = decodeClientFrames(buffer, (frame) => frames.push(frame));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}`,
    frames,
    socket: () => sockets[0],
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }),
  };
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('NodeWebSocket：握手后 onopen，发送文本帧带掩码', async () => {
  const server = await startServer();
  const socket = new NodeWebSocket(server.url);
  const opened = new Promise((resolve) => { socket.onopen = resolve; });
  await opened;

  socket.send('你好');
  await waitFor(() => server.frames.length === 1);
  assert.equal(server.frames[0].opcode, 0x1);
  assert.equal(server.frames[0].payload.toString('utf8'), '你好');

  socket.close();
  await server.close();
});

test('NodeWebSocket：接收服务端文本与分片', async () => {
  const server = await startServer();
  const socket = new NodeWebSocket(server.url);
  const messages = [];
  socket.onmessage = (event) => messages.push(event.data);
  await new Promise((resolve) => { socket.onopen = resolve; });

  server.socket().write(encodeServerFrame('你好'));
  await waitFor(() => messages.length === 1);
  server.socket().write(encodeServerFrame('分', 0x1, { fin: false }));
  server.socket().write(encodeServerFrame('片', 0x0, { fin: true }));
  await waitFor(() => messages.length === 2);
  assert.deepEqual(messages, ['你好', '分片']);

  socket.close();
  await server.close();
});

test('NodeWebSocket：收到 ping 自动回 pong', async () => {
  const server = await startServer();
  const socket = new NodeWebSocket(server.url);
  await new Promise((resolve) => { socket.onopen = resolve; });

  server.socket().write(encodeServerFrame('ping', 0x9));
  await waitFor(() => server.frames.length === 1);
  assert.equal(server.frames[0].opcode, 0xa);
  assert.equal(server.frames[0].payload.toString('utf8'), 'ping');

  socket.close();
  await server.close();
});

test('NodeWebSocket：close 发送关闭帧并触发 onclose', async () => {
  const server = await startServer();
  const socket = new NodeWebSocket(server.url);
  await new Promise((resolve) => { socket.onopen = resolve; });

  const closed = new Promise((resolve) => { socket.onclose = resolve; });
  socket.close();
  await waitFor(() => server.frames.some((frame) => frame.opcode === 0x8));
  await closed;

  await server.close();
});

test('NodeWebSocket：握手完成前 close 后不再触发 onopen', async () => {
  const sockets = [];
  const server = createServer();
  server.on('upgrade', (request, socket) => {
    sockets.push(socket);
    setTimeout(() => {
      if (socket.destroyed) return;
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(request.headers['sec-websocket-key'])}`,
        '',
        '',
      ].join('\r\n'));
    }, 50);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const socket = new NodeWebSocket(`ws://127.0.0.1:${port}`);
  let opened = false;
  socket.onopen = () => { opened = true; };
  const closed = new Promise((resolve) => { socket.onclose = resolve; });

  socket.close();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(opened, false);
  for (const item of sockets) item.destroy();
  await new Promise((resolve) => server.close(resolve));
});

test('NodeWebSocket：握手失败触发 onerror 与 onclose', async () => {
  const server = createServer((request, response) => {
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const socket = new NodeWebSocket(`ws://127.0.0.1:${port}`);
  let errored = false;
  const closed = new Promise((resolve) => { socket.onclose = resolve; });
  socket.onerror = () => { errored = true; };

  await closed;
  assert.equal(errored, true);
  await new Promise((resolve) => server.close(resolve));
});
