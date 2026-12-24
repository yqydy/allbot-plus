// 假 KOOK 平台：HTTP API 路由 + 最小 WebSocket，测试里手动注入服务端帧。
export class FakeKookWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    FakeKookWebSocket.instances.push(this);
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

  frames() {
    return this.sent.map((item) => JSON.parse(item));
  }
}

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

export function createFakeKookFetch({
  botId = 'bot-1',
  wsUrl = 'wss://kook.test/gateway',
  user = { id: botId, username: 'test-bot', bot: true },
  sendError = null,
  gatewayError = null,
} = {}) {
  const calls = [];

  async function fetchImpl(url, init = {}) {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    let body = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // 保持原始字符串（multipart 之外的异常输入）
      }
    }
    calls.push({
      url: parsed,
      path: parsed.pathname,
      method,
      body,
      headers: init.headers ?? {},
    });

    switch (parsed.pathname) {
      case '/api/v3/gateway/index':
        if (gatewayError) return json(gatewayError, 200);
        return json({ code: 0, message: '操作成功', data: { url: wsUrl } });
      case '/api/v3/user/me':
        return json({ code: 0, message: '操作成功', data: user });
      case '/api/v3/channel/view':
        return json({ code: 0, message: '操作成功', data: { guild_id: 'guild-1', name: '文字频道' } });
      case '/api/v3/guild/user-list':
        return json({
          code: 0,
          message: '操作成功',
          data: {
            items: [
              { id: botId, username: 'test-bot', nickname: '阿斯顿撒', bot: true, avatar: 'https://img.test/bot.png' },
              { id: 'user-9', username: '190*****285', nickname: '190*****285', bot: false },
            ],
          },
        });
      case '/api/v3/guild-role/list':
        return json({
          code: 0,
          message: '操作成功',
          data: {
            items: [
              { role_id: 80117192, name: '管理员', mentionable: 0 },
              { role_id: 0, name: '@全体成员', mentionable: 0 },
            ],
          },
        });
      case '/api/v3/message/create':
        if (sendError) return json(sendError.body ?? { code: 50000, message: 'send failed' }, sendError.status ?? 200);
        return json({
          code: 0,
          message: '操作成功',
          data: { msg_id: 'msg-out-1', msg_timestamp: 1762900000000, nonce: body?.nonce ?? '' },
        });
      case '/api/v3/direct-message/create':
        if (sendError) return json(sendError.body ?? { code: 50000, message: 'send failed' }, sendError.status ?? 200);
        return json({
          code: 0,
          message: '操作成功',
          data: { msg_id: 'dm-out-1', msg_timestamp: 1762900000000, nonce: body?.nonce ?? '' },
        });
      case '/api/v3/asset/create':
        return json({ code: 0, message: '操作成功', data: { url: 'https://img.kook.test/asset.png' } });
      default:
        return json({ code: 40400, message: 'not found' }, 404);
    }
  }

  fetchImpl.calls = calls;
  fetchImpl.callsTo = (path) => calls.filter((call) => call.path === path);
  return fetchImpl;
}

export function helloFrame(sessionId = 'session-1') {
  return { s: 1, d: { code: 0, session_id: sessionId } };
}

export function messageEvent({ sn = 1, ...overrides } = {}) {
  return {
    s: 0,
    sn,
    d: {
      channel_type: 'GROUP',
      type: 1,
      target_id: 'channel-1',
      author_id: 'user-1',
      content: '你好',
      msg_id: 'msg-1',
      msg_timestamp: 1762900000000,
      nonce: '',
      extra: {
        type: 1,
        author: { id: 'user-1', username: 'zhangsan', nickname: '张三', bot: false },
      },
      ...overrides,
    },
  };
}
