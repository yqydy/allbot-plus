// 微博网页版私信客户端：PC WebIM（api.weibo.com/webim）+ 浏览器 Cookie。
// 端点与字段由当前仍维护的两个 MIT 项目交叉核对，取证见 docs/research/weibo-web-dm.md。
// 只做 HTTP/轮询，不驱动浏览器；Cookie 失效时尝试一次 weibo.com 滚动会话续期。
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  defaultMediaDir,
  mediaBytes,
  mediaFilename,
  mediaMime,
  readUpload,
} from '../../shared/outbound-media.js';
import {
  cacheInboundMedia,
  contactNameOf,
  MAX_TEXT_LENGTH,
  messageIdOf,
  peerNameOf,
  recallEventOf,
  splitText,
  toDraft,
  toTimestamp,
} from './mapper.js';

const DEFAULT_API_ORIGIN = 'https://api.weibo.com';
const DEFAULT_MEDIA_ORIGIN = 'https://upload.api.weibo.com';
const DEFAULT_HANDSHAKE_URL = 'https://web.im.weibo.com/im/handshake';
const DEFAULT_RENEW_URL = 'https://weibo.com/ajax/profile/info?custom=1';
const DEFAULT_SOURCE = '209678993';
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UNAUTHENTICATED_CODE = 21301;
const SEEN_LIMIT = 400;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

class WeiboWebError extends Error {
  constructor(message, {
    code = 'UPSTREAM',
    status = null,
    errorCode = null,
    fatal = false,
    retryable = false,
    outcomeKnown = true,
  } = {}) {
    super(message);
    this.name = 'WeiboWebError';
    this.code = code;
    this.status = status;
    this.errorCode = errorCode;
    this.fatal = fatal;
    this.retryable = retryable;
    this.outcomeKnown = outcomeKnown;
  }
}

function cookieHeaderOf(value) {
  if (typeof value === 'string') {
    return value.trim().replace(/^cookie:\s*/i, '');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([name, item]) => typeof name === 'string' && name !== '' && item !== undefined && item !== null)
      .map(([name, item]) => `${name}=${item}`)
      .join('; ');
  }
  return '';
}

function parseCookieJar(header) {
  const jar = new Map();
  for (const part of String(header ?? '').split(';')) {
    const pair = part.trim();
    if (pair === '') continue;
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
  return jar;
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

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, timeout])
    : signal;
}

function errorForCode(code, message, status = null) {
  const number = Number(code);
  const text = message || `微博接口错误 ${number}`;
  if (number === UNAUTHENTICATED_CODE) {
    return new WeiboWebError('微博 Cookie 已失效，请重新复制 weibo.com 的 Cookie', {
      code: 'AUTH',
      status,
      errorCode: number,
      fatal: true,
      retryable: false,
    });
  }
  if (number === 21201) {
    return new WeiboWebError(text, { code: 'NOT_FOUND', status, errorCode: number });
  }
  if (number === 100001) {
    return new WeiboWebError(text, { code: 'NEED_PERMISSION', status, errorCode: number });
  }
  if (number === 100005) {
    return new WeiboWebError(text, {
      code: 'RATE_LIMITED',
      status,
      errorCode: number,
      retryable: true,
    });
  }
  if (number === 100007) {
    return new WeiboWebError(text, { code: 'CONTENT_REJECTED', status, errorCode: number });
  }
  if (number === 20099) {
    return new WeiboWebError(text, {
      code: 'API_NOT_ALLOWED',
      status,
      errorCode: number,
      fatal: true,
    });
  }
  return new WeiboWebError(text, { code: 'UPSTREAM', status, errorCode: number });
}

function failureOf(error) {
  if (error?.aborted) {
    return { ok: false, error: '已取消', retryable: true, code: 'ABORTED' };
  }
  if (error instanceof WeiboWebError) {
    return {
      ok: false,
      error: error.message,
      retryable: error.retryable,
      code: error.code,
      ...(error.outcomeKnown === undefined ? {} : { outcomeKnown: error.outcomeKnown }),
    };
  }
  // 请求可能已经到达平台，结果未知；不要自动重发。
  return {
    ok: false,
    error: error?.message ?? '微博私信发送失败',
    retryable: true,
    code: 'NETWORK',
    outcomeKnown: false,
  };
}

