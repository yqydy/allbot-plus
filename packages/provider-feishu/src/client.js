// 飞书 API 客户端：tenant_access_token 缓存 + im/v1/messages 发送与媒体上传。
import { mediaBytes } from '../../shared/outbound-media.js';
import {
  FeishuMediaError,
  classifyMediaFailure,
  retryableMediaFailure,
} from './media-errors.js';

const DEFAULT_API_BASE = 'https://open.feishu.cn/open-apis';
const TEXT_LIMIT_BYTES = 150 * 1024;
const CARD_LIMIT_BYTES = 30 * 1024;
const IMAGE_LIMIT_BYTES = 10 * 1024 * 1024;
const FILE_LIMIT_BYTES = 30 * 1024 * 1024;

function retryable({ status, code } = {}) {
  if (status === 429 || status >= 500) return true;
  // 230020：触发频控；99991400：旧频率限制错误码。
  return code === 230020 || code === 99991400;
}

function receiveIdType(peer) {
  const id = String(peer?.id ?? '');
  // 入站会话键是 chat_id（oc_…），群聊和私聊都可以直接用 chat_id 发送；
  // 只有调用方显式给 open_id（ou_…）时才用 open_id。
  if (peer?.messageType === 'group' || id.startsWith('oc_')) return 'chat_id';
  return 'open_id';
}

function fileTypeOf(media) {
  const mime = media?.mime ?? '';
  if (mime.includes('opus') || mime.includes('ogg')) return 'opus';
  if (mime.startsWith('video/mp4')) return 'mp4';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.includes('word')) return 'doc';
  if (mime.includes('excel') || mime.includes('spreadsheet')) return 'xls';
  if (mime.includes('powerpoint') || mime.includes('presentation')) return 'ppt';
  return 'stream';
}

function tokenError(message, { code, status, network = false } = {}) {
  const error = new Error(message);
  if (code !== undefined) error.code = code;
  if (status !== undefined) error.status = status;
  if (network) error.network = true;
  return error;
}

// 飞书错误体：通用 code/msg，部分接口把更详细的权限提示放在 error.message。
function feishuErrorDetails(data) {
  const feishuCode = data?.code !== undefined && data?.code !== null ? data.code : undefined;
  const candidates = [data?.msg, data?.error?.message];
  const feishuMsg = candidates.find((item) => typeof item === 'string' && item.trim() !== '') ?? undefined;
  return { feishuCode, feishuMsg };
}

async function readJsonSafe(response) {
  try {
    if (typeof response?.json === 'function') return await response.json();
  } catch {
    // 错误响应可能不是 JSON（网关/代理错误页）。
  }
  return null;
}

function mediaFailureFromResponse({ operation, status, data }) {
  const { feishuCode, feishuMsg } = feishuErrorDetails(data);
  const reason = classifyMediaFailure({ httpStatus: status, feishuCode });
  return new FeishuMediaError({
    operation,
    reason,
    httpStatus: status,
    ...(feishuCode !== undefined ? { feishuCode } : {}),
    ...(feishuMsg !== undefined ? { feishuMsg } : {}),
    retryable: retryableMediaFailure({ httpStatus: status, feishuCode, reason }),
  });
}

function mediaFailureFromNetwork({ operation, error }) {
  return new FeishuMediaError({
    operation,
    reason: 'network',
    feishuMsg: error?.message,
    cause: error,
    retryable: true,
  });
}

function mediaFailureFromToken({ operation, error }) {
  const network = Boolean(error?.network)
    || error?.code === 'NETWORK'
    || error?.code === 'TIMEOUT';
  const status = typeof error?.status === 'number' ? error.status : undefined;
  const retryable = network || status === 429 || (status !== undefined && status >= 500);
  return new FeishuMediaError({
    operation,
    reason: network ? 'network' : (retryable ? 'upstream' : 'auth_failed'),
    ...(status !== undefined ? { httpStatus: status } : {}),
    ...(typeof error?.code === 'number' ? { feishuCode: error.code } : {}),
    feishuMsg: error?.message,
    cause: error,
    retryable,
  });
}

