// 钉钉 Stream 客户端：gateway open → WebSocket → 帧 ACK；回复优先 sessionWebhook，过期后走 OpenAPI。
// 协议依据：https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/
// 官方参考实现：https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs
const DEFAULT_API_BASE = 'https://api.dingtalk.com';
const GATEWAY_PATH = '/v1.0/gateway/connections/open';
const TOKEN_PATH = '/v1.0/oauth2/accessToken';
const ROBOT_DM_PATH = '/v1.0/robot/oToMessages/batchSend';
const ROBOT_GROUP_PATH = '/v1.0/robot/groupMessages/send';
const ROBOT_DOWNLOAD_PATH = '/v1.0/robot/messageFiles/download';
const MEDIA_UPLOAD_URL = 'https://oapi.dingtalk.com/media/upload';
const GROUP_INFO_URL = 'https://oapi.dingtalk.com/topapi/sns/conversation/info';
const SCENE_GROUP_MEMBERS_PATH = '/v1.0/im/sceneGroups/members/batchQuery';
const BOT_MESSAGE_TOPIC = '/v1.0/im/bot/messages/get';

const IDLE_TIMEOUT_MS = 90_000;
const IDLE_CHECK_MS = 30_000;

function ackHeaders(frame) {
  return {
    messageId: frame?.headers?.messageId,
    contentType: 'application/json',
  };
}

function callbackAck(frame) {
  return {
    code: 200,
    headers: ackHeaders(frame),
    message: 'OK',
    data: JSON.stringify({ response: null }),
  };
}

// SYSTEM ping 要求原样回传 opaque；官方 SDK 直接回显 headers + data。
function systemAck(frame) {
  return {
    code: 200,
    headers: frame?.headers ?? {},
    message: 'OK',
    data: typeof frame?.data === 'string' ? frame.data : JSON.stringify(frame?.data ?? {}),
  };
}

function eventAck(frame, status = 'SUCCESS') {
  return {
    code: 200,
    headers: ackHeaders(frame),
    message: 'OK',
    data: JSON.stringify({ status }),
  };
}

function retryableStatus(status) {
  return status === 429 || status >= 500;
}

