// 假 wechat-selkies 本地 HTTP 服务：同时模拟容器内的 Pelorus 桌面 API 与只读导出 API。
// 无凭据、不碰外网；用 node:http 监听 127.0.0.1:0，测试结束必须 close()（内部 closeAllConnections）。
// 默认消息用原始 JSON 文本返回，保留 19 位 server_id / local_id —— 如果先 JSON.stringify(Number)
// 再返回，19 位整数在 JS 里已经丢精度，测不出客户端的扫描逻辑。
import { createServer } from 'node:http';

const DEFAULT_WINDOWS = {
  windows: [
    { id: 7, title: '微信', active: true },
    { id: 9, title: '微信登录', active: false },
  ],
};

const DEFAULT_TREE = {
  window: 7,
  nodes: [
    { ref: 'e10', role: 'entry', name: '搜索' },
    { ref: 'e41', role: 'entry', name: '输入' },
    { ref: 'e88', role: 'push button', name: '发送' },
  ],
};

const DEFAULT_STATUS = {
  ok: true,
  key_state: { keys_ready: true },
};

const DEFAULT_CHATS = {
  chats: [
    {
      chat_id: 'wxid_friend',
      name: '张三',
      is_group: false,
      last_timestamp: 1763600000,
      unread: 1,
    },
    {
      chat_id: '12345678@chatroom',
      name: '测试群',
      is_group: true,
      last_timestamp: 1763600100,
      unread: 0,
    },
  ],
  last_timestamp: 1763600100,
};

// 原始 JSON 文本：数字不经过 JSON.stringify(Number)，19 位整数保持原样。
const DEFAULT_MESSAGES_RAW = '{"messages":[{"chat_id":"wxid_friend","local_id":1740000000000000001,'
  + '"server_id":1740000000000000001,"create_time":1763600000,"timestamp":1763600000,'
  + '"type":"text","sender_id":"wxid_friend","sender":"张三","is_self":false,"content":"您好"}]}';

const DEFAULT_TOOL_RESULT = { ok: true, text: 'ok', failed: [] };
const FAILED_TOOL_RESULT = { ok: false, text: 'node not found', failed: ['click e40: node not found'] };

function readBody(req) {
  return new Promise((resolve) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => resolve(text));
    req.on('error', () => resolve(text));
    req.on('aborted', () => resolve(text));
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function sendJson(res, status, payload) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  } catch {
    // 客户端可能已经超时断开，忽略写回错误。
  }
}

const PELORUS_ENDPOINTS = new Set(['desktop', 'tree', 'tool']);

function groupOf(name) {
  return PELORUS_ENDPOINTS.has(name) ? 'pelorus' : 'export';
}

export async function createFakeWechatSelkies(options = {}) {
  const initialMessagesRaw = options.messagesRaw !== undefined
    ? String(options.messagesRaw)
    : (Array.isArray(options.messages)
      ? JSON.stringify({ messages: options.messages })
      : DEFAULT_MESSAGES_RAW);

  const chats = Array.isArray(options.chats) ? { chats: options.chats } : (options.chats ?? DEFAULT_CHATS);

  let toolResult = DEFAULT_TOOL_RESULT;
  if (options.toolResult === 'failed') toolResult = FAILED_TOOL_RESULT;
  else if (options.toolResult !== undefined) toolResult = options.toolResult;

  const state = {
    username: options.username ?? 'abc',
    password: options.password ?? 'secret',
    token: options.token ?? null,
    requireAuth: options.requireAuth !== false,
    windows: options.windows ?? DEFAULT_WINDOWS,
    tree: options.tree ?? DEFAULT_TREE,
    status: options.status ?? DEFAULT_STATUS,
    chats,
    messagesRaw: initialMessagesRaw,
    toolResult,
    requests: [],
    toolCalls: [],
    statuses: { ...(options.statuses ?? {}) },
    delays: { ...(options.delays ?? {}) },
  };

  function expectedBasic() {
    return `Basic ${Buffer.from(`${state.username}:${state.password}`, 'utf8').toString('base64')}`;
  }

  function authorized(header) {
    if (!state.requireAuth) return true;
    if (typeof header !== 'string' || header === '') return false;
    if (state.token && header === `Bearer ${state.token}`) return true;
    return header === expectedBasic();
  }

  function statusFor(name) {
    if (state.statuses[name]) return state.statuses[name];
    if (state.statuses[groupOf(name)]) return state.statuses[groupOf(name)];
    return 0;
  }

  function delayFor(name) {
    if (state.delays[name]) return state.delays[name];
    if (state.delays[groupOf(name)]) return state.delays[groupOf(name)];
    return 0;
  }

  function matchRoute(method, pathname) {
    if (method === 'GET' && pathname === '/api/pelorus/desktop') return 'desktop';
    if (method === 'GET' && pathname.startsWith('/api/pelorus/window/') && pathname.endsWith('/tree')) return 'tree';
    if (method === 'POST' && pathname === '/api/pelorus/tool') return 'tool';
    if (method === 'GET' && pathname === '/api/export/status') return 'status';
    if (method === 'GET' && pathname === '/api/export/chats') return 'chats';
    if (method === 'GET' && pathname === '/api/export/messages') return 'messages';
    return null;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const bodyText = await readBody(req);
    state.requests.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      authorization: req.headers.authorization ?? null,
      body: bodyText,
    });

    const route = matchRoute(req.method, url.pathname);
    if (!route) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }

    const forcedStatus = statusFor(route);
    if (forcedStatus) {
      sendJson(res, forcedStatus, { error: `forced ${forcedStatus}`, route });
      return;
    }

    if (!authorized(req.headers.authorization)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    const delay = delayFor(route);
    if (delay > 0) await sleep(delay);

    switch (route) {
      case 'desktop':
        sendJson(res, 200, state.windows);
        return;
      case 'tree':
        sendJson(res, 200, state.tree);
        return;
      case 'tool': {
        let body = {};
        try {
          body = bodyText === '' ? {} : JSON.parse(bodyText);
        } catch {
          sendJson(res, 400, { error: 'invalid json' });
          return;
        }
        state.toolCalls.push(body);
        const result = typeof state.toolResult === 'function' ? state.toolResult(body) : state.toolResult;
        sendJson(res, 200, result);
        return;
      }
      case 'status':
        sendJson(res, 200, state.status);
        return;
      case 'chats':
        sendJson(res, 200, state.chats);
        return;
      case 'messages':
        sendJson(res, 200, state.messagesRaw);
        return;
      default:
        sendJson(res, 404, { error: 'not found' });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    state,
    server,
    origin: `http://127.0.0.1:${port}`,
    get port() {
      return port;
    },
    setStatus(name, status) {
      state.statuses[name] = status;
    },
    setDelay(name, ms) {
      state.delays[name] = ms;
    },
    setToolResult(value) {
      state.toolResult = value === 'failed' ? FAILED_TOOL_RESULT : value;
    },
    setMessages(rawOrArray) {
      state.messagesRaw = Array.isArray(rawOrArray)
        ? JSON.stringify({ messages: rawOrArray })
        : String(rawOrArray);
    },
    resetRequests() {
      state.requests = [];
      state.toolCalls = [];
    },
    async close() {
      server.closeAllConnections?.();
      if (!server.listening) return;
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
