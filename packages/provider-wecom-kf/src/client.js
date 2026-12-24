// 企业微信客服 API 客户端：access_token 缓存 + sync_msg 拉取 + send_msg 发送 + 临时素材上传。
// 官方文档：https://developer.work.weixin.qq.com/document/path/94670（接收）
//           https://developer.work.weixin.qq.com/document/path/96427（发送）
//           https://developer.work.weixin.qq.com/document/path/90253（上传临时素材）
// 未复制任何第三方实现；字段与限制均以官方文档为准。
import { mediaBytes } from '../../shared/outbound-media.js';

const API_BASE = 'https://qyapi.weixin.qq.com';

// access_token 失效 / 过期 / 缺失：刷新后重试一次。
const TOKEN_ERRCODES = new Set([40014, 42001, 41001]);
// 账号状态检测：这些错误都说明凭据已经不能用了（Secret/CorpID 变更或失效）。
const EXPIRED_ERRCODES = new Set([40001, 40013, 40014, 41001, 42001]);

// 官方上传临时素材限制。
const MEDIA_LIMITS = Object.freeze({
  image: 10 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  file: 20 * 1024 * 1024,
});

const MEDIA_FORMATS = Object.freeze({
  image: { mimes: ['image/jpeg', 'image/jpg', 'image/png'], exts: ['jpg', 'jpeg', 'png'] },
  voice: { mimes: ['audio/amr', 'audio/amr-wb'], exts: ['amr'] },
  video: { mimes: ['video/mp4'], exts: ['mp4'] },
  file: null,
});

function extensionOf(filename) {
  const name = String(filename ?? '');
  const index = name.lastIndexOf('.');
  return index >= 0 ? name.slice(index + 1).toLowerCase() : '';
}

function formatAllowed(type, mime, filename) {
  const rule = MEDIA_FORMATS[type];
  if (!rule) return true;
  const normalizedMime = String(mime ?? '').toLowerCase().split(';')[0].trim();
  const ext = extensionOf(filename);
  if (!normalizedMime || normalizedMime === 'application/octet-stream') {
    return ext === '' || rule.exts.includes(ext);
  }
  return rule.mimes.includes(normalizedMime) || (ext !== '' && rule.exts.includes(ext));
}

function parseFilename(disposition) {
  const value = String(disposition ?? '');
  const encoded = value.match(/filename\*=UTF-8''([^;]+)/i);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      return encoded[1].trim();
    }
  }
  const plain = value.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1].trim() : null;
}

