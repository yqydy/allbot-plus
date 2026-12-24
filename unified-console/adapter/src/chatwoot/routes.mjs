// Chatwoot 兼容层：/auth/*、/api/v1/*、/api/v2/*、/enterprise/api/*、/cable。
//
// 事实源：markdown/unified-console-api-contract.md §2（形状以
// Chatwoot standalone/mock-api.js 的兼容层契约）。
//
// 路由策略：Chatwoot UI 会请求大量端点，逐个登记不现实，也容易 404。这里按
// 「前缀 + 段数」登记通配（router 只支持 :param，静态段优先），再由 dispatch()
// 按真实路径分发；未列出的 /api/v1/* 返回 {payload:[],meta:{}}，绝不 404。

import { MAX_JSON_BYTES, readRawBody, sendJson, sendNoContent } from '../http.mjs';
import { parseMultipart, partsToFields } from '../skybot/upload.mjs';
import { toCid } from '../ids.mjs';
import { AllBotError } from '../allbot/client.mjs';
import { createAccountStatusService } from '../channels/status.mjs';
import {
  ACCOUNT_ID,
  chatwootStatusForDelivery,
  LOCAL_OWNER_EMAIL,
  LOCAL_OWNER_NAME,
  contactFromSummary,
  conversationMetrics,
  conversationToChatwoot,
  inboxFromChannelAccount,
  inboxIdFor,
  messageToChatwoot,
  previewMessageToChatwoot,
  scalarText,
  senderUser,
  toEpochSec,
} from './map.mjs';
import { applyConversationQuery } from './query.mjs';
import { prepareDouyinQuoteJob } from './douyin-quote.mjs';
import { removeDouyinQuoteJob } from './douyin-quote-jobs.mjs';
import { SendError, sendViaAllBot } from './outbound.mjs';
import { createReportService } from './reports.mjs';

export const name = 'chatwoot';

const ACCOUNT_NAME = 'Sky智能客服';
// 外观/界面偏好（主题以外的字号、侧栏宽度等）保存在 console.db 的 settings 表。
// 主题选择由前端 localStorage 保存；这里保证 Chatwoot 的 ui_settings 刷新后不丢失。
const UI_SETTINGS_KEY = 'user_ui_settings';
const MAX_PAGE_LIMIT = 50;
const SUMMARY_CACHE_MS = 2000;
const SEARCH_PAGE_SIZE = 15;
const SEARCH_SUMMARY_LIMIT = 200;
const SEARCH_MESSAGE_CONVERSATION_LIMIT = 50;
const SEARCH_MESSAGE_CACHE_MS = 5000;
// 会话 show 的回读是附属数据：AllBot 再慢也不能拖住主响应（客户端请求本身也有 5s 上限）。
const LAST_MESSAGE_DELIVERY_TIMEOUT_MS = 3000;
const ACCOUNT_OFFLINE_MESSAGE = '账号已离线/已过期，请先重新登录';

/**
 * 会话详情下 Chatwoot 前端会请求的子资源（`ui/.../api/inbox/conversation.js`）。
 * 未登记的子路径返回 404 `{error:'Not found'}`；新增前端版本时按需补这里。
 */
const CONVERSATION_SUBRESOURCES = new Set([
  'attachments',
  'labels',
  'assignments',
  'contact',
  'custom_attributes',
  'participants',
  'toggle_status',
  'toggle_priority',
  'update_last_seen',
  'unread',
  'typing',
  'toggle_typing_status',
  'draft',
  'transcript',
  'contact_info_request',
  'inbox_assistant',
  'mute',
  'unmute',
]);

const PERMISSIONS = [
  'administrator',
  'agent',
  'conversation_manage',
  'conversation_unassigned_manage',
  'conversation_participating_manage',
  'contact_manage',
  'report_manage',
  'knowledge_base_manage',
  'custom_role',
  'portal_manage',
  'inbox_manage',
  'label_manage',
  'team_manage',
  'canned_response_manage',
  'automation_manage',
  'webhook_manage',
  'integration_manage',
];

const FEATURE_KEYS = [
  'agent_bots', 'agent_management', 'assignment_v2', 'advanced_assignment',
  'auto_resolve_conversations', 'auto_translate', 'automations', 'campaigns',
  'campaign_analytics', 'canned_responses', 'crm', 'custom_attributes',
  'data_import', 'delayed_automations', 'api_and_webhooks', 'inbox_management',
  'integrations', 'labels', 'last_message_sort', 'macros', 'help_center',
  'reports', 'conversation_monitors', 'team_management', 'voice_recorder',
  'audit_logs', 'inbox_view', 'sla', 'custom_reply_domain',
  'disable_branding', 'inbound_emails', 'ip_lookup', 'companies',
  'advanced_search', 'conversation_unread_counts', 'unread_count_for_filters',
];

export function localUser(uiSettings = {}) {
  return {
    id: 1,
    account_id: ACCOUNT_ID,
    accounts: [{
      id: ACCOUNT_ID,
      name: ACCOUNT_NAME,
      role: 'administrator',
      status: 'active',
      permissions: PERMISSIONS,
      availability: 'online',
      auto_offline: false,
      accepts_conversations: true,
      accepts_calls: false,
      locale: 'zh_CN',
      onboarding_step: 'completed',
    }],
    email: LOCAL_OWNER_EMAIL,
    name: LOCAL_OWNER_NAME,
    available_name: LOCAL_OWNER_NAME,
    pubsub_token: 'local-console',
    ui_settings: { locale: 'zh_CN', ...(uiSettings && typeof uiSettings === 'object' ? uiSettings : {}) },
    message_signature: '',
    confirmed: true,
    type: 'User',
    role: 'administrator',
    availability_status: 'online',
    thumbnail: null,
    avatar_url: null,
    custom_attributes: {},
  };
}

/** 只接受外观相关的少量字段，避免把任意 JSON 写进用户设置。 */
function sanitizeUiSettings(input) {
  const output = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return output;
  for (const [key, value] of Object.entries(input)) {
    if (!/^[a-zA-Z0-9_]{1,80}$/.test(key)) continue;
    if (key === 'font_size') {
      if (typeof value === 'string' && /^\d{2}px$/.test(value)) {
        const pixels = Number(value.slice(0, -2));
        if (pixels >= 12 && pixels <= 24) output[key] = value;
      }
      continue;
    }
    if (key === 'sidebar_width') {
      const width = Number(value);
      if (Number.isFinite(width)) output[key] = Math.min(320, Math.max(56, Math.trunc(width)));
      continue;
    }
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      output[key] = typeof value === 'string' ? value.slice(0, 500) : value;
      continue;
    }
    if (value && typeof value === 'object') {
      try {
        const text = JSON.stringify(value);
        if (text.length <= 4000) output[key] = JSON.parse(text);
      } catch {
        // 忽略无法序列化的值。
      }
    }
  }
  return output;
}

export function localAccount() {
  return {
    id: ACCOUNT_ID,
    name: ACCOUNT_NAME,
    locale: 'zh_CN',
    status: 'active',
    features: Object.fromEntries(FEATURE_KEYS.map((key) => [key, true])),
    limits: {},
    latest_chatwoot_version: '',
    created_at: Math.floor(Date.now() / 1000) - 86400 * 30,
  };
}

function fail(res, status, message) {
  sendJson(res, status, { error: message });
}

/** 附属回读的超时护栏：超时只影响本次补齐，不能影响 show 主流程。 */
function withTimeout(promise, ms, code) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(code);
      error.code = code;
      reject(error);
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Chatwoot `/messages` 请求体归一化。
 *
 * JSON 请求由 router 解析好放在 req.body；带附件时 Chatwoot 前端会发
 * `multipart/form-data`（`attachments[]` 文件 + `content` / `echo_id` /
 * `content_attributes` 字段），router 故意不消费非 JSON 请求流，这里解析。
 */
