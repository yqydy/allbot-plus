// 企业微信智能机器人长连接：aibot_subscribe → 心跳 → 回调 → aibot_send_msg。
// 协议依据：官方 WecomTeam/aibot-node-sdk（MIT，仅参考帧字段，未复制代码）。
import { createHash } from 'node:crypto';

import { NodeWebSocket } from './node-websocket.js';

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_ACK_TIMEOUT_MS = 5_000;
const MAX_MISSED_PONG = 2;

function randomSuffix() {
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0');
}

export function createWecomAibotClient({
  account,
  WebSocketImpl = NodeWebSocket,
  now = Date.now,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
} = {}) {
  const wsUrl = account?.wsUrl || DEFAULT_WS_URL;
  let socket = null;
  let authenticated = false;
  let heartbeatTimer = null;
  let missedPongs = 0;
  const pending = new Map();
  const pingIds = new Set();

  function requestId(prefix) {
    return `${prefix}_${now()}_${randomSuffix()}`;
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

  function clearPending(error) {
    for (const [reqId, item] of pending) {
      clearTimeout(item.timer);
      pending.delete(reqId);
      item.reject(error);
    }
  }

  function waitForAck(frame) {
    const reqId = frame.headers.req_id;
    return new Promise((resolve, reject) => {
      if (!sendFrame(frame)) {
        const error = new Error('连接未就绪');
        error.retryable = true;
        reject(error);
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(reqId);
        const error = new Error('等待企业微信回执超时');
        error.code = 'ACK_TIMEOUT';
        error.retryable = true;
        reject(error);
      }, ackTimeoutMs);
      timer.unref?.();
      pending.set(reqId, { resolve, reject, timer });
    });
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function startHeartbeat() {
    stopHeartbeat();
    missedPongs = 0;
    heartbeatTimer = setInterval(() => {
      if (!authenticated) return;
      if (missedPongs >= MAX_MISSED_PONG) {
        try {
          socket?.close();
        } catch {
          // 连接可能已经关闭
        }
        return;
      }
      missedPongs += 1;
      const reqId = requestId('ping');
      pingIds.add(reqId);
      sendFrame({ cmd: 'ping', headers: { req_id: reqId } });
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  async function subscribe(onAuthenticated) {
    const frame = {
      cmd: 'aibot_subscribe',
      headers: { req_id: requestId('aibot_subscribe') },
      body: { bot_id: account?.botId, secret: account?.secret },
    };
    const ack = await waitForAck(frame);
    if (ack?.errcode !== undefined && ack.errcode !== 0) {
      const error = new Error(`智能机器人鉴权失败：${ack.errcode} ${ack.errmsg ?? ''}`.trim());
      error.code = 'AUTH_FAILED';
      error.fatal = true;
      throw error;
    }
    authenticated = true;
    startHeartbeat();
    onAuthenticated?.();
  }

  // 建立一条长连接；resolve 时连接已关闭，由调用方决定是否重连。
  function connect({ signal, onMessage, onEvent, onAuthenticated } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ opened: false, authenticated: false });
        return;
      }
      if (typeof WebSocketImpl !== 'function') {
        const error = new Error('当前运行时没有 WebSocket 实现');
        error.fatal = true;
        resolve({ opened: false, authenticated: false, error });
        return;
      }

      let opened = false;
      let settled = false;
      let lastError = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        stopHeartbeat();
        clearPending(new Error('连接已关闭'));
        signal?.removeEventListener('abort', abort);
        const result = {
          opened,
          authenticated,
          ...(lastError?.fatal ? { fatal: true } : {}),
          ...(lastError?.code === 'AUTH_FAILED' ? { authFailed: true } : {}),
          ...(lastError ? { error: lastError } : {}),
        };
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
        socket = new WebSocketImpl(wsUrl);
      } catch (error) {
        resolve({ opened: false, authenticated: false, error });
        return;
      }

      socket.onopen = () => {
        opened = true;
        subscribe(onAuthenticated).catch((error) => {
          lastError = error;
          try {
            socket?.close();
          } catch {
            // 忽略
          }
        });
      };
      socket.onerror = () => {};
      socket.onclose = () => {
        finish();
      };
      socket.onmessage = (event) => {
        if (settled || typeof event?.data !== 'string') return;

        let frame;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }

        const reqId = frame?.headers?.req_id;
        if (reqId && pingIds.has(reqId)) {
          pingIds.delete(reqId);
          missedPongs = 0;
          return;
        }
        if (reqId && pending.has(reqId)) {
          const item = pending.get(reqId);
          pending.delete(reqId);
          clearTimeout(item.timer);
          item.resolve(frame);
          return;
        }
        if (frame?.cmd === 'aibot_msg_callback') {
          onMessage?.(frame.body, frame);
          return;
        }
        if (frame?.cmd === 'aibot_event_callback') {
          const eventType = frame?.body?.event?.eventtype ?? frame?.body?.eventtype;
          onEvent?.(frame.body, frame);
          if (eventType === 'disconnected_event') {
            // 同一个机器人被第二个连接接管：继续重连会互相顶掉，直接停止。
            lastError = new Error('服务端已由新连接接管（disconnected_event）');
            lastError.code = 'SERVER_DISCONNECTED';
            lastError.fatal = true;
            try {
              socket?.close();
            } catch {
              // 忽略
            }
          }
        }
      };
    });
  }

  async function sendMarkdown({ chatid, content, signal } = {}) {
    if (!chatid) {
      return { ok: false, error: '缺少会话 ID', retryable: false, code: 'MISSING_CHAT_ID' };
    }
    if (!authenticated) {
      return { ok: false, error: '智能机器人尚未连接或鉴权未完成', retryable: true, code: 'NOT_CONNECTED' };
    }

    try {
      const frame = {
        cmd: 'aibot_send_msg',
        headers: { req_id: requestId('aibot_send_msg') },
        body: {
          chatid: String(chatid),
          msgtype: 'markdown',
          markdown: { content: String(content ?? '') },
        },
      };
      const ack = await waitForAck(frame);
      if (ack?.errcode === undefined || ack.errcode === 0) return { ok: true };

      return {
        ok: false,
        error: `${ack.errmsg ?? '发送失败'}（errcode ${ack.errcode}）`,
        retryable: false,
        code: `errcode_${ack.errcode}`,
      };
    } catch (error) {
      if (signal?.aborted) {
        return { ok: false, error: '已取消', retryable: false, code: 'ABORTED' };
      }
      return {
        ok: false,
        error: error.message,
        retryable: error.retryable !== false,
        ...(error.code ? { code: error.code } : {}),
      };
    }
  }

  async function request(cmd, body) {
    const frame = { cmd, headers: { req_id: requestId(cmd) }, body };
    const ack = await waitForAck(frame);
    if (ack?.errcode !== undefined && ack.errcode !== 0) {
      const error = new Error(`${cmd} 失败：${ack.errmsg ?? ''}（errcode ${ack.errcode}）`.trim());
      error.code = `errcode_${ack.errcode}`;
      error.retryable = false;
      throw error;
    }
    return ack;
  }

  // 官方 SDK 协议：aibot_upload_media_init → 分片 → finish，分片 512 KiB、最多 100 片。
  async function uploadMedia({ bytes, type, filename = 'file', signal } = {}) {
    if (!authenticated) {
      return { ok: false, error: '智能机器人尚未连接或鉴权未完成', retryable: true, code: 'NOT_CONNECTED' };
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      return { ok: false, error: '媒体内容为空', retryable: false, code: 'EMPTY_MEDIA' };
    }
    const chunkSize = 512 * 1024;
    const totalChunks = Math.ceil(bytes.length / chunkSize);
    if (totalChunks > 100) {
      return { ok: false, error: '智能机器人媒体超过 50 MB 上限', retryable: false, code: 'MEDIA_TOO_LARGE' };
    }
    try {
      const md5 = createHash('md5').update(bytes).digest('hex');
      const init = await request('aibot_upload_media_init', {
        type,
        filename,
        total_size: bytes.length,
        total_chunks: totalChunks,
        md5,
      });
      const uploadId = init?.body?.upload_id;
      if (!uploadId) throw new Error('上传初始化未返回 upload_id');
      for (let index = 0; index < totalChunks; index += 1) {
        if (signal?.aborted) return { ok: false, error: '已取消', retryable: false, code: 'ABORTED' };
        const chunk = bytes.subarray(index * chunkSize, Math.min((index + 1) * chunkSize, bytes.length));
        await request('aibot_upload_media_chunk', {
          upload_id: uploadId,
          chunk_index: index,
          base64_data: chunk.toString('base64'),
        });
      }
      const finish = await request('aibot_upload_media_finish', { upload_id: uploadId });
      const mediaId = finish?.body?.media_id;
      if (!mediaId) throw new Error('上传完成未返回 media_id');
      return { ok: true, mediaId: String(mediaId), type: finish?.body?.type ?? type };
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        retryable: error.retryable !== false,
        ...(error.code ? { code: error.code } : {}),
      };
    }
  }

  async function sendMedia({ chatid, msgtype, mediaId, title, description } = {}) {
    if (!chatid) return { ok: false, error: '缺少会话 ID', retryable: false, code: 'MISSING_CHAT_ID' };
    if (!mediaId) return { ok: false, error: '缺少 media_id', retryable: false, code: 'MISSING_MEDIA_ID' };
    if (!authenticated) {
      return { ok: false, error: '智能机器人尚未连接或鉴权未完成', retryable: true, code: 'NOT_CONNECTED' };
    }
    const content = { media_id: String(mediaId) };
    if (msgtype === 'video') {
      if (title) content.title = String(title);
      if (description) content.description = String(description);
    }
    try {
      await request('aibot_send_msg', { chatid: String(chatid), msgtype, [msgtype]: content });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        retryable: error.retryable !== false,
        ...(error.code ? { code: error.code } : {}),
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
    sendMarkdown,
    sendMedia,
    uploadMedia,
    isAuthenticated: () => authenticated,
  };
}
