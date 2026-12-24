// 报表聚合：把 AllBot 的会话摘要 + 会话消息，换算成 Chatwoot v2 报表契约。
//
// 为什么需要这个模块：Chatwoot 报告页依赖 `/api/v2/accounts/:id` 下的
//   - reports                    时间序列（会话数 / 消息数 / 平均响应与解决时长）
//   - reports/summary            区间汇总 + 上一周期
//   - summary_reports/{类型}     按客服 / 收件箱 / 团队 / 标签的汇总表
//   - live_reports/grouped_conversation_metrics  实时分组计数
// 适配层此前对这些路径统一返回空壳（`{data:[]}` / `{}`），前端 store 取到非数组后
// 抛错，页面就一直停在「正在载入图表数据…」。本模块只做聚合，不碰 UI。
//
// 数据来源：
//   - 会话摘要：AllBot `/api/inbox`（复用 chatwoot 层的 loadSummaries，2 秒缓存）
//   - 会话状态：适配层 store（open / resolved 是本地状态）
//   - 消息时间线：AllBot `/api/conversations/:uuid/messages`
//
// 指标口径对齐 Chatwoot 的 `V2::Reports::Conversations::MetricBuilder`：
//   conversations_count        区间内新建的会话数
//   incoming/outgoing_messages 区间内收到/发出的消息数
//   avg_first_response_time    会话创建 → 第一条发出消息的平均秒数
//   avg_resolution_time        会话创建 → 标记解决的平均秒数
//   resolutions_count          区间内被标记解决的会话数
//   reply_time                 客户每条消息到下一次回复的平均等待秒数
//
// 本部署是单用户控制台：没有团队和标签，所以 team/label 报表返回空数组（前端
// 会显示空态），客服报表只有本地管理员一行。

import { conversationToChatwoot, inboxIdFor, senderUser, toEpochSec } from './map.mjs';

const REPORT_CACHE_MS = 5000;
const MESSAGE_LIMIT = 200;
const MAX_BUCKETS = 500;
const LOCAL_ASSIGNEE_ID = 1;

const COUNT_METRICS = new Set([
  'conversations_count',
  'incoming_messages_count',
  'outgoing_messages_count',
  'resolutions_count',
]);

const AVERAGE_METRICS = new Set([
  'avg_first_response_time',
  'avg_resolution_time',
  'reply_time',
]);

const SUMMARY_METRICS = [
  'conversations_count',
  'incoming_messages_count',
  'outgoing_messages_count',
  'avg_first_response_time',
  'avg_resolution_time',
  'resolutions_count',
  'reply_time',
];

const UNIT_SECONDS = { hour: 3600, day: 86400, week: 604800 };

/** Chatwoot 只接受这几个分组粒度；非法值按 day 处理，避免前端图表拿不到数据。 */
export function normalizeGroupBy(value) {
  const text = String(value ?? '').trim();
  return ['hour', 'day', 'week', 'month', 'year'].includes(text) ? text : 'day';
}

function epochOf(value, fallback = 0) {
  return toEpochSec(value, fallback);
}

/**
 * 时间桶起点（epoch 秒）。按 `timezoneOffset` 小时对齐到本地日历，和 Chatwoot
 * 的 `group_by_period(time_zone:)` 口径一致：前端传 timezone_offset，桶边界落在
 * 用户本地日期的 00:00。
 */