async function readChatwootMessageBody(req) {
  const body = req?.body;
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return body;

  const contentType = String(req?.headers?.['content-type'] ?? '');
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return body && typeof body === 'object' ? body : {};
  }

  const raw = await readRawBody(req, MAX_JSON_BYTES);
  const parts = parseMultipart(raw, contentType);
  const fields = partsToFields(parts);
  const attachments = parts
    .filter((part) => part.filename && /^attachments(\[\])?$/.test(part.name ?? ''))
    .map((part) => ({
      filename: part.filename,
      content_type: part.contentType,
      bytes: part.data,
    }));

  let contentAttributes = {};
  if (typeof fields.content_attributes === 'string' && fields.content_attributes.trim() !== '') {
    try {
      const parsed = JSON.parse(fields.content_attributes);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) contentAttributes = parsed;
    } catch {
      contentAttributes = {};
    }
  }

  return {
    ...fields,
    content_attributes: contentAttributes,
    attachments,
    private: fields.private === 'true' || fields.private === true,
  };
}

/**
 * 请求体是否携带附件：JSON 的 `attachments[]` 或 multipart 解析出的 attachments 文件。
 * 空数组/全 null 视为没有附件（Chatwoot 对无附件消息也可能发空数组）。
 */
function hasMessageAttachments(body) {
  if (!body || typeof body !== 'object') return false;
  const attachments = body.attachments;
  if (Array.isArray(attachments)) {
    return attachments.some((item) => item !== null && item !== undefined);
  }
  if (typeof attachments === 'string') return attachments.trim() !== '';
  if (attachments && typeof attachments === 'object') return Object.keys(attachments).length > 0;
  return false;
}

/** SendError → Chatwoot 前端能读的 `{error, code}` 信封（§4.2 响应映射表）。 */
function sendSendError(res, error) {
  sendJson(res, error.status, {
    ok: false,
    error: error.message,
    code: error.code,
    ...(error.commandId !== undefined ? { commandId: error.commandId } : {}),
    ...(error.hint !== undefined ? { hint: error.hint } : {}),
  });
}

function upstreamFailure(res, error, action) {
  if (error instanceof AllBotError) {
    if (error.transport || error.code === 'ALLBOT_UNREACHABLE') {
      fail(res, 503, 'AllBot 不可达');
      return;
    }
    if (error.code === 'ALLBOT_AUTH_FAILED') {
      fail(res, 401, 'AllBot 登录失败');
      return;
    }
    if (error.code === 'UPSTREAM_TIMEOUT') {
      fail(res, 504, 'AllBot 请求超时');
      return;
    }
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600
      ? error.status
      : 502;
    fail(res, status, error.message || `${action}失败`);
    return;
  }
  fail(res, 502, `${action}失败：${error?.message ?? error}`);
}

/** CSV 下载：报告页的「下载报表」按钮期望拿到纯文本，不是 JSON。 */
function sendCsv(res, status, body) {
  if (!res || res.writableEnded || res.destroyed) return false;
  const buffer = Buffer.from(String(body ?? ''), 'utf8');
  res.writeHead(status, {
    'content-type': 'text/csv; charset=utf-8',
    'content-length': String(buffer.length),
    'x-content-type-options': 'nosniff',
  });
  res.end(buffer);
  return true;
}

function toPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * 解析会话列表的 `inbox_id` 过滤参数。
 *
 * Chatwoot 前端以字符串传 inbox 数字 id；这里统一校验，避免把 `inbox_id=abc`
 * 静默当成「不过滤」（会误导用户以为按渠道过滤生效）。空值视为未传（不过滤），
 * 其余必须是非负安全整数，由调用方对 `ok=false` 返回 400。
 *
 * @param {Record<string, unknown>} query
 * @returns {{ok: boolean, inboxId: number|null}}
 */
export function parseInboxIdFilter(query = {}) {
  const raw = query?.inbox_id;
  if (raw === undefined || raw === null) return { ok: true, inboxId: null };
  if (Array.isArray(raw)) return { ok: false, inboxId: null };
  const text = String(raw).trim();
  if (text === '') return { ok: true, inboxId: null };
  if (!/^\d+$/.test(text)) return { ok: false, inboxId: null };
  const numeric = Number(text);
  if (!Number.isSafeInteger(numeric)) return { ok: false, inboxId: null };
  return { ok: true, inboxId: numeric };
}

/** 搜索词：去首尾空白并限制长度，避免把超长文本带进匹配循环。 */
function searchQueryOf(params) {
  const raw = params?.get?.('q') ?? '';
  return String(raw).trim().slice(0, 100);
}

function searchPageOf(params) {
  const value = Number(params?.get?.('page'));
  return Number.isInteger(value) && value > 0 ? value : 1;
}

function searchIncludes(value, needle) {
  if (!needle) return false;
  return String(value ?? '').toLowerCase().includes(needle);
}

function searchSlice(items, page, size = SEARCH_PAGE_SIZE) {
  const start = (page - 1) * size;
  return items.slice(start, start + size);
}

