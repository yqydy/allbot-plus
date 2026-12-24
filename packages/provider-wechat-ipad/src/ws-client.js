// 最小 RFC6455 客户端（支持自定义握手头）。
// iPad 网关只放行带浏览器三件套（Origin / User-Agent / Referer）的 WS 握手，
// Node 内置 WebSocket 不能带自定义头，因此这里直接基于 node:http / node:https 实现。
// 帧编解码比照本仓库 provider-catbus/src/ws.js（同项目自有实现），未复制第三方代码。
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10000;

export function encodeFrame(opcode, payload, { mask = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const length = data.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  if (!mask) return Buffer.concat([header, data]);

  const maskKey = randomBytes(4);
  header[1] |= 0x80;
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    masked[index] = data[index] ^ maskKey[index % 4];
  }
  return Buffer.concat([header, maskKey, masked]);
}

class WsConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.closed = false;
    this.finished = false;
    socket.on('data', (chunk) => this.feed(chunk));
    socket.on('end', () => this.finish());
    socket.on('close', () => this.finish());
    socket.on('error', (error) => {
      // 关闭之后（例如测试/停止时对端 RST）不再向上抛，避免 EventEmitter 无监听者崩溃。
      if (this.finished) return;
      this.emit('error', error);
      this.finish();
    });
    if (head?.length) this.feed(head);
  }

  get isOpen() {
    return !this.closed;
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      let payload = this.buffer.subarray(offset, offset + length);
      if (mask) {
        payload = Buffer.from(payload);
        for (let index = 0; index < payload.length; index += 1) {
          payload[index] ^= mask[index % 4];
        }
      }
      this.buffer = this.buffer.subarray(offset + length);
      this.handleFrame(fin, opcode, payload);
    }
  }

  handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.sendFrame(0x8, Buffer.alloc(0));
      this.finish();
      return;
    }
    if (opcode === 0x9) {
      this.sendFrame(0x0a, payload);
      return;
    }
    if (opcode === 0x0a) return;
    if (opcode === 0x0) {
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments);
        const kind = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.emitPayload(kind, full);
      }
      return;
    }
    if (!fin) {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      return;
    }
    this.emitPayload(opcode, payload);
  }

  emitPayload(opcode, payload) {
    if (opcode === 0x1) this.emit('message', payload.toString('utf8'));
    else if (opcode === 0x2) this.emit('binary', payload);
  }

  sendFrame(opcode, payload) {
    if (this.closed) return false;
    try {
      this.socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  send(text) {
    return this.sendFrame(0x1, text);
  }

  close() {
    if (this.closed) return;
    this.sendFrame(0x8, Buffer.alloc(0));
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      // 已经结束
    }
    this.finish();
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    this.closed = true;
    this.emit('close');
  }
}

// 建立一条 WS 连接。ws: 走 http，wss: 走 https；headers 原样带进握手，
// 供网关要求的 Origin / User-Agent / Referer 三件套使用。
export function connectWebSocket(url, {
  headers = {},
  signal,
  handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error(`WebSocket 地址非法：${url}`));
      return;
    }
    const secure = target.protocol === 'wss:';
    if (!secure && target.protocol !== 'ws:') {
      reject(new Error(`WebSocket 地址协议非法：${target.protocol}`));
      return;
    }
    const requestImpl = secure ? httpsRequest : httpRequest;
    const key = randomBytes(16).toString('base64');
    const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');
    const request = requestImpl({
      hostname: target.hostname,
      port: target.port || (secure ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: {
        ...headers,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': key,
      },
    });

    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(error);
    };
    const abort = () => {
      request.destroy();
      fail(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      request.destroy();
      fail(new Error('WebSocket 握手超时'));
    }, Math.max(1, handshakeTimeoutMs));
    timer.unref?.();

    request.once('upgrade', (response, socket, head) => {
      if (settled) return;
      const accept = String(response.headers['sec-websocket-accept'] ?? '');
      if (accept !== expectedAccept) {
        socket.destroy();
        fail(new Error('WebSocket 握手失败：Sec-WebSocket-Accept 不匹配'));
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(new WsConnection(socket, head));
    });
    request.once('response', (response) => {
      response.resume();
      fail(new Error(`WebSocket 握手失败：HTTP ${response.statusCode}`));
    });
    request.once('error', fail);

    if (signal?.aborted) {
      fail(new Error('aborted'));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    request.end();
  });
}
