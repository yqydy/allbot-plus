// 假飞书长连接：记录发送的 protobuf 帧，并允许测试注入服务端帧。
import { decodeFrame, encodeFrame } from './fake-pbbp2.mjs';

export class FakeWebSocket {
  static instances = [];

  static reset() {
    FakeWebSocket.instances = [];
  }

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.binaryType = 'blob';
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.({}));
  }

  send(data) {
    this.sent.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.onclose?.({}));
  }

  emitFrame(frame) {
    queueMicrotask(() => this.onmessage?.({ data: encodeFrame(frame) }));
  }

  frames() {
    return this.sent.map((bytes) => decodeFrame(bytes));
  }
}