export function createFeishuClient({
  account,
  apiBase = DEFAULT_API_BASE,
  fetchImpl = globalThis.fetch,
} = {}) {
  let cachedToken = null;
  let cachedUntil = 0;

  async function getTenantAccessToken({ force = false, signal } = {}) {
    if (!force && cachedToken && Date.now() < cachedUntil) return cachedToken;
    if (!account?.appId || !account?.appSecret) {
      throw tokenError('飞书缺少 appId / appSecret', { code: 'NO_CREDENTIALS' });
    }

    let response;
    try {
      response = await fetchImpl(`${apiBase}/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: account.appId, app_secret: account.appSecret }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      const network = error?.name !== 'AbortError';
      throw tokenError(
        `获取 tenant_access_token 失败：${error.message}`,
        { code: network ? 'NETWORK' : 'TIMEOUT', network },
      );
    }
    if (!response.ok) {
      throw tokenError(`获取 tenant_access_token 失败：HTTP ${response.status}`, {
        code: `HTTP_${response.status}`,
        status: response.status,
      });
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      throw tokenError('获取 tenant_access_token 失败：响应不是 JSON', { code: 'INVALID_RESPONSE' });
    }
    if (data?.code !== 0 || !data.tenant_access_token) {
      throw tokenError(data?.msg ?? `获取 tenant_access_token 失败：code ${data?.code}`, {
        code: data?.code,
      });
    }

    cachedToken = data.tenant_access_token;
    const ttlSeconds = Number(data.expire) || 7200;
    cachedUntil = Date.now() + Math.max(0, ttlSeconds - 60) * 1000;
    return cachedToken;
  }

  async function apiGet(path, { signal } = {}) {
    let token;
    try {
      token = await getTenantAccessToken({ signal });
    } catch {
      return null;
    }
    try {
      const response = await fetchImpl(`${apiBase}${path}`, {
        headers: { authorization: `Bearer ${token}` },
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  async function getChat({ chatId, signal } = {}) {
    const json = await apiGet(`/im/v1/chats/${encodeURIComponent(chatId)}`, { signal });
    return json?.code === 0 ? json.data : null;
  }

  async function listChatMembers({ chatId, signal, pageSize = 50, maxPages = 20 } = {}) {
    const items = [];
    let pageToken = '';
    let truncated = false;
    for (let page = 0; page < maxPages; page += 1) {
      const params = new URLSearchParams({
        member_id_type: 'open_id',
        page_size: String(pageSize),
      });
      if (pageToken) params.set('page_token', pageToken);
      const json = await apiGet(
        `/im/v1/chats/${encodeURIComponent(chatId)}/members?${params.toString()}`,
        { signal },
      );
      if (json?.code !== 0) return { items, truncated };
      if (Array.isArray(json.data?.items)) items.push(...json.data.items);
      const nextToken = json.data?.page_token;
      if (!json.data?.has_more || !nextToken) return { items, truncated: false };
      pageToken = nextToken;
      truncated = page === maxPages - 1;
    }
    return { items, truncated };
  }

  async function getChatMembers({ chatId, signal } = {}) {
    const { items } = await listChatMembers({ chatId, signal });
    return items;
  }

  async function getBotOpenId({ signal } = {}) {
    const json = await apiGet('/bot/v3/info', { signal });
    return json?.code === 0 ? (json.bot?.open_id ?? null) : null;
  }

  async function getUserName({ userId, userIdType = 'open_id', signal } = {}) {
    if (!userId) return null;
    let token;
    try {
      token = await getTenantAccessToken({ signal });
    } catch {
      return null;
    }
    try {
      const response = await fetchImpl(
        `${apiBase}/contact/v3/users/${encodeURIComponent(userId)}?user_id_type=${encodeURIComponent(userIdType)}`,
        {
          headers: { authorization: `Bearer ${token}` },
          ...(signal ? { signal } : {}),
        },
      );
      if (!response.ok) return null;
      const data = await response.json();
      const user = data?.data?.user;
      return user?.name ?? user?.en_name ?? null;
    } catch {
      return null;
    }
  }

  async function checkCredentials({ signal } = {}) {
    try {
      await getTenantAccessToken({ force: true, signal });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: error?.code,
        status: error?.status,
        network: Boolean(error?.network),
        message: error?.message ?? '凭据检测失败',
      };
    }
  }

  function reset() {
    cachedToken = null;
    cachedUntil = 0;
  }

  async function sendMessage({ peer, msgType, content, replyTo, uuid, signal } = {}) {
    if (!peer?.id) return { ok: false, error: '缺少 peer.id', retryable: false };

    const serialized = JSON.stringify(content ?? {});
    if (msgType === 'text' && Buffer.byteLength(String(content?.text ?? ''), 'utf8') > TEXT_LIMIT_BYTES) {
      return { ok: false, error: '飞书文本超过 150 KB', retryable: false, code: 'INVALID_REQUEST' };
    }
    if ((msgType === 'post' || msgType === 'interactive')
      && Buffer.byteLength(serialized, 'utf8') > CARD_LIMIT_BYTES) {
      return { ok: false, error: '飞书富文本/卡片超过 30 KB', retryable: false, code: 'INVALID_REQUEST' };
    }

    let token;
    try {
      token = await getTenantAccessToken({ signal });
    } catch (error) {
      return {
        ok: false,
        error: error.message,
        retryable: true,
        ...(error?.network || error?.code === 'NETWORK' || error?.code === 'TIMEOUT'
          ? { reason: 'network' }
          : { reason: 'auth_failed' }),
        ...(typeof error?.status === 'number' ? { httpStatus: error.status } : {}),
        ...(typeof error?.code === 'number' ? { feishuCode: error.code } : {}),
      };
    }

    // 飞书回复接口用入站 message_id；AMS 的 replyTo 字段是 messageId。
    // 出站以平台消息 ID 为准：服务端解析后 messageId 可能仍是内部 ID。
    const replyId = replyTo?.nativeMessageId ?? replyTo?.messageId;
    const url = replyId
      ? `${apiBase}/im/v1/messages/${encodeURIComponent(String(replyId))}/reply`
      : `${apiBase}/im/v1/messages?receive_id_type=${receiveIdType(peer)}`;
    const body = replyId
      ? { msg_type: msgType, content: serialized }
      : {
        receive_id: String(peer.id),
        msg_type: msgType,
        content: serialized,
      };
    if (replyId && replyTo?.mode === 'thread') body.reply_in_thread = true;
    if (uuid !== undefined && uuid !== null && String(uuid) !== '') {
      const idempotencyKey = String(uuid);
      if (idempotencyKey.length > 50) {
        return { ok: false, error: '飞书 uuid 最长为 50 字符', retryable: false, code: 'INVALID_REQUEST' };
      }
      body.uuid = idempotencyKey;
    }

    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      // 请求可能已经到达平台，标记为结果未知，避免 outbox 自动重发造成重复消息。
      return {
        ok: false,
        error: error.message,
        retryable: true,
        outcomeKnown: false,
        reason: 'network',
      };
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      // 错误响应可能没有 JSON 体
    }

    if (!response.ok) {
      const { feishuCode, feishuMsg } = feishuErrorDetails(data);
      return {
        ok: false,
        error: data?.msg ?? feishuMsg ?? `HTTP ${response.status}`,
        retryable: retryable({ status: response.status, code: data?.code }),
        httpStatus: response.status,
        reason: classifyMediaFailure({ httpStatus: response.status, feishuCode }),
        ...(feishuCode !== undefined ? { feishuCode } : {}),
        ...(feishuMsg !== undefined ? { feishuMsg } : {}),
      };
    }
    if (data?.code === 0) {
      const messageId = data.data?.message_id;
      return {
        ok: true,
        ...(messageId !== undefined ? { platformMessageId: String(messageId) } : {}),
      };
    }

    const { feishuCode, feishuMsg } = feishuErrorDetails(data);
    return {
      ok: false,
      error: data?.msg ?? feishuMsg ?? `code ${data?.code}`,
      retryable: retryable({ code: data?.code }),
      reason: classifyMediaFailure({ feishuCode }),
      ...(feishuCode !== undefined ? { feishuCode } : {}),
      ...(feishuMsg !== undefined ? { feishuMsg } : {}),
    };
  }

  async function sendText({ peer, message, signal } = {}) {
    const text = message?.text ?? '';
    if (!text) return { ok: false, error: '空文本', retryable: false };
    return sendMessage({
      peer,
      msgType: 'text',
      content: { text },
      ...(message?.replyTo ? { replyTo: message.replyTo } : {}),
      signal,
    });
  }

  async function uploadMedia({ media, kind, signal } = {}) {
    const resolved = await mediaBytes(media, { fetchImpl, signal });
    if (!resolved.ok) return resolved;

    const size = resolved.bytes?.length ?? 0;
    if (kind === 'image' && size > IMAGE_LIMIT_BYTES) {
      return { ok: false, error: '飞书图片超过 10 MB', retryable: false, code: 'MEDIA_TOO_LARGE' };
    }
    if (kind !== 'image' && size > FILE_LIMIT_BYTES) {
      return { ok: false, error: '飞书文件超过 30 MB', retryable: false, code: 'MEDIA_TOO_LARGE' };
    }

    let token;
    try {
      token = await getTenantAccessToken({ signal });
    } catch (error) {
      return mediaFailureFromToken({ operation: 'upload', error }).toMediaResult();
    }

    const fileType = kind === 'image'
      ? 'image'
      : fileTypeOf({ ...media, mime: resolved.mime ?? media?.mime });
    const filename = resolved.filename ?? (kind === 'image' ? 'image' : 'file');
    const form = new FormData();
    if (kind === 'image') {
      form.append('image_type', 'message');
      form.append('image', new Blob([resolved.bytes], { type: resolved.mime }), filename);
    } else {
      form.append('file_type', fileType);
      form.append('file_name', filename);
      form.append('file', new Blob([resolved.bytes], { type: resolved.mime }), filename);
    }

    let response;
    try {
      response = await fetchImpl(
        `${apiBase}${kind === 'image' ? '/im/v1/images' : '/im/v1/files'}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: form,
          signal,
        },
      );
    } catch (error) {
      return mediaFailureFromNetwork({ operation: 'upload', error }).toMediaResult();
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      // 错误响应可能没有 JSON 体
    }

    if (!response.ok || data?.code !== 0) {
      return mediaFailureFromResponse({
        operation: 'upload',
        status: response.status,
        data,
      }).toMediaResult();
    }

    const key = kind === 'image' ? data.data?.image_key : data.data?.file_key;
    if (!key) {
      return new FeishuMediaError({
        operation: 'upload',
        reason: 'invalid_response',
        httpStatus: response.status,
        message: `飞书媒体上传失败：响应缺少 key（HTTP ${response.status}）`,
        retryable: false,
      }).toMediaResult();
    }
    return { ok: true, key, fileType };
  }

  // 入站媒体：按 message_id + file_key 下载原始字节（图片/文件共用资源接口）。
  // 失败时抛出 FeishuMediaError（保留 HTTP 状态与飞书 code/msg），由上层分类重试/展示。
  async function downloadResource({ messageId, fileKey, type = 'image', signal } = {}) {
    if (!messageId || !fileKey) return null;
    let token;
    try {
      token = await getTenantAccessToken({ signal });
    } catch (error) {
      throw mediaFailureFromToken({ operation: 'download', error });
    }
    let response;
    try {
      response = await fetchImpl(
        `${apiBase}/im/v1/messages/${encodeURIComponent(String(messageId))}`
        + `/resources/${encodeURIComponent(String(fileKey))}?type=${encodeURIComponent(type)}`,
        { headers: { authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) },
      );
    } catch (error) {
      throw mediaFailureFromNetwork({ operation: 'download', error });
    }
    if (!response.ok) {
      const data = await readJsonSafe(response);
      throw mediaFailureFromResponse({
        operation: 'download',
        status: response.status,
        data,
      });
    }
    try {
      return {
        bytes: Buffer.from(await response.arrayBuffer()),
        mime: response.headers.get('content-type') ?? undefined,
      };
    } catch (error) {
      throw new FeishuMediaError({
        operation: 'download',
        reason: 'network',
        feishuMsg: error?.message ?? '读取响应内容失败',
        cause: error,
        retryable: true,
      });
    }
  }

  return {
    getTenantAccessToken,
    checkCredentials,
    getChat,
    getChatMembers,
    listChatMembers,
    getBotOpenId,
    getUserName,
    reset,
    sendText,
    sendMessage,
    uploadMedia,
    downloadResource,
  };
}
