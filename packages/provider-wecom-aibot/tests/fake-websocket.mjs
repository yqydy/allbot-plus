// 最小假 WebSocket：记录客户端发送帧，测试里手动注入服务端帧。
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
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({});
  }

  emit(payload) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }
}
