// 零依赖的反向 WebSocket 入站服务：OneBot 协议端主动连过来，AllBot 只收事件。
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD_BYTES = 1024 * 1024;

function acceptKey(key) {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachSocket(socket, onText) {
  let buffer = Buffer.alloc(0);
  let fragments = [];
  let fragmentOpcode = 0;
  let fragmentLength = 0;

  const send = (opcode, payload) => {
    try {
      socket.write(encodeFrame(opcode, payload));
    } catch {
      socket.destroy();
    }
  };

  const dispatch = (opcode, payload) => {
    if (opcode === 0x1) onText(payload.toString('utf8'));
  };

  const handleFrame = ({ fin, opcode, payload }) => {
    if (opcode === 0x8) {
      send(0x8, Buffer.alloc(0));
      socket.end();
      return;
    }
    if (opcode === 0x9) {
      send(0xA, payload);
      return;
    }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        dispatch(opcode, payload);
        return;
      }
      fragments = [payload];
      fragmentOpcode = opcode;
      fragmentLength = payload.length;
      return;
    }
    if (opcode !== 0x0) return;
    fragments.push(payload);
    fragmentLength += payload.length;
    if (fragmentLength > MAX_PAYLOAD_BYTES) {
      socket.destroy();
      return;
    }
    if (!fin) return;
    const combined = Buffer.concat(fragments);
    const combinedOpcode = fragmentOpcode;
    fragments = [];
    fragmentOpcode = 0;
    fragmentLength = 0;
    dispatch(combinedOpcode, combined);
  };

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0F;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7F;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const bigLength = buffer.readBigUInt64BE(2);
        if (bigLength > BigInt(MAX_PAYLOAD_BYTES)) {
          socket.destroy();
          return;
        }
        length = Number(bigLength);
        offset = 10;
      }
      if (length > MAX_PAYLOAD_BYTES) {
        socket.destroy();
        return;
      }
      // 客户端帧必须带 mask，否则按协议错误断开。
      if (!masked || buffer.length < offset + 4 + length) {
        if (!masked) socket.destroy();
        return;
      }
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index % 4];
      }
      buffer = buffer.subarray(offset + 4 + length);
      handleFrame({ fin, opcode, payload });
      if (socket.destroyed) return;
    }
  });
  socket.on('error', () => {});
}

export async function startWebSocketInboundServer({
  port = 0,
  host = '127.0.0.1',
  path = '/onebot',
  token = '',
  onText,
} = {}) {
  const sockets = new Set();
  const server = createServer((request, response) => {
    response.writeHead(426, { 'content-type': 'text/plain' }).end('WebSocket upgrade required');
  });

  server.on('upgrade', (request, socket, head) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});

    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (token) {
      const queryToken = url.searchParams.get('access_token');
      const provided = request.headers.authorization ?? (queryToken ? `Bearer ${queryToken}` : null);
      if (provided !== `Bearer ${token}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    }
    const key = request.headers['sec-websocket-key'];
    if (String(request.headers.upgrade ?? '').toLowerCase() !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '', '',
    ].join('\r\n'));
    socket.setNoDelay?.(true);
    if (head?.length) socket.unshift(head);
    attachSocket(socket, onText);
  });

  server.closeWebSockets = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {});
  return server;
}