export function bucketStart(epochSec, groupBy, timezoneOffset = 0) {
  const offset = Number.isFinite(Number(timezoneOffset)) ? Number(timezoneOffset) * 3600 : 0;
  const local = Math.floor(epochSec + offset);
  if (groupBy === 'hour') return Math.floor(local / 3600) * 3600 - offset;
  if (groupBy === 'week') {
    const dayStart = Math.floor(local / UNIT_SECONDS.day) * UNIT_SECONDS.day;
    const weekday = new Date(dayStart * 1000).getUTCDay();
    return dayStart - weekday * UNIT_SECONDS.day - offset;
  }
  if (groupBy === 'month') {
    const date = new Date(local * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000 - offset;
  }
  if (groupBy === 'year') {
    const date = new Date(local * 1000);
    return Date.UTC(date.getUTCFullYear(), 0, 1) / 1000 - offset;
  }
  return Math.floor(local / UNIT_SECONDS.day) * UNIT_SECONDS.day - offset;
}

/** 下一个桶的起点。 */
export function nextBucketStart(start, groupBy, timezoneOffset = 0) {
  const offset = Number.isFinite(Number(timezoneOffset)) ? Number(timezoneOffset) * 3600 : 0;
  if (groupBy === 'month') {
    const date = new Date((start + offset) * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000 - offset;
  }
  if (groupBy === 'year') {
    const date = new Date((start + offset) * 1000);
    return Date.UTC(date.getUTCFullYear() + 1, 0, 1) / 1000 - offset;
  }
  return start + (UNIT_SECONDS[groupBy] ?? UNIT_SECONDS.day);
}

/** 区间内的所有桶起点；桶数上限防止一个月按小时分组把内存打爆。 */
export function buildBuckets(since, until, groupBy, timezoneOffset = 0) {
  const buckets = [];
  let cursor = bucketStart(since, groupBy, timezoneOffset);
  while (cursor <= until && buckets.length < MAX_BUCKETS) {
    buckets.push(cursor);
    const next = nextBucketStart(cursor, groupBy, timezoneOffset);
    if (next <= cursor) break;
    cursor = next;
  }
  return buckets;
}

function averageOf(numbers) {
  const values = numbers.filter((value) => Number.isFinite(value));
  if (values.length === 0) return 0;
  const total = values.reduce((sum, value) => sum + value, 0);
  return Math.round(total / values.length);
}

/** 一次请求内的区间参数归一化：缺省 / 非法 / 空区间都退化成「最近 7 天」。 */
export function normalizeRange({ since, until } = {}, now = Date.now()) {
  const toNumber = (value) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  };
  let from = toNumber(since);
  let to = toNumber(until);
  if (!from || !to || to <= from) {
    const nowSec = Math.floor(now / 1000);
    from = nowSec - 6 * UNIT_SECONDS.day;
    to = nowSec;
  }
  return { since: from, until: to };
}

/** 归一化消息时间线：只保留收发消息（跳过系统事件），按时间升序。 */
export function normalizeMessages(rawMessages = [], fallbackAt = 0) {
  const messages = [];
  for (const message of Array.isArray(rawMessages) ? rawMessages : []) {
    const direction = String(message?.direction ?? '').toLowerCase();
    if (direction !== 'inbound' && direction !== 'outbound') continue;
    const at = epochOf(
      message?.occurredAt ?? message?.createdAt ?? message?.receivedAt ?? message?.timestamp,
      fallbackAt,
    );
    if (!at) continue;
    messages.push({ at, direction });
  }
  return messages.sort((left, right) => left.at - right.at);
}

/**
 * 单条会话的派生指标：首响、解决时长、客户等待样本。
 * 记录里保留 inboxId / assigneeId，供报告按收件箱、智能体过滤。
 */
export function deriveRecord({
  uuid, inboxId, status, createdAt, resolvedAt, messages, assigneeId = LOCAL_ASSIGNEE_ID,
}) {
  const list = Array.isArray(messages) ? messages : [];
  const firstInbound = list.find((message) => message.direction === 'inbound') ?? null;
  const firstOutbound = list.find((message) => message.direction === 'outbound') ?? null;

  // 首响：从会话创建（没有创建时间时用第一条入站）到第一条发出消息。
  const responseBase = createdAt || firstInbound?.at || 0;
  const firstResponse = firstOutbound && responseBase && firstOutbound.at >= responseBase
    ? { at: firstOutbound.at, seconds: firstOutbound.at - responseBase }
    : null;

  const resolutionSeconds = resolvedAt && createdAt && resolvedAt >= createdAt
    ? resolvedAt - createdAt
    : null;

  // 客户等待：每条入站消息 → 之后第一条发出消息的间隔。
  const waits = [];
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index];
    if (message.direction !== 'inbound') continue;
    const reply = list.slice(index + 1).find((item) => item.direction === 'outbound');
    if (!reply || reply.at < message.at) continue;
    waits.push({ at: message.at, seconds: reply.at - message.at });
  }

  return {
    uuid,
    inboxId,
    assigneeId,
    status,
    createdAt,
    resolvedAt,
    firstResponse,
    resolutionSeconds,
    waits,
    messages: list,
  };
}

