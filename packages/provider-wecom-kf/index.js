// 微信客服 provider：回调验签/解密 → 先回 200 → sync_msg 拉取 → 只转 origin=3 的客户消息。
// 官方语义：3=微信客户发送、4=系统推送事件、5=接待人员在企业微信客户端发送。
// 官方文档：https://developer.work.weixin.qq.com/document/path/94670
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { isQuoteSchema, quoteBlockText } from '../shared/quote.js';
import { createWecomKfClient } from './src/client.js';
import { decryptMessage, signature, verifySignature } from '../shared/wecom-crypto.js';
import { defaultMediaDir } from '../shared/outbound-media.js';
import { readTag } from './src/xml.js';

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_TEXT_LIMIT = 2048;
const MAX_PAGES = 50;

const INBOUND_MEDIA_LIMITS = Object.freeze({
  image: 2 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  file: 20 * 1024 * 1024,
});
const MEDIA_DOWNLOAD_TIMEOUT_MS = 10000;
const NICKNAME_CACHE_TTL_MS = 60 * 60 * 1000;
const NAME_LOOKUP_TIMEOUT_MS = 3000;
const MIME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$^_.+-]*$/;

function safeFilename(value) {
  const name = String(value ?? 'file').replace(/[\\/\u0000-\u001f]/g, '_').trim();
  return (name || 'file').slice(0, 120);
}

function safeMime(value) {
  const mime = String(value ?? '').split(';')[0].trim();
  return MIME_PATTERN.test(mime) ? mime : 'application/octet-stream';
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        request.destroy();
        return;
      }
      raw += chunk;
    });
    request.on('end', () => resolve(raw));
    request.on('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch {
      // 连接已经结束
    }
    server.close(() => resolve());
  });
}

function normalizePath(value, fallback) {
  const path = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
  return path.startsWith('/') ? path : `/${path}`;
}

// 官方限制 text.content ≤ 2048 字节；按 Unicode 码点切分，避免截断多字节字符。
function splitTextByBytes(text, maxBytes = DEFAULT_TEXT_LIMIT) {
  const chunks = [];
  let current = '';
  let size = 0;

  for (const char of String(text)) {
    const bytes = Buffer.byteLength(char, 'utf8');
    if (size + bytes > maxBytes && current !== '') {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += bytes;
  }
  if (current !== '') chunks.push(current);
  return chunks.length > 0 ? chunks : [''];
}

// send_msg 的 msgid 只允许 [0-9a-zA-Z_-]，≤32 字节；用幂等键哈希保证重试不重复发送。
function buildMessageId(idempotencyKey, index) {
  if (!idempotencyKey) return undefined;
  const base = createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 24);
  return `${base}_${index}`.slice(0, 32);
}

async function toMedia(item, accountId, type, resolveMedia) {
  const mediaId = item?.media_id;
  if (!mediaId) return null;

  const resolved = resolveMedia ? await resolveMedia(String(mediaId), type) : null;
  if (resolved) return resolved;

  return {
    kind: 'native',
    native: {
      platform: 'wecom_kf',
      connectionId: `wecom_kf|${accountId}`,
      id: String(mediaId),
    },
  };
}

function unsupported(type, summary) {
  return [{ type: 'unsupported', nativeType: String(type ?? 'unknown'), summary }];
}

