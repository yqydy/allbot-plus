// KOOK 客户端：HTTP API v3（Bot 鉴权）+ WebSocket 网关（HELLO / ping / sn）。
// 协议依据官方文档 https://developer.kookapp.cn/doc/websocket 与 /doc/http/message，
// 未复制任何第三方 SDK 代码。
const DEFAULT_BASE_URL = 'https://www.kookapp.cn';
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_HELLO_TIMEOUT_MS = 6_000;
const DEFAULT_PONG_TIMEOUT_MS = 6_000;
const MAX_MISSED_PONG = 2;
const AUTH_ERROR_CODES = new Set([40100, 40101, 40102, 40103]);
const DEBUG = process.env.KOOK_DEBUG === '1';

function debugLog(...args) {
  if (DEBUG) console.log('[kook]', ...args);
}

export class KookApiError extends Error {
  constructor(message, { code, status, retryable = false, authFailed = false } = {}) {
    super(message);
    this.name = 'KookApiError';
    this.code = code ?? status ?? 'KOOK_API_ERROR';
    this.status = status;
    this.retryable = retryable;
    this.authFailed = authFailed;
  }
}

function parseFrame(data) {
  if (typeof data === 'string') return JSON.parse(data);
  if (Buffer.isBuffer(data)) return JSON.parse(data.toString('utf8'));
  if (data instanceof ArrayBuffer) return JSON.parse(Buffer.from(data).toString('utf8'));
  if (ArrayBuffer.isView(data)) return JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8'));
  return null;
}