function isSelf(message, selfUid) {
  return selfUid !== '' && String(message?.sender_id ?? '') === String(selfUid);
}

function messageTimestamp(message) {
  return toTimestamp(message?.created_at ?? message?.time) ?? 0;
}

function compareNewestFirst(a, b) {
  const left = messageTimestamp(a);
  const right = messageTimestamp(b);
  if (left !== 0 && right !== 0 && left !== right) return right - left;
  return 0;
}

function compareOldestFirst(a, b) {
  const left = messageTimestamp(a);
  const right = messageTimestamp(b);
  if (left !== 0 && right !== 0 && left !== right) return left - right;
  return 0;
}

export function createWeiboWebClient({
  account,
  fetchImpl = globalThis.fetch,
  logger = { error() {} },
  now = Date.now,
  pollIntervalMs = 20000,
  retryDelayMs = 5000,
  requestTimeoutMs = 20000,
  maxTextLength = MAX_TEXT_LENGTH,
  pageCount = 20,
  includeSelf = false,
  apiOrigin = account?.apiOrigin ?? DEFAULT_API_ORIGIN,
  mediaOrigin = account?.mediaOrigin ?? DEFAULT_MEDIA_ORIGIN,
  mediaDir = account?.mediaDir ?? defaultMediaDir(),
  maxInboundImages = 9,
  maxInboundImageBytes = 8 * 1024 * 1024,
  handshakeUrl = account?.handshakeUrl ?? DEFAULT_HANDSHAKE_URL,
  renewUrl = account?.renewUrl ?? DEFAULT_RENEW_URL,
  source = account?.source ?? DEFAULT_SOURCE,
  userAgent = account?.userAgent ?? DEFAULT_USER_AGENT,
} = {}) {
  const origin = String(apiOrigin).replace(/\/+$/, '');
  const jar = parseCookieJar(cookieHeaderOf(account?.cookie ?? account?.cookies));
  const peers = new Map();
  const contactCache = new Map();
  let contactsRefresh = null;

  let selfUid = account?.uid === undefined || account?.uid === null ? '' : String(account.uid);
  let selfName = '';
  let clientIdCache = typeof account?.clientId === 'string' ? account.clientId : '';
  let clientIdExpiresAt = clientIdCache === '' ? 0 : now() + 10 * 60 * 1000;

  function cookieHeader() {
    return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  function absorbSetCookies(headers) {
    const list = typeof headers?.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (headers?.get?.('set-cookie') ? [headers.get('set-cookie')] : []);
    for (const raw of list) {
      const pair = String(raw ?? '').split(';')[0];
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }

  async function renewSession(signal) {
    if (!renewUrl || typeof fetchImpl !== 'function') return false;
    try {
      const response = await fetchImpl(renewUrl, {
        headers: {
          Cookie: cookieHeader(),
          'User-Agent': userAgent,
          Referer: 'https://weibo.com/',
        },
        redirect: 'manual',
        signal: withTimeout(signal, 10000),
      });
      if (typeof response?.headers?.getSetCookie === 'function') {
        absorbSetCookies(response.headers);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function performRequest(pathname, {
    method = 'GET',
    query = null,
    body = undefined,
    extraHeaders = null,
    signal,
    timeoutMs = requestTimeoutMs,
    allowRenew = true,
  } = {}) {
    const url = pathname.startsWith('http')
      ? new URL(pathname)
      : new URL(pathname.replace(/^\/+/, ''), `${origin}/`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }

    const headers = {
      Cookie: cookieHeader(),
      Referer: `${origin}/chat`,
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': userAgent,
      Accept: 'application/json, text/plain, */*',
      ...(extraHeaders ?? {}),
    };
    const init = {
      method,
      headers,
      redirect: 'manual',
      signal: withTimeout(signal, timeoutMs),
    };
    if (body !== undefined) init.body = body;

    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      if (signal?.aborted) {
        const aborted = new Error('已取消');
        aborted.aborted = true;
        throw aborted;
      }
      throw new WeiboWebError(`微博网页私信请求失败：${error.message}`, {
        code: 'NETWORK',
        retryable: true,
        outcomeKnown: false,
      });
    }

    const status = Number(response?.status ?? 0);
    if (status >= 300 && status < 400) {
      throw new WeiboWebError('微博登录态失效（请求被重定向到登录页）', {
        code: 'AUTH',
        status,
        fatal: true,
      });
    }
    if (status === 401 || status === 403) {
      throw new WeiboWebError('微博拒绝请求（HTTP 401/403），Cookie 可能已失效', {
        code: 'AUTH',
        status,
        fatal: true,
      });
    }
    if (status === 418) {
      throw new WeiboWebError('微博风控拦截（HTTP 418），请降低频率后重试', {
        code: 'RISK_CONTROL',
        status,
        fatal: true,
      });
    }
    if (status === 429) {
      throw new WeiboWebError('微博请求过于频繁（HTTP 429）', {
        code: 'RATE_LIMITED',
        status,
        retryable: true,
      });
    }
    if (status >= 500) {
      throw new WeiboWebError(`微博服务异常（HTTP ${status}）`, {
        code: 'NETWORK',
        status,
        retryable: true,
        outcomeKnown: false,
      });
    }
    if (!response?.ok) {
      throw new WeiboWebError(`微博请求失败（HTTP ${status}）`, {
        code: 'UPSTREAM',
        status,
      });
    }

    const text = await response.text();
    let data;
    try {
      data = text === '' ? {} : JSON.parse(text);
    } catch {
      const authLike = /passport|signin|login|visitor/i.test(text);
      throw new WeiboWebError(
        authLike ? '微博登录态失效（返回了登录页）' : '微博接口返回了非 JSON 内容',
        {
          code: authLike ? 'AUTH' : 'INVALID_RESPONSE',
          status,
          fatal: authLike,
          retryable: !authLike,
        },
      );
    }

    if (data?.error_code) {
      const error = errorForCode(data.error_code, data.error ?? data.msg ?? '', status);
      if (error.code === 'AUTH' && allowRenew) {
        const renewed = await renewSession(signal);
        if (renewed) {
          return performRequest(pathname, {
            method,
            query,
            body,
            extraHeaders,
            signal,
            timeoutMs,
            allowRenew: false,
          });
        }
      }
      throw error;
    }
    return data;
  }

  async function ensureSelf(signal) {
    if (selfUid !== '') return selfUid;
    const data = await performRequest('webim/query_primary_info.json', {
      query: { source },
      signal,
    });
    const profile = data?.profile ?? data?.data?.profile;
    if (!profile || profile.id === undefined || profile.id === null) {
      throw new WeiboWebError('微博 Cookie 已失效（查询不到登录账号）', {
        code: 'AUTH',
        fatal: true,
      });
    }
    selfUid = String(profile.id);
    selfName = String(profile.screen_name ?? '');
    return selfUid;
  }

  async function fetchContacts(signal) {
    const data = await performRequest('webim/2/direct_messages/contacts.json', {
      query: {
        special_source: '3',
        add_virtual_user: '3,4',
        is_include_group: '0',
        need_back: '0,0',
        is_include_folder: '1',
        count: '200',
        source,
      },
      signal,
    });
    const list = Array.isArray(data?.contacts)
      ? data.contacts
      : Array.isArray(data?.sessions)
        ? data.sessions
        : Array.isArray(data?.data?.contacts)
          ? data.data.contacts
          : Array.isArray(data?.data?.sessions)
            ? data.data.sessions
            : Array.isArray(data?.data)
              ? data.data
              : [];

    const contacts = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const user = entry.user && typeof entry.user === 'object' ? entry.user : entry;
      // 参考项目实测：群聊唯一肯定标记是 user.type=2；单聊没有该字段。
      if (Number(user.type) === 2 || entry.is_group === true || entry.is_group === 1 || entry.group) {
        continue;
      }
      const id = user.id ?? entry.id ?? entry.uid;
      if (id === undefined || id === null || String(id) === '') continue;
      const latest = entry.message && typeof entry.message === 'object'
        ? entry.message
        : (typeof entry.message === 'string' ? { text: entry.message } : {});
      const unread = Number(entry.unread_count ?? entry.unread ?? 0);
      const latestText = String(latest.text ?? latest.content ?? '');
      const latestAt = latest.created_at ?? latest.created_time ?? latest.time ?? latest.timestamp;
      const latestId = latest.idstr ?? latest.mid ?? latest.id;
      const cacheId = String(id);
      const genuineName = peerNameOf(user);
      if (genuineName !== '') contactCache.set(cacheId, genuineName);
      else contactCache.delete(cacheId);
      contacts.push({
        id: cacheId,
        name: contactNameOf(user, id),
        unread: Number.isFinite(unread) && unread > 0 ? unread : 0,
        latestText,
        latestAt,
        signature: `${unread}|${latestText}|${latestAt ?? ''}|${latestId ?? ''}`,
      });
    }
    return contacts;
  }

  // resolvePeerName 只读：缓存命中直接返回；未命中时刷新一次 contacts。
  // 多个并发查询共享同一次刷新，超时/鉴权失败都返回 null，不抛、不伪造。
  async function refreshContactCache(timeoutMs = 5000) {
    if (contactsRefresh) return contactsRefresh;
    contactsRefresh = fetchContacts(AbortSignal.timeout(timeoutMs))
      .finally(() => { contactsRefresh = null; });
    return contactsRefresh;
  }

  async function resolvePeerName({ kind = 'dm', nativeId, timeoutMs = 5000 } = {}) {
    if (kind !== 'dm') return null;
    const id = String(nativeId ?? '');
    if (id === '') return null;
    if (contactCache.has(id)) {
      return contactCache.get(id) || null;
    }
    try {
      await refreshContactCache(timeoutMs);
    } catch {
      return null;
    }
    const name = contactCache.get(id);
    return typeof name === 'string' && name.trim() !== '' ? name : null;
  }

  async function fetchConversation(peerId, signal) {
    const data = await performRequest('webim/2/direct_messages/conversation.json', {
      query: {
        convert_emoji: '1',
        count: String(pageCount),
        max_id: '0',
        uid: peerId,
        is_include_group: '0',
        from_contacts: '1',
        source,
        t: String(now()),
      },
      signal,
    });
    const list = Array.isArray(data?.direct_messages)
      ? data.direct_messages
      : Array.isArray(data?.messages)
        ? data.messages
        : Array.isArray(data?.data?.direct_messages)
          ? data.data.direct_messages
          : Array.isArray(data?.data?.messages)
            ? data.data.messages
            : [];
    return list.filter((message) => messageIdOf(message) !== undefined).sort(compareNewestFirst);
  }

  function markSeen(messages, state) {
    for (const message of messages) {
      const id = messageIdOf(message);
      if (id !== undefined) state.seen.add(id);
    }
    while (state.seen.size > SEEN_LIMIT) {
      state.seen.delete(state.seen.values().next().value);
    }
    for (const message of messages) {
      const timestamp = messageTimestamp(message);
      if (timestamp > state.lastSeenAt) state.lastSeenAt = timestamp;
    }
  }

  function newestMessages(messages, count, { excludeSelf = true } = {}) {
    const pool = excludeSelf && !includeSelf
      ? messages.filter((message) => !isSelf(message, selfUid))
      : messages;
    return pool.slice(0, Math.max(1, Math.min(count, pool.length))).sort(compareOldestFirst);
  }

  function freshMessages(messages, state, contact) {
    const unseen = messages.filter((message) => {
      const id = messageIdOf(message);
      return id !== undefined && !state.seen.has(id);
    });

    if (state.seen.size === 0) {
      return newestMessages(messages, Math.max(1, contact.unread));
    }

    let candidates = unseen;
    if (contact.unread === 0 && state.lastSeenAt > 0) {
      candidates = candidates.filter((message) => messageTimestamp(message) > state.lastSeenAt);
    }
    if (!includeSelf) {
      candidates = candidates.filter((message) => !isSelf(message, selfUid));
    }
    return candidates.sort(compareOldestFirst);
  }

  function imageExtension(mime) {
    const normal = String(mime ?? '').toLowerCase();
    if (normal === 'image/png') return 'png';
    if (normal === 'image/gif') return 'gif';
    if (normal === 'image/webp') return 'webp';
    return 'jpg';
  }

  async function downloadAttachment(fid, signal) {
    const origin = String(mediaOrigin).replace(/\/+$/, '');
    const url = new URL('/2/mss/msget', `${origin}/`);
    url.searchParams.set('fid', String(fid));
    url.searchParams.set('source', source);
    url.searchParams.set('imageType', 'origin');

    let response;
    try {
      response = await fetchImpl(url.toString(), {
        headers: {
          Cookie: cookieHeader(),
          // 媒体域与 WebIM 域不同，但微博前端统一用 API 域的 /chat 作为 Referer。
          Referer: `${String(apiOrigin).replace(/\/+$/, '')}/chat`,
          'X-Requested-With': 'XMLHttpRequest',
          'User-Agent': userAgent,
          Accept: 'image/*,*/*;q=0.8',
        },
        redirect: 'follow',
        signal: withTimeout(signal, requestTimeoutMs),
      });
    } catch {
      return null;
    }
    if (!response?.ok) return null;

    const mime = String(response.headers?.get?.('content-type') ?? '').split(';')[0].trim();
    if (!/^image\//i.test(mime)) return null;
    const contentLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxInboundImageBytes) return null;

    let bytes;
    try {
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      return null;
    }
    if (bytes.length === 0 || bytes.length > maxInboundImageBytes) return null;
    return { bytes, mime };
  }

  function storeInboundImage({ bytes, mime }, fid) {
    try {
      mkdirSync(mediaDir, { recursive: true });
      const uploadId = `upl_${randomUUID()}`;
      const safeFid = String(fid).replace(/[^0-9A-Za-z_-]/g, '_').slice(0, 60) || 'image';
      const filename = `weibo-${safeFid}.${imageExtension(mime)}`;
      const meta = {
        uploadId,
        filename,
        mime,
        size: bytes.length,
        createdAt: new Date(now()).toISOString(),
      };
      writeFileSync(join(mediaDir, `${uploadId}.bin`), bytes);
      writeFileSync(join(mediaDir, `${uploadId}.json`), JSON.stringify(meta));
      return { kind: 'uploadId', uploadId, mime, size: bytes.length, filename };
    } catch (error) {
      logger.error?.('微博入站图片落盘失败', error);
      return null;
    }
  }

  async function downloadInlineImages(message, signal) {
    const mediaType = Number(message?.media_type ?? 0);
    if (mediaType !== 1 && mediaType !== 15) return null;

    const hasPublic = (Array.isArray(message.pic_infos) ? message.pic_infos : [])
      .some((pic) => /^https?:\/\//i.test(String(
        pic?.original_pic ?? pic?.bmiddle_pic ?? pic?.thumbnail_pic ?? '',
      )));
    if (hasPublic) return null;

    const fids = (Array.isArray(message.att_ids) ? message.att_ids : [])
      .map(String)
      .filter((fid) => fid !== '')
      .slice(0, maxInboundImages);
    if (fids.length === 0) return null;

    const media = [];
    for (const fid of fids) {
      const downloaded = await downloadAttachment(fid, signal);
      if (!downloaded) continue;
      const stored = storeInboundImage(downloaded, fid);
      if (stored) media.push(stored);
    }
    return media.length > 0 ? media : null;
  }

  // 撤回状态挂在消息对象上，且只会随轮询刷新出现；按消息 ID 只投递一次。
  function scanRecalls(messages, state, { onMessage } = {}) {
    if (typeof onMessage?.event !== 'function') return;
    for (const message of messages) {
      const event = recallEventOf(message, { selfUid });
      if (!event) continue;
      const key = event.messageRef.nativeId;
      if (state.recalled.has(key)) continue;
      state.recalled.add(key);
      try {
        onMessage.event(event);
      } catch (error) {
        logger.error?.('微博撤回事件投递失败', error);
      }
    }
  }

  async function emitMessages(messages, state, {
    onMessage,
    contactName = '',
    signal,
  } = {}) {
    for (const message of messages) {
      const inlineMedia = await downloadInlineImages(message, signal);
      const draft = toDraft(message, {
        selfUid,
        includeSelf,
        now,
        contactName,
        inlineMedia,
      });
      if (!draft) continue;
      try {
        await cacheInboundMedia(draft, { fetchImpl, dir: mediaDir });
      } catch (error) {
        logger.error?.('微博入站公开图片落盘失败', error);
      }
      try {
        onMessage(draft);
      } catch (error) {
        logger.error?.('微博网页私信入站回调失败', error);
      }
    }
    markSeen(messages, state);
  }

  async function processContact(contact, { signal, onMessage }) {
    let state = peers.get(contact.id);
    if (!state) {
      state = { primed: false, seen: new Set(), recalled: new Set(), sig: '', lastSeenAt: 0, lastText: '' };
      peers.set(contact.id, state);
    }

    if (!state.primed) {
      if (contact.unread > 0) {
        const messages = await fetchConversation(contact.id, signal);
        // 接口偶发延迟时先不建游标，下一轮继续补，避免把未读数永久跳过。
        if (messages.length === 0) return;
        state.primed = true;
        state.sig = contact.signature;
        state.lastText = contact.latestText;
        const latestAt = toTimestamp(contact.latestAt);
        state.lastSeenAt = latestAt ? Date.parse(latestAt) : 0;
        scanRecalls(messages, state, { onMessage });
        await emitMessages(newestMessages(messages, contact.unread), state, {
          onMessage,
          contactName: contact.name,
          signal,
        });
        markSeen(messages, state);
        return;
      }
      state.primed = true;
      state.sig = contact.signature;
      state.lastText = contact.latestText;
      const latestAt = toTimestamp(contact.latestAt);
      state.lastSeenAt = latestAt ? Date.parse(latestAt) : 0;
      return;
    }

    if (contact.signature === state.sig) return;

    const messages = await fetchConversation(contact.id, signal);
    if (contact.unread > 0 && messages.length === 0) return;
    scanRecalls(messages, state, { onMessage });
    await emitMessages(freshMessages(messages, state, contact), state, {
      onMessage,
      contactName: contact.name,
      signal,
    });
    markSeen(messages, state);
    state.sig = contact.signature;
    state.lastText = contact.latestText;
  }

  async function connect({ signal, onMessage } = {}) {
    if (jar.size === 0) {
      throw new WeiboWebError('微博网页私信缺少 Cookie（weibo.web.accounts[].cookie）', {
        code: 'CONFIG',
        fatal: true,
      });
    }

    let backoff = Math.max(1000, retryDelayMs);
    while (!signal?.aborted) {
      try {
        await ensureSelf(signal);
        const contacts = await fetchContacts(signal);
        for (const contact of contacts) {
          if (signal?.aborted) break;
          await processContact(contact, { signal, onMessage });
        }
        backoff = Math.max(1000, retryDelayMs);
        await sleep(pollIntervalMs, signal);
      } catch (error) {
        if (signal?.aborted || error?.aborted) break;
        if (error?.fatal) throw error;
        logger.error?.('微博网页私信轮询失败', error);
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 60000);
      }
    }
  }

  async function getClientId(signal) {
    if (clientIdCache !== '' && now() < clientIdExpiresAt) return clientIdCache;
    if (!handshakeUrl || typeof fetchImpl !== 'function') return '';
    try {
      const response = await fetchImpl(handshakeUrl, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader(),
          Referer: `${origin}/`,
          'content-type': 'application/json;charset=UTF-8',
          'User-Agent': userAgent,
        },
        body: JSON.stringify([{
          id: '1',
          version: '1.0',
          minimumVersion: '1.0',
          channel: '/meta/handshake',
          supportedConnectionTypes: ['long-polling', 'callback-polling'],
          advice: { timeout: 60000, interval: 0 },
        }]),
        redirect: 'manual',
        signal: withTimeout(signal, 10000),
      });
      if (!response?.ok) return '';
      const data = await response.json();
      const value = Array.isArray(data) ? data[0]?.clientId : data?.clientId;
      if (typeof value === 'string' && value !== '') {
        clientIdCache = value;
        clientIdExpiresAt = now() + 10 * 60 * 1000;
        return value;
      }
    } catch {
      // 拿不到 clientid 时传空串：网页客户端未连长连接时也这样做。
    }
    return '';
  }

  async function sendPrivate({ uid, text, mediaType = '0', fids = '', signal }) {
    const clientId = await getClientId(signal);
    const body = new URLSearchParams({
      source,
      uid: String(uid),
      text,
      content: text,
      media_type: String(mediaType),
      annotations: JSON.stringify({ webchat: 1, clientid: clientId }),
      extensions: JSON.stringify({ clientid: clientId }),
      is_encoded: '0',
      decodetime: '1',
      return_detail: '1',
      ...(fids ? { fids: String(fids) } : {}),
    });
    const data = await performRequest('webim/2/direct_messages/new.json', {
      method: 'POST',
      body,
      extraHeaders: { 'content-type': 'application/x-www-form-urlencoded' },
      signal,
    });
    if (data?.result === false) {
      throw new WeiboWebError(data.error ?? data.msg ?? '微博私信发送失败', {
        code: 'UPSTREAM',
      });
    }
    const message = data?.message
      ?? data?.data?.message
      ?? data?.data?.msgs?.[0]
      ?? data?.msgs?.[0]
      ?? data?.data
      ?? data;
    const id = message?.idstr ?? message?.mid ?? message?.id
      ?? data?.idstr ?? data?.mid ?? data?.id;
    return {
      ok: true,
      ...(id !== undefined && id !== null && String(id) !== ''
        ? { platformMessageId: String(id) }
        : {}),
    };
  }

  async function sendText({ toUserId, text, signal } = {}) {
    if (!/^\d+$/.test(String(toUserId ?? ''))) {
      return { ok: false, error: '微博接收人必须是数字 UID', retryable: false, code: 'INVALID_TARGET' };
    }
    if (typeof text !== 'string' || text === '') {
      return { ok: false, error: '空消息', retryable: false, code: 'EMPTY_MESSAGE' };
    }

    const chunks = splitText(text, maxTextLength);
    let platformMessageId = null;
    for (const [index, chunk] of chunks.entries()) {
      try {
        const result = await sendPrivate({ uid: toUserId, text: chunk, signal });
        if (result.platformMessageId) platformMessageId = result.platformMessageId;
      } catch (error) {
        const failure = failureOf(error);
        // 前面分块可能已经发出，整条消息的结果不再确定。
        if (index > 0) failure.outcomeKnown = false;
        return failure;
      }
    }
    return { ok: true, ...(platformMessageId ? { platformMessageId } : {}) };
  }

  async function uploadImage({ bytes, mime, filename, signal }) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), filename);
    const data = await performRequest('webim/uploadx.json', {
      method: 'POST',
      query: { source },
      body: form,
      signal,
      timeoutMs: 60000,
    });
    const fid = data?.fid ?? data?.fids ?? data?.data?.fid ?? data?.data?.fids;
    if (!fid) {
      throw new WeiboWebError(`微博图片上传未返回 fid（${JSON.stringify(data).slice(0, 120)}）`, {
        code: 'UPSTREAM',
      });
    }
    return Array.isArray(fid) ? String(fid[0]) : String(fid);
  }

  async function sendImage({ toUserId, kind, media, filename, signal } = {}) {
    if (kind !== 'image') {
      return { ok: false, error: `微博网页私信不支持媒体类型：${kind}`, retryable: false, code: 'UNSUPPORTED_MEDIA' };
    }
    if (!/^\d+$/.test(String(toUserId ?? ''))) {
      return { ok: false, error: '微博接收人必须是数字 UID', retryable: false, code: 'INVALID_TARGET' };
    }

    try {
      let resolved;
      if (media?.kind === 'uploadId') {
        const found = readUpload(media.uploadId, { dir: mediaDir });
        if (!found) {
          return {
            ok: false,
            error: '上传文件不存在或已清理',
            retryable: false,
            code: 'MEDIA_UNRESOLVED',
          };
        }
        resolved = {
          ok: true,
          bytes: found.bytes,
          mime: found.meta.mime ?? 'image/png',
          filename: found.meta.filename,
        };
      } else {
        resolved = await mediaBytes(media, { fetchImpl, signal });
      }
      if (!resolved.ok) return resolved;
      if (resolved.bytes.length > MAX_IMAGE_BYTES) {
        return {
          ok: false,
          error: '微博图片超过 20MB 限制',
          retryable: false,
          code: 'MEDIA_TOO_LARGE',
        };
      }
      const mime = resolved.mime || mediaMime(media, 'image/png');
      if (!/^image\//i.test(mime)) {
        return { ok: false, error: `不是图片 MIME：${mime}`, retryable: false, code: 'UNSUPPORTED_MEDIA' };
      }
      const name = filename ?? resolved.filename ?? mediaFilename(media, 'image.png');
      const fid = await uploadImage({ bytes: resolved.bytes, mime, filename: name, signal });
      return await sendPrivate({ uid: toUserId, text: '分享图片', mediaType: '1', fids: fid, signal });
    } catch (error) {
      return failureOf(error);
    }
  }

  function close() {
    // 轮询任务由 provider 的 AbortSignal 结束，这里没有常驻连接需要主动关闭。
  }

  return {
    connect,
    sendText,
    sendImage,
    resolvePeerName,
    close,
    get selfUid() { return selfUid; },
    get selfName() { return selfName; },
  };
}