function inRange(at, range) {
  return Number.isFinite(at) && at >= range.since && at <= range.until;
}

/** 报告维度过滤：本部署没有团队/标签，返回空集合而不是伪装成全量。 */
export function matchesEntity(record, { type, id } = {}) {
  const dimension = String(type ?? 'account').toLowerCase();
  if (dimension === '' || dimension === 'account') return true;
  if (dimension === 'inbox') return record.inboxId === Number(id);
  if (dimension === 'agent') {
    const target = Number(id);
    return Number.isFinite(target) && target > 0 ? record.assigneeId === target : true;
  }
  if (dimension === 'team' || dimension === 'label') return false;
  return true;
}

function scopedRecords(records, entity) {
  return records.filter((record) => matchesEntity(record, entity));
}

function emptySummary() {
  return {
    conversations_count: 0,
    incoming_messages_count: 0,
    outgoing_messages_count: 0,
    avg_first_response_time: 0,
    avg_resolution_time: 0,
    resolutions_count: 0,
    reply_time: 0,
  };
}

/** 区间汇总（当前周期或上一周期都走这里）。 */
export function summarize(records, range, entity = {}) {
  const summary = emptySummary();
  const responseSeconds = [];
  const resolutionSeconds = [];
  const waitSeconds = [];

  for (const record of scopedRecords(records, entity)) {
    if (inRange(record.createdAt, range)) summary.conversations_count += 1;
    for (const message of record.messages) {
      if (!inRange(message.at, range)) continue;
      if (message.direction === 'inbound') summary.incoming_messages_count += 1;
      else if (message.direction === 'outbound') summary.outgoing_messages_count += 1;
    }
    if (record.firstResponse && inRange(record.firstResponse.at, range)) {
      responseSeconds.push(record.firstResponse.seconds);
    }
    if (record.status === 'resolved' && record.resolvedAt) {
      if (inRange(record.resolvedAt, range)) {
        summary.resolutions_count += 1;
        if (record.resolutionSeconds !== null) resolutionSeconds.push(record.resolutionSeconds);
      }
    }
    for (const wait of record.waits) {
      if (inRange(wait.at, range)) waitSeconds.push(wait.seconds);
    }
  }

  summary.avg_first_response_time = averageOf(responseSeconds);
  summary.avg_resolution_time = averageOf(resolutionSeconds);
  summary.reply_time = averageOf(waitSeconds);
  return summary;
}

