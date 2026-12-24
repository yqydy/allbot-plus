// 企业微信自建应用 API 客户端：access_token 缓存 + message/send 发送。
import { mediaBytes } from '../../shared/outbound-media.js';

const API_BASE = 'https://qyapi.weixin.qq.com';
const MAX_TEXT_BYTES = 2048;
const INVALID_TOKEN_CODES = new Set([40001, 40014, 41001, 42001, 42007, 42009]);
const RETRYABLE_CODES = new Set([-1, 45009, 45033]);
const MAX_UPLOAD_BYTES = {
  image: 10 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  file: 20 * 1024 * 1024,
};

// 按 UTF-8 字节切分，避免把一个多字节字符截断。企业微信 text 上限 2048 字节。
export function splitTextByBytes(text, maxBytes = MAX_TEXT_BYTES) {
  const chunks = [];
  let current = '';
  let bytes = 0;

  for (const char of String(text ?? '')) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes && current !== '') {
      chunks.push(current);
      current = '';
      bytes = 0;
    }
    current += char;
    bytes += size;
  }

  if (current !== '' || chunks.length === 0) chunks.push(current);
  return chunks;
}

function agentIdValue(agentId) {
  const number = Number(agentId);
  return Number.isFinite(number) ? number : agentId;
}

const UPLOAD_FORMATS = {
  image: { mimes: new Set(['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png']), extensions: ['.jpg', '.jpeg', '.png'] },
  voice: { mimes: new Set(['audio/amr', 'audio/amr-wb']), extensions: ['.amr'] },
  video: { mimes: new Set(['video/mp4']), extensions: ['.mp4'] },
};

const MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'audio/amr': '.amr',
  'audio/mpeg': '.mp3',
};

function fileExtension(filename) {
  const index = String(filename ?? '').lastIndexOf('.');
  return index >= 0 ? String(filename).slice(index).toLowerCase() : '';
}

// 企业微信只接受 image=JPG/PNG、voice=AMR、video=MP4；其余格式按文件发送，避免直接失败。
function resolveUploadType(type, mime, filename) {
  if (type === 'file') return 'file';
  const format = UPLOAD_FORMATS[type];
  if (!format) return type;
  if (format.mimes.has(String(mime ?? '').toLowerCase())) return type;
  if (filename && format.extensions.includes(fileExtension(filename))) return type;
  return 'file';
}

function guessFilename(mime) {
  return `media${MIME_EXTENSIONS[String(mime ?? '').toLowerCase()] ?? ''}`;
}

function sourceFilename(media, resolved, filename) {
  if (resolved.filename) return resolved.filename;
  if (filename) return filename;
  if (media?.kind === 'url') {
    try {
      const name = new URL(media.url).pathname.split('/').pop() ?? '';
      return decodeURIComponent(name);
    } catch {
      return '';
    }
  }
  return '';
}

