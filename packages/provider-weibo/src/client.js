// 微博官方 Open IM 客户端：token 换 ws_token，再走 WebSocket 长连接。
// 端点与帧格式依据微博开放平台「龙虾助手」流程、官方 OpenClaw 插件和两个 MIT 参考实现；
// 取证与不确定性见 docs/research/weibo-open-im.md。
import { mediaBytes, mediaFilename, mediaMime } from '../../shared/outbound-media.js';
import { MAX_TEXT_LENGTH, splitText } from './mapper.js';

export const WEIBO_DEFAULT_TOKEN_URL = 'https://open-im.api.weibo.com/open/auth/ws_token';
export const WEIBO_DEFAULT_WS_URL = 'wss://open-im.api.weibo.com/ws/stream';
const TOKEN_REFRESH_BUFFER_MS = 60000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function randomId(random) {
  return Math.floor(random() * 0xffffffff).toString(16).padStart(8, '0');
}

function within(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(message);
      error.aborted = true;
      reject(error);
    }, Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function toText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  if (data && typeof data.text === 'function') return data.text();
  return '';
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function createWeiboClient({
  account,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  logger = { error() {} },
  now = Date.now,
  random = Math.random,
  pingIntervalMs = 30000,
  pongTimeoutMs = 40000,
  reconnectBaseMs = 1000,
  reconnectMaxMs = 30000,
  sendChunkDelayMs = 100,
  maxTextLength = MAX_TEXT_LENGTH,
  statusTimeoutMs = 5000,
  loginTimeoutMs = 6000,
  tokenUrl = account?.tokenUrl ?? WEIBO_DEFAULT_TOKEN_URL,
  wsUrl = account?.wsUrl ?? WEIBO_DEFAULT_WS_URL,
} = {}) {
  let tokenCache = null;
  let tokenPending = null;
  let active = null;
  let transientPending = null;
  let transientHandle = null;
  let connectPromise = null;

  async function fetchToken(signal) {
    if (!account?.appId || !account?.appSecret) {
      const error = new Error('微博 Open IM 缺少 appId / appSecret');
      error.fatal = true;
      throw error;
    }

    let response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: String(account.appId), app_secret: String(account.appSecret) }),
        signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        const aborted = new Error('已取消');
        aborted.aborted = true;
        throw aborted;
      }
      const wrapped = new Error(`微博 token 请求失败：${error.message}`);
      wrapped.retryable = true;
      throw wrapped;
    }

    if (!response.ok) {
      const error = new Error(`微博 token 请求失败：HTTP ${response.status}`);
      error.status = response.status;
      error.retryable = isRetryableStatus(response.status);
      error.fatal = response.status === 401 || response.status === 403;
      throw error;
    }

    let body;
    try {
      body = await response.json();
    } catch {
      const error = new Error('微博 token 响应不是 JSON');
      error.fatal = true;
      throw error;
    }

    const value = body?.data?.token;
    if (typeof value !== 'string' || value === '') {
      const reason = body?.message ?? body?.error ?? body?.msg ?? '响应缺少 data.token';
      const error = new Error(`微博 token 获取失败：${reason}`);
      error.fatal = true;
      throw error;
    }

    const expireIn = Number(body?.data?.expire_in);
    const ttlMs = Number.isFinite(expireIn) && expireIn > 0 ? expireIn * 1000 : 3600 * 1000;
    return {
      value,
      uid: body?.data?.uid,
      expiresAt: now() + ttlMs - TOKEN_REFRESH_BUFFER_MS,
    };
  }

  function getToken({ force = false, signal } = {}) {
    if (!force && tokenCache && now() < tokenCache.expiresAt) {
      return Promise.resolve(tokenCache);
    }
    if (tokenPending) return tokenPending;
    tokenPending = fetchToken(signal)
      .then((token) => {
        tokenCache = token;
        return token;
      })
      .finally(() => {
        tokenPending = null;
      });
    return tokenPending;
  }

  async function probeToken({ timeoutMs = statusTimeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    timer.unref?.();
    try {
      const token = await within(
        fetchToken(controller.signal),
        timeoutMs,
        '微博 token 获取超时',
      );
      tokenCache = token;
      return token;
    } finally {
      clearTimeout(timer);
    }
  }

  function openSocket({ token, signal, onMessage }) {
    if (typeof WebSocketImpl !== 'function') {
      const error = new Error('当前运行时没有 WebSocket 实现');
      error.fatal = true;
      throw error;
    }

    const url = new URL(wsUrl);
    url.searchParams.set('app_id', String(account.appId));
    url.searchParams.set('token', token);

    let socket;
    try {
      socket = new WebSocketImpl(url.toString());
    } catch (error) {
      const wrapped = new Error(`微博 WebSocket 创建失败：${error.message}`);
      wrapped.retryable = true;
      throw wrapped;
    }

    let opened = false;
    let settled = false;
    let pingTimer = null;
    let lastActivity = now();
    let resolveOpen;
    let rejectOpen;
    let resolveClosed;
    const openPromise = new Promise((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });
    const closedPromise = new Promise((resolve) => {
      resolveClosed = resolve;
    });

    const cleanup = () => {
      clearInterval(pingTimer);
      pingTimer = null;
      signal?.removeEventListener('abort', onAbort);
    };

    const close = () => {
      try {
        socket.close();
      } catch {
        // 连接可能已经关闭
      }
    };

    function onAbort() {
      close();
    }

    const finish = (closeInfo) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!opened) {
        const error = new Error(
          signal?.aborted
            ? '已取消'
            : `微博 WebSocket 连接失败（code ${closeInfo?.code ?? 1006}）`,
        );
        error.aborted = Boolean(signal?.aborted);
        error.retryable = !signal?.aborted;
        rejectOpen(error);
      }
      resolveClosed(closeInfo);
    };

    const sendJson = (frame) => {
      if (socket.readyState !== 1) throw new Error('微博 WebSocket 未连接');
      socket.send(JSON.stringify(frame));
    };

    const handle = {
      sendJson,
      close,
      closed: closedPromise,
      isOpen: () => socket.readyState === 1,
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    socket.onopen = () => {
      if (signal?.aborted) {
        close();
        return;
      }
      opened = true;
      lastActivity = now();
      resolveOpen(handle);
      pingTimer = setInterval(() => {
        if (socket.readyState !== 1) return;
        if (now() - lastActivity > pongTimeoutMs) {
          close();
          return;
        }
        try {
          sendJson({ type: 'ping' });
        } catch {
          // 下一轮 onclose 会触发重连
        }
      }, pingIntervalMs);
      pingTimer.unref?.();
    };

    socket.onerror = () => {
      // 部分实现只报 error 不报 close；统一按关闭处理，并主动释放连接。
      close();
      finish({ code: 1006, reason: '' });
    };

    socket.onclose = (event) => {
      finish({ code: event?.code ?? 1006, reason: event?.reason ?? '' });
    };

    socket.onmessage = (event) => {
      const raw = toText(event?.data);
      if (raw === 'pong') {
        lastActivity = now();
        return;
      }
      let frame;
      try {
        frame = JSON.parse(raw);
      } catch {
        return;
      }
      lastActivity = now();
      if (frame?.type === 'pong') return;
      if (frame?.type === 'ping') {
        try {
          sendJson({ type: 'pong' });
        } catch {
          // 连接已断，等待 onclose
        }
        return;
      }
      if (frame?.type === 'message') {
        try {
          onMessage?.(frame);
        } catch (error) {
          logger.error?.('微博入站消息处理失败', error);
        }
      }
    };

    return openPromise;
  }

  async function connect({ signal, onMessage, onOpen } = {}) {
    if (connectPromise) return connectPromise;

    connectPromise = (async () => {
      let backoff = Math.max(1, reconnectBaseMs);
      while (!signal?.aborted) {
        let handle = null;
        try {
          const token = await getToken({ signal });
          handle = await openSocket({ token: token.value, signal, onMessage });
          active = handle;
          backoff = Math.max(1, reconnectBaseMs);
          try {
            onOpen?.();
          } catch (error) {
            logger.error?.('微博长连接 onOpen 回调失败', error);
          }

          const closeInfo = await handle.closed;
          if (active === handle) active = null;
          if (signal?.aborted) break;
          if (closeInfo?.code === 4002 || /invalid token/i.test(String(closeInfo?.reason ?? ''))) {
            tokenCache = null;
          }
        } catch (error) {
          if (handle) {
            try { handle.close(); } catch { /* 已关闭 */ }
          }
          if (active === handle) active = null;
          if (signal?.aborted || error?.aborted) break;
          if (error?.fatal) throw error;
          logger.error?.('微博长连接失败', error);
        }

        if (signal?.aborted) break;
        await sleep(backoff, signal);
        backoff = Math.min(Math.max(1, backoff * 2), Math.max(1, reconnectMaxMs));
      }
    })().finally(() => {
      connectPromise = null;
    });

    return connectPromise;
  }

  async function openTransient(signal) {
    if (!transientPending) {
      transientPending = (async () => {
        const token = await getToken({ signal });
        const handle = await openSocket({ token: token.value, signal });
        transientHandle = handle;
        return handle;
      })().finally(() => {
        transientPending = null;
      });
    }
    return transientPending;
  }

  async function withConnection(signal, task) {
    if (active?.isOpen()) return task(active);
    const handle = await openTransient(signal);
    try {
      return await task(handle);
    } finally {
      handle.close();
      if (transientHandle === handle) transientHandle = null;
    }
  }

  function failure(error) {
    if (error?.aborted) {
      return { ok: false, error: '已取消', retryable: true, code: 'ABORTED' };
    }
    return {
      ok: false,
      error: error.message,
      retryable: error.fatal ? false : (error.retryable ?? true),
      code: error.fatal ? 'AUTH_FAILED' : (error.code ?? 'NETWORK'),
    };
  }

  async function sendText({ toUserId, text, signal } = {}) {
    if (typeof toUserId !== 'string' || toUserId === '') {
      return { ok: false, error: '缺少微博接收人 ID', retryable: false, code: 'INVALID_TARGET' };
    }
    if (typeof text !== 'string' || text === '') {
      return { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' };
    }

    const chunks = splitText(text, maxTextLength);
    const messageId = `msg_${now()}_${randomId(random)}`;
    try {
      return await withConnection(signal, async (connection) => {
        for (let index = 0; index < chunks.length; index += 1) {
          connection.sendJson({
            type: 'send_message',
            payload: {
              toUserId,
              text: chunks[index],
              messageId,
              chunkId: index,
              done: index === chunks.length - 1,
            },
          });
          if (index < chunks.length - 1) await sleep(sendChunkDelayMs, signal);
        }
        // 只确认 WebSocket 已写出，官方通道没有发送回执。
        return { ok: true, confirmed: false };
      });
    } catch (error) {
      return failure(error);
    }
  }

  async function sendMedia({ toUserId, kind, media, filename, signal } = {}) {
    if (typeof toUserId !== 'string' || toUserId === '') {
      return { ok: false, error: '缺少微博接收人 ID', retryable: false, code: 'INVALID_TARGET' };
    }
    if (kind !== 'image' && kind !== 'file') {
      return { ok: false, error: `微博不支持媒体类型：${kind}`, retryable: false, code: 'UNSUPPORTED_MEDIA' };
    }

    try {
      const resolved = await mediaBytes(media, { fetchImpl, signal });
      if (!resolved.ok) return resolved;

      const maxBytes = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
      if (resolved.bytes.length > maxBytes) {
        return {
          ok: false,
          error: `微博${kind === 'image' ? '图片' : '文件'}超过 ${maxBytes / 1024 / 1024}MB 限制`,
          retryable: false,
          code: 'MEDIA_TOO_LARGE',
        };
      }

      const mime = resolved.mime || mediaMime(media, kind === 'image' ? 'image/png' : 'application/octet-stream');
      const name = filename ?? resolved.filename ?? mediaFilename(media, '');
      const part = {
        type: kind === 'image' ? 'input_image' : 'input_file',
        ...(name ? { filename: name } : {}),
        source: {
          type: 'base64',
          media_type: mime,
          data: resolved.bytes.toString('base64'),
        },
      };
      const frame = {
        type: 'send_message',
        payload: {
          toUserId,
          text: '',
          messageId: `${kind === 'image' ? 'img' : 'file'}_${now()}_${randomId(random)}`,
          chunkId: 0,
          done: true,
          input: [{ type: 'message', role: 'assistant', content: [part] }],
        },
      };

      return await withConnection(signal, async (connection) => {
        connection.sendJson(frame);
        // 只确认 WebSocket 已写出，官方通道没有发送回执。
        return { ok: true, confirmed: false };
      });
    } catch (error) {
      return failure(error);
    }
  }

  async function status() {
    if (!account?.appId || !account?.appSecret) {
      return { state: 'offline', detail: '未配置 AppID/AppSecret' };
    }
    if (active?.isOpen()) {
      return { state: 'online', detail: 'WebSocket 已连接' };
    }
    try {
      const token = await probeToken({ timeoutMs: statusTimeoutMs });
      return {
        state: 'online',
        detail: `token 有效${token.uid !== undefined ? `（uid ${token.uid}）` : ''}`,
      };
    } catch (error) {
      if (error?.fatal || error?.status === 401 || error?.status === 403) {
        return { state: 'expired', detail: 'AppID/AppSecret 失效，请重新登录' };
      }
      if (error?.aborted) {
        return { state: 'unknown', detail: '状态检测超时' };
      }
      return { state: 'offline', detail: error.message };
    }
  }

  function close() {
    if (active) {
      active.close();
      active = null;
    }
  }

  function logout() {
    close();
    if (transientHandle) {
      try {
        transientHandle.close();
      } catch {
        // 连接可能已经关闭
      }
      transientHandle = null;
    }
    tokenCache = null;
    tokenPending = null;
  }

  return { connect, sendText, sendMedia, status, probeToken, logout, close };
}
