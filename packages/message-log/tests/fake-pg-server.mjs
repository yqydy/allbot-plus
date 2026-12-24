// 测试用最小 PostgreSQL 线协议服务端：只覆盖 trust/cleartext/md5/SCRAM 认证与简单查询。
// 仅用于本包单测，不参与生产代码。
import net from 'node:net';
import crypto from 'node:crypto';

function int16(value) {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value, 0);
  return buffer;
}

function int32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value, 0);
  return buffer;
}

function cstr(text) {
  return Buffer.from(`${text}\u0000`, 'utf8');
}

function frame(type, payload) {
  const header = Buffer.alloc(5);
  header[0] = type.charCodeAt(0);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function errorFrame({ code = '42601', message = 'fake error' }) {
  const parts = [];
  for (const [type, value] of [['S', 'ERROR'], ['V', 'ERROR'], ['C', code], ['M', message]]) {
    parts.push(Buffer.from(type, 'utf8'));
    parts.push(cstr(value));
  }
  parts.push(Buffer.from([0]));
  return frame('E', Buffer.concat(parts));
}

function rowDescription(columns) {
  const parts = [int16(columns.length)];
  for (const column of columns) {
    parts.push(cstr(column.name));
    parts.push(int32(0));
    parts.push(int16(0));
    parts.push(int32(column.typeOid ?? 25));
    parts.push(int16(-1));
    parts.push(int32(-1));
    parts.push(int16(0));
  }
  return frame('T', Buffer.concat(parts));
}

function dataRow(values) {
  const parts = [int16(values.length)];
  for (const value of values) {
    if (value === null || value === undefined) {
      parts.push(int32(-1));
      continue;
    }
    const bytes = Buffer.from(String(value), 'utf8');
    parts.push(int32(bytes.length));
    parts.push(bytes);
  }
  return frame('D', Buffer.concat(parts));
}

function parseStartup(payload) {
  const result = {};
  let offset = 0;
  while (offset < payload.length) {
    const keyEnd = payload.indexOf(0, offset);
    if (keyEnd < 0) break;
    const key = payload.toString('utf8', offset, keyEnd);
    offset = keyEnd + 1;
    if (key === '') break;
    const valueEnd = payload.indexOf(0, offset);
    if (valueEnd < 0) break;
    result[key] = payload.toString('utf8', offset, valueEnd);
    offset = valueEnd + 1;
  }
  return result;
}

function parseScramAttributes(text) {
  const attributes = new Map();
  for (const part of String(text).split(',')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    attributes.set(part.slice(0, index), part.slice(index + 1));
  }
  return attributes;
}

function md5Response(user, password, salt) {
  const inner = crypto.createHash('md5').update(`${password}${user}`, 'utf8').digest('hex');
  return `md5${crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex')}`;
}

function xorBuffers(left, right) {
  const output = Buffer.alloc(left.length);
  for (let index = 0; index < left.length; index += 1) output[index] = left[index] ^ right[index];
  return output;
}

export async function startFakePgServer(options = {}) {
  const auth = options.auth ?? 'trust';
  const expectedUser = options.user ?? 'user_a';
  const expectedPassword = options.password ?? 'pw_example';
  const received = {
    startup: null,
    queries: [],
    cleartextPassword: null,
    md5Hash: null,
    scramVerified: false,
    terminated: false,
  };
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});

    let phase = 'startup';
    let buffer = Buffer.alloc(0);
    let scram = null;
    let md5Salt = null;

    const send = (type, payload) => {
      if (!socket.destroyed) socket.write(frame(type, payload));
    };
    const sendAuthError = (message = 'password authentication failed') => {
      if (!socket.destroyed) {
        socket.write(errorFrame({ code: '28P01', message }));
        socket.end();
      }
      phase = 'done';
    };
    const finishAuth = () => {
      phase = 'ready';
      send('R', int32(0));
      send('S', Buffer.concat([cstr('server_version'), cstr('16.2')]));
      send('S', Buffer.concat([cstr('client_encoding'), cstr('UTF8')]));
      send('K', Buffer.concat([int32(4242), int32(123456)]));
      send('Z', Buffer.from('I'));
    };

    const handleStartup = () => {
      if (auth === 'trust') {
        finishAuth();
        return;
      }
      if (auth === 'cleartext') {
        phase = 'auth-cleartext';
        send('R', int32(3));
        return;
      }
      if (auth === 'md5') {
        md5Salt = Buffer.from([1, 2, 3, 4]);
        phase = 'auth-md5';
        send('R', Buffer.concat([int32(5), md5Salt]));
        return;
      }
      if (auth === 'scram') {
        phase = 'auth-scram-initial';
        const payload = Buffer.concat([
          int32(10),
          cstr('SCRAM-SHA-256'),
          cstr('SCRAM-SHA-256-PLUS'),
          Buffer.from([0]),
        ]);
        send('R', payload);
        return;
      }
      sendAuthError('unsupported authentication mode');
    };

    const handleAuth = (type, payload) => {
      if (type !== 'p') return;
      if (phase === 'auth-cleartext') {
        const password = payload.toString('utf8').replace(/\u0000+$/, '');
        received.cleartextPassword = password;
        if (password === expectedPassword) finishAuth();
        else sendAuthError();
        return;
      }
      if (phase === 'auth-md5') {
        const response = payload.toString('utf8').replace(/\u0000+$/, '');
        received.md5Hash = response;
        if (response === md5Response(expectedUser, expectedPassword, md5Salt)) finishAuth();
        else sendAuthError();
        return;
      }
      if (phase === 'auth-scram-initial') {
        const zero = payload.indexOf(0);
        if (zero < 0) {
          sendAuthError('malformed SASL initial response');
          return;
        }
        const mechanism = payload.toString('utf8', 0, zero);
        if (mechanism !== 'SCRAM-SHA-256') {
          sendAuthError('unsupported mechanism');
          return;
        }
        const initialLength = payload.readInt32BE(zero + 1);
        const initial = payload.toString('utf8', zero + 5, zero + 5 + initialLength);
        if (!initial.startsWith('n,,')) {
          sendAuthError('malformed client-first-message');
          return;
        }
        const clientFirstBare = initial.slice(3);
        const attributes = parseScramAttributes(clientFirstBare);
        const clientNonce = attributes.get('r');
        if (!clientNonce) {
          sendAuthError('missing client nonce');
          return;
        }
        const serverNonce = `${clientNonce}${crypto.randomBytes(18).toString('base64')}`;
        const salt = crypto.randomBytes(16);
        const iterations = 4096;
        const serverFirst = `r=${serverNonce},s=${salt.toString('base64')},i=${iterations}`;
        scram = { clientFirstBare, serverFirst, salt, iterations };
        phase = 'auth-scram-final';
        send('R', Buffer.concat([int32(11), Buffer.from(serverFirst, 'utf8')]));
        return;
      }
      if (phase === 'auth-scram-final') {
        if (!scram) {
          sendAuthError('missing SCRAM state');
          return;
        }
        const finalMessage = payload.toString('utf8');
        const proofIndex = finalMessage.lastIndexOf(',p=');
        if (proofIndex < 0) {
          sendAuthError('malformed client-final-message');
          return;
        }
        const withoutProof = finalMessage.slice(0, proofIndex);
        const proof = finalMessage.slice(proofIndex + 3);
        const saltedPassword = crypto.pbkdf2Sync(
          expectedPassword,
          scram.salt,
          scram.iterations,
          32,
          'sha256',
        );
        const clientKey = crypto.createHmac('sha256', saltedPassword).update('Client Key').digest();
        const storedKey = crypto.createHash('sha256').update(clientKey).digest();
        const authMessage = `${scram.clientFirstBare},${scram.serverFirst},${withoutProof}`;
        const clientSignature = crypto.createHmac('sha256', storedKey).update(authMessage).digest();
        const expectedProof = xorBuffers(clientKey, clientSignature).toString('base64');
        if (proof !== expectedProof) {
          sendAuthError();
          return;
        }
        const serverKey = crypto.createHmac('sha256', saltedPassword).update('Server Key').digest();
        const serverSignature = crypto.createHmac('sha256', serverKey).update(authMessage).digest('base64');
        received.scramVerified = true;
        send('R', Buffer.concat([int32(12), Buffer.from(`v=${serverSignature}`, 'utf8')]));
        finishAuth();
        return;
      }
      sendAuthError('unexpected auth message');
    };

    const handleQuery = (query) => {
      received.queries.push(query);
      if (options.queryError) {
        socket.write(errorFrame(options.queryError));
        send('Z', Buffer.from('I'));
        return;
      }
      if (/^\s*SELECT\b/i.test(query)) {
        const result = typeof options.selectResult === 'function'
          ? options.selectResult(query)
          : options.selectResult;
        const resolved = result ?? {
          columns: [{ name: 'n', typeOid: 23 }],
          rows: [['1']],
        };
        send('T', rowDescription(resolved.columns).subarray(5));
        for (const row of resolved.rows) send('D', dataRow(row).subarray(5));
        send('C', cstr(`SELECT ${resolved.rows.length}`));
        send('Z', Buffer.from('I'));
        return;
      }
      const tag = typeof options.commandTag === 'function'
        ? options.commandTag(query)
        : (options.commandTag ?? 'INSERT 0 1');
      send('C', cstr(tag));
      send('Z', Buffer.from('I'));
    };

    const processBuffer = () => {
      for (;;) {
        if (phase === 'done') return;
        if (phase === 'startup') {
          if (buffer.length < 4) return;
          const length = buffer.readInt32BE(0);
          if (length < 8 || buffer.length < length) return;
          const packet = buffer.subarray(0, length);
          buffer = buffer.subarray(length);
          const code = packet.readInt32BE(4);
          if (code === 80877103) {
            // SSLRequest：测试服务端不支持 SSL
            socket.write(Buffer.from('N'));
            continue;
          }
          if (code !== 0x00030000) {
            socket.destroy();
            return;
          }
          received.startup = parseStartup(packet.subarray(8));
          handleStartup();
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]);
        const length = buffer.readInt32BE(1);
        if (length < 4 || buffer.length < 1 + length) return;
        const payload = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (phase === 'ready') {
          if (type === 'Q') handleQuery(payload.toString('utf8').replace(/\u0000+$/, ''));
          else if (type === 'X') {
            received.terminated = true;
            socket.end();
          }
        } else {
          handleAuth(type, payload);
        }
      }
    };

    socket.on('data', (chunk) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      try {
        processBuffer();
      } catch {
        socket.destroy();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    port: address.port,
    received,
    close() {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
    },
  };
}

// 只接受 TCP 连接、不回应任何协议消息，用于验证连接/握手超时。
export async function startSilentTcpServer() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close() {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
    },
  };
}
