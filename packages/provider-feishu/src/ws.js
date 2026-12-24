// 飞书长连接（官方 WebSocket 事件订阅）：先取连接地址，再按 pbbp2.Frame 收发。
// 协议依据：飞书官方 SDK larksuite/oapi-sdk-python 的 ws/client.py 与 pbbp2.proto（Apache-2.0）。
// 官方约束：事件需在 3 秒内处理并 ACK；连接数为每应用最多 50；同一事件只投递给一个连接。
import { decodeFrame, encodeFrame } from './protobuf.js';

const DEFAULT_API_BASE = 'https://open.feishu.cn/open-apis';
const DEFAULT_WS_BASE = 'https://open.feishu.cn';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DEFAULT_CONFIG = Object.freeze({
  reconnectCount: -1,
  reconnectInterval: 120,
  reconnectNonce: 30,
  pingInterval: 120,
});

function normalizeConfig(raw = {}) {
  const number = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    reconnectCount: number(raw?.ReconnectCount, DEFAULT_CONFIG.reconnectCount),
    reconnectInterval: number(raw?.ReconnectInterval, DEFAULT_CONFIG.reconnectInterval),
    reconnectNonce: number(raw?.ReconnectNonce, DEFAULT_CONFIG.reconnectNonce),
    pingInterval: number(raw?.PingInterval, DEFAULT_CONFIG.pingInterval),
  };
}

function headerValue(frame, key) {
  return frame.headers?.find((header) => header?.key === key)?.value;
}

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

async function toBytes(data) {
  if (data === null || data === undefined) return new Uint8Array();
  if (typeof data === 'string') return encoder.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
  return new Uint8Array();
}

function combineFragments(cache, messageId, sum, seq, chunk, now) {
  let entry = cache.get(messageId);
  if (!entry || entry.expiresAt <= now || entry.chunks.length !== sum) {
    entry = { chunks: new Array(sum).fill(null), expiresAt: now + 5000 };
    cache.set(messageId, entry);
  }
  if (seq >= 0 && seq < entry.chunks.length) entry.chunks[seq] = chunk;
  if (entry.chunks.some((item) => item === null)) {
    if (cache.size > 100) cache.clear();
    return null;
  }

  cache.delete(messageId);
  const total = entry.chunks.reduce((size, item) => size + item.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const item of entry.chunks) {
    merged.set(item, offset);
    offset += item.byteLength;
  }
  return merged;
}