/** 有界并发读取会话消息，避免一次搜索同时打满 AllBot。 */
async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await mapper(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export function createChatwootLayer({
  config, store, allbot, log, skybot = null, accountStatusService = null,
}) {
  if (!store) throw new Error('createChatwootLayer: store 必须存在');
  if (!allbot) throw new Error('createChatwootLayer: allbot 客户端必须存在');

  let summaryCache = { at: 0, items: [] };
  function readUiSettings() {
    try {
      const value = store.getSetting(UI_SETTINGS_KEY, {});
      return sanitizeUiSettings(value);
    } catch {
      return {};
    }
  }
  function writeUiSettings(patch) {
    const merged = { ...readUiSettings(), ...sanitizeUiSettings(patch) };
    try {
      store.setSetting(UI_SETTINGS_KEY, merged);
    } catch (error) {
      log?.warn?.(`chatwoot: 保存 ui_settings 失败：${error?.message ?? error}`);
    }
    return merged;
  }
  // T4 发送前门禁：与渠道页共用 status.mjs 的语义（online/offline/expired/unknown）。
  // 测试桩若没有 allbot.get 则不启用门禁；生产客户端一定有 get。
  const accountStatus = accountStatusService?.getOne
    ? accountStatusService
    : (typeof allbot.get === 'function'
      ? createAccountStatusService({ allbot, log })
      : null);

  async function loadSummaries({ limit = MAX_PAGE_LIMIT } = {}) {
    if (Date.now() - summaryCache.at < SUMMARY_CACHE_MS) return summaryCache.items;
    try {
      const body = await allbot.inbox({ limit: Math.min(MAX_PAGE_LIMIT, limit) });
      const items = Array.isArray(body?.conversations) ? body.conversations : [];
      summaryCache = { at: Date.now(), items };
      return items;
    } catch (error) {
      if (summaryCache.items.length > 0) {
        log?.warn?.(`chatwoot: 复用过期会话缓存（${error?.code ?? error?.message}）`);
        return summaryCache.items;
      }
      throw error;
    }
  }

  async function findSummary(conversationUuid) {
    const items = await loadSummaries();
    return items.find((item) => String(item.id) === String(conversationUuid)) ?? null;
  }

  // Chatwoot 只带数字 id；优先查持久化映射，缺失时按哈希在会话列表里反查（重启后仍可用）。
  async function resolveConversationUuid(cid) {
    const direct = store.uuidOf('conversation', cid);
    if (direct) return direct;
    const items = await loadSummaries();
    for (const item of items) {
      const uuid = String(item.id ?? '');
      if (uuid && toCid(uuid) === Number(cid)) {
        store.idMap('conversation', uuid);
        return uuid;
      }
    }
    return null;
  }

  function toChatwootConversation(summary) {
    const uuid = String(summary.id);
    const state = store.getConversationState(uuid);
    return conversationToChatwoot(summary, {
      store,
      state,
      inboxId: inboxIdFor(summary, store),
      // 未读 = 最后一条入站消息晚于已读时间（或手动标记未读），真源在 console.db。
      ...(typeof store.getConversationReadState === 'function'
        ? { readState: store.getConversationReadState(uuid) }
        : {}),
    });
  }

  let searchSummaryCache = { at: 0, items: [] };
  let searchMessageCache = { at: 0, entries: [] };

  async function loadSearchSummaries() {
    if (Date.now() - searchSummaryCache.at < SUMMARY_CACHE_MS) {
      return searchSummaryCache.items;
    }
    try {
      const body = await allbot.inbox({ limit: SEARCH_SUMMARY_LIMIT });
      const items = Array.isArray(body?.conversations) ? body.conversations : [];
      searchSummaryCache = { at: Date.now(), items };
      return items;
    } catch (error) {
      if (searchSummaryCache.items.length > 0) {
        log?.warn?.(`chatwoot: 搜索复用过期会话缓存（${error?.code ?? error?.message}）`);
        return searchSummaryCache.items;
      }
      throw error;
    }
  }

  async function loadInboxMap() {
    try {
      const inboxes = await listInboxes();
      return new Map(inboxes.map((inbox) => [inbox.id, inbox]));
    } catch (error) {
      log?.warn?.(`chatwoot: 搜索读取收件箱失败（${error?.code ?? error?.message}）`);
      return new Map();
    }
  }

  function searchInboxOf(summary, conversation, inboxMap) {
    return inboxMap.get(conversation.inbox_id) ?? {
      id: conversation.inbox_id,
      name: scalarText(summary?.label, { max: 120 })
        ?? scalarText(summary?.providerId, { max: 80 })
        ?? '渠道',
      channel_type: 'Channel::Api',
    };
  }

  function searchConversationResults(query, summaries, inboxMap) {
    const needle = query.toLowerCase();
    const results = [];
    for (const summary of summaries) {
      const uuid = String(summary?.id ?? '');
      if (!uuid) continue;
      const conversation = toChatwootConversation(summary);
      const contact = contactFromSummary(summary, { store });
      const inbox = searchInboxOf(summary, conversation, inboxMap);
      const haystack = [
        contact.name,
        contact.identifier,
        inbox.name,
        conversation.id,
        conversation.last_non_activity_message?.content,
      ].join('\n');
      if (!searchIncludes(haystack, needle)) continue;
      results.push({
        id: conversation.id,
        inbox_id: conversation.inbox_id,
        status: conversation.status,
        created_at: conversation.created_at,
        contact,
        inbox,
        ...(conversation.last_non_activity_message
          ? { message: conversation.last_non_activity_message }
          : {}),
      });
    }
    return results;
  }

  function searchContactResults(query, summaries) {
    const needle = query.toLowerCase();
    const seen = new Set();
    const results = [];
    for (const summary of summaries) {
      const contact = contactFromSummary(summary, { store });
      if (seen.has(contact.id)) continue;
      seen.add(contact.id);
      if (!searchIncludes(`${contact.name}\n${contact.identifier}`, needle)) continue;
      results.push({
        ...contact,
        last_activity_at: toEpochSec(
          summary?.lastMessageAt ?? summary?.createdAt,
          0,
        ),
      });
    }
    return results;
  }

  async function loadSearchMessageEntries(summaries) {
    if (Date.now() - searchMessageCache.at < SEARCH_MESSAGE_CACHE_MS) {
      return searchMessageCache.entries;
    }
    const targets = summaries.slice(0, SEARCH_MESSAGE_CONVERSATION_LIMIT);
    const loaded = await mapWithConcurrency(targets, 6, async (summary) => {
      const uuid = String(summary?.id ?? '');
      if (!uuid || typeof allbot.conversation !== 'function') return null;
      try {
        const detail = await allbot.conversation(uuid, { limit: MAX_PAGE_LIMIT });
        const conversation = toChatwootConversation(summary);
        return {
          summary,
          conversation,
          inboxId: inboxIdFor({
            providerId: detail?.connection?.providerId ?? summary.providerId,
            accountId: detail?.connection?.accountId ?? summary.accountId,
          }, store),
          rawMessages: Array.isArray(detail?.messages) ? detail.messages : [],
        };
      } catch (error) {
        log?.warn?.(
          `chatwoot: 搜索读取会话消息失败（${uuid}）：${error?.code ?? error?.message}`,
        );
        return null;
      }
    });
    const entries = loaded.filter(Boolean);
    searchMessageCache = { at: Date.now(), entries };
    return entries;
  }

  async function searchMessageResults(query, summaries) {
    const needle = query.toLowerCase();
    const entries = await loadSearchMessageEntries(summaries);
    const results = [];
    for (const entry of entries) {
      const { summary, conversation, inboxId, rawMessages } = entry;
      for (const raw of rawMessages) {
        const mapped = messageToChatwoot(raw, {
          conversationUuid: String(summary.id),
          inboxId,
          chatwootConversationId: conversation.id,
          store,
          peerId: summary?.peerId ?? summary?.nativeId ?? summary?.id,
          peerName: summary?.peerName ?? summary?.title,
        });
        if (!searchIncludes(mapped.content, needle)) continue;
        results.push(mapped);
      }
    }
    results.sort((left, right) => (right.created_at ?? 0) - (left.created_at ?? 0));
    return results;
  }

  async function handleSearch(req, res, tail) {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams;
    const query = searchQueryOf(params);
    const page = searchPageOf(params);
    const kind = tail[0] ?? '';
    if (!['', 'contacts', 'conversations', 'messages', 'articles'].includes(kind)) {
      fail(res, 404, 'Not found');
      return;
    }
    if (!query) {
      if (kind === 'contacts') {
        sendJson(res, 200, { payload: { contacts: [] } });
        return;
      }
      if (kind === 'conversations') {
        sendJson(res, 200, { payload: { conversations: [] } });
        return;
      }
      if (kind === 'messages') {
        sendJson(res, 200, { payload: { messages: [] } });
        return;
      }
      if (kind === 'articles') {
        sendJson(res, 200, { payload: { articles: [] } });
        return;
      }
      sendJson(res, 200, {
        payload: { contacts: [], conversations: [], messages: [], articles: [] },
        meta: {},
      });
      return;
    }
    try {
      if (kind === 'articles') {
        sendJson(res, 200, { payload: { articles: [] } });
        return;
      }
      const summaries = await loadSearchSummaries();
      if (kind === 'contacts') {
        sendJson(res, 200, {
          payload: { contacts: searchSlice(searchContactResults(query, summaries), page) },
        });
        return;
      }
      if (kind === 'conversations') {
        const inboxMap = await loadInboxMap();
        sendJson(res, 200, {
          payload: {
            conversations: searchSlice(
              searchConversationResults(query, summaries, inboxMap),
              page,
            ),
          },
        });
        return;
      }
      if (kind === 'messages') {
        sendJson(res, 200, {
          payload: {
            messages: searchSlice(await searchMessageResults(query, summaries), page),
          },
        });
        return;
      }
      const inboxMap = await loadInboxMap();
      const [contacts, conversations, messages] = await Promise.all([
        Promise.resolve(searchContactResults(query, summaries)),
        Promise.resolve(searchConversationResults(query, summaries, inboxMap)),
        searchMessageResults(query, summaries),
      ]);
      sendJson(res, 200, {
        payload: {
          contacts: contacts.slice(0, 5),
          conversations: conversations.slice(0, 5),
          messages: messages.slice(0, 5),
          articles: [],
        },
        meta: {},
      });
    } catch (error) {
      upstreamFailure(res, error, '搜索会话');
    }
  }

  /**
   * 解析会话摘要所属的 (channelId, accountId)。与 map.mjs#inboxIdFor 同一个规则
   * （providerId ?? channelId），并兼容摘要里直接叫 `channel` 的历史形状。
   */
  async function resolveSendGateTarget(uuid, summary) {
    let channelId = scalarText(summary?.providerId, { max: 80 })
      ?? scalarText(summary?.channelId, { max: 80 })
      ?? scalarText(summary?.channel, { max: 80 });
    let accountId = scalarText(summary?.accountId, { max: 200 })
      ?? scalarText(summary?.account, { max: 200 });

    // 会话不在最近 50 条摘要里时，回读一次会话详情（含 connection）解析归属。
    if ((!channelId || !accountId) && typeof allbot.conversation === 'function') {
      try {
        const detail = await allbot.conversation(uuid, { limit: 1 });
        const connection = detail?.connection ?? detail?.conversation?.connection ?? null;
        channelId = channelId
          ?? scalarText(connection?.providerId, { max: 80 })
          ?? scalarText(connection?.channelId, { max: 80 })
          ?? scalarText(connection?.channel, { max: 80 });
        accountId = accountId
          ?? scalarText(connection?.accountId, { max: 200 })
          ?? scalarText(connection?.account, { max: 200 });
      } catch (error) {
        log?.warn?.(`chatwoot: 发送前解析会话归属失败（${uuid}）：${error?.code ?? error?.message}`);
      }
    }
    return { channelId, accountId };
  }

  /**
   * 发送前账号状态门禁。
   *
   * - offline/expired → 409 ACCOUNT_OFFLINE（不发上游、不产生成功消息）；
   * - unknown 且渠道支持状态检测 → 放行，但响应消息标记 console_delivery='unknown'；
   * - 账号不存在/渠道不支持状态检测 → 放行，不误伤；
   * - 上游不可达等错误 → 原样返回错误（503 等），绝不伪造 online。
   */
  async function checkSendGate(uuid, summary) {
    if (!accountStatus) return { allow: true };
    const { channelId, accountId } = await resolveSendGateTarget(uuid, summary);
    if (!channelId || !accountId) return { allow: true };

    let account;
    try {
      account = await accountStatus.getOne(channelId, accountId, { refresh: true });
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== '' ? error.code : null;
      if (code === 'ACCOUNT_NOT_FOUND'
        || code === 'ACCOUNT_STATUS_UNSUPPORTED'
        || code === 'STATUS_UNSUPPORTED'
        || error?.status === 404) {
        // 账号已不存在 / 渠道无状态能力：放行，由 AllBot 发送入口做最终裁决。
        return { allow: true };
      }
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600
        ? error.status
        : 502;
      return {
        allow: false,
        status,
        body: {
          ok: false,
          code: code ?? 'ACCOUNT_STATUS_UNAVAILABLE',
          message: error?.message ?? '读取账号状态失败，请稍后重试',
        },
      };
    }

    if (account?.state === 'offline' || account?.state === 'expired') {
      return {
        allow: false,
        status: 409,
        body: {
          ok: false,
          code: 'ACCOUNT_OFFLINE',
          message: ACCOUNT_OFFLINE_MESSAGE,
          channelId,
          accountId,
          state: account.state,
          detail: account.detail ?? null,
        },
      };
    }

    if (account?.state === 'unknown' && account?.statusSupported === true) {
      return { allow: true, consoleDelivery: 'unknown' };
    }
    return { allow: true };
  }

  async function listInboxes() {
    let channels = [];
    try {
      const body = await allbot.accounts();
      channels = Array.isArray(body?.channels) ? body.channels : [];
    } catch (error) {
      if (error instanceof AllBotError && !error.transport) {
        // /api/accounts 在 accounts 管理器缺失时 404，退回 /api/channels。
        const fallback = await allbot.channels();
        channels = (Array.isArray(fallback?.channels) ? fallback.channels : []).map((channel) => ({
          ...channel,
          accounts: (channel.accounts ?? []).map((id) => (typeof id === 'string' ? { id } : id)),
        }));
      } else {
        throw error;
      }
    }
    const inboxes = [];
    for (const channel of channels) {
      for (const account of channel.accounts ?? []) {
        const accountId = typeof account === 'string' ? account : account?.id;
        if (accountId === undefined || accountId === null) continue;
        inboxes.push(inboxFromChannelAccount(channel.id, accountId, {
          label: channel.label,
          platform: channel.platform,
          state: typeof account === 'object'
            ? (account.status?.state ?? account.state ?? 'unknown')
            : 'unknown',
          store,
        }));
      }
    }
    return inboxes;
  }

  // 报告里的「客服」统一改为智能体口径：智能体 = SkyBot 的 pipeline（控制台机器人）。
  // 会话通过 AI 托管规则（bindings）归属到智能体：优先精确渠道+账号，其次渠道通配。
  // 没有 SkyBot 客户端（单元测试/旧环境）时返回 null，报表保留本地管理员回退。
  const REPORT_AGENT_KIND = 'report_agent';
  let reportAgentsCache = { at: 0, agents: null };

  function parsePipelineList(result) {
    const data = result && typeof result === 'object' && 'data' in result ? result.data : result;
    if (Array.isArray(data?.pipelines)) return data.pipelines;
    if (Array.isArray(data)) return data;
    return [];
  }

  async function loadReportAgents({ force = false } = {}) {
    if (!skybot || typeof skybot.call !== 'function') return null;
    if (!force && Date.now() - reportAgentsCache.at < SUMMARY_CACHE_MS) {
      return reportAgentsCache.agents;
    }
    try {
      const result = await skybot.call('GET', '/api/v1/pipelines', { timeoutMs: 5000 });
      if (result && (result.ok === false || (result.code !== undefined && result.code !== 0))) {
        throw new Error(result.msg || result.message || '读取智能体列表失败');
      }
      const agents = parsePipelineList(result)
        .filter(pipeline => pipeline && pipeline.uuid)
        .map(pipeline => {
          const uuid = String(pipeline.uuid);
          const name = String(pipeline.name || '未命名智能体').slice(0, 120);
          return {
            id: store.idMap(REPORT_AGENT_KIND, uuid),
            uuid,
            account_id: 1,
            name,
            available_name: name,
            email: '',
            role: 'agent',
            status: 'active',
            thumbnail: null,
            availability_status: 'online',
            confirmed: true,
          };
        });
      reportAgentsCache = { at: Date.now(), agents };
      return agents;
    } catch (error) {
      log?.warn?.(`chatwoot: 读取智能体列表失败：${error?.message ?? error}`);
      return [];
    }
  }

  function summaryChannelOf(summary) {
    return scalarText(summary?.providerId, { max: 80 })
      ?? scalarText(summary?.channelId, { max: 80 })
      ?? scalarText(summary?.channel, { max: 80 });
  }

  function summaryAccountOf(summary) {
    return scalarText(summary?.accountId, { max: 200 })
      ?? scalarText(summary?.account, { max: 200 });
  }

  function findBoundPipeline(summary) {
    if (typeof store.getBinding !== 'function') return null;
    const channelId = summaryChannelOf(summary);
    if (!channelId) return null;
    const accountId = summaryAccountOf(summary);
    try {
      let rule = store.getBinding(channelId, accountId ?? null);
      if (!rule && typeof store.listBindings === 'function') {
        rule = store.listBindings().find(item => (
          item.channelId === channelId
          && (item.accountId === null || item.accountId === undefined || item.accountId === '')
        )) ?? null;
      }
      return scalarText(rule?.pipelineId, { max: 200 }) || null;
    } catch {
      return null;
    }
  }

  async function loadReportAgentContext() {
    const agents = await loadReportAgents();
    if (agents === null) return null;
    const idByPipeline = new Map(agents.map(agent => [agent.uuid, agent.id]));
    return {
      agents,
      agentIdForSummary(summary) {
        const pipelineId = findBoundPipeline(summary);
        return pipelineId ? (idByPipeline.get(pipelineId) ?? null) : null;
      },
    };
  }

  // 报表聚合：会话摘要 + 每条会话的消息时间线 → Chatwoot v2 报表契约。
  // 报告页的实时指标、时间序列、区间汇总和按客服/收件箱的汇总表都走这里。
  const reports = createReportService({
    allbot,
    store,
    loadSummaries,
    listInboxes,
    log,
    loadAgentContext: loadReportAgentContext,
  });

  /**
   * 会话摘要的 lastMessage 不含 delivery（AllBot inbox 投影只带 messageId/direction/
   * text/segments/occurredAt）。show 响应用 preview 覆盖本地消息时，会把最后一条出站
   * 消息的投递 chip 冲掉；这里回读会话详情，取同一个 messageId（或最后一条 outbound）
   * 的投递字段供 preview 补齐。
   *
   * 回读失败/超时/找不到都返回 null，调用方退回原 preview——附属数据不能影响主响应。
   */
  async function lastMessageDeliveryFields(uuid, lastMessage) {
    if (!lastMessage || typeof lastMessage !== 'object') return null;
    if (typeof allbot?.conversation !== 'function') return null;
    const targetId = scalarText(lastMessage.messageId, { max: 200 });
    let detail;
    try {
      detail = await withTimeout(
        allbot.conversation(uuid, { limit: MAX_PAGE_LIMIT }),
        LAST_MESSAGE_DELIVERY_TIMEOUT_MS,
        'LAST_MESSAGE_DELIVERY_TIMEOUT',
      );
    } catch (error) {
      log?.warn?.(
        `chatwoot: 补齐会话最后一条消息投递状态失败（${uuid}）：${error?.code ?? error?.message}`,
      );
      return null;
    }
    const messages = Array.isArray(detail?.messages) ? detail.messages : [];
    const matched = targetId
      ? messages.find((item) => String(item?.messageId ?? item?.id ?? '') === String(targetId))
      : null;
    // 摘要缺 messageId 或回读窗口里找不到时，只对出站 lastMessage 用最后一条 outbound
    // 兜底；入站消息不展示投递 chip，也不能被套上别的消息的 delivery。
    const direction = typeof lastMessage.direction === 'string' ? lastMessage.direction : '';
    const fallbackOutbound = direction === 'outbound'
      ? [...messages].reverse().find((item) => item?.direction === 'outbound')
      : null;
    const upstream = matched ?? fallbackOutbound;
    if (!upstream) return null;

    const fields = {};
    if (upstream.delivery !== undefined && upstream.delivery !== null) {
      fields.delivery = upstream.delivery;
    }
    const deliveryStatus = upstream.deliveryStatus ?? upstream.delivery_status;
    if (deliveryStatus !== undefined && deliveryStatus !== null) {
      fields.deliveryStatus = deliveryStatus;
    }
    const deliveryError = upstream.deliveryError ?? upstream.delivery_error;
    if (deliveryError !== undefined && deliveryError !== null) {
      fields.deliveryError = deliveryError;
    }
    const commandId = scalarText(upstream.commandId, { max: 200 });
    if (commandId) fields.commandId = commandId;
    return Object.keys(fields).length > 0 ? fields : null;
  }

  async function conversationResponse(cid, { includeMessages = false } = {}) {
    const uuid = await resolveConversationUuid(cid);
    if (!uuid) return null;
    const summary = await findSummary(uuid);
    if (!summary) {
      // 会话不在收件箱里（账号解绑等），退回最小骨架，避免 UI 崩溃。
      return conversationToChatwoot({ id: uuid }, {
        store,
        state: store.getConversationState(uuid),
        ...(typeof store.getConversationReadState === 'function'
          ? { readState: store.getConversationReadState(uuid) }
          : {}),
      });
    }
    const conversation = toChatwootConversation(summary);
    // conversationToChatwoot 的 messages 是摘要 preview；show/会话动作返回前用回读到的
    // 投递字段重建同一条消息，绝不能把最后一条出站消息的 console_delivery 冲掉。
    if (conversation.messages.length > 0 && summary.lastMessage) {
      const deliveryFields = await lastMessageDeliveryFields(uuid, summary.lastMessage);
      if (deliveryFields) {
        const last = previewMessageToChatwoot(summary, {
          conversationUuid: uuid,
          inboxId: conversation.inbox_id,
          chatwootConversationId: conversation.id,
          store,
          ...deliveryFields,
        });
        if (last) {
          conversation.messages = [last];
          conversation.last_non_activity_message = last;
        }
      }
    }
    if (includeMessages && conversation.messages.length === 0) {
      const last = previewMessageToChatwoot(summary, {
        conversationUuid: uuid,
        inboxId: conversation.inbox_id,
        store,
      });
      if (last) conversation.messages = [last];
    }
    return conversation;
  }

  async function handleMessageCreate(req, res, cid) {
    const uuid = await resolveConversationUuid(cid);
    if (!uuid) {
      fail(res, 404, 'Not found');
      return;
    }
    let body;
    try {
      body = await readChatwootMessageBody(req);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 400;
      fail(res, status, error?.message ?? '请求体不合法');
      return;
    }
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    const echoId = typeof body.echo_id === 'string' && body.echo_id.trim() !== ''
      ? body.echo_id.trim()
      : null;

    const summary = await findSummary(uuid).catch(() => null);
    const inboxId = summary ? inboxIdFor(summary, store) : 0;
    const chatwootConversationId = store.idMap('conversation', uuid);
    const now = new Date().toISOString();

    // 发送前门禁：账号离线/过期时直接 409，绝不调用 AllBot 的发送接口。
    // 私密备注是纯本地行为（不发渠道），不受渠道账号在线状态影响。
    let gate = { allow: true };
    if (body.private !== true) {
      gate = await checkSendGate(uuid, summary);
      if (!gate.allow) {
        sendJson(res, gate.status, gate.body);
        return;
      }
    }

    // Chatwoot 的私密备注不该发到真实渠道，只回显一条本地消息。
    if (body.private === true) {
      // 私密备注没有本地附件存储/回显能力：带附件必须显式 422，
      // 绝不能 200 返回一条丢掉了附件的 note（附件任何路径都不静默丢）。
      if (hasMessageAttachments(body)) {
        sendJson(res, 422, {
          ok: false,
          error: '私密备注暂不支持附件',
          code: 'ATTACHMENT_NOT_SUPPORTED_FOR_PRIVATE_NOTE',
          message: '私密备注暂不支持附件',
        });
        return;
      }
      if (content === '') {
        fail(res, 422, '消息内容不能为空');
        return;
      }
      const note = messageToChatwoot({
        messageId: `note:${Date.now()}`,
        direction: 'outbound',
        text: content,
        segments: [{ type: 'text', text: content }],
        occurredAt: now,
      }, { conversationUuid: uuid, inboxId, chatwootConversationId, store, private: true });
      // 私密备注同样是 UI 的乐观气泡，必须回显 echo_id 才能被替换。
      if (echoId) note.echo_id = echoId;
      sendJson(res, 200, note);
      return;
    }

    // 抖音纯文本引用：在 AllBot 入队前登记目标消息/正文，供 Edge/Chrome RPA
    // 在网页版点击「回复」实现原生引用；其它渠道或带附件时返回 null，不影响原流程。
    let quoteJob = null;
    try {
      quoteJob = await prepareDouyinQuoteJob({ allbot, uuid, summary, store, body, log })
        .catch((error) => {
          log?.warn?.(`chatwoot: 登记抖音引用任务失败（${uuid}）：${error?.message ?? error}`);
          return null;
        });
    } catch (error) {
      log?.warn?.(`chatwoot: 登记抖音引用任务异常（${uuid}）：${error?.message ?? error}`);
      quoteJob = null;
    }

    let sent;
    try {
      sent = await sendViaAllBot({ body, uuid, store, allbot, log });
    } catch (error) {
      if (quoteJob?.id) removeDouyinQuoteJob(quoteJob.id);
      if (error instanceof SendError) {
        sendSendError(res, error);
        return;
      }
      upstreamFailure(res, error, '发送消息');
      return;
    }

    const outbound = sent.outbound ?? {};
    const segments = Array.isArray(outbound.segments) && outbound.segments.length > 0
      ? outbound.segments
      : [{ type: 'text', text: outbound.text ?? content }];
    // 抖音引用请求（已登记原生引用任务，或出站含 replyTo / *.quote.v1 段）由后台 RPA
    // 异步发送原生引用；与 WP-UI-QUOTE 约定精确 note = 'rpa_native_quote'，失败态不写 note。
    const channelIdOfSummary = scalarText(summary?.providerId, { max: 80 })
      ?? scalarText(summary?.channelId, { max: 80 })
      ?? scalarText(summary?.channel, { max: 80 });
    const quoteRequested = channelIdOfSummary === 'douyin'
      && (Boolean(quoteJob?.id)
        || Boolean(outbound.replyTo)
        || segments.some((segment) => segment?.type === 'custom'
          && typeof segment.schema === 'string'
          && /\.quote\.v\d+$/.test(segment.schema)));
    // 与 SSE message.updated 共用 messageToChatwoot / chatwootStatusForDelivery：
    // 投递语义与错误原因来自 sendViaAllBot 的 delivery/deliveryError，兼容层状态
    // 由同一张映射表生成（unknown → sent，failed/expired → failed）。
    const deliveryStatus = sent.delivery;
    const message = messageToChatwoot({
      messageId: sent.identityUuid,
      ...(sent.commandId ? { commandId: sent.commandId } : {}),
      delivery: { status: deliveryStatus, error: sent.deliveryError ?? null },
      direction: 'outbound',
      text: outbound.text ?? content,
      segments,
      occurredAt: now,
      sender: { senderId: 'self', name: LOCAL_OWNER_NAME },
    }, { conversationUuid: uuid, inboxId, chatwootConversationId, store });

    // 发送响应的 id 必须与随后 SSE message.created 一致（消除双气泡）。
    if (Number.isInteger(sent.chatwootMessageId) && sent.chatwootMessageId > 0) {
      message.id = sent.chatwootMessageId;
    }
    message.status = chatwootStatusForDelivery(deliveryStatus);
    message.content_attributes ??= {};
    if (sent.commandId) message.content_attributes.console_command_id = sent.commandId;
    message.content_attributes.console_delivery = deliveryStatus;
    if (sent.deliveryError) {
      message.content_attributes.console_delivery_error = sent.deliveryError;
    } else {
      delete message.content_attributes.console_delivery_error;
    }
    // AllBot 已接收但无逐条回执（unknown 且无 error）已被 sendViaAllBot 归一成
    // submitted，这里保留诊断标记（不影响 UI 标签）。抖音引用成功/异步提交统一用
    // rpa_native_quote；失败保持 failed + console_delivery_error，不写引用成功备注。
    if (quoteRequested
      && ['submitted', 'queued', 'sending', 'retry_wait'].includes(deliveryStatus)) {
      message.content_attributes.console_delivery_note = 'rpa_native_quote';
    } else if (sent.deliveryNote) {
      message.content_attributes.console_delivery_note = sent.deliveryNote;
    } else {
      delete message.content_attributes.console_delivery_note;
    }
    // 账号状态本身未确认（unknown）但允许尝试发送：响应必须明确标记 unconfirmed，
    // 不能让 UI 把“AllBot 接受了请求”当成“已确认送达”。
    if (gate.consoleDelivery === 'unknown') {
      message.content_attributes.console_delivery = 'unknown';
      delete message.content_attributes.console_delivery_note;
    }
    if (echoId) message.echo_id = echoId;

    sendJson(res, 200, message);
  }

  async function handleMessagesCollection(req, res, cid) {
    if (String(req.method ?? 'GET').toUpperCase() === 'POST') {
      await handleMessageCreate(req, res, cid);
      return;
    }
    const uuid = await resolveConversationUuid(cid);
    if (!uuid) {
      fail(res, 404, 'Not found');
      return;
    }
    let detail;
    try {
      detail = await allbot.conversation(uuid, { limit: MAX_PAGE_LIMIT });
    } catch (error) {
      upstreamFailure(res, error, '读取会话消息');
      return;
    }
    const inboxId = inboxIdFor({
      providerId: detail?.connection?.providerId,
      accountId: detail?.connection?.accountId,
    }, store);
    const chatwootConversationId = store.idMap('conversation', uuid);
    // 会话级 peer 作为消息 sender 的兜底：历史数据可能缺 sender，不能让标识退化成
    // `[object Object]` 或每条消息一个新联系人。
    const summary = await findSummary(uuid).catch(() => null);
    const peerSource = summary ?? {
      peerId: detail?.conversation?.nativeId,
      peerName: detail?.conversation?.title,
    };
    const messages = (Array.isArray(detail?.messages) ? detail.messages : [])
      .map((message) => messageToChatwoot(message, {
        conversationUuid: uuid,
        inboxId,
        chatwootConversationId,
        store,
        peerId: peerSource?.peerId ?? peerSource?.nativeId,
        peerName: peerSource?.peerName ?? peerSource?.title,
      }))
      .sort((left, right) => left.created_at - right.created_at);

    const contact = summary
      ? contactFromSummary(summary, { store })
      : { ...senderUser(), type: 'contact' };

    sendJson(res, 200, {
      meta: {
        labels: [],
        additional_attributes: {},
        contact,
        assignee: senderUser(),
      },
      payload: messages,
    });
  }

  /**
   * `GET /conversations/:id/attachments`。
   *
   * 形状必须与 Chatwoot 一致：`{ meta: { total_count }, payload: [...] }`。
   * 前端 `fetchAllAttachments` 取 `data.payload` 再 `[...data]`，返回裸数组会让
   * `payload` 变成 undefined 并抛 "data is not iterable"（验收缺陷 1 的真实根因）。
   */
  async function handleConversationAttachments(res, uuid, cid) {
    let detail = null;
    try {
      detail = await allbot.conversation(uuid, { limit: MAX_PAGE_LIMIT });
    } catch (error) {
      // 附件是会话页的附属数据：上游不可达时给空列表并留日志，不能把整页打 503。
      log?.warn?.(`chatwoot: 读取会话附件失败（${uuid}）：${error?.code ?? error?.message}`);
    }
    const messages = Array.isArray(detail?.messages) ? detail.messages : [];
    const inboxId = inboxIdFor({
      providerId: detail?.connection?.providerId,
      accountId: detail?.connection?.accountId,
    }, store);
    const chatwootConversationId = store.idMap('conversation', uuid);
    const attachments = messages
      .map((message) => messageToChatwoot(message, {
        conversationUuid: uuid,
        inboxId,
        chatwootConversationId,
        store,
      }))
      .flatMap((message) => (message.attachments ?? []).map((attachment) => ({
        ...attachment,
        message_id: message.id,
      })));
    sendJson(res, 200, {
      meta: { total_count: attachments.length },
      payload: attachments,
    });
  }

  async function handleConversationAction(req, res, cid, action) {
    const uuid = await resolveConversationUuid(cid);
    if (!uuid) {
      fail(res, 404, 'Not found');
      return;
    }
    if (action === 'attachments') {
      await handleConversationAttachments(res, uuid, cid);
      return;
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    switch (action) {
      case 'labels': {
        sendJson(res, 200, { payload: [] });
        return;
      }
      case 'assignments': {
        sendJson(res, 200, senderUser());
        return;
      }
      case 'contact': {
        const summary = await findSummary(uuid).catch(() => null);
        sendJson(res, 200, summary
          ? contactFromSummary(summary, { store })
          : { ...senderUser(), type: 'contact' });
        return;
      }
      case 'toggle_status': {
        const current = store.getConversationState(uuid);
        const nextStatus = (current?.status ?? 'open') === 'open' ? 'resolved' : 'open';
        store.setConversationState(uuid, { ...(current ?? {}), status: nextStatus });
        const conversation = await conversationResponse(cid, { includeMessages: true });
        sendJson(res, 200, conversation ?? { id: Number(cid), status: nextStatus });
        return;
      }
      case 'update': {
        const patch = {};
        if (typeof body.status === 'string' && body.status !== '') patch.status = body.status;
        if (body.priority !== undefined) patch.priority = body.priority;
        if (Object.keys(patch).length > 0) store.setConversationState(uuid, patch);
        const conversation = await conversationResponse(cid, { includeMessages: true });
        sendJson(res, 200, conversation ?? { id: Number(cid) });
        return;
      }
      case 'participants': {
        sendJson(res, 200, { payload: [] });
        return;
      }
      case 'unread': {
        if (typeof store.markConversationUnread === 'function') {
          store.markConversationUnread(uuid);
        }
        const conversation = await conversationResponse(cid);
        sendJson(res, 200, conversation ?? { id: Number(cid), unread_count: 1 });
        return;
      }
      case 'contact_info_request': {
        sendJson(res, 200, { available: false });
        return;
      }
      case 'toggle_priority': {
        // 优先级落库（console.db conversation_state.priority），刷新/重启后仍保留。
        // 前端传 { priority: 'urgent'|'high'|'medium'|'low'|null }。
        const allowed = ['urgent', 'high', 'medium', 'low'];
        const raw = body?.priority;
        const priority = raw === undefined
          ? undefined
          : (raw === null || raw === ''
            ? null
            : (typeof raw === 'string' && allowed.includes(raw) ? raw : undefined));
        if (priority !== undefined) {
          const current = store.getConversationState(uuid);
          store.setConversationState(uuid, { ...(current ?? {}), priority });
        }
        const conversation = await conversationResponse(cid);
        sendJson(res, 200, conversation ?? { id: Number(cid), priority: priority ?? null });
        return;
      }
      case 'mute':
      case 'unmute': {
        const conversation = await conversationResponse(cid);
        sendJson(res, 200, conversation ?? { id: Number(cid) });
        return;
      }
      case 'update_last_seen': {
        // 打开会话/手动标记已读：记录已读时间，之后的新入站消息才算未读。
        if (typeof store.markConversationRead === 'function') {
          store.markConversationRead(uuid);
        }
        const conversation = await conversationResponse(cid);
        sendJson(res, 200, conversation ?? { id: Number(cid), unread_count: 0 });
        return;
      }
      case 'typing':
      case 'toggle_typing_status':
      case 'draft':
      case 'transcript':
      case 'inbox_assistant': {
        // 这些端点 Chatwoot 前端只关心 200；本地单用户场景无需落库。
        sendJson(res, 200, {});
        return;
      }
      default: {
        fail(res, 404, 'Not found');
      }
    }
  }

  async function handleConversations(req, res, scope) {
    // scope: ['conversations', (:id)?, (sub)?, (action)?]
    // GET /conversations/unread_counts：侧边栏角标数据（与未读列表同源）。
    if (scope.length === 2 && scope[1] === 'unread_counts') {
      let items;
      try {
        const summaries = await loadSummaries();
        items = summaries.map(toChatwootConversation);
      } catch (error) {
        upstreamFailure(res, error, '读取未读计数');
        return;
      }
      const unread = items.filter((item) => Number(item.unread_count) > 0);
      const inboxes = {};
      for (const item of unread) {
        const key = String(item.inbox_id);
        inboxes[key] = (inboxes[key] || 0) + 1;
      }
      sendJson(res, 200, {
        payload: {
          all_count: unread.length,
          inboxes,
          labels: {},
          teams: {},
          mentions_count: 0,
          participating_count: 0,
          unattended_count: unread.length,
          folders: {},
        },
      });
      return;
    }
    if (scope.length === 1) {
      const inboxFilter = parseInboxIdFilter(req.query ?? {});
      if (!inboxFilter.ok) {
        fail(res, 400, 'inbox_id 必须是非负整数');
        return;
      }
      let items;
      try {
        const summaries = await loadSummaries();
        items = summaries.map(toChatwootConversation);
      } catch (error) {
        upstreamFailure(res, error, '读取会话列表');
        return;
      }
      const page = toPositiveInt(req.query?.page, 1);
      const limit = Math.min(MAX_PAGE_LIMIT, toPositiveInt(req.query?.limit, 25));
      const localUserId = senderUser().id;
      const filtered = applyConversationQuery(items, req.query ?? {}, { localUserId });
      // 三个归属 tab 的计数必须与列表同源：保留 inbox_id / status，只去掉归属维度，
      // 否则切频道时列表变了而数字不变（旧实现就是这样把三个数写死成 open 数的）。
      const counted = applyConversationQuery(
        items,
        { ...(req.query ?? {}), assignee_type: undefined },
        { localUserId },
      );
      const metrics = conversationMetrics(counted, { localUserId });
      sendJson(res, 200, {
        data: {
          meta: {
            mine_count: metrics.mine_count,
            assigned_count: metrics.assigned_count,
            unassigned_count: metrics.unassigned_count,
            all_count: metrics.all_count,
          },
          payload: page > 1 ? [] : filtered.slice(0, limit),
        },
      });
      return;
    }

    // GET /conversations/meta：前端在会话状态变化后会重取计数。这里必须与列表同源，
    // 否则会落到下面的兜底分支返回全 0，三个数字被瞬间打回 0。
    if (scope.length === 2 && scope[1] === 'meta') {
      const inboxFilter = parseInboxIdFilter(req.query ?? {});
      if (!inboxFilter.ok) {
        fail(res, 400, 'inbox_id 必须是非负整数');
        return;
      }
      let items;
      try {
        const summaries = await loadSummaries();
        items = summaries.map(toChatwootConversation);
      } catch (error) {
        upstreamFailure(res, error, '读取会话统计');
        return;
      }
      const localUserId = senderUser().id;
      const counted = applyConversationQuery(
        items,
        { ...(req.query ?? {}), assignee_type: undefined },
        { localUserId },
      );
      const metrics = conversationMetrics(counted, { localUserId });
      sendJson(res, 200, {
        data: {
          meta: {
            mine_count: metrics.mine_count,
            assigned_count: metrics.assigned_count,
            unassigned_count: metrics.unassigned_count,
            all_count: metrics.all_count,
          },
          payload: [],
        },
      });
      return;
    }

    // 非数字子路径（POST /conversations/filter、/conversations/search 等）给空结构，
    // 不能 404 —— Chatwoot 新版本会用这些端点。但 `/conversations/<非法 id>/xxx`
    // 不是列表端点：必须 404，否则前端会把空对象当附件数组（data is not iterable）。
    const cid = Number(scope[1]);
    if (!Number.isInteger(cid) || cid <= 0) {
      if (scope.length > 2) {
        fail(res, 404, 'Not found');
        return;
      }
      sendJson(res, 200, {
        data: { meta: { mine_count: 0, assigned_count: 0, unassigned_count: 0, all_count: 0 }, payload: [] },
        payload: [],
        meta: {},
      });
      return;
    }
    const method = String(req.method ?? 'GET').toUpperCase();
    const sub = scope[2] ?? '';
    const action = scope[3] ?? '';

    if (sub === '') {
      if (method === 'PUT' || method === 'PATCH') {
        await handleConversationAction(req, res, cid, 'update');
        return;
      }
      const conversation = await conversationResponse(cid, { includeMessages: true });
      if (!conversation) {
        fail(res, 404, 'Not found');
        return;
      }
      sendJson(res, 200, conversation);
      return;
    }

    if (sub === 'messages') {
      if (action === '') {
        await handleMessagesCollection(req, res, cid);
        return;
      }
      sendJson(res, 200, {});
      return;
    }

    // Chatwoot 前端会调用的会话子资源（见 ui/.../api/inbox/conversation.js）。
    // 只登记这些；其它子路径一律 404，避免“缺失端点”看起来成功（验收缺陷 2）。
    if (CONVERSATION_SUBRESOURCES.has(sub)) {
      await handleConversationAction(req, res, cid, sub);
      return;
    }

    // 未知子路径必须 404：一律回 200 {} 会让“缺失端点”看起来成功（验收缺陷 2）。
    fail(res, 404, 'Not found');
  }

  async function dispatch(req, res) {
    const pathname = (req.path ?? new URL(req.url, 'http://127.0.0.1').pathname).replace(/\/+$/, '') || '/';
    const parts = pathname.split('/').filter(Boolean);

    // ---- 认证 -----------------------------------------------------------
    if (parts[0] === 'auth') {
      const action = parts[1] ?? '';
      if (action === 'validate_token' || action === 'sign_in') {
        sendJson(res, 200, { payload: { data: localUser(readUiSettings()) } });
        return;
      }
      if (action === 'sign_out') {
        sendNoContent(res, 204);
        return;
      }
      sendJson(res, 200, {});
      return;
    }

    if (pathname === '/api/v1/profile') {
      const method = String(req.method ?? 'GET').toUpperCase();
      if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
        const profile = req.body && typeof req.body === 'object' ? req.body.profile : null;
        if (profile && typeof profile === 'object' && profile.ui_settings
          && typeof profile.ui_settings === 'object' && !Array.isArray(profile.ui_settings)) {
          writeUiSettings(profile.ui_settings);
        }
      }
      sendJson(res, 200, localUser(readUiSettings()));
      return;
    }

    if (parts[0] === 'cable') {
      // WebSocket 不在服务端实现：UI 用 standalone/actioncable-poll.js 轮询。
      sendJson(res, 200, {});
      return;
    }

    if (parts[0] === 'enterprise') {
      sendJson(res, 200, {});
      return;
    }

    // ---- /api/v2 --------------------------------------------------------
    // 报告页的端点族：live_reports / reports / summary_reports。返回形状必须与
    // Chatwoot 一致（时间序列是裸数组、summary 是指标对象），否则前端 store
    // 会把非数组当数组用，图表永远停在加载态。
    if (parts[0] === 'api' && parts[1] === 'v2') {
      const searchParams = new URL(req.url, 'http://127.0.0.1').searchParams;
      const scope = parts.slice(2);
      const accountScoped = scope[0] === 'accounts' && scope.length >= 3;
      const resource = accountScoped ? (scope[2] ?? '') : '';
      const tail = accountScoped ? scope.slice(3) : [];
      const query = {
        metric: searchParams.get('metric'),
        since: searchParams.get('since'),
        until: searchParams.get('until'),
        type: searchParams.get('type') ?? 'account',
        id: searchParams.get('id'),
        groupBy: searchParams.get('group_by'),
        timezoneOffset: searchParams.get('timezone_offset'),
        teamId: searchParams.get('team_id'),
        businessHours: searchParams.get('business_hours'),
      };

      if (accountScoped && resource === 'live_reports') {
        const action = tail[0] ?? '';
        try {
          if (action === 'conversation_metrics') {
            const [summaries, agentContext] = await Promise.all([
              loadSummaries(),
              loadReportAgentContext(),
            ]);
            const items = summaries.map(toChatwootConversation);
            const metrics = conversationMetrics(items);
            // 「未分配」= 没有分配智能体的打开会话（agent 模式下按绑定规则计算）。
            let unassigned = metrics.unassigned;
            if (agentContext) {
              unassigned = 0;
              for (const summary of summaries) {
                const uuid = String(summary?.id ?? '');
                if (!uuid) continue;
                const state = typeof store.getConversationState === 'function'
                  ? store.getConversationState(uuid)
                  : null;
                const status = typeof state?.status === 'string' && state.status !== '' ? state.status : 'open';
                if (status !== 'open') continue;
                if (agentContext.agentIdForSummary(summary) === null) unassigned += 1;
              }
            }
            sendJson(res, 200, {
              open: metrics.open,
              unattended: metrics.unattended,
              unassigned,
              pending: metrics.pending,
            });
            return;
          }
          if (action === 'grouped_conversation_metrics') {
            sendJson(res, 200, await reports.groupedMetrics({
              groupBy: query.groupBy,
              teamId: query.teamId,
            }));
            return;
          }
        } catch (error) {
          upstreamFailure(res, error, '读取实时报表指标');
          return;
        }
        sendJson(res, 200, {});
        return;
      }

      if (accountScoped && resource === 'reports') {
        const action = tail[0] ?? '';
        try {
          if (action === '') {
            sendJson(res, 200, await reports.reportTimeseries(query));
            return;
          }
          if (action === 'summary') {
            sendJson(res, 200, await reports.reportSummary(query));
            return;
          }
          if (action === 'bot_summary') {
            // 本部署没有机器人解决/移交事件：给 0 而不是空壳，图表才能正常渲染。
            sendJson(res, 200, {
              bot_resolutions_count: 0,
              bot_handoffs_count: 0,
              previous: { bot_resolutions_count: 0, bot_handoffs_count: 0 },
            });
            return;
          }
          if (action === 'bot_metrics') {
            sendJson(res, 200, { bot_resolutions_count: 0, bot_handoffs_count: 0 });
            return;
          }
          if (action === 'drilldown') {
            sendJson(res, 200, { data: [], meta: { count: 0, page: 1, per_page: 20 } });
            return;
          }
          const csvTypes = { agents: 'agent', inboxes: 'inbox', teams: 'team', labels: 'label' };
          if (csvTypes[action]) {
            sendCsv(res, 200, await reports.csvReport(csvTypes[action], query));
            return;
          }
        } catch (error) {
          upstreamFailure(res, error, '读取报表');
          return;
        }
        sendJson(res, 200, { data: [] });
        return;
      }

      if (accountScoped && resource === 'summary_reports') {
        const type = tail[0] ?? '';
        if (['inbox', 'agent', 'team', 'label'].includes(type)) {
          try {
            sendJson(res, 200, await reports.summaryReports(type, query));
          } catch (error) {
            upstreamFailure(res, error, '读取报表汇总');
          }
          return;
        }
        sendJson(res, 200, []);
        return;
      }

      sendJson(res, 200, {});
      return;
    }

    if (parts[0] !== 'api' || parts[1] !== 'v1') {
      sendJson(res, 200, { payload: [], meta: {} });
      return;
    }

    const rest = parts.slice(2);
    if (rest.length === 0) {
      sendJson(res, 200, {});
      return;
    }

    // /api/v1/accounts/:accountId/...
    if (rest[0] === 'accounts' && rest.length >= 2) {
      const scope = rest.slice(2);
      if (scope.length === 0) {
        sendJson(res, 200, localAccount());
        return;
      }

      switch (scope[0]) {
        case 'inboxes': {
          if (scope.length === 1) {
            try {
              sendJson(res, 200, { payload: await listInboxes() });
            } catch (error) {
              upstreamFailure(res, error, '读取渠道账号');
            }
            return;
          }
          sendJson(res, 200, {});
          return;
        }
        case 'agents': {
          const agents = await loadReportAgents();
          const payload = Array.isArray(agents)
            ? agents.map(({ uuid, ...agent }) => agent)
            : [senderUser()];
          sendJson(res, 200, payload);
          return;
        }
        case 'teams':
        case 'campaigns':
        case 'dashboard_apps':
        case 'custom_views':
        case 'custom_filters': {
          sendJson(res, 200, []);
          return;
        }
        case 'labels':
        case 'portals':
        case 'custom_attribute_definitions':
        case 'canned_responses': {
          sendJson(res, 200, { payload: [] });
          return;
        }
        case 'search': {
          await handleSearch(req, res, scope.slice(1));
          return;
        }
        case 'cache_keys': {
          sendJson(res, 200, { cache_keys: {} });
          return;
        }
        case 'notifications': {
          sendJson(res, 200, 0);
          return;
        }
        case 'contacts': {
          try {
            const items = await loadSummaries();
            const seen = new Set();
            const contacts = [];
            for (const summary of items) {
              const contact = contactFromSummary(summary, { store });
              if (seen.has(contact.id)) continue;
              seen.add(contact.id);
              contacts.push(contact);
            }
            sendJson(res, 200, { payload: contacts });
          } catch (error) {
            upstreamFailure(res, error, '读取联系人');
          }
          return;
        }
        case 'conversation_unread_counts': {
          const items = await loadSummaries()
            .then((summaries) => summaries.map(toChatwootConversation))
            .catch(() => []);
          const metrics = conversationMetrics(items);
          sendJson(res, 200, {
            payload: {
              mine_count: metrics.mine_count,
              assigned_count: metrics.assigned_count,
              unassigned_count: metrics.unassigned_count,
              all_count: metrics.all_count,
            },
          });
          return;
        }
        case 'conversations': {
          await handleConversations(req, res, scope);
          return;
        }
        default: {
          sendJson(res, 200, { payload: [], meta: {} });
        }
      }
      return;
    }

    // 其它未列出的 /api/v1/* 一律给空壳，避免 Chatwoot 页面 404。
    sendJson(res, 200, { payload: [], meta: {} });
  }

  return {
    dispatch,
    loadSummaries,
    resolveConversationUuid,
    toChatwootConversation,
    listInboxes,
  };
}

// 前缀 + 段数注册：router 只做「段数相等 + 静态优先」，这样能覆盖任意深层路径。
const PREFIXES = [
  { prefix: '/auth', depth: 3 },
  { prefix: '/api/v1', depth: 7 },
  { prefix: '/api/v2', depth: 7 },
  { prefix: '/enterprise/api', depth: 6 },
];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export function register(ctx) {
  const { route } = ctx;
  const layer = createChatwootLayer(ctx);

  for (const { prefix, depth } of PREFIXES) {
    for (let count = 1; count <= depth; count += 1) {
      const segments = Array.from({ length: count }, (_, index) => `:p${index}`).join('/');
      const path = `${prefix}/${segments}`;
      for (const method of METHODS) {
        route(method, path, async (req, res) => layer.dispatch(req, res));
      }
    }
  }

  // 裸前缀（例如 /enterprise/api 本身）也要接住。
  for (const { prefix } of PREFIXES) {
    for (const method of METHODS) {
      route(method, prefix, async (req, res) => layer.dispatch(req, res));
    }
  }
  route('GET', '/cable', async (req, res) => layer.dispatch(req, res));

  return layer;
}