export function createDingtalkClient({
  account,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  now = Date.now,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
} = {}) {
  const apiBase = (account?.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const mediaUploadUrl = account?.mediaUploadUrl || MEDIA_UPLOAD_URL;
  let token = null;
  let pendingToken = null;

  async function readJson(response) {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }

  async function getAccessToken({ signal } = {}) {
    if (token && token.expiresAt - 60_000 > now()) return token.value;
    if (pendingToken) return pendingToken;

    pendingToken = (async () => {
      const response = await fetchImpl(`${apiBase}${TOKEN_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          appKey: account.clientId,
          appSecret: account.clientSecret,
        }),
        signal,
      });
      const data = await readJson(response);
      if (!response.ok || !data?.accessToken) {
        const detail = data?.code ?? data?.message ?? `HTTP ${response.status}`;
        const error = new Error(`钉钉 accessToken 获取失败：${detail}`);
        error.code = data?.code ?? `HTTP_${response.status}`;
        error.retryable = retryableStatus(response.status);
        throw error;
      }
      const expireIn = Number(data.expireIn) > 0 ? Number(data.expireIn) : 7200;
      token = { value: data.accessToken, expiresAt: now() + expireIn * 1000 };
      return token.value;
    })().finally(() => {
      pendingToken = null;
    });

    return pendingToken;
  }

  async function listGroupMembers({ openConversationId, maxResults = 100, nextToken, signal } = {}) {
    if (!openConversationId) throw new Error('缺少 openConversationId');
    const accessToken = await getAccessToken({ signal });
    const response = await fetchImpl(`${apiBase}${SCENE_GROUP_MEMBERS_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify({
        openConversationId,
        maxResults,
        ...(nextToken ? { nextToken } : {}),
      }),
      signal,
    });
    const data = await readJson(response);
    if (!response.ok) {
      const error = new Error(`钉钉群成员查询失败：${data?.message ?? `HTTP ${response.status}`}`);
      error.status = response.status;
      error.code = data?.code;
      error.retryable = retryableStatus(response.status);
      throw error;
    }
    return data ?? {};
  }

  async function openConnection({ signal } = {}) {
    const response = await fetchImpl(`${apiBase}${GATEWAY_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // 不带 Accept: application/json 时钉钉会返回 XML。
        accept: 'application/json',
      },
      body: JSON.stringify({
        clientId: account.clientId,
        clientSecret: account.clientSecret,
        subscriptions: [{ type: 'CALLBACK', topic: BOT_MESSAGE_TOPIC }],
        ua: 'allbot-node/1.0',
      }),
      signal,
    });
    const data = await readJson(response);
    if (!response.ok) {
      const detail = data?.code ?? data?.message ?? `HTTP ${response.status}`;
      const error = new Error(`钉钉 gateway open 失败：${detail}`);
      error.code = data?.code ?? `HTTP_${response.status}`;
      // 4xx（429 除外）基本都是 clientId / clientSecret / 订阅配置问题，重连也不会自愈。
      error.fatal = response.status >= 400 && response.status < 500 && response.status !== 429;
      throw error;
    }
    if (!data?.endpoint || !data?.ticket) {
      const error = new Error('钉钉 gateway open 失败：响应缺少 endpoint / ticket');
      error.fatal = true;
      throw error;
    }
    return data;
  }

  // 建立一条 Stream 连接；关闭后 resolve({ opened })，由调用方重新申请 ticket 再连。
  function connect({ endpoint, ticket, signal, onMessage, onOpen } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        resolve({ opened: false });
        return;
      }
      if (typeof WebSocketImpl !== 'function') {
        reject(new Error('当前运行时没有 WebSocket 实现'));
        return;
      }

      let socket;
      try {
        socket = new WebSocketImpl(`${endpoint}?ticket=${encodeURIComponent(ticket)}`);
      } catch (error) {
        reject(error);
        return;
      }

      let opened = false;
      let settled = false;
      let lastFrameAt = now();
      let idleTimer = null;

      const send = (payload) => {
        try {
          socket.send(JSON.stringify(payload));
        } catch {
          // 连接可能已经关闭，下一次重连会补上。
        }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearInterval(idleTimer);
        signal?.removeEventListener('abort', abort);
        resolve({ opened });
      };
      const abort = () => {
        try {
          socket.close();
        } catch {
          // 连接可能尚未建立
        }
        finish();
      };

      if (idleTimeoutMs > 0 && typeof setInterval === 'function') {
        idleTimer = setInterval(() => {
          if (!opened || settled) return;
          if (now() - lastFrameAt <= idleTimeoutMs) return;
          // 半开连接：服务端 ping 早就该到了，主动关闭触发重连。
          try {
            socket.close();
          } catch {
            // 忽略
          }
        }, Math.min(IDLE_CHECK_MS, idleTimeoutMs));
        idleTimer.unref?.();
      }

      signal?.addEventListener('abort', abort, { once: true });

      socket.onopen = () => {
        opened = true;
        lastFrameAt = now();
        try {
          onOpen?.();
        } catch {
          // 状态回调不能影响连接本身
        }
      };
      socket.onerror = () => {};
      socket.onclose = () => finish();
      socket.onmessage = (event) => {
        if (settled || typeof event?.data !== 'string') return;
        lastFrameAt = now();

        let frame;
        try {
          frame = JSON.parse(event.data);
        } catch {
          return;
        }

        if (frame?.type === 'SYSTEM') {
          const topic = frame?.headers?.topic;
          if (topic === 'ping') {
            send(systemAck(frame));
            return;
          }
          if (topic === 'disconnect') {
            // 服务端约 10 秒后断开；先回 ACK，再主动关闭以便立即重连。
            send(systemAck(frame));
            try {
              socket.close();
            } catch {
              // 忽略
            }
            return;
          }
          // KEEPALIVE / CONNECTED 等不需要回包，官方 SDK 同样忽略。
          return;
        }

        if (frame?.type === 'EVENT') {
          send(eventAck(frame));
          return;
        }

        if (frame?.type === 'CALLBACK') {
          // 机器人消息是 fire-and-forget，但照协议回 ACK，便于平台侧诊断。
          send(callbackAck(frame));
          let payload;
          try {
            payload = typeof frame.data === 'string' ? JSON.parse(frame.data || '{}') : (frame.data ?? {});
          } catch {
            return;
          }
          onMessage?.(payload, frame);
        }
      };

      if (signal?.aborted) abort();
    });
  }

  async function sendToWebhook({ url, payload, signal } = {}) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });

      const data = await readJson(response);
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: retryableStatus(response.status),
          code: `HTTP_${response.status}`,
        };
      }
      if (data?.errcode === undefined || data.errcode === 0) return { ok: true };

      const message = String(data.errmsg ?? `errcode ${data.errcode}`);
      if (data.errcode === 300001 || /session.*(不存在|expired|invalid)/i.test(message)) {
        return { ok: false, error: message, retryable: false, code: 'SESSION_EXPIRED' };
      }
      const rateLimited = data.errcode === 130101 || /too\s*fast|限流/i.test(message);
      return {
        ok: false,
        error: message,
        retryable: rateLimited,
        code: rateLimited ? 'RATE_LIMITED' : `errcode_${data.errcode}`,
      };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  async function sendRobotMessage({
    messageType,
    conversationId,
    staffId,
    robotCode,
    msgKey,
    msgParam,
    signal,
  } = {}) {
    if (!robotCode) {
      return {
        ok: false,
        error: '缺少 robotCode，无法主动发送；请在入站消息后重试或在配置里填 robotCode',
        retryable: false,
        code: 'MISSING_ROBOT_CODE',
      };
    }

    const isGroup = messageType === 'group';
    if (!conversationId) {
      return {
        ok: false,
        error: '缺少会话 ID（conversationId / openConversationId）',
        retryable: false,
        code: 'MISSING_CONVERSATION_ID',
      };
    }
    if (!isGroup && !staffId) {
      return {
        ok: false,
        error: '单聊主动发送需要 senderStaffId；请等对方再发一条消息，或在配置里补 robotCode 后重试',
        retryable: false,
        code: 'MISSING_STAFF_ID',
      };
    }

    try {
      const accessToken = await getAccessToken({ signal });
      const body = isGroup
        ? {
          robotCode,
          openConversationId: conversationId,
          msgKey,
          msgParam: JSON.stringify(msgParam),
        }
        : {
          robotCode,
          userIds: [staffId],
          msgKey,
          msgParam: JSON.stringify(msgParam),
        };

      const response = await fetchImpl(`${apiBase}${isGroup ? ROBOT_GROUP_PATH : ROBOT_DM_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': accessToken,
        },
        body: JSON.stringify(body),
        signal,
      });
      const data = await readJson(response);

      if (!response.ok) {
        const code = data?.code ?? `HTTP_${response.status}`;
        const message = data?.message ?? `HTTP ${response.status}`;
        const retryable = retryableStatus(response.status)
          || code === 'send.too.fast'
          || /flow.?control|限流/i.test(String(message));
        return { ok: false, error: `${code}: ${message}`, retryable, code };
      }

      if (!isGroup) {
        const invalid = Array.isArray(data?.invalidStaffIdList) ? data.invalidStaffIdList : [];
        const flowControlled = Array.isArray(data?.flowControlledStaffIdList)
          ? data.flowControlledStaffIdList
          : [];
        if (invalid.length > 0) {
          return {
            ok: false,
            error: `钉钉无效接收人：${invalid.join(',')}`,
            retryable: false,
            code: 'INVALID_STAFF_ID',
          };
        }
        if (flowControlled.length > 0) {
          return {
            ok: false,
            error: `钉钉限流：${flowControlled.join(',')}`,
            retryable: true,
            code: 'RATE_LIMITED',
          };
        }
      }

      // processQueryKey 不是消息 ID，不能当 platformMessageId 存。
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

  // 入站媒体：downloadCode + robotCode 换临时 downloadUrl，供页面直接加载。
  async function downloadMedia({ downloadCode, robotCode, signal } = {}) {
    if (!downloadCode) {
      return { ok: false, error: '缺少 downloadCode', retryable: false, code: 'MEDIA_UNRESOLVED' };
    }
    if (!robotCode) {
      return { ok: false, error: '缺少 robotCode，无法下载媒体', retryable: false, code: 'MISSING_ROBOT_CODE' };
    }

    try {
      const accessToken = await getAccessToken({ signal });
      const response = await fetchImpl(`${apiBase}${ROBOT_DOWNLOAD_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': accessToken,
        },
        body: JSON.stringify({ downloadCode, robotCode }),
        signal,
      });
      const data = await readJson(response);
      if (!response.ok || !data?.downloadUrl) {
        return {
          ok: false,
          error: data?.message ?? `HTTP ${response.status}`,
          retryable: retryableStatus(response.status),
          code: data?.code ?? `HTTP_${response.status}`,
        };
      }
      return { ok: true, url: data.downloadUrl };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  // 出站媒体：multipart 上传换 media_id；文件字段名必须是 media。
  async function uploadMedia({ bytes, filename, mime, type, signal } = {}) {
    if (!bytes || typeof FormData !== 'function' || typeof Blob !== 'function') {
      return {
        ok: false,
        error: '当前运行时缺少媒体字节或 FormData/Blob',
        retryable: false,
        code: 'MEDIA_UNRESOLVED',
      };
    }

    try {
      const accessToken = await getAccessToken({ signal });
      const form = new FormData();
      form.append('type', type);
      form.append('media', new Blob([bytes], { type: mime || 'application/octet-stream' }), filename);
      const response = await fetchImpl(`${mediaUploadUrl}?access_token=${encodeURIComponent(accessToken)}`, {
        method: 'POST',
        body: form,
        signal,
      });
      const data = await readJson(response);
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: retryableStatus(response.status),
          code: `HTTP_${response.status}`,
        };
      }
      if (data?.errcode !== 0 || !data?.media_id) {
        const message = String(data?.errmsg ?? `errcode ${data?.errcode}`);
        const rateLimited = data?.errcode === 130101 || /too\s*fast|限流/i.test(message);
        return {
          ok: false,
          error: message,
          retryable: rateLimited,
          code: rateLimited ? 'RATE_LIMITED' : `errcode_${data?.errcode}`,
        };
      }
      return { ok: true, mediaId: data.media_id };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  // 群名查询：官方 topapi；部分企业内部应用没有 chat 授权，失败时由调用方返回 null。
  async function getGroupTitle({ openConversationId, signal } = {}) {
    if (!openConversationId) {
      return { ok: false, error: '缺少 openConversationId', retryable: false };
    }

    try {
      const accessToken = await getAccessToken({ signal });
      const response = await fetchImpl(
        `${GROUP_INFO_URL}?access_token=${encodeURIComponent(accessToken)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ open_conversation_id: openConversationId }),
          signal,
        },
      );
      const data = await readJson(response);
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: retryableStatus(response.status),
          code: `HTTP_${response.status}`,
        };
      }
      if (data?.errcode !== 0) {
        return {
          ok: false,
          error: String(data?.errmsg ?? `errcode ${data?.errcode}`),
          retryable: false,
          code: `errcode_${data?.errcode}`,
        };
      }
      const title = typeof data?.result?.title === 'string' ? data.result.title.trim() : '';
      if (title === '') {
        return { ok: false, error: '响应缺少群名称', retryable: false };
      }
      return { ok: true, title };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  return {
    apiBase,
    getAccessToken,
    listGroupMembers,
    openConnection,
    connect,
    sendToWebhook,
    sendRobotMessage,
    downloadMedia,
    uploadMedia,
    getGroupTitle,
  };
}
