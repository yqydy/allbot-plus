// 最小假 WebSocket：记录发送帧，供钉钉 Stream 测试断言 ACK。
export class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.({}));
  }

  send(data) {
    this.sent.push(typeof data === 'string' ? data : JSON.stringify(data));
  }

  close() {
    this.closed = true;
    this.onclose?.({});
  }

  emit(payload) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
}