/** 时间序列：计数指标补零桶，平均指标只保留有样本的桶（与 Chatwoot 一致）。 */
export function timeseries(records, { metric, range, groupBy, timezoneOffset, entity = {} }) {
  const buckets = new Map();
  const add = (at, value) => {
    const key = bucketStart(at, groupBy, timezoneOffset);
    if (!buckets.has(key)) buckets.set(key, { value: 0, count: 0 });
    const entry = buckets.get(key);
    entry.value += value;
    entry.count += 1;
  };
  const addAverage = (at, seconds) => {
    const key = bucketStart(at, groupBy, timezoneOffset);
    if (!buckets.has(key)) buckets.set(key, { value: 0, count: 0, total: 0 });
    const entry = buckets.get(key);
    entry.total += seconds;
    entry.count += 1;
  };

  for (const record of scopedRecords(records, entity)) {
    if (metric === 'conversations_count') {
      if (inRange(record.createdAt, range)) add(record.createdAt, 1);
      continue;
    }
    if (metric === 'resolutions_count') {
      if (record.status === 'resolved' && record.resolvedAt && inRange(record.resolvedAt, range)) {
        add(record.resolvedAt, 1);
      }
      continue;
    }
    if (metric === 'incoming_messages_count' || metric === 'outgoing_messages_count') {
      const wanted = metric === 'incoming_messages_count' ? 'inbound' : 'outbound';
      for (const message of record.messages) {
        if (message.direction === wanted && inRange(message.at, range)) add(message.at, 1);
      }
      continue;
    }
    if (metric === 'avg_first_response_time') {
      if (record.firstResponse && inRange(record.firstResponse.at, range)) {
        addAverage(record.firstResponse.at, record.firstResponse.seconds);
      }
      continue;
    }
    if (metric === 'avg_resolution_time') {
      if (
        record.status === 'resolved'
        && record.resolvedAt
        && inRange(record.resolvedAt, range)
        && record.resolutionSeconds !== null
      ) {
        addAverage(record.resolvedAt, record.resolutionSeconds);
      }
      continue;
    }
    if (metric === 'reply_time') {
      for (const wait of record.waits) {
        if (inRange(wait.at, range)) addAverage(wait.at, wait.seconds);
      }
    }
  }

  if (AVERAGE_METRICS.has(metric)) {
    return [...buckets.entries()]
      .sort(([left], [right]) => left - right)
      .map(([timestamp, entry]) => ({
        timestamp,
        value: entry.count > 0 ? Math.round(entry.total / entry.count) : 0,
        count: entry.count,
      }));
  }

  return buildBuckets(range.since, range.until, groupBy, timezoneOffset).map((timestamp) => ({
    timestamp,
    value: buckets.get(timestamp)?.value ?? 0,
  }));
}

function formatCsvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 生成 CSV 文本（前面带 BOM，Excel 打开中文表头不会乱码）。 */
export function toCsv(headers, rows) {
  const lines = [headers.map(formatCsvCell).join(',')];
  for (const row of rows) lines.push(row.map(formatCsvCell).join(','));
  return `\ufeff${lines.join('\r\n')}\r\n`;
}

/**
 * 报表服务：会话记录缓存 + 各报表端点。
 *
 * @param {{
 *   allbot: object,
 *   store: object,
 *   loadSummaries: () => Promise<object[]>,
 *   listInboxes: () => Promise<object[]>,
 *   log?: { warn?: Function },
 * }} options
 */