export function createFeishuWsClient({
  account,
  apiBase = DEFAULT_API_BASE,
  wsEndpointBase,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  logger = { error() {} },
  now = Date.now,
  random = Math.random,
} = {}) {
  // 长连接端点不在 /open-apis 下：默认 https://open.feishu.cn/callback/ws/endpoint。
  const endpointBase = wsEndpointBase
    ?? (apiBase ? apiBase.replace(/\/open-apis\/?$/, '') : DEFAULT_WS_BASE);
  let activeSocket = null;
  let stopped = false;
  // 连接诊断：token 有效不等于能收事件，状态接口用这些字段判断长连接是否真正就绪。
  // 只存时间戳/状态/截断后的错误文案，不含临时地址、凭据或事件正文。
  const diagnostics = {
    state: 'idle',
    connectedAt: null,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastDisconnectReason: null,
    lastEventAt: null,
    lastError: null,
    lastErrorAt: null,
    eventsReceived: 0,
    reconnects: 0,
  };

  function getDiagnostics() {
    return { ...diagnostics };
  }

  function recordError(error) {
    diagnostics.lastError = String(error?.message ?? error ?? '未知错误').slice(0, 300);
    diagnostics.lastErrorAt = now();
  }

  async function fetchEndpoint(signal) {
    if (!account?.appId || !account?.appSecret) {
      const error = new Error('飞书长连接缺少 appId / appSecret');
      error.fatal = true;
      throw error;
    }

    const response = await fetchImpl(`${endpointBase}/callback/ws/endpoint`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        locale: 'zh',
        'user-agent': 'allbot-feishu/1.0',
      },
      body: JSON.stringify({ AppID: account.appId, AppSecret: account.appSecret }),
      signal,
    });
    if (!response.ok) throw new Error(`飞书长连接端点获取失败：HTTP ${response.status}`);

    let data = null;
    try {
      data = await response.json();
    } catch {
      throw new Error('飞书长连接端点响应不是 JSON');
    }
    if (data?.code !== 0) {
      const error = new Error(data?.msg ?? `飞书长连接端点获取失败：code ${data?.code}`);
      // 403/514/1000040344 是鉴权失败，重试不会变好；连接数超限等错误继续重试。
      if ([403, 514, 1000040344].includes(Number(data?.code))) error.fatal = true;
      throw error;
    }

    const url = data?.data?.URL;
    if (typeof url !== 'string' || !/^wss?:\/\//i.test(url)) {
      throw new Error('飞书长连接端点响应缺少合法 URL');
    }
    return { url, config: normalizeConfig(data?.data?.ClientConfig) };
  }

  function runSocket({ url, signal, onEvent, onOpen, getConfig, setConfig }) {
    return new Promise((resolve) => {
      let socket;
      try {
        socket = new WebSocketImpl(url);
      } catch (error) {
        logger.error('飞书长连接创建失败', error);
        resolve('failed');
        return;
      }
      activeSocket = socket;
      try {
        socket.binaryType = 'arraybuffer';
      } catch {
        // 部分实现不允许修改，onmessage 里会兼容
      }

      const serviceId = Number(new URL(url).searchParams.get('service_id')) || 0;
      const fragments = new Map();
      let settled = false;
      let opened = false;
      let pingTimer = null;
      let chain = Promise.resolve();

      const finish = (reason) => {
        if (settled) return;
        settled = true;
        clearInterval(pingTimer);
        signal?.removeEventListener('abort', abort);
        if (activeSocket === socket) activeSocket = null;
        if (opened) {
          diagnostics.connectedAt = null;
          diagnostics.lastDisconnectedAt = now();
          diagnostics.lastDisconnectReason = reason;
        }
        try {
          socket.close();
        } catch {
          // 连接可能尚未建立
        }
        resolve(reason);
      };
      const abort = () => finish('aborted');

      const send = (bytes) => {
        try {
          socket.send(bytes);
        } catch (error) {
          logger.error('飞书长连接发送失败', error);
        }
      };

      const startPing = () => {
        clearInterval(pingTimer);
        const intervalMs = Math.max(1, Number(getConfig().pingInterval) || 120) * 1000;
        pingTimer = setInterval(() => {
          send(encodeFrame({
            service: serviceId,
            method: 0,
            headers: [{ key: 'type', value: 'ping' }],
          }));
        }, intervalMs);
        pingTimer.unref?.();
      };

      const ack = (frame, ok, startedAt) => {
        const headers = (frame.headers ?? []).filter((header) => header?.key !== 'biz_rt');
        headers.push({ key: 'biz_rt', value: String(Math.max(0, now() - startedAt)) });
        send(encodeFrame({
          seqID: frame.seqID,
          logID: frame.logID,
          service: frame.service,
          method: frame.method,
          headers,
          payload: encoder.encode(JSON.stringify({ code: ok ? 200 : 500 })),
        }));
      };

      const handleFrame = async (frame) => {
        const type = headerValue(frame, 'type');

        if (frame.method === 0) {
          if (type === 'pong' && frame.payload?.byteLength > 0) {
            try {
              setConfig(normalizeConfig(JSON.parse(decoder.decode(frame.payload))));
            } catch {
              // pong 配置解析失败不影响连接
            }
          }
          return;
        }
        if (frame.method !== 1 || type !== 'event') return;

        const startedAt = now();
        const messageId = headerValue(frame, 'message_id') ?? '';
        const sum = Math.max(1, Number(headerValue(frame, 'sum')) || 1);
        const seq = Math.max(0, Number(headerValue(frame, 'seq')) || 0);
        let payload = frame.payload ?? new Uint8Array();
        if (sum > 1) {
          payload = combineFragments(fragments, messageId, sum, seq, payload, now());
          if (!payload) return;
        }

        let ok = true;
        try {
          const event = JSON.parse(decoder.decode(payload));
          diagnostics.lastEventAt = now();
          diagnostics.eventsReceived += 1;
          await onEvent?.(event);
        } catch (error) {
          ok = false;
          logger.error('飞书长连接事件处理失败', error);
        }
        ack(frame, ok, startedAt);
      };

      signal?.addEventListener('abort', abort, { once: true });
      socket.onopen = () => {
        if (signal?.aborted || stopped) {
          abort();
          return;
        }
        opened = true;
        diagnostics.state = 'connected';
        diagnostics.connectedAt = now();
        diagnostics.lastConnectedAt = diagnostics.connectedAt;
        diagnostics.lastDisconnectReason = null;
        startPing();
        try {
          onOpen?.();
        } catch (error) {
          logger.error('飞书长连接 onOpen 回调失败', error);
        }
      };
      socket.onerror = () => {
        // 个别实现只报 error 不报 close；统一结束本次连接，交给重连循环。
        finish(signal?.aborted ? 'aborted' : (opened ? 'closed' : 'failed'));
      };
      socket.onclose = () => finish(signal?.aborted ? 'aborted' : (opened ? 'closed' : 'failed'));
      socket.onmessage = (event) => {
        chain = chain
          .then(async () => handleFrame(decodeFrame(await toBytes(event?.data))))
          .catch((error) => logger.error('飞书长连接消息处理失败', error));
      };

      if (signal?.aborted) abort();
    });
  }

  async function connect({ signal, onEvent, onOpen } = {}) {
    if (typeof WebSocketImpl !== 'function') {
      throw new Error('当前运行时没有 WebSocket 实现');
    }

    stopped = false;
    diagnostics.state = 'connecting';
    let config = { ...DEFAULT_CONFIG };
    let firstReconnect = true;

    while (!signal?.aborted && !stopped) {
      let failed = false;
      try {
        const endpoint = await fetchEndpoint(signal);
        if (signal?.aborted || stopped) break;
        config = endpoint.config;

        const reason = await runSocket({
          url: endpoint.url,
          signal,
          onEvent,
          onOpen,
          getConfig: () => config,
          setConfig: (next) => { config = next; },
        });
        if (reason === 'aborted' || signal?.aborted || stopped) break;
        if (reason === 'failed') failed = true;
      } catch (error) {
        if (signal?.aborted) break;
        recordError(error);
        if (error?.fatal) {
          diagnostics.connectedAt = null;
          diagnostics.state = 'stopped';
          throw error;
        }
        failed = true;
        logger.error('飞书长连接失败', error);
      }
      if (signal?.aborted || stopped) break;
      diagnostics.state = 'reconnecting';
      diagnostics.reconnects += 1;

      // 第一次重连加随机抖动；连接正常断开后 1 秒内重连，端点/握手失败按服务器间隔退避。
      const jitterMs = firstReconnect
        ? Math.max(0, config.reconnectNonce) * 1000 * random()
        : 0;
      firstReconnect = false;
      await sleep(jitterMs, signal);
      await sleep(failed ? Math.max(1, config.reconnectInterval) * 1000 : 1000, signal);
    }
    diagnostics.connectedAt = null;
    diagnostics.state = 'stopped';
  }

  function close() {
    stopped = true;
    try {
      activeSocket?.close();
    } catch {
      // 连接可能尚未建立
    }
    activeSocket = null;
  }

  return { connect, fetchEndpoint, close, getDiagnostics };
}