export function createKookClient({
  account,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  now = Date.now,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  helloTimeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
  pongTimeoutMs = DEFAULT_PONG_TIMEOUT_MS,
} = {}) {
  let socket = null;
  let authenticated = false;
  let sessionId = null;
  let lastSn = 0;
  let heartbeatTimer = null;
  let pongTimer = null;
  let helloTimer = null;
  let missedPongs = 0;
  let me = null;

  function baseUrl() {
    return String(account?.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  async function api(path, { method = 'GET', query, body, signal } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new KookApiError('当前运行时没有 fetch 实现', { retryable: false });
    }
    const url = new URL(`${baseUrl()}/api/v3${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }

    const headers = { Authorization: `Bot ${account?.token ?? ''}` };
    let payload;
    if (body instanceof FormData) {
      payload = body;
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        const aborted = new KookApiError('已取消', { code: 'ABORTED', retryable: false });
        aborted.outcomeKnown = false;
        throw aborted;
      }
      const network = new KookApiError(error?.message ?? '网络请求失败', { retryable: true });
      network.outcomeKnown = false;
      throw network;
    }

    let json;
    try {
      json = await response.json();
    } catch {
      throw new KookApiError(`KOOK 返回非 JSON（HTTP ${response.status}）`, {
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
      });
    }

    if (!response.ok || json?.code !== 0) {
      const code = json?.code ?? response.status;
      const authFailed = AUTH_ERROR_CODES.has(Number(code));
      throw new KookApiError(json?.message ?? `KOOK API 失败（HTTP ${response.status}）`, {
        code,
        status: response.status,
        retryable: !authFailed && (response.status === 429 || response.status >= 500),
        authFailed,
      });
    }
    return json.data;
  }

  async function getGatewayUrl({ resume = false } = {}) {
    const data = await api('/gateway/index', { query: { compress: 0 } });
    if (!data?.url) throw new KookApiError('KOOK 网关地址为空', { retryable: true });
    // 网关地址可能自带 compress=1；强制关闭压缩，避免把 zlib 二进制当 JSON 解析。
    const url = new URL(data.url);
    url.searchParams.set('compress', '0');
    if (resume && sessionId && lastSn > 0) {
      url.searchParams.set('resume', '1');
      url.searchParams.set('sn', String(lastSn));
      url.searchParams.set('session_id', String(sessionId));
    }
    debugLog('gateway', url.host, url.pathname, resume ? `resume sn=${lastSn}` : 'fresh');
    return url.toString();
  }

  async function loadMe({ signal } = {}) {
    if (me) return me;
    me = await api('/user/me', { signal });
    return me;
  }

  async function getChannelView({ targetId, signal } = {}) {
    return api('/channel/view', { query: { target_id: targetId }, signal });
  }

  async function listGuildMembers({ guildId, page = 1, pageSize = 100, signal } = {}) {
    return api('/guild/user-list', {
      query: { guild_id: guildId, page, page_size: pageSize },
      signal,
    });
  }

  async function listGuildRoles({ guildId, signal } = {}) {
    return api('/guild-role/list', { query: { guild_id: guildId }, signal });
  }

  function getBotId() {
    return me?.id ?? null;
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (pongTimer) clearTimeout(pongTimer);
    heartbeatTimer = null;
    pongTimer = null;
  }

  function sendFrame(frame) {
    if (!socket) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function startHeartbeat() {
    stopHeartbeat();
    missedPongs = 0;
    heartbeatTimer = setInterval(() => {
      if (!authenticated || pongTimer) return;
      sendFrame({ s: 2, sn: lastSn });
      pongTimer = setTimeout(() => {
        pongTimer = null;
        missedPongs += 1;
        if (missedPongs >= MAX_MISSED_PONG) {
          try {
            socket?.close();
          } catch {
            // 连接可能已经关闭
          }
        }
      }, pongTimeoutMs);
      pongTimer.unref?.();
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  // 建立一条长连接；resolve 时连接已关闭，由调用方决定是否重连。
  async function connect({ signal, onEvent, onReady, resume = false } = {}) {
    if (signal?.aborted) return { opened: false, authenticated: false };
    if (typeof WebSocketImpl !== 'function') {
      return {
        opened: false,
        authenticated: false,
        error: new KookApiError('当前运行时没有 WebSocket 实现', { retryable: false }),
      };
    }

    const gatewayUrl = await getGatewayUrl({ resume });
    if (signal?.aborted) return { opened: false, authenticated: false };

    return new Promise((resolve) => {
      let opened = false;
      let settled = false;
      let lastError = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        stopHeartbeat();
        signal?.removeEventListener('abort', abort);
        const result = {
          opened,
          authenticated,
          ...(lastError?.authFailed ? { authFailed: true } : {}),
          ...(lastError ? { error: lastError } : {}),
        };
        // resume 没被接受：丢掉旧会话，下一轮按全新连接重试。
        if (resume && !authenticated) {
          sessionId = null;
          lastSn = 0;
        }
        authenticated = false;
        resolve(result);
      };
      const abort = () => {
        try {
          socket?.close();
        } catch {
          // 连接可能尚未建立
        }
        finish();
      };

      signal?.addEventListener('abort', abort, { once: true });

      try {
        socket = new WebSocketImpl(gatewayUrl);
      } catch (error) {
        resolve({ opened: false, authenticated: false, error });
        return;
      }

      const clearHello = () => {
        if (helloTimer) clearTimeout(helloTimer);
        helloTimer = null;
      };

      socket.onopen = () => {
        opened = true;
        debugLog('ws open');
        helloTimer = setTimeout(() => {
          lastError = new KookApiError('等待 KOOK HELLO 超时', { code: 'HELLO_TIMEOUT', retryable: true });
          try {
            socket?.close();
          } catch {
            // 忽略
          }
        }, helloTimeoutMs);
        helloTimer.unref?.();
      };
      socket.onerror = (event) => debugLog('ws error', event?.message ?? '');
      socket.onclose = (event) => {
        debugLog('ws close', event?.code, event?.reason);
        clearHello();
        finish();
      };
      socket.onmessage = (event) => {
        if (settled) return;
        let frame;
        try {
          frame = parseFrame(event?.data);
        } catch {
          return;
        }
        if (!frame || typeof frame !== 'object') return;

        if (frame.s === 1) {
          clearHello();
          const code = Number(frame.d?.code ?? 0);
          if (code !== 0) {
            lastError = new KookApiError(`KOOK 握手失败：${code}`, {
              code,
              authFailed: AUTH_ERROR_CODES.has(code),
              retryable: false,
            });
            try {
              socket?.close();
            } catch {
              // 忽略
            }
            return;
          }
          authenticated = true;
          sessionId = frame.d?.session_id ?? sessionId;
          lastSn = 0;
          debugLog('hello', sessionId);
          startHeartbeat();
          onReady?.();
          return;
        }

        if (frame.s === 3) {
          missedPongs = 0;
          if (pongTimer) clearTimeout(pongTimer);
          pongTimer = null;
          return;
        }

        if (frame.s === 0) {
          if (typeof frame.sn === 'number') {
            if (frame.sn <= lastSn) return;
            lastSn = frame.sn;
          }
          debugLog('event', frame.d?.msg_id, frame.d?.channel_type, frame.d?.type, frame.d?.author_id);
          onEvent?.(frame.d, frame);
          return;
        }

        if (frame.s === 6) {
          // resume ack：跳过 HELLO 直接恢复会话。
          clearHello();
          sessionId = frame.d?.session_id ?? sessionId;
          if (!authenticated) {
            authenticated = true;
            startHeartbeat();
            onReady?.();
          }
          return;
        }

        if (frame.s === 5) {
          lastError = new KookApiError(`KOOK 要求重连：${frame.d?.code ?? ''} ${frame.d?.err ?? ''}`.trim(), {
            code: frame.d?.code ?? 'RECONNECT',
            retryable: true,
          });
          // 服务端拒绝 resume 或要求重连时，下一次必须新建会话。
          sessionId = null;
          lastSn = 0;
          try {
            socket?.close();
          } catch {
            // 忽略
          }
        }
      };
    });
  }

  async function sendMessage({ messageType = 'dm', targetId, content, type = 1, quote, nonce, signal } = {}) {
    if (!targetId) {
      return { ok: false, error: '缺少会话 ID', retryable: false, code: 'MISSING_CHAT_ID' };
    }
    const path = messageType === 'group' ? '/message/create' : '/direct-message/create';
    const body = { target_id: String(targetId), content: String(content ?? ''), type };
    if (quote) body.quote = String(quote);
    if (nonce) body.nonce = String(nonce);

    try {
      const data = await api(path, { method: 'POST', body, signal });
      return {
        ok: true,
        platformMessageId: data?.msg_id ? String(data.msg_id) : undefined,
        timestamp: data?.msg_timestamp,
      };
    } catch (error) {
      if (error?.code === 'ABORTED') {
        return { ok: false, error: '已取消', retryable: false, code: 'ABORTED', outcomeKnown: false };
      }
      return {
        ok: false,
        error: error?.message ?? '发送失败',
        retryable: error?.retryable !== false,
        outcomeKnown: error?.outcomeKnown !== false,
        ...(error?.code !== undefined ? { code: `kook_${error.code}` } : {}),
      };
    }
  }

  async function uploadAsset({ bytes, filename = 'file', mime = 'application/octet-stream', signal } = {}) {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      return { ok: false, error: '媒体内容为空', retryable: false, code: 'EMPTY_MEDIA' };
    }
    try {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mime }), filename);
      const data = await api('/asset/create', { method: 'POST', body: form, signal });
      if (!data?.url) throw new KookApiError('上传资源未返回 URL', { retryable: false });
      return { ok: true, url: String(data.url) };
    } catch (error) {
      if (error?.code === 'ABORTED') {
        return { ok: false, error: '已取消', retryable: false, code: 'ABORTED', outcomeKnown: false };
      }
      return {
        ok: false,
        error: error?.message ?? '上传失败',
        retryable: error?.retryable !== false,
        outcomeKnown: error?.outcomeKnown !== false,
        ...(error?.code !== undefined ? { code: `kook_${error.code}` } : {}),
      };
    }
  }

  function close() {
    try {
      socket?.close();
    } catch {
      // 连接可能已经关闭
    }
  }

  return {
    connect,
    close,
    getGatewayUrl,
    loadMe,
    getBotId,
    getChannelView,
    listGuildMembers,
    listGuildRoles,
    sendMessage,
    uploadAsset,
    isAuthenticated: () => authenticated,
    sessionId: () => sessionId,
    lastSn: () => lastSn,
    now,
  };
}
