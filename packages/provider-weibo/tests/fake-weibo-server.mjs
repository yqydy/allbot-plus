// 本地微博 Open IM 桩：真实 HTTP token + 真实 WebSocket 升级，用于集成测试。
// 只实现测试需要的最小 RFC 6455 子集：单帧文本、ping/pong、close。
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

function encodeFrame(payload, opcode = 1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function decodeFrames(buffer, onFrame) {
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let headerLength = 2;

    if (length === 126) {
      if (buffer.length - offset < 4) break;
      length = buffer.readUInt16BE(offset + 2);
      headerLength = 4;
    } else if (length === 127) {
      if (buffer.length - offset < 10) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      headerLength = 10;
    }

    let mask = null;
    if (masked) {
      if (buffer.length - offset < headerLength + 4) break;
      mask = buffer.subarray(offset + headerLength, offset + headerLength + 4);
      headerLength += 4;
    }
    if (buffer.length - offset < headerLength + length) break;

    const payload = Buffer.from(buffer.subarray(offset + headerLength, offset + headerLength + length));
    if (masked) {
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
    }
    offset += headerLength + length;
    onFrame({ opcode, payload });
  }
  return buffer.subarray(offset);
}

export function startWeiboTestServer({
  token = 'tok-1',
  uid = 42,
  expireIn = 3600,
  expectedAppId = 'app-1',
  expectedAppSecret = 'secret-1',
} = {}) {
  const connections = [];
  const tokenRequests = [];

  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/open/auth/ws_token') {
      response.writeHead(404).end();
      return;
    }
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* 保留空对象 */ }
      tokenRequests.push(body);
      if (body.app_id !== expectedAppId || body.app_secret !== expectedAppSecret) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'bad credentials' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        code: 0,
        message: 'success',
        data: { uid, token, expire_in: expireIn },
      }));
    });
  });

  server.on('upgrade', (request, socket) => {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname !== '/ws/stream'
      || url.searchParams.get('app_id') !== expectedAppId
      || url.searchParams.get('token') !== token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = request.headers['sec-websocket-key'];
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      '',
      '',
    ].join('\r\n'));

    let buffer = Buffer.alloc(0);
    const connection = {
      closed: false,
      frames: [],
      url: url.toString(),
      sendText(value) {
        socket.write(encodeFrame(typeof value === 'string' ? value : JSON.stringify(value), 1));
      },
      sendClose(code = 1000) {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code);
        socket.write(encodeFrame(payload, 8));
        socket.end();
      },
      destroy() {
        try { socket.destroy(); } catch { /* 已关闭 */ }
      },
    };
    connections.push(connection);

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      buffer = decodeFrames(buffer, ({ opcode, payload }) => {
        if (opcode === 8) {
          connection.closed = true;
          socket.end();
          return;
        }
        if (opcode === 9) {
          socket.write(encodeFrame(payload, 10));
          return;
        }
        if (opcode !== 1) return;
        const text = payload.toString('utf8');
        let frame;
        try { frame = JSON.parse(text); } catch { frame = text; }
        connection.frames.push(frame);
        if (frame?.type === 'ping') connection.sendText({ type: 'pong' });
      });
    });
    socket.on('close', () => { connection.closed = true; });
    socket.on('error', () => { connection.closed = true; });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        tokenUrl: `http://127.0.0.1:${port}/open/auth/ws_token`,
        wsUrl: `ws://127.0.0.1:${port}/ws/stream`,
        connections,
        tokenRequests,
        close() {
          for (const connection of connections) connection.destroy();
          try { server.closeAllConnections?.(); } catch { /* 已关闭 */ }
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

export { randomBytes };
