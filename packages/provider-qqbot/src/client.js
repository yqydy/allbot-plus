// QQ 官方机器人客户端：Access Token → 网关/OpenAPI；出站按频道、群聊、C2C 分路。
// 事实来源：QQ 机器人官方文档（2026-08-10 起统一域名 api.bot.qq.com）。
import { mediaBytes } from '../../shared/outbound-media.js';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const PROD_BASE = 'https://api.bot.qq.com';
const SANDBOX_BASE = 'https://sandbox.api.sgroup.qq.com';

// GROUP_AND_C2C_EVENT：群 @ 消息与单聊消息。频道场景由账号配置 intents 覆盖。
const DEFAULT_INTENTS = 1 << 25;

const RETRYABLE_CODES = new Set([304082, 304083, 40034004, 50055001, 50055006]);

const SNOWFLAKE = /^\d+$/;

// 群聊/单聊 files 接口二进制直传上限；超过需要压缩或改用公网 URL（分片上传本期未实现）。
const MAX_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024;

const UPLOAD_EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'audio/silk': 'silk',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
});

// 各 file_type 可接受的扩展名；上传记录里的文件名可能是 adapter 兜底的 .bin，
// 直接用 .bin 配 file_type=1 可能被平台判为不支持的文件格式，因此按 MIME 纠正扩展名。
const MEDIA_EXTENSIONS = Object.freeze({
  1: new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']),
  2: new Set(['mp4']),
  3: new Set(['silk', 'mp3', 'wav']),
});

function defaultUploadFilename(fileType, mime) {
  const base = fileType === 1 ? 'image' : (fileType === 2 ? 'video' : (fileType === 3 ? 'audio' : 'file'));
  const normalized = String(mime ?? '').split(';')[0].trim().toLowerCase();
  const fallback = fileType === 1 ? 'png' : (fileType === 2 ? 'mp4' : (fileType === 3 ? 'silk' : 'bin'));
  return `${base}.${UPLOAD_EXTENSIONS[normalized] ?? fallback}`;
}

function normalizedMediaFilename(name, fileType, mime) {
  const allowed = MEDIA_EXTENSIONS[fileType];
  if (!allowed) return name;
  const match = /\.([^./\\]+)$/.exec(name);
  const current = match ? match[1].toLowerCase() : '';
  if (current && allowed.has(current)) return name;
  const normalized = String(mime ?? '').split(';')[0].trim().toLowerCase();
  const extension = UPLOAD_EXTENSIONS[normalized]
    ?? defaultUploadFilename(fileType, mime).split('.').pop();
  const base = current ? name.slice(0, -(current.length + 1)) : name;
  return `${base || defaultUploadFilename(fileType, mime).replace(/\.[^.]+$/, '')}.${extension}`;
}

// 文件名优先级：upload 记录/媒体段自带文件名 → 按 file_type + MIME 推导的默认名。
function uploadFilename({ media, resolved, fileType }) {
  const mime = resolved?.mime ?? media?.mime;
  for (const candidate of [resolved?.filename, media?.filename]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const name = candidate.replace(/[\\/\u0000-\u001f]/g, '_').trim();
      return normalizedMediaFilename(name, fileType, mime);
    }
  }
  return defaultUploadFilename(fileType, mime);
}

export function sceneOf(peer) {
  const id = String(peer?.id ?? '');
  if (peer?.messageType === 'group') {
    return SNOWFLAKE.test(id) ? 'guild_channel' : 'group';
  }
  return SNOWFLAKE.test(id) ? 'guild_dm' : 'c2c';
}

const PATH_KEYS = Object.freeze({
  guild_channel: 'guildChannel',
  guild_dm: 'guildDm',
  group: 'group',
  c2c: 'c2c',
});

function fillTemplate(template, peer) {
  const id = encodeURIComponent(String(peer?.id ?? ''));
  return template
    .replaceAll('{channel_id}', id)
    .replaceAll('{guild_id}', id)
    .replaceAll('{group_openid}', id)
    .replaceAll('{user_openid}', id)
    .replaceAll('{openid}', id);
}