function extensionForMime(mime) {
  switch (String(mime ?? '').toLowerCase().split(';')[0].trim()) {
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'audio/amr':
    case 'audio/amr-wb':
      return 'amr';
    case 'video/mp4':
      return 'mp4';
    default:
      return 'bin';
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    // 错误响应可能没有 JSON 体。
    return null;
  }
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

export function createWecomKfClient({ account, fetchImpl = globalThis.fetch } = {}) {
  const secret = account?.corpSecret ?? account?.secret;
  let cachedToken = null;
  let cachedUntil = 0;
  let tokenPromise = null;

  function tokenUrl() {
    return `${API_BASE}/cgi-bin/gettoken?corpid=${encodeURIComponent(account.corpId)}&corpsecret=${encodeURIComponent(secret)}`;
  }

  function cacheToken(data) {
    cachedToken = data.access_token;
    const ttlSeconds = Number(data.expires_in) || 7200;
    cachedUntil = Date.now() + Math.max(0, ttlSeconds - 60) * 1000;
  }

  async function fetchAccessToken() {
    if (!account?.corpId || !secret) throw new Error('未配置 corpId 或微信客服 Secret');

    const response = await fetchImpl(tokenUrl(), { method: 'GET' });
    const data = await readJson(response);

    if (!response.ok) throw new Error(`获取 access token 失败：HTTP ${response.status}`);
    if (data?.errcode !== 0 || !data.access_token) {
      throw new Error(data?.errmsg ?? `获取 access token 失败：errcode ${data?.errcode}`);
    }

    cacheToken(data);
    return cachedToken;
  }

  // 在线状态探针：强制检查 gettoken，不依赖缓存；只返回可展示的状态，不返回凭据。
  async function probe({ signal } = {}) {
    if (!account?.corpId || !secret) {
      return { state: 'expired', detail: '未配置 corpId 或微信客服 Secret' };
    }

    try {
      const response = await fetchImpl(tokenUrl(), { method: 'GET', signal });
      const data = await readJson(response);

      if (!response.ok) {
        return { state: 'offline', detail: `gettoken HTTP ${response.status}` };
      }
      if (data?.errcode === 0 && data.access_token) {
        cacheToken(data);
        return { state: 'online', detail: 'access_token 有效' };
      }
      if (EXPIRED_ERRCODES.has(data?.errcode)) {
        cachedToken = null;
        cachedUntil = 0;
        return { state: 'expired', detail: data?.errmsg ?? `errcode ${data?.errcode}` };
      }
      return { state: 'offline', detail: data?.errmsg ?? `errcode ${data?.errcode}` };
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        return { state: 'unknown', detail: 'gettoken 检测超时' };
      }
      return { state: 'unknown', detail: error?.message ?? 'gettoken 检测失败' };
    }
  }

  function resetToken() {
    cachedToken = null;
    cachedUntil = 0;
  }

  // 单飞：并发调用共享同一个 gettoken 请求，避免 token 端限流。
  function getAccessToken({ force = false } = {}) {
    if (!force && cachedToken && Date.now() < cachedUntil) return Promise.resolve(cachedToken);
    if (tokenPromise) return tokenPromise;

    tokenPromise = fetchAccessToken().finally(() => {
      tokenPromise = null;
    });
    return tokenPromise;
  }

  async function request(path, {
    method = 'GET',
    body,
    signal,
    tokenRetry = true,
  } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let accessToken;
      try {
        accessToken = await getAccessToken({ force: attempt > 0 });
      } catch (error) {
        return { ok: false, status: 0, error: error.message, retryable: true, data: null };
      }
      const separator = path.includes('?') ? '&' : '?';
      const url = `${API_BASE}${path}${separator}access_token=${encodeURIComponent(accessToken)}`;

      let response;
      try {
        response = await fetchImpl(url, {
          method,
          ...(payload === undefined ? {} : {
            headers: { 'content-type': 'application/json' },
            body: payload,
          }),
          signal,
        });
      } catch (error) {
        return { ok: false, status: 0, error: error.message, retryable: true, data: null };
      }

      const data = await readJson(response);
      if (TOKEN_ERRCODES.has(data?.errcode) && tokenRetry && attempt === 0) continue;

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}`,
          retryable: isRetryableStatus(response.status),
          data,
        };
      }
      if (data?.errcode !== 0) {
        return {
          ok: false,
          status: response.status,
          error: data?.errmsg ?? `errcode ${data?.errcode}`,
          retryable: data?.errcode === 45009 || data?.errcode === -1,
          data,
        };
      }
      return { ok: true, status: response.status, data };
    }

    return { ok: false, status: 0, error: 'access_token 刷新后仍未通过', retryable: false, data: null };
  }

  async function syncMessages({ callbackToken, openKfId, cursor, signal } = {}) {
    if (!openKfId) throw new Error('sync_msg 缺少 open_kfid');

    const body = {
      limit: 1000,
      voice_format: 0,
      open_kfid: openKfId,
    };
    if (cursor) body.cursor = cursor;
    if (callbackToken) body.token = callbackToken;

    const result = await request('/cgi-bin/kf/sync_msg', { method: 'POST', body, signal });
    if (!result.ok) throw new Error(result.error ?? 'sync_msg 失败');
    return result.data;
  }

  // 批量解析客户昵称；失败或未返回的客户由调用方回退到 external_userid。
  async function getCustomerNames(externalUserIds, { signal } = {}) {
    const ids = [...new Set((externalUserIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean))];
    const names = new Map();

    for (let index = 0; index < ids.length; index += 100) {
      const chunk = ids.slice(index, index + 100);
      const result = await request('/cgi-bin/kf/customer/batchget', {
        method: 'POST',
        body: { external_userid_list: chunk },
        signal,
      });
      if (!result.ok) continue;
      for (const item of result.data?.customer_list ?? []) {
        const id = item?.external_userid;
        const nickname = typeof item?.nickname === 'string' ? item.nickname.trim() : '';
        if (id && nickname !== '') names.set(String(id), nickname);
      }
    }
    return names;
  }

  async function downloadMedia({ mediaId, maxBytes = 20 * 1024 * 1024, signal } = {}) {
    if (!mediaId) return { ok: false, error: '缺少 media_id', retryable: false, code: 'MEDIA_UNRESOLVED' };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let accessToken;
      try {
        accessToken = await getAccessToken({ force: attempt > 0 });
      } catch (error) {
        return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
      }

      const url = `${API_BASE}/cgi-bin/media/get?access_token=${encodeURIComponent(accessToken)}&media_id=${encodeURIComponent(mediaId)}`;
      let response;
      try {
        response = await fetchImpl(url, { method: 'GET', signal });
      } catch (error) {
        return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
      }

      const contentType = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (!response.ok) {
        return {
          ok: false,
          error: `下载媒体失败：HTTP ${response.status}`,
          retryable: isRetryableStatus(response.status),
          code: 'MEDIA_UNRESOLVED',
        };
      }
      if (contentType.includes('json') || contentType.startsWith('text/')) {
        const data = await readJson(response);
        if (TOKEN_ERRCODES.has(data?.errcode) && attempt === 0) continue;
        return {
          ok: false,
          error: data?.errmsg ?? `下载媒体失败：errcode ${data?.errcode}`,
          retryable: data?.errcode === 45009 || data?.errcode === -1,
          code: 'MEDIA_UNRESOLVED',
        };
      }

      let bytes;
      try {
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
      }
      if (bytes.length === 0) {
        return { ok: false, error: '媒体内容为空', retryable: false, code: 'MEDIA_UNRESOLVED' };
      }
      if (bytes.length > maxBytes) {
        return {
          ok: false,
          error: `媒体超过 ${Math.floor(maxBytes / 1024 / 1024)} MB 上限`,
          retryable: false,
          code: 'MEDIA_TOO_LARGE',
        };
      }

      const filename = parseFilename(response.headers?.get?.('content-disposition'))
        ?? `wecom-${mediaId}.${extensionForMime(contentType)}`;
      return {
        ok: true,
        bytes,
        mime: contentType || 'application/octet-stream',
        filename,
      };
    }

    return { ok: false, error: 'access_token 刷新后仍未通过', retryable: false, code: 'MEDIA_UNRESOLVED' };
  }

  async function sendMessage({ peer, msgtype, payload, msgid, openKfId, signal } = {}) {
    const kfId = openKfId ?? account.openKfId;
    if (!kfId) return { ok: false, error: '未配置 openKfId', retryable: false };
    if (!peer?.id) return { ok: false, error: '缺少 peer.id', retryable: false };

    const body = {
      touser: String(peer.id),
      open_kfid: kfId,
      msgtype,
      [msgtype]: payload,
    };
    if (msgid) body.msgid = msgid;

    const result = await request('/cgi-bin/kf/send_msg', { method: 'POST', body, signal });
    if (result.ok) {
      return {
        ok: true,
        ...(result.data?.msgid !== undefined ? { platformMessageId: String(result.data.msgid) } : {}),
      };
    }

    const errcode = result.data?.errcode;
    let error = result.error ?? '发送失败';
    if (errcode === 95001) error = '微信客服发送次数已用完（客户发消息后 48 小时内最多 5 条）';
    if (errcode === 95018) error = '微信客服会话已结束或超过 48 小时，等客户再次发消息';
    return {
      ok: false,
      error,
      retryable: Boolean(result.retryable),
      ...(errcode !== undefined ? { code: String(errcode) } : {}),
    };
  }

  async function sendText({ peer, message, msgid, openKfId, signal } = {}) {
    const text = message?.text ?? '';
    if (!text) return { ok: false, error: '空文本', retryable: false };
    return sendMessage({ peer, msgtype: 'text', payload: { content: text }, msgid, openKfId, signal });
  }

  async function uploadResolved({ resolved, type, signal }) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let accessToken;
      try {
        accessToken = await getAccessToken({ force: attempt > 0 });
      } catch (error) {
        return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
      }

      const form = new FormData();
      form.append('media', new Blob([resolved.bytes], { type: resolved.mime }), resolved.filename ?? 'file');

      let response;
      try {
        response = await fetchImpl(
          `${API_BASE}/cgi-bin/media/upload?access_token=${encodeURIComponent(accessToken)}&type=${encodeURIComponent(type)}`,
          { method: 'POST', body: form, signal },
        );
      } catch (error) {
        return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
      }

      const data = await readJson(response);
      if (TOKEN_ERRCODES.has(data?.errcode) && attempt === 0) continue;

      if (!response.ok || data?.errcode !== 0 || !data.media_id) {
        return {
          ok: false,
          error: data?.errmsg ?? `HTTP ${response.status}`,
          retryable: isRetryableStatus(response.status) || data?.errcode === 45009 || data?.errcode === -1,
          code: 'MEDIA_UNRESOLVED',
        };
      }
      return { ok: true, mediaId: data.media_id, msgtype: type };
    }

    return { ok: false, error: 'access_token 刷新后仍未通过', retryable: false, code: 'MEDIA_UNRESOLVED' };
  }

  async function uploadMedia({ media, type, signal, allowFallback = false } = {}) {
    if (!MEDIA_LIMITS[type]) {
      return { ok: false, error: `不支持的素材类型：${type}`, retryable: false, code: 'MEDIA_UNRESOLVED' };
    }

    const resolved = await mediaBytes(media, { fetchImpl, signal });
    if (!resolved.ok) return resolved;

    const attempts = allowFallback && type !== 'file' ? [type, 'file'] : [type];
    let lastFailure = null;

    for (const attemptType of attempts) {
      const limit = MEDIA_LIMITS[attemptType];
      if (resolved.bytes.length > limit) {
        lastFailure = {
          ok: false,
          error: `素材超过微信客服 ${attemptType} 上限（${Math.floor(limit / 1024 / 1024)} MB）`,
          retryable: false,
          code: 'MEDIA_TOO_LARGE',
        };
        continue;
      }
      if (!formatAllowed(attemptType, resolved.mime, resolved.filename)) {
        lastFailure = {
          ok: false,
          error: `微信客服 ${attemptType} 不支持该格式；已尝试按文件发送`,
          retryable: false,
          code: 'UNSUPPORTED_MEDIA_FORMAT',
        };
        continue;
      }

      const uploaded = await uploadResolved({ resolved, type: attemptType, signal });
      if (uploaded.ok) return uploaded;
      return uploaded;
    }

    return lastFailure ?? {
      ok: false,
      error: '素材无法发送',
      retryable: false,
      code: 'MEDIA_UNRESOLVED',
    };
  }

  return {
    getAccessToken,
    probe,
    resetToken,
    syncMessages,
    getCustomerNames,
    downloadMedia,
    sendText,
    sendMessage,
    uploadMedia,
  };
}