async function toSegments(item, accountId, resolveMedia) {
  const type = item?.msgtype;
  switch (type) {
    case 'text':
      return [{ type: 'text', text: String(item?.text?.content ?? '') }];
    case 'image': {
      const media = await toMedia(item, accountId, 'image', resolveMedia);
      return media ? [{ type: 'image', media }] : [];
    }
    case 'voice': {
      const media = await toMedia(item, accountId, 'voice', resolveMedia);
      return media ? [{ type: 'audio', media, audioKind: 'voice' }] : [];
    }
    case 'video': {
      const media = await toMedia(item, accountId, 'video', resolveMedia);
      return media ? [{ type: 'video', media }] : [];
    }
    case 'file': {
      const media = await toMedia(item, accountId, 'file', resolveMedia);
      return media ? [{ type: 'file', media }] : [];
    }
    case 'location':
      return [{
        type: 'location',
        latitude: Number(item?.location?.latitude),
        longitude: Number(item?.location?.longitude),
        ...(item?.location?.name ? { title: String(item.location.name) } : {}),
        ...(item?.location?.address ? { address: String(item.location.address) } : {}),
      }];
    case 'link':
      return [{
        type: 'link',
        url: String(item?.link?.url ?? ''),
        ...(item?.link?.title ? { title: String(item.link.title) } : {}),
        ...(item?.link?.desc ? { description: String(item.link.desc) } : {}),
        ...(item?.link?.pic_url
          ? { thumbnail: { kind: 'url', url: String(item.link.pic_url) } }
          : {}),
      }];
    case 'business_card':
      return unsupported(type, '[名片]');
    case 'miniprogram':
      return unsupported(type, `[小程序: ${item?.miniprogram?.title ?? ''}]`);
    case 'msgmenu':
      return unsupported(type, '[菜单消息]');
    case 'channels_shop_product':
      return unsupported(type, `[商品: ${item?.channels_shop_product?.title ?? ''}]`);
    case 'channels_shop_order':
      return unsupported(type, `[订单: ${item?.channels_shop_order?.state ?? ''}]`);
    case 'merged_msg':
      return unsupported(type, `[合并转发: ${item?.merged_msg?.title ?? ''}]`);
    case 'channels':
      return unsupported(type, `[视频号: ${item?.channels?.title ?? ''}]`);
    case 'event':
      return unsupported(type, `[事件: ${item?.event?.event_type ?? ''}]`);
    default:
      return unsupported(type, '[暂不支持的消息段]');
  }
}

function describeItem(item) {
  switch (item?.msgtype) {
    case 'text':
      return String(item?.text?.content ?? '');
    case 'image':
      return '[图片]';
    case 'voice':
      return '[语音]';
    case 'video':
      return '[视频]';
    case 'file':
      return '[文件]';
    case 'location':
      return `[位置: ${item?.location?.name ?? ''}]`;
    case 'link':
      return item?.link?.title ?? item?.link?.url ?? '[链接]';
    case 'business_card':
      return '[名片]';
    case 'miniprogram':
      return `[小程序: ${item?.miniprogram?.title ?? ''}]`;
    case 'msgmenu':
      return '[菜单消息]';
    default:
      return `[${item?.msgtype ?? '消息'}]`;
  }
}

async function toDraft(item, accountId, { resolveMedia, senderName } = {}) {
  const segments = await toSegments(item, accountId, resolveMedia);
  const origin = Number(item?.origin);
  const direction = origin === 5 ? 'outbound' : (origin === 4 ? 'system' : 'inbound');
  const externalUserId = item?.external_userid ? String(item.external_userid) : '';

  return {
    messageId: item?.msgid,
    messageType: 'dm',
    sessionId: externalUserId,
    sender: {
      id: externalUserId,
      ...(senderName ? { name: senderName } : {}),
    },
    messageStr: describeItem(item),
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction,
    isSelf: origin === 5,
    // 会话是「客户 × 客服账号」；threadId 记录 open_kfid，回复时据此选择客服账号。
    threadId: item?.open_kfid ? String(item.open_kfid) : null,
    timestamp: item?.send_time ? new Date(item.send_time * 1000).toISOString() : undefined,
    raw: item,
  };
}

