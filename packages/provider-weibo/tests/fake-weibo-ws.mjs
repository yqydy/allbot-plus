// 假微博 Open IM WebSocket：记录客户端发送的 JSON 帧，并允许测试注入服务端帧。
export class FakeWebSocket {
  static instances = [];

  static reset() {
    FakeWebSocket.instances = [];
  }

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.readyState = 0;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('WebSocket 未连接');
    this.sent.push(String(data));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code: 1000, reason: '' }));
  }

  serverClose(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }

  emit(frame) {
    const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
    queueMicrotask(() => this.onmessage?.({ data }));
  }

  frames() {
    return this.sent.map((line) => JSON.parse(line));
  }
}
