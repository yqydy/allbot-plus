// 最小假 WebSocket：连接建立后自动触发 onopen，方便断言 Identify 帧。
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