export function createWecomKfProviders({ accounts = [] } = {}, deps = {}) {
  const accountList = accounts.map((account) => ({
    ...account,
    // 官方把微信客服的凭据叫 Secret；兼容 corpSecret / secret 两种写法。
    corpSecret: account.corpSecret ?? account.secret,
  }));

  const clients = new Map();
  const servers = new Map();
  const cursors = new Map();
  const pullChains = new Map();
  const logger = deps.logger ?? { error() {}, warn() {} };
  const tenantId = deps.tenantId ?? 'default';
  const store = deps.store ?? null;

  function resolveAccount(accountId) {
    const account = accountList.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, createWecomKfClient({
        account: resolveAccount(accountId),
        fetchImpl: deps.fetchImpl,
      }));
    }
    return clients.get(accountId);
  }

  const nicknameCache = new Map();

  function timeoutSignal(ms) {
    return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(ms)
      : undefined;
  }

  function rememberNickname(id, name) {
    if (nicknameCache.size > 5000) {
      const oldest = nicknameCache.keys().next().value;
      if (oldest) nicknameCache.delete(oldest);
    }
    nicknameCache.set(String(id), { name: String(name ?? ''), at: Date.now() });
  }

  async function resolveSenderNames(accountId, items) {
    const result = new Map();
    const now = Date.now();
    const missing = [];
    const ids = [...new Set(items.map((item) => item?.external_userid).filter(Boolean).map(String))];

    for (const id of ids) {
      const cached = nicknameCache.get(id);
      if (cached && now - cached.at < NICKNAME_CACHE_TTL_MS) {
        if (cached.name) result.set(id, cached.name);
        continue;
      }
      missing.push(id);
    }
    if (missing.length === 0) return result;

    try {
      const names = await clientFor(accountId).getCustomerNames(missing, {
        signal: timeoutSignal(NAME_LOOKUP_TIMEOUT_MS),
      });
      for (const id of missing) {
        const name = names.get(id) ?? '';
        rememberNickname(id, name);
        if (name) result.set(id, name);
      }
    } catch {
      // 昵称解析失败不影响入站；sender.name 回退为 external_userid。
    }
    return result;
  }

  function saveInboundMedia({ bytes, mime, filename }) {
    try {
      const dir = defaultMediaDir();
      mkdirSync(dir, { recursive: true });
      const uploadId = `upl_${randomUUID()}`;
      const name = safeFilename(filename);
      const meta = {
        uploadId,
        filename: name,
        mime: safeMime(mime),
        size: bytes.length,
        createdAt: new Date().toISOString(),
      };
      writeFileSync(join(dir, `${uploadId}.bin`), bytes);
      writeFileSync(join(dir, `${uploadId}.json`), JSON.stringify(meta));
      return { kind: 'uploadId', uploadId, mime: meta.mime, size: meta.size, filename: name };
    } catch (error) {
      logger.warn?.('wecom_kf 保存入站媒体失败，回退 native', error);
      return null;
    }
  }

  async function resolveInboundMedia(accountId, mediaId, type) {
    const maxBytes = INBOUND_MEDIA_LIMITS[type] ?? INBOUND_MEDIA_LIMITS.file;
    try {
      const downloaded = await clientFor(accountId).downloadMedia({
        mediaId,
        maxBytes,
        signal: timeoutSignal(MEDIA_DOWNLOAD_TIMEOUT_MS),
      });
      if (!downloaded.ok) return null;
      return saveInboundMedia(downloaded);
    } catch (error) {
      logger.warn?.('wecom_kf 下载入站媒体失败，回退 native', error);
      return null;
    }
  }

  const loginFlows = new Map();
  const LOGIN_FLOW_TTL_MS = 5 * 60 * 1000;
  const LOGIN_FIELDS = Object.freeze([
    { name: 'corpId', label: '企业ID（CorpID）', type: 'text', required: true, placeholder: 'ww...', help: '我的企业 → 企业信息 → 企业ID' },
    { name: 'corpSecret', label: '微信客服 Secret', type: 'password', required: true, help: '微信客服 → 开发配置 → Secret' },
    { name: 'openKfId', label: '客服账号 ID（open_kfid）', type: 'text', required: true, placeholder: 'wk...', help: '不是客服链接里的 kfc...' },
    { name: 'token', label: '回调 Token', type: 'password', required: true, help: '微信客服 → 开发配置 → 回调配置' },
    { name: 'encodingAesKey', label: 'EncodingAESKey', type: 'password', required: true, help: '43 位；微信客服 → 开发配置 → 回调配置' },
    { name: 'port', label: '本机回调端口', type: 'text', required: false, placeholder: '8790' },
    { name: 'path', label: '本机回调路径', type: 'text', required: false, placeholder: '/wecom-kf' },
  ]);
  const LOGIN_CREDENTIAL_FIELDS = new Set(['corpId', 'corpSecret', 'openKfId', 'token', 'encodingAesKey']);
  const EXISTING_FIELD_HELP = Object.freeze({
    corpId: '留空沿用已保存的企业ID',
    corpSecret: '留空沿用已保存的 Secret；填写则替换',
    openKfId: '留空沿用已保存的客服账号 ID',
    token: '留空沿用已保存的回调 Token；填写则替换',
    encodingAesKey: '留空沿用已保存的 EncodingAESKey；填写则替换',
  });

  function cleanupLoginFlows() {
    const now = Date.now();
    for (const [id, flow] of loginFlows) {
      if (now - flow.createdAt > LOGIN_FLOW_TTL_MS) loginFlows.delete(id);
    }
  }

  function stringValue(values, key) {
    const value = values?.[key];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
  }

  function normalizePort(value, fallback) {
    if (typeof value === 'string' && value.trim() === '') return fallback;
    const port = Number(value);
    return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : fallback;
  }

  function normalizePath(value, fallback) {
    const path = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
    return path.startsWith('/') ? path : `/${path}`;
  }

  async function status(accountId) {
    try {
      const account = resolveAccount(accountId);
      const result = await clientFor(account.id).probe({ signal: timeoutSignal(6000) });
      return {
        state: result.state,
        ...(result.detail ? { detail: result.detail } : {}),
      };
    } catch (error) {
      return { state: 'unknown', detail: error?.message ?? '状态检测失败' };
    }
  }

  function describe(accountId) {
    const account = resolveAccount(accountId);
    return {
      id: account.id,
      label: account.label ? String(account.label) : account.id,
      detail: `corpId=${account.corpId ?? '-'} · openKfId=${account.openKfId ?? '-'}`,
    };
  }

  function configPath() {
    return ['wecomKf', 'accounts'];
  }

  function logout(accountId) {
    try {
      clientFor(accountId).resetToken();
    } catch (error) {
      logger.error('wecom_kf 清理 token 缓存失败', error);
    }
  }

  async function resolvePeerName(accountId, { kind, nativeId } = {}) {
    if (kind !== 'dm') return null;
    const externalUserId = typeof nativeId === 'string' ? nativeId.trim() : '';
    if (!externalUserId) return null;

    const cached = nicknameCache.get(externalUserId);
    if (cached?.name && Date.now() - cached.at < NICKNAME_CACHE_TTL_MS) {
      return cached.name;
    }

    try {
      const names = await clientFor(accountId).getCustomerNames([externalUserId], {
        signal: timeoutSignal(5000),
      });
      const name = names.get(externalUserId) ?? '';
      rememberNickname(externalUserId, name);
      return name !== '' ? name : null;
    } catch {
      return null;
    }
  }

  function loginStart({ accountId = null } = {}) {
    cleanupLoginFlows();
    const existing = accountId ? resolveAccount(accountId) : null;
    const existingSnapshot = existing ? {
      corpId: existing.corpId,
      corpSecret: existing.corpSecret,
      openKfId: existing.openKfId,
      token: existing.token,
      encodingAesKey: existing.encodingAesKey,
      port: existing.port,
      path: existing.path,
    } : null;
    const flowId = randomUUID();
    loginFlows.set(flowId, {
      accountId: accountId ?? null,
      existing: existingSnapshot,
      createdAt: Date.now(),
      state: 'pending',
    });

    const fields = LOGIN_FIELDS.map((field) => {
      if (!existingSnapshot || !LOGIN_CREDENTIAL_FIELDS.has(field.name)) return { ...field };
      return {
        ...field,
        required: false,
        placeholder: '已保存，留空沿用',
        help: EXISTING_FIELD_HELP[field.name],
      };
    });

    return {
      flowId,
      kind: 'form',
      state: 'pending',
      title: existing ? '重新登录微信客服账号' : '绑定微信客服账号',
      instructions: existing
        ? '已保存的字段可以留空，只填写要修改的字段；提交后先验证 Secret，再写回配置。'
        : '打开 work.weixin.qq.com → 微信客服：创建客服账号拿 open_kfid；开发配置拿 Secret；回调配置拿 Token / EncodingAESKey。回调地址必须是公网 HTTPS。',
      helpUrl: 'https://work.weixin.qq.com/',
      fields,
    };
  }

  function loginPoll(flowId) {
    cleanupLoginFlows();
    const flow = loginFlows.get(flowId);
    if (!flow) return { flowId, kind: 'form', state: 'expired', message: '登录流程已过期' };
    return {
      flowId,
      kind: 'form',
      state: flow.state ?? 'pending',
      ...(flow.message ? { message: flow.message } : {}),
    };
  }

  async function loginSubmit(flowId, values = {}) {
    cleanupLoginFlows();
    const flow = loginFlows.get(flowId);
    if (!flow) return { flowId, kind: 'form', state: 'expired', message: '登录流程已过期' };

    const existing = flow.existing ?? null;
    const corpId = stringValue(values, 'corpId') || existing?.corpId || '';
    const corpSecret = stringValue(values, 'corpSecret') || existing?.corpSecret || '';
    const openKfId = stringValue(values, 'openKfId') || existing?.openKfId || '';
    const token = stringValue(values, 'token') || existing?.token || '';
    const encodingAesKey = stringValue(values, 'encodingAesKey') || existing?.encodingAesKey || '';
    const missing = [
      ['corpId', corpId],
      ['corpSecret', corpSecret],
      ['openKfId', openKfId],
      ['token', token],
      ['encodingAesKey', encodingAesKey],
    ].filter(([, value]) => !value).map(([key]) => key);

    if (missing.length > 0) {
      flow.state = 'failed';
      flow.message = `缺少字段：${missing.join(', ')}`;
      return { flowId, kind: 'form', state: 'failed', message: flow.message };
    }

    const account = {
      id: flow.accountId ?? `wecom-kf-${openKfId}`,
      corpId,
      corpSecret,
      openKfId,
      token,
      encodingAesKey,
      port: normalizePort(values.port, existing?.port ?? 8790),
      path: normalizePath(values.path, existing?.path ?? '/wecom-kf'),
    };

    const probeClient = createWecomKfClient({ account, fetchImpl: deps.fetchImpl });
    const result = await probeClient.probe({ signal: timeoutSignal(6000) });
    if (result.state !== 'online') {
      flow.state = 'failed';
      flow.message = result.detail ?? 'Secret 验证失败';
      return { flowId, kind: 'form', state: 'failed', message: flow.message };
    }

    loginFlows.delete(flowId);
    return {
      flowId,
      kind: 'form',
      state: 'success',
      result: {
        config: {
          path: ['wecomKf', 'accounts'],
          account,
        },
      },
    };
  }

  function loginCancel(flowId) {
    loginFlows.delete(flowId);
  }

  function cursorKey(accountId, openKfId) {
    return `wecom_kf|${accountId}|${openKfId}`;
  }

  function readCursor(accountId, openKfId) {
    const connectionId = cursorKey(accountId, openKfId);
    // 内存游标是本次进程最新值；store 只用于重启恢复，不能让落库失败把游标退回去。
    const inMemory = cursors.get(connectionId);
    if (inMemory) return inMemory;
    if (store?.getCursor) {
      try {
        const saved = store.getCursor({ tenantId, connectionId });
        if (saved) return String(saved);
      } catch (error) {
        logger.error('wecom_kf 读取游标失败', error);
      }
    }
    return '';
  }

  function writeCursor(accountId, openKfId, cursor) {
    if (!cursor) return;
    const connectionId = cursorKey(accountId, openKfId);
    cursors.set(connectionId, String(cursor));
    if (store?.saveCursor) {
      try {
        store.saveCursor({ tenantId, connectionId, cursor: String(cursor) });
      } catch (error) {
        logger.error('wecom_kf 保存游标失败', error);
      }
    }
  }

  async function pullMessages({ accountId, callbackToken, openKfId, emit }) {
    let cursor = readCursor(accountId, openKfId);

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const data = await clientFor(accountId).syncMessages({ callbackToken, openKfId, cursor });
      const allItems = data.msg_list ?? [];
      // origin=4 是系统事件；目前只接撤回，其余系统事件不建消息。
      for (const item of allItems) {
        if (Number(item?.origin) !== 4 || item?.msgtype !== 'event') continue;
        const eventType = item?.event?.event_type;
        if (eventType !== 'user_recall_msg' && eventType !== 'servicer_recall_msg') continue;
        const recallMsgId = item?.event?.recall_msgid;
        const externalUserId = item?.external_userid ? String(item.external_userid) : '';
        if (!recallMsgId || externalUserId === '' || typeof emit.event !== 'function') continue;
        emit.event({
          eventId: `${eventType}:${openKfId || item?.open_kfid || ''}:${recallMsgId}`,
          eventType: 'message.deleted',
          conversation: { kind: 'dm', nativeId: externalUserId, threadId: openKfId || null },
          messageRef: { nativeId: String(recallMsgId) },
          ...(item.send_time ? { occurredAt: new Date(item.send_time * 1000).toISOString() } : {}),
          data: { recallType: eventType },
        });
      }
      // origin=3 才是客户发的（官方 94670）；过滤客服/系统消息，避免自环。
      const items = allItems.filter((item) => Number(item?.origin) === 3);
      const names = await resolveSenderNames(accountId, items);

      for (const item of items) {
        const externalUserId = item?.external_userid ? String(item.external_userid) : '';
        emit(await toDraft(item, accountId, {
          resolveMedia: (mediaId, type) => resolveInboundMedia(accountId, mediaId, type),
          senderName: externalUserId ? names.get(externalUserId) : undefined,
        }));
      }

      const previous = cursor;
      const next = data.next_cursor ? String(data.next_cursor) : '';
      if (next && next !== previous) {
        cursor = next;
        writeCursor(accountId, openKfId, cursor);
      }
      // has_more=1 时 msg_list 可能为空；只有游标不再前进才停止，避免死循环。
      if (!data.has_more) break;
      if (!next || next === previous) break;
    }
  }

  // 同一「账号 × 客服账号」串行拉取，避免并发回调各自从旧游标出发造成回退。
  function enqueuePull(key, task) {
    const previous = pullChains.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.catch(() => {});
    pullChains.set(key, settled);
    settled.finally(() => {
      if (pullChains.get(key) === settled) pullChains.delete(key);
    });
    return run;
  }

  // 回调已经 ACK，sync_msg 失败不能静默丢消息；按 1s/2s/4s 退避重试。
  function schedulePull({ accountId, callbackToken, openKfId, emit, attempt = 0 }) {
    const key = cursorKey(accountId, openKfId);
    enqueuePull(key, () => pullMessages({ accountId, callbackToken, openKfId, emit }))
      .catch((error) => {
        logger.error('wecom_kf sync_msg 失败', error);
        if (attempt >= 3) return;
        const timer = setTimeout(() => {
          schedulePull({ accountId, callbackToken, openKfId, emit, attempt: attempt + 1 });
        }, 1000 * 2 ** attempt);
        timer.unref?.();
      });
  }

  async function handleRequest({ request, response, account, accountId, emit, expectedPath }) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== expectedPath) {
      response.writeHead(404).end();
      return;
    }

    const timestamp = url.searchParams.get('timestamp') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const msgSignature = url.searchParams.get('msg_signature') ?? '';

    if (request.method === 'GET') {
      const echostr = url.searchParams.get('echostr') ?? '';
      const expected = signature(account.token, timestamp, nonce, echostr);
      if (!echostr || !verifySignature(expected, msgSignature)) {
        response.writeHead(401).end();
        return;
      }
      try {
        const plain = decryptMessage({
          encodingAesKey: account.encodingAesKey,
          corpId: account.corpId,
          encrypt: echostr,
        });
        // 官方要求：1 秒内返回明文，不能加引号、BOM 或换行。
        response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(plain);
      } catch {
        response.writeHead(400).end();
      }
      return;
    }

    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }

    const body = await readBody(request);
    const encrypt = readTag(body, 'Encrypt');
    const expected = signature(account.token, timestamp, nonce, encrypt);
    if (!encrypt || !verifySignature(expected, msgSignature)) {
      response.writeHead(401).end();
      return;
    }

    let inner;
    try {
      inner = decryptMessage({
        encodingAesKey: account.encodingAesKey,
        corpId: account.corpId,
        encrypt,
      });
    } catch {
      response.writeHead(400).end();
      return;
    }

    const event = readTag(inner, 'Event');
    if (event !== 'kf_msg_or_event') {
      response.writeHead(200, { 'content-type': 'text/plain' }).end('success');
      return;
    }

    const callbackToken = readTag(inner, 'Token');
    const openKfId = readTag(inner, 'OpenKfId') || account.openKfId;

    // 企业微信要求 5 秒内响应：先 ACK，再异步拉取。
    response.writeHead(200, { 'content-type': 'text/plain' }).end('success');

    if (!openKfId) {
      logger.error('wecom_kf 回调缺少 OpenKfId，且账号未配置 openKfId');
      return;
    }

    setImmediate(() => {
      schedulePull({ accountId, callbackToken, openKfId, emit });
    });
  }

  async function sendOutgoing(accountId, peer, outgoing, signal) {
    const account = resolveAccount(accountId);
    const client = clientFor(accountId);
    const segments = Array.isArray(outgoing?.segments) && outgoing.segments.length > 0
      ? outgoing.segments
      : (typeof outgoing?.text === 'string' && outgoing.text !== '' ? [{ type: 'text', text: outgoing.text }] : []);

    const textLimit = Number(account.textLimitBytes) > 0 ? Number(account.textLimitBytes) : DEFAULT_TEXT_LIMIT;
    const openKfId = peer?.openKfId ?? peer?.threadId ?? account.openKfId;
    let messageIndex = 0;
    let last = { ok: true };
    let pending = '';

    const nextMsgId = () => {
      const id = buildMessageId(outgoing?.idempotencyKey, messageIndex);
      messageIndex += 1;
      return id;
    };

    async function flush() {
      if (pending === '') return true;
      const chunks = splitTextByBytes(pending, textLimit);
      pending = '';
      for (const chunk of chunks) {
        last = await client.sendMessage({
          peer,
          msgtype: 'text',
          payload: { content: chunk },
          msgid: nextMsgId(),
          openKfId,
          signal,
        });
        if (!last.ok) return false;
      }
      return true;
    }

    for (const segment of segments) {
      if (segment.type === 'custom' && isQuoteSchema(segment.schema)) {
        pending += quoteBlockText(segment);
        continue;
      }

      if (['text', 'mention', 'mention_all'].includes(segment.type)) {
        pending += segment.type === 'text'
          ? (segment.text ?? '')
          : (segment.type === 'mention_all' ? '@所有人' : `@${segment.name ?? segment.userId ?? ''}`);
        continue;
      }
      if (!(await flush())) return last;

      if (segment.type === 'link') {
        let thumbMediaId = segment.thumbMediaId;
        if (!thumbMediaId) {
          if (!segment.thumbnail) {
            return {
              ok: false,
              error: '微信客服 link 消息需要缩略图（thumb_media_id），请提供 segment.thumbnail',
              retryable: false,
              code: 'MEDIA_UNRESOLVED',
            };
          }
          const uploaded = await client.uploadMedia({ media: segment.thumbnail, type: 'image', signal });
          if (!uploaded.ok) return uploaded;
          thumbMediaId = uploaded.mediaId;
        }
        last = await client.sendMessage({
          peer,
          msgtype: 'link',
          payload: {
            title: segment.title ?? segment.url,
            ...(segment.description ? { desc: segment.description } : {}),
            url: segment.url,
            thumb_media_id: thumbMediaId,
          },
          msgid: nextMsgId(),
          openKfId,
          signal,
        });
      } else if (segment.type === 'location') {
        last = await client.sendMessage({
          peer,
          msgtype: 'location',
          payload: {
            latitude: segment.latitude,
            longitude: segment.longitude,
            ...(segment.title ? { name: segment.title } : {}),
            ...(segment.address ? { address: segment.address } : {}),
          },
          msgid: nextMsgId(),
          openKfId,
          signal,
        });
      } else if (['image', 'video', 'audio', 'file'].includes(segment.type)) {
        const type = segment.type === 'audio' ? 'voice' : segment.type;
        const uploaded = await client.uploadMedia({
          media: segment.media,
          type,
          signal,
          allowFallback: true,
        });
        if (!uploaded.ok) return uploaded;
        last = await client.sendMessage({
          peer,
          msgtype: uploaded.msgtype ?? type,
          payload: { media_id: uploaded.mediaId },
          msgid: nextMsgId(),
          openKfId,
          signal,
        });
      } else {
        const fallback = segment.fallbackText ?? (segment.type === 'sticker' ? '[表情]' : '');
        if (!fallback) {
          return {
            ok: false,
            error: `微信客服不支持 ${segment.type} 消息段`,
            retryable: false,
            code: 'UNSUPPORTED_SEGMENT',
          };
        }
        pending += fallback;
        continue;
      }

      if (!last.ok) return last;
    }

    await flush();
    if (messageIndex === 0) return { ok: false, error: '空消息', retryable: false };
    return last;
  }

  return [defineProvider({
    id: 'wecom_kf',
    label: '微信客服',
    platform: '企业微信',
    way: WAY.official,
    access: { type: 'webhook', capabilities: ['webhook'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '企业微信开放平台',
    login: {
      kind: 'credentials',
      hint: '企业微信后台 → 微信客服 → 开发配置：Secret / Token / EncodingAESKey / 客服账号 ID',
    },
    capabilities: {
      chatTypes: ['dm'],
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
      media: {
        inbound: ['image', 'video', 'audio', 'file'],
        outbound: ['image', 'video', 'audio', 'file'],
      },
      segments: {
        receive: ['text', 'image', 'video', 'audio', 'file', 'location', 'link', 'unsupported'],
        send: ['text', 'image', 'video', 'audio', 'file', 'location', 'link', 'custom'],
      },
      custom: ['wecom-kf.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
    },
    accounts: {
      listAccountIds: () => accountList.map((account) => account.id),
      resolveAccount,
      describe,
      status,
      configPath,
      logout,
      resolvePeerName,
      login: {
        start: loginStart,
        poll: loginPoll,
        submit: loginSubmit,
        cancel: loginCancel,
      },
    },
    media: {
      // 入站下载失败时保留 native 引用；页面按需取回字节。
      async fetch({ accountId, segment, signal }) {
        const mediaId = segment?.media?.native?.id;
        if (!mediaId) return null;
        const result = await clientFor(accountId).downloadMedia({ mediaId, signal });
        return result.ok ? { bytes: result.bytes, mime: result.mime } : null;
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        // 可能早于启动就被 stop：已 abort 就不监听端口
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        const expectedPath = normalizePath(account.path, '/wecom-kf');

        const server = createServer((request, response) => {
          handleRequest({ request, response, account, accountId, emit, expectedPath })
            .catch((error) => {
              logger.error('wecom_kf 回调处理失败', error);
              if (!response.headersSent) response.writeHead(500).end();
              else response.end();
            });
        });

        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(account.port ?? 0, () => resolve());
        });
        servers.set(accountId, server);

        if (signal.aborted) {
          await closeServer(server);
          servers.delete(accountId);
          return;
        }

        await new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            closeServer(server).then(() => {
              servers.delete(accountId);
              resolve();
            });
          }, { once: true });
        });
      },

      address(accountId) {
        const server = servers.get(accountId);
        const address = server?.address();
        return typeof address === 'object' && address ? { port: address.port } : null;
      },
    },
    outbound: {
      send: sendOutgoing,
      async sendText(accountId, peer, message, signal) {
        const account = resolveAccount(accountId);
        return clientFor(accountId).sendText({
          peer,
          message,
          openKfId: peer?.threadId ?? account.openKfId,
          signal,
        });
      },
    },
  })];
}
