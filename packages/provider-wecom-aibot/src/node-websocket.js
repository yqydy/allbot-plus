// 零依赖 WebSocket 客户端：官方 aibot 端点对 Node 内置 WebSocket（undici）握手不兼容，
// 这里直接用 http/https upgrade + RFC 6455 帧编解码，保持与浏览器 WebSocket 相同的最小接口。
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

function maskFrame(payload, opcode) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const mask = randomBytes(4);
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    masked[index] = data[index] ^ mask[index % 4];
  }
  return Buffer.concat([header, mask, masked]);
}

function closePayload(code, reason) {
  const text = Buffer.from(String(reason ?? ''), 'utf8');
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

export class NodeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;

    this.#buffer = Buffer.alloc(0);
    this.#fragments = null;
    this.#fragmentOpcode = 0;
    this.#closeTimer = null;
    this.#handshakeTimer = null;

    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      queueMicrotask(() => this.#fail(error));
      return;
    }
    const secure = parsed.protocol === 'wss:';
    const transport = secure ? https : http;
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(`${key}${GUID}`).digest('base64');

    this.#handshakeTimer = setTimeout(() => {
      this.#fail(new Error('WebSocket 握手超时'));
    }, 15_000);
    this.#handshakeTimer.unref?.();

    const request = transport.request({
      hostname: parsed.hostname,
      port: parsed.port || (secure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });

    this.#request = request;

    request.on('upgrade', (response, socket, head) => {
      clearTimeout(this.#handshakeTimer);
      if (this.#closed) {
        socket.destroy();
        return;
      }
      if (response.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        this.#fail(new Error('WebSocket 握手校验失败'));
        return;
      }
      this.#socket = socket;
      this.readyState = 1;
      socket.setNoDelay?.(true);
      socket.on('data', (chunk) => this.#onData(chunk));
      socket.on('error', (error) => this.#fail(error));
      socket.on('close', () => this.#finish(1006, '', false));
      if (head?.length) this.#onData(head);
      this.onopen?.({ type: 'open' });
    });

    request.on('response', (response) => {
      clearTimeout(this.#handshakeTimer);
      response.resume();
      if (this.#closed) return;
      this.#fail(new Error(`WebSocket 握手失败：HTTP ${response.statusCode}`));
    });
    request.on('error', (error) => {
      clearTimeout(this.#handshakeTimer);
      this.#fail(error);
    });
    request.end();
  }

  #buffer;
  #request = null;
  #socket = null;
  #fragments = null;
  #fragmentOpcode = 0;
  #closeTimer = null;
  #handshakeTimer = null;
  #closed = false;

  send(data) {
    if (this.readyState !== 1) {
      throw new Error('WebSocket 未连接');
    }
    const opcode = Buffer.isBuffer(data) ? 0x2 : 0x1;
    this.#socket.write(maskFrame(data, opcode));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3 || this.#closed) return;
    if (this.readyState !== 1) {
      this.#finish(code, reason, false);
      return;
    }
    this.readyState = 2;
    try {
      this.#socket.write(maskFrame(closePayload(code, reason), 0x8));
    } catch {
      // 连接可能已经断开
    }
    this.#closeTimer = setTimeout(() => this.#finish(code, reason, true), 1000);
    this.#closeTimer.unref?.();
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    let offset = 0;
    while (offset + 2 <= this.#buffer.length) {
      const first = this.#buffer[offset];
      const second = this.#buffer[offset + 1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let cursor = offset + 2;

      if (length === 126) {
        if (cursor + 2 > this.#buffer.length) break;
        length = this.#buffer.readUInt16BE(cursor);
        cursor += 2;
      } else if (length === 127) {
        if (cursor + 8 > this.#buffer.length) break;
        const size = this.#buffer.readBigUInt64BE(cursor);
        if (size > BigInt(MAX_FRAME_BYTES)) {
          this.#fail(new Error('WebSocket 帧过大'));
          return;
        }
        length = Number(size);
        cursor += 8;
      }
      if (length > MAX_FRAME_BYTES) {
        this.#fail(new Error('WebSocket 帧过大'));
        return;
      }

      let mask = null;
      if (masked) {
        if (cursor + 4 > this.#buffer.length) break;
        mask = this.#buffer.subarray(cursor, cursor + 4);
        cursor += 4;
      }
      if (cursor + length > this.#buffer.length) break;

      let payload = this.#buffer.subarray(cursor, cursor + length);
      if (masked) {
        const copy = Buffer.alloc(length);
        for (let index = 0; index < length; index += 1) {
          copy[index] = payload[index] ^ mask[index % 4];
        }
        payload = copy;
      }
      offset = cursor + length;
      this.#handleFrame(fin, opcode, payload);
    }
    this.#buffer = this.#buffer.subarray(offset);
  }

  #handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      if (this.readyState === 1) {
        try {
          this.#socket.write(maskFrame(closePayload(code, reason), 0x8));
        } catch {
          // 忽略
        }
      }
      this.#finish(code, reason, true);
      return;
    }
    if (opcode === 0x9) {
      if (this.readyState === 1) {
        try {
          this.#socket.write(maskFrame(payload, 0xa));
        } catch {
          // 忽略
        }
      }
      return;
    }
    if (opcode === 0xa) return;

    if (opcode === 0x0) {
      if (!this.#fragments) return;
      this.#fragments = Buffer.concat([this.#fragments, payload]);
      if (fin) {
        const data = this.#fragments;
        const finalOpcode = this.#fragmentOpcode;
        this.#fragments = null;
        this.#dispatch(finalOpcode, data);
      }
      return;
    }
    if (!fin) {
      this.#fragments = payload;
      this.#fragmentOpcode = opcode;
      return;
    }
    this.#dispatch(opcode, payload);
  }

  #dispatch(opcode, payload) {
    this.onmessage?.({ data: opcode === 0x2 ? payload : payload.toString('utf8') });
  }

  #fail(error) {
    if (this.#closed) return;
    this.onerror?.({ type: 'error', error, message: error?.message ?? String(error) });
    this.#finish(1006, '', false);
  }

  #finish(code, reason, wasClean) {
    if (this.#closed) return;
    this.#closed = true;
    this.readyState = 3;
    clearTimeout(this.#closeTimer);
    clearTimeout(this.#handshakeTimer);
    try {
      this.#request?.destroy();
    } catch {
      // 忽略
    }
    try {
      this.#socket?.destroy();
    } catch {
      // 忽略
    }
    this.onclose?.({ type: 'close', code, reason, wasClean });
  }
}