export function createReportService({
  allbot, store, loadSummaries, listInboxes, log, loadAgentContext = null,
}) {
  let cache = { at: 0, records: null };
  let inflight = null;

  async function resolveAgentContext() {
    if (typeof loadAgentContext !== 'function') return null;
    try {
      return await loadAgentContext();
    } catch (error) {
      log?.warn?.(`reports: 读取智能体上下文失败：${error?.message ?? error}`);
      return null;
    }
  }

  async function buildRecords() {
    const summaries = await loadSummaries();
    const agentContext = await resolveAgentContext();
    const records = [];
    for (const summary of Array.isArray(summaries) ? summaries : []) {
      const uuid = String(summary?.id ?? '');
      if (!uuid) continue;
      const state = typeof store?.getConversationState === 'function'
        ? store.getConversationState(uuid)
        : null;
      let rawMessages = [];
      try {
        const detail = await allbot.conversation(uuid, { limit: MESSAGE_LIMIT });
        rawMessages = Array.isArray(detail?.messages) ? detail.messages : [];
      } catch (error) {
        // 单条会话读不到消息时不要把整张报表打挂：按 0 消息计入，并留日志。
        log?.warn?.(`reports: 读取会话消息失败（${uuid}）：${error?.code ?? error?.message}`);
      }
      const createdAt = epochOf(summary.createdAt ?? summary.lastMessageAt, 0);
      const lastAt = epochOf(
        summary.lastMessageAt ?? summary.lastMessage?.occurredAt ?? summary.lastMessage?.receivedAt,
        createdAt,
      );
      const status = typeof state?.status === 'string' && state.status !== '' ? state.status : 'open';
      const agentId = agentContext ? agentContext.agentIdForSummary(summary) : null;
      records.push(deriveRecord({
        uuid,
        inboxId: inboxIdFor(summary, store),
        status,
        createdAt,
        resolvedAt: status === 'resolved' ? epochOf(state?.updatedAt, lastAt) : null,
        messages: normalizeMessages(rawMessages, lastAt),
        // 有智能体上下文时按绑定归属到智能体；没有绑定的会话 assigneeId=null（不计入任何智能体）。
        assigneeId: agentContext ? (agentId ?? null) : LOCAL_ASSIGNEE_ID,
      }));
    }
    return records;
  }

  async function loadRecords({ force = false } = {}) {
    if (!force && cache.records && Date.now() - cache.at < REPORT_CACHE_MS) return cache.records;
    if (!inflight) {
      inflight = buildRecords()
        .then((records) => {
          cache = { at: Date.now(), records };
          return records;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  function invalidate() {
    cache = { at: 0, records: null };
  }

  async function reportTimeseries(params = {}) {
    const records = await loadRecords();
    const range = normalizeRange(params);
    const groupBy = normalizeGroupBy(params.groupBy ?? params.group_by);
    const timezoneOffset = Number(params.timezoneOffset ?? params.timezone_offset ?? 0) || 0;
    const entity = { type: params.type, id: params.id };
    const metric = String(params.metric ?? '').trim();
    if (!COUNT_METRICS.has(metric) && !AVERAGE_METRICS.has(metric)) return [];
    return timeseries(records, {
      metric,
      range,
      groupBy,
      timezoneOffset,
      entity,
    });
  }

  async function reportSummary(params = {}) {
    const records = await loadRecords();
    const range = normalizeRange(params);
    const span = range.until - range.since;
    const entity = { type: params.type, id: params.id };
    const current = summarize(records, range, entity);
    const previous = summarize(records, { since: range.since - span, until: range.since }, entity);
    return { ...current, previous };
  }

  async function summaryReports(type, params = {}) {
    const records = await loadRecords();
    const range = normalizeRange(params);
    const rows = [];

    if (type === 'inbox') {
      let inboxes = [];
      try {
        inboxes = await listInboxes();
      } catch (error) {
        log?.warn?.(`reports: 读取收件箱列表失败：${error?.message ?? error}`);
      }
      for (const inbox of Array.isArray(inboxes) ? inboxes : []) {
        const stats = summarize(records, range, { type: 'inbox', id: inbox.id });
        rows.push({
          id: inbox.id,
          conversations_count: stats.conversations_count,
          resolved_conversations_count: stats.resolutions_count,
          avg_resolution_time: stats.avg_resolution_time || null,
          avg_first_response_time: stats.avg_first_response_time || null,
          avg_reply_time: stats.reply_time || null,
        });
      }
      return rows;
    }

    if (type === 'agent') {
      const agentContext = await resolveAgentContext();
      if (agentContext) {
        return agentContext.agents.map(agent => {
          const stats = summarize(records, range, { type: 'agent', id: agent.id });
          return {
            id: agent.id,
            conversations_count: stats.conversations_count,
            resolved_conversations_count: stats.resolutions_count,
            avg_resolution_time: stats.avg_resolution_time || null,
            avg_first_response_time: stats.avg_first_response_time || null,
            avg_reply_time: stats.reply_time || null,
          };
        });
      }
      const owner = senderUser();
      const stats = summarize(records, range, { type: 'agent', id: owner.id });
      return [{
        id: owner.id,
        conversations_count: stats.conversations_count,
        resolved_conversations_count: stats.resolutions_count,
        avg_resolution_time: stats.avg_resolution_time || null,
        avg_first_response_time: stats.avg_first_response_time || null,
        avg_reply_time: stats.reply_time || null,
      }];
    }

    // 团队 / 标签：本部署没有，返回空数组让前端显示空态，不伪造数据。
    return rows;
  }

  async function groupedMetrics({ groupBy = 'assignee_id', teamId = null } = {}) {
    const dimension = String(groupBy ?? '').trim();
    if (dimension !== 'assignee_id' && dimension !== 'team_id') return [];
    // 团队维度在单用户控制台没有数据源。
    if (dimension === 'team_id') return [];

    const summaries = await loadSummaries();
    const agentContext = await resolveAgentContext();
    const list = Array.isArray(summaries) ? summaries : [];

    const metrics = new Map();
    const entryFor = (key) => {
      if (!metrics.has(key)) metrics.set(key, { open: 0, unattended: 0, unassigned: 0 });
      return metrics.get(key);
    };
    for (const summary of list) {
      const uuid = String(summary?.id ?? '');
      const state = uuid && typeof store?.getConversationState === 'function'
        ? store.getConversationState(uuid)
        : null;
      const status = typeof state?.status === 'string' && state.status !== '' ? state.status : 'open';
      // 「未处理」的真源是控制台已读状态（conversation_read_state），不是 AllBot
      // 摘要上并不存在的 unreadCount。复用会话映射，避免和列表/侧栏出现两套口径。
      const conversation = conversationToChatwoot(summary, {
        store,
        state,
        inboxId: inboxIdFor(summary, store),
        ...(typeof store?.getConversationReadState === 'function'
          ? { readState: store.getConversationReadState(uuid) }
          : {}),
      });
      const isOpen = status === 'open';
      const isUnread = Number(conversation?.unread_count) > 0;
      if (!isOpen && !isUnread) continue;
      let agentId = LOCAL_ASSIGNEE_ID;
      if (agentContext) {
        agentId = agentContext.agentIdForSummary(summary);
        // 没有分配智能体的打开会话不属于任何智能体行。
        if (agentId === null || agentId === undefined) continue;
      }
      const entry = entryFor(agentId);
      if (isOpen) entry.open += 1;
      if (isUnread) entry.unattended += 1;
    }
    // 单用户控制台里会话都指派给本地管理员，未分配恒为 0。
    const result = [...metrics.entries()].map(([assigneeId, entry]) => ({
      [dimension]: assigneeId,
      open: entry.open,
      unattended: entry.unattended,
      unassigned: entry.unassigned,
    }));
    if (teamId !== null && dimension === 'assignee_id') {
      // 团队过滤在单用户控制台无意义：保留原样返回，避免前端拿到 undefined。
      return result;
    }
    return result;
  }

  async function csvReport(type, params = {}) {
    const rows = await summaryReports(type, params);
    const headers = ['名称', '会话数', '已解决', '平均首次响应时间(秒)', '平均解决时间(秒)', '平均客户等待时间(秒)'];
    const agentContext = type === 'agent' ? await resolveAgentContext() : null;
    const known = {
      inbox: await listInboxes().catch(() => []),
      agent: agentContext ? agentContext.agents : [senderUser()],
    };
    const names = new Map(
      (known[type] ?? []).map((item) => [Number(item.id), item.name ?? item.available_name ?? '']),
    );
    return toCsv(headers, rows.map((row) => [
      names.get(Number(row.id)) ?? String(row.id),
      row.conversations_count,
      row.resolved_conversations_count,
      row.avg_first_response_time ?? '',
      row.avg_resolution_time ?? '',
      row.avg_reply_time ?? '',
    ]));
  }

  return {
    loadRecords,
    invalidate,
    reportTimeseries,
    reportSummary,
    summaryReports,
    groupedMetrics,
    csvReport,
    metrics: { COUNT_METRICS, AVERAGE_METRICS, SUMMARY_METRICS },
  };
}