function resolvePath(account, peer) {
  const scene = sceneOf(peer);
  const paths = account.paths ?? {};
  const override = paths[PATH_KEYS[scene]] ?? paths.fallback?.[peer?.messageType];
  if (typeof override === 'string' && override !== '') {
    return fillTemplate(override, peer);
  }

  const id = encodeURIComponent(String(peer?.id ?? ''));
  switch (scene) {
    case 'guild_channel':
      return `/channels/${id}/messages`;
    case 'guild_dm':
      return `/dms/${id}/messages`;
    case 'group':
      return `/v2/groups/${id}/messages`;
    default:
      return `/v2/users/${id}/messages`;
  }
}

function resolveUploadPath(peer) {
  const scene = sceneOf(peer);
  const id = encodeURIComponent(String(peer?.id ?? ''));
  if (scene === 'group') return `/v2/groups/${id}/files`;
  if (scene === 'c2c') return `/v2/users/${id}/files`;
  return null;
}

function retryableFor(response, code) {
  return response.status === 429
    || response.status >= 500
    || RETRYABLE_CODES.has(Number(code));
}

export function createQqbotClient({
  account,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const baseUrl = account.apiBase || (account.sandbox ? SANDBOX_BASE : PROD_BASE);
  let cachedToken = null;
  let cachedUntil = 0;

  async function getAccessToken({ force = false, signal } = {}) {
    if (!force && cachedToken && Date.now() < cachedUntil) return cachedToken;

    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appId: account.appId,
        // 开放平台文档的请求体字段是 clientSecret；配置契约沿用 appSecret。
        clientSecret: account.appSecret || account.clientSecret,
      }),
      signal,
    });
    if (!response.ok) {
      const error = new Error(`获取 access token 失败：HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }

    const data = await response.json();
    if (!data?.access_token) {
      const detail = [data?.code, data?.message ?? data?.msg].filter(Boolean).join(' ');
      throw new Error(`获取 access token 失败${detail ? `：${detail}` : '：响应缺少 access_token'}`);
    }

    cachedToken = data.access_token;
    const ttlSeconds = Number(data.expires_in) || 7200;
    cachedUntil = Date.now() + Math.max(0, ttlSeconds - 60) * 1000;
    return cachedToken;
  }

  async function getGatewayUrl(token) {
    const response = await fetchImpl(`${baseUrl}/gateway`, {
      method: 'GET',
      headers: { authorization: `QQBot ${token}` },
    });
    if (!response.ok) throw new Error(`获取网关失败：HTTP ${response.status}`);

    const data = await response.json();
    if (!data?.url) throw new Error('获取网关失败：响应缺少 url');
    return data.url;
  }

  function connect({ token, gatewayUrl, signal, onEvent, onState }) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      if (typeof WebSocketImpl !== 'function') {
        throw new Error('当前运行时没有 WebSocket 实现');
      }

      const socket = new WebSocketImpl(gatewayUrl);
      let heartbeatTimer = null;
      let lastSeq = null;
      let settled = false;
      let closeDetail = null;

      const send = (payload) => {
        try {
          socket.send(JSON.stringify(payload));
        } catch {
          // 连接可能已关闭
        }
      };

      const cleanup = () => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        signal?.removeEventListener('abort', abort);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const abort = () => {
        try {
          socket.close();
        } catch {
          // 连接可能尚未建立
        }
        finish();
      };

      signal?.addEventListener('abort', abort, { once: true });

      socket.onopen = () => {
        onState?.('connected');
        send({
          op: 2,
          d: {
            token: `QQBot ${token}`,
            intents: Number(account.intents ?? DEFAULT_INTENTS),
            shard: [0, 1],
            properties: {
              $os: process.platform,
              $browser: 'allbot',
              $device: 'allbot',
            },
          },
        });
      };

      socket.onmessage = (event) => {
        if (signal?.aborted || typeof event?.data !== 'string') return;
        let payload;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        if (payload?.s !== undefined) lastSeq = payload.s;

        if (payload?.op === 10) {
          const interval = Math.max(1000, Number(payload.d?.heartbeat_interval) || 45000);
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          heartbeatTimer = setInterval(() => send({ op: 1, d: lastSeq }), interval);
          heartbeatTimer.unref?.();
          return;
        }
        // 7=重连，9=无效会话：交给上层重新取网关并连接。
        if (payload?.op === 7 || payload?.op === 9) {
          closeDetail = payload.op === 9 ? 'INVALID_SESSION' : 'RECONNECT';
          try {
            socket.close();
          } catch {
            // 连接可能已关闭
          }
          return;
        }
        if (payload?.op === 0 && typeof payload.t === 'string') {
          onEvent?.(payload.t, payload.d);
        }
      };

      socket.onerror = () => {};
      socket.onclose = (event) => {
        onState?.('disconnected', {
          code: closeDetail ?? event?.code ?? null,
          reason: event?.reason ?? null,
        });
        finish();
      };
    });
  }

  async function listGroupMembers({ groupOpenid, cursor = '', limit = 30, signal } = {}) {
    const token = await getAccessToken({ signal });
    const url = new URL(`${baseUrl}/v2/groups/${encodeURIComponent(groupOpenid)}/members`);
    url.searchParams.set('limit', String(limit));
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetchImpl(url.toString(), {
      headers: { authorization: `QQBot ${token}` },
      signal,
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      // 错误响应可能没有 JSON 体
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        code: data?.code,
        message: data?.message ?? data?.msg ?? `HTTP ${response.status}`,
      };
    }
    return {
      ok: true,
      members: Array.isArray(data?.members) ? data.members : [],
      nextCursor: data?.next_cursor ?? '',
    };
  }

  async function sendMessage({ peer, body, signal }) {
    if (!peer?.id) return { ok: false, error: '缺少 peer.id', retryable: false };

    try {
      const token = await getAccessToken();
      const response = await fetchImpl(`${baseUrl}${resolvePath(account, peer)}`, {
        method: 'POST',
        headers: {
          authorization: `QQBot ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });

      let data = null;
      try {
        data = await response.json();
      } catch {
        // 错误响应可能没有 JSON 体
      }

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) cachedToken = null;
        return {
          ok: false,
          error: data?.message ?? data?.msg ?? `HTTP ${response.status}`,
          retryable: retryableFor(response, data?.code),
        };
      }
      // msg_id + msg_seq 重复发送会被平台去重；说明上一次其实已经送达。
      if (Number(data?.code) === 40054005) {
        return { ok: true, duplicate: true };
      }
      if (data?.code !== undefined && Number(data.code) !== 0) {
        return {
          ok: false,
          error: data?.message ?? data?.msg ?? `code ${data.code}`,
          retryable: retryableFor(response, data.code),
        };
      }

      return {
        ok: true,
        ...(data?.id !== undefined ? { platformMessageId: String(data.id) } : {}),
      };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  async function sendText({ peer, message, signal }) {
    const text = message?.text ?? '';
    if (!text) return { ok: false, error: '空文本', retryable: false };

    const body = { content: text, msg_type: 0 };
    const replyId = message?.msgId ?? message?.replyToMessageId;
    if (replyId !== undefined && replyId !== null && replyId !== '') {
      body.msg_id = String(replyId);
      body.msg_seq = Number(message?.msgSeq ?? 1);
    }
    return sendMessage({ peer, body, signal });
  }

  // QQ 富媒体必须先换 file_info；频道端点不支持该上传接口。
  // 群聊/单聊：url 仍走 url；uploadId/data 读取字节后以 file_data(base64) 上传（≤5MB，file_name 必填）。
  async function uploadMedia({ peer, media, fileType, signal }) {
    if (!peer?.id) return { ok: false, error: '缺少 peer.id', retryable: false };

    const path = resolveUploadPath(peer);
    if (!path) {
      return {
        ok: false,
        error: 'QQ 频道（含频道私信）仅支持公网 URL 媒体；平台不支持上传本地/uploadId 文件',
        retryable: false,
        code: 'PLATFORM_UNSUPPORTED',
      };
    }
    if (!media || typeof media !== 'object') {
      return { ok: false, error: '缺少媒体引用', retryable: false, code: 'MEDIA_UNRESOLVED' };
    }

    let payload;
    if (media.kind === 'url') {
      if (typeof media.url !== 'string' || media.url === '') {
        return { ok: false, error: '缺少媒体 URL', retryable: false, code: 'MEDIA_UNRESOLVED' };
      }
      payload = { file_type: fileType, url: media.url, srv_send_msg: false };
    } else if (media.kind === 'uploadId' || media.kind === 'data') {
      const resolved = await mediaBytes(media);
      if (!resolved.ok) return resolved;
      const bytes = resolved.bytes;
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        return { ok: false, error: '媒体内容为空', retryable: false, code: 'EMPTY_MEDIA' };
      }
      if (bytes.length > MAX_DIRECT_UPLOAD_BYTES) {
        return {
          ok: false,
          error: `QQ 群聊/单聊直接上传仅支持 5MB 以内的媒体（当前 ${bytes.length} 字节）；请压缩后重试或改用公网 URL`,
          retryable: false,
          code: 'MEDIA_TOO_LARGE',
        };
      }
      payload = {
        file_type: fileType,
        file_name: uploadFilename({ media, resolved, fileType }),
        file_data: bytes.toString('base64'),
        srv_send_msg: false,
      };
    } else {
      return {
        ok: false,
        error: `QQ 群聊/单聊不支持该媒体来源：${media.kind ?? 'unknown'}`,
        retryable: false,
        code: 'MEDIA_UNRESOLVED',
      };
    }

    try {
      const token = await getAccessToken();
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          authorization: `QQBot ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal,
      });

      let data = null;
      try {
        data = await response.json();
      } catch {
        // 错误响应可能没有 JSON 体
      }

      if (!response.ok || !data?.file_info) {
        if (response.status === 401 || response.status === 403) cachedToken = null;
        return {
          ok: false,
          error: data?.message ?? data?.msg ?? `HTTP ${response.status}`,
          retryable: retryableFor(response, data?.code),
        };
      }
      return { ok: true, fileInfo: data.file_info };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  async function getOpenApi(path, { signal } = {}) {
    let token = await getAccessToken({ signal });
    let response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'GET',
      headers: { authorization: `QQBot ${token}` },
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      token = await getAccessToken({ force: true, signal });
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'GET',
        headers: { authorization: `QQBot ${token}` },
        signal,
      });
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      // 错误响应可能没有 JSON 体
    }
    return { ok: response.ok, status: response.status, data };
  }

  async function getUserInfo({ openid, signal } = {}) {
    return getOpenApi(`/v2/users/${encodeURIComponent(String(openid ?? ''))}/info`, { signal });
  }

  async function getGroupInfo({ groupOpenid, signal } = {}) {
    return getOpenApi(`/v2/groups/${encodeURIComponent(String(groupOpenid ?? ''))}/info`, { signal });
  }

  async function getBotInfo({ token, signal } = {}) {
    try {
      const response = await fetchImpl(`${baseUrl}/users/@me`, {
        method: 'GET',
        headers: { authorization: `QQBot ${token}` },
        signal,
      });
      let data = null;
      try {
        data = await response.json();
      } catch {
        // 错误响应可能没有 JSON 体
      }
      return { ok: response.ok, status: response.status, data };
    } catch (error) {
      return { ok: false, status: 0, error };
    }
  }

  // 账号在线探测：token 有效 + 机器人身份可读。凭据失效映射为 expired。
  async function probe({ signal } = {}) {
    try {
      let token = await getAccessToken({ signal });
      let info = await getBotInfo({ token, signal });
      if (info.status === 401 || info.status === 403) {
        token = await getAccessToken({ force: true, signal });
        info = await getBotInfo({ token, signal });
      }
      if (info.ok) {
        return {
          state: 'online',
          detail: info.data?.username ? `机器人：${info.data.username}` : 'access_token 有效',
        };
      }
      if (info.status === 401 || info.status === 403) {
        return { state: 'expired', detail: 'AppID/AppSecret 无效或已被重置' };
      }
      if (info.error) {
        return { state: 'unknown', detail: info.error.message ?? '网络错误' };
      }
      if (info.status === 404) {
        return { state: 'offline', detail: '机器人不存在或接口不可用' };
      }
      return { state: 'unknown', detail: `机器人信息接口 HTTP ${info.status}` };
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        return { state: 'expired', detail: 'AppID/AppSecret 无效或已被重置' };
      }
      return { state: 'unknown', detail: error?.message ?? '状态检测失败' };
    }
  }

  return {
    getAccessToken,
    getGatewayUrl,
    getBotInfo,
    getUserInfo,
    getGroupInfo,
    probe,
    connect,
    sendText,
    sendMessage,
    listGroupMembers,
    uploadMedia,
  };
}