export function createWecomClient({ account, fetchImpl = globalThis.fetch } = {}) {
  let cachedToken = null;
  let cachedUntil = 0;

  function resetToken() {
    cachedToken = null;
    cachedUntil = 0;
  }

  async function getAccessToken({ force = false, signal } = {}) {
    if (force) resetToken();
    if (cachedToken && Date.now() < cachedUntil) return cachedToken;

    const url = `${API_BASE}/cgi-bin/gettoken?corpid=${encodeURIComponent(account.corpId)}&corpsecret=${encodeURIComponent(account.corpSecret)}`;
    const response = await fetchImpl(url, { method: 'GET', ...(signal ? { signal } : {}) });
    if (!response.ok) {
      const error = new Error(`获取 access token 失败：HTTP ${response.status}`);
      error.httpStatus = response.status;
      throw error;
    }

    const data = await response.json();
    if (data?.errcode !== 0 || !data.access_token) {
      const error = new Error(data?.errmsg ?? `获取 access token 失败：errcode ${data?.errcode}`);
      error.errcode = data?.errcode;
      throw error;
    }

    cachedToken = data.access_token;
    const ttlSeconds = Number(data.expires_in) || 7200;
    cachedUntil = Date.now() + Math.max(0, ttlSeconds - 60) * 1000;
    return cachedToken;
  }

  async function sendMessage({ peer, msgtype, payload, signal } = {}) {
    if (!account.agentId) return { ok: false, error: '未配置 agentId', retryable: false };
    if (!peer?.id) return { ok: false, error: '缺少 peer.id', retryable: false };

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const accessToken = await getAccessToken({ force: attempt > 0 });
        const response = await fetchImpl(
          `${API_BASE}/cgi-bin/message/send?access_token=${encodeURIComponent(accessToken)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              touser: String(peer.id),
              msgtype,
              agentid: agentIdValue(account.agentId),
              [msgtype]: payload,
            }),
            signal,
          },
        );

        let data = null;
        try {
          data = await response.json();
        } catch {
          // 错误响应可能没有 JSON 体
        }

        if (!response.ok) {
          return {
            ok: false,
            error: `HTTP ${response.status}`,
            retryable: response.status === 429 || response.status >= 500,
          };
        }
        if (data?.errcode === 0) {
          return {
            ok: true,
            ...(data.msgid !== undefined ? { platformMessageId: String(data.msgid) } : {}),
          };
        }
        if (attempt === 0 && INVALID_TOKEN_CODES.has(data?.errcode)) continue;

        return {
          ok: false,
          error: data?.errmsg ?? `errcode ${data?.errcode}`,
          retryable: RETRYABLE_CODES.has(data?.errcode),
        };
      }
      return { ok: false, error: 'access_token 刷新后仍不可用', retryable: false };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true };
    }
  }

  async function sendText({ peer, message, signal } = {}) {
    const text = message?.text ?? '';
    if (!text) return { ok: false, error: '空文本', retryable: false };

    let sent = 0;
    let last = { ok: true };
    for (const chunk of splitTextByBytes(text)) {
      last = await sendMessage({ peer, msgtype: 'text', payload: { content: chunk }, signal });
      if (!last.ok) {
        // 已发出部分分片时不能整体重试，否则会重复投递；交给对账处理。
        if (sent > 0) return { ...last, retryable: false, outcomeKnown: false };
        return last;
      }
      sent += 1;
    }
    return last;
  }

  async function uploadMedia({ media, type, filename, signal } = {}) {
    const resolved = await mediaBytes(media, { fetchImpl, signal });
    if (!resolved.ok) return resolved;

    if (resolved.bytes.length < 6) {
      return { ok: false, error: '素材小于 5 字节', retryable: false, code: 'MEDIA_UNRESOLVED' };
    }
    if (resolved.bytes.length > MAX_UPLOAD_BYTES.file) {
      return { ok: false, error: '文件超过 20 MB', retryable: false, code: 'MEDIA_UNRESOLVED' };
    }

    const sourceName = sourceFilename(media, resolved, filename);
    let usedType = resolveUploadType(type, resolved.mime, sourceName);
    if (usedType !== 'file' && resolved.bytes.length > MAX_UPLOAD_BYTES[usedType]) {
      usedType = 'file';
    }
    const uploadName = sourceName || guessFilename(resolved.mime);

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const accessToken = await getAccessToken({ force: attempt > 0 });
        const form = new FormData();
        form.append('media', new Blob([resolved.bytes], { type: resolved.mime }), uploadName);
        const response = await fetchImpl(
          `${API_BASE}/cgi-bin/media/upload?access_token=${encodeURIComponent(accessToken)}&type=${encodeURIComponent(usedType)}`,
          { method: 'POST', body: form, signal },
        );

        let data = null;
        try {
          data = await response.json();
        } catch {
          // 错误响应可能没有 JSON 体
        }
        if (!response.ok) {
          return {
            ok: false,
            error: `HTTP ${response.status}`,
            retryable: response.status === 429 || response.status >= 500,
            code: 'MEDIA_UNRESOLVED',
          };
        }
        if (data?.errcode === 0 && data.media_id) {
          return { ok: true, mediaId: data.media_id, usedType };
        }
        if (attempt === 0 && INVALID_TOKEN_CODES.has(data?.errcode)) continue;

        return {
          ok: false,
          error: data?.errmsg ?? '上传素材失败',
          retryable: RETRYABLE_CODES.has(data?.errcode),
          code: 'MEDIA_UNRESOLVED',
        };
      }
      return { ok: false, error: 'access_token 刷新后仍不可用', retryable: false, code: 'MEDIA_UNRESOLVED' };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, code: 'MEDIA_UNRESOLVED' };
    }
  }

  async function getUserName({ userId, signal } = {}) {
    if (!userId) return { ok: false, error: '缺少 userid' };
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const accessToken = await getAccessToken({ force: attempt > 0, signal });
        const response = await fetchImpl(
          `${API_BASE}/cgi-bin/user/get?access_token=${encodeURIComponent(accessToken)}&userid=${encodeURIComponent(userId)}`,
          { method: 'GET', signal },
        );
        let data = null;
        try {
          data = await response.json();
        } catch {
          // 错误响应可能没有 JSON 体
        }
        if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
        if (data?.errcode === 0) {
          const name = data.name ?? data.alias ?? data.english_name ?? data.userid;
          return name ? { ok: true, name: String(name) } : { ok: false, error: '用户没有昵称' };
        }
        if (attempt === 0 && INVALID_TOKEN_CODES.has(data?.errcode)) continue;
        return { ok: false, error: data?.errmsg ?? `errcode ${data?.errcode}` };
      }
      return { ok: false, error: 'access_token 刷新后仍不可用' };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async function getExternalContactName({ externalUserId, signal } = {}) {
    if (!externalUserId) return { ok: false, error: '缺少 external_userid' };
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const accessToken = await getAccessToken({ force: attempt > 0, signal });
        const response = await fetchImpl(
          `${API_BASE}/cgi-bin/externalcontact/get?access_token=${encodeURIComponent(accessToken)}&external_userid=${encodeURIComponent(externalUserId)}`,
          { method: 'GET', signal },
        );
        let data = null;
        try {
          data = await response.json();
        } catch {
          // 错误响应可能没有 JSON 体
        }
        if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
        if (data?.errcode === 0) {
          const name = data.external_contact?.name ?? data.external_contact?.corp_name;
          return name ? { ok: true, name: String(name) } : { ok: false, error: '外部联系人没有名称' };
        }
        if (attempt === 0 && INVALID_TOKEN_CODES.has(data?.errcode)) continue;
        return { ok: false, error: data?.errmsg ?? `errcode ${data?.errcode}` };
      }
      return { ok: false, error: 'access_token 刷新后仍不可用' };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async function downloadMedia({ mediaId, signal } = {}) {
    if (!mediaId) return { ok: false, error: '缺少 media_id' };
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const accessToken = await getAccessToken({ force: attempt > 0, signal });
        const response = await fetchImpl(
          `${API_BASE}/cgi-bin/media/get?access_token=${encodeURIComponent(accessToken)}&media_id=${encodeURIComponent(mediaId)}`,
          { method: 'GET', signal },
        );
        const contentType = response.headers?.get?.('content-type') ?? '';
        if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
        if (contentType.includes('application/json')) {
          let data = null;
          try {
            data = await response.json();
          } catch {
            // 错误响应可能没有 JSON 体
          }
          if (attempt === 0 && INVALID_TOKEN_CODES.has(data?.errcode)) continue;
          return { ok: false, error: data?.errmsg ?? `errcode ${data?.errcode}` };
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        const disposition = response.headers?.get?.('content-disposition') ?? '';
        const match = /filename="?([^";]+)"?/i.exec(disposition);
        let filename;
        if (match) {
          try {
            filename = decodeURIComponent(match[1]);
          } catch {
            filename = match[1];
          }
        }
        return {
          ok: true,
          bytes,
          mime: contentType.split(';')[0] || 'application/octet-stream',
          ...(filename ? { filename } : {}),
        };
      }
      return { ok: false, error: 'access_token 刷新后仍不可用' };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  return {
    getAccessToken,
    resetToken,
    sendText,
    sendMessage,
    uploadMedia,
    getUserName,
    getExternalContactName,
    downloadMedia,
  };
}
