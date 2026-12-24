// 定时发送渠道消息：任务持久化、到期调度与 AllBot 发送。
//
// 任务保存在 console.db 的 settings 表（key=scheduled_channel_messages），
// 只支持固定文本消息，通过 AllBot 同一个发送入口发送到已存在的会话。
// 支持 once（单次）/ daily（每天）/ weekly（每周）；时间按适配层所在机器本地时间计算。

import { randomUUID } from 'node:crypto';

import { SendError, sendViaAllBot } from './chatwoot/outbound.mjs';

export const SCHEDULED_MESSAGES_KEY = 'scheduled_channel_messages';
export const SCHEDULE_TYPES = ['once', 'daily', 'weekly'];
const MAX_CONTENT_LENGTH = 4000;
const DEFAULT_TICK_MS = 5000;

export class ScheduledMessageError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = 'ScheduledMessageError';
    this.code = code;
    this.status = status;
    this.task = extra.task;
  }
}

function invalid(message, code = 'INVALID_INPUT') {
  return new ScheduledMessageError(code, 400, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanString(value, max = 200) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().slice(0, max);
}

function readTasks(store) {
  const raw = store.getSetting(SCHEDULED_MESSAGES_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((item) => isPlainObject(item) && typeof item.id === 'string' && item.id);
}

function writeTasks(store, tasks) {
  store.setSetting(SCHEDULED_MESSAGES_KEY, tasks);
}

/** 解析 HH:mm（00:00–23:59）。 */
export function parseTimeOfDay(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return {
    hour,
    minute,
    text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

/**
 * 计算下一次发送时间（毫秒）。once 返回 runAt（即使已过期，由调用方决定如何处理）。
 * 停用任务返回 null。
 */
export function computeNextRunAt(task, now = Date.now()) {
  if (!task || task.enabled === false) return null;
  if (task.scheduleType === 'once') {
    const at = Number(task.runAt);
    return Number.isFinite(at) ? at : null;
  }
  const time = parseTimeOfDay(task.timeOfDay);
  if (!time) return null;
  const current = new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now());
  const candidate = new Date(current);
  candidate.setSeconds(0, 0);
  candidate.setHours(time.hour, time.minute, 0, 0);

  if (task.scheduleType === 'daily') {
    if (candidate.getTime() <= current.getTime()) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  if (task.scheduleType === 'weekly') {
    const wanted = Number(task.weekday);
    if (!Number.isInteger(wanted) || wanted < 0 || wanted > 6) return null;
    const delta = (wanted - candidate.getDay() + 7) % 7;
    candidate.setDate(candidate.getDate() + delta);
    if (candidate.getTime() <= current.getTime()) candidate.setDate(candidate.getDate() + 7);
    return candidate.getTime();
  }
  return null;
}

/** 校验并归一化发送计划。 */
function normalizeSchedule(body, now) {
  const scheduleType = cleanString(body.scheduleType ?? body.schedule_type, 20);
  if (!SCHEDULE_TYPES.includes(scheduleType)) {
    throw invalid('发送计划只能选择单次、每天或每周');
  }
  if (scheduleType === 'once') {
    const raw = body.runAt ?? body.run_at;
    const at = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    if (!Number.isFinite(at)) throw invalid('请选择有效的发送时间');
    if (at <= now) throw invalid('发送时间必须晚于当前时间');
    return { scheduleType, runAt: at, timeOfDay: null, weekday: null };
  }
  const time = parseTimeOfDay(body.timeOfDay ?? body.time_of_day);
  if (!time) throw invalid('请选择有效的发送时刻（HH:mm）');
  if (scheduleType === 'daily') {
    return { scheduleType, runAt: null, timeOfDay: time.text, weekday: null };
  }
  const weekday = Number(body.weekday);
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    throw invalid('请选择有效的星期（0=周日 … 6=周六）');
  }
  return { scheduleType, runAt: null, timeOfDay: time.text, weekday };
}

/** 校验创建/编辑输入并生成任务对象。编辑时会重新启用任务。 */
function normalizeTaskInput(input, { now, existing = null }) {
  const body = isPlainObject(input) ? input : {};
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  if (!content) throw invalid('消息内容不能为空');
  if (content.length > MAX_CONTENT_LENGTH) {
    throw invalid(`消息内容不能超过 ${MAX_CONTENT_LENGTH} 字`);
  }
  const conversationId = cleanString(body.conversationId ?? body.conversation_id, 200);
  if (!conversationId) throw invalid('请选择要发送的渠道会话');

  const schedule = normalizeSchedule(body, now);
  const task = {
    id: existing?.id ?? randomUUID(),
    content,
    conversationId,
    channelKey: cleanString(body.channelKey ?? body.channel_key ?? existing?.channelKey, 300),
    channelName: cleanString(body.channelName ?? body.channel_name ?? existing?.channelName, 200),
    targetName: cleanString(body.targetName ?? body.target_name ?? existing?.targetName, 200),
    ...schedule,
    enabled: true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastRunAt: existing?.lastRunAt ?? null,
    lastStatus: existing?.lastStatus ?? null,
    lastError: existing?.lastError ?? null,
    lastTrigger: existing?.lastTrigger ?? null,
  };
  task.nextRunAt = computeNextRunAt(task, now);
  return task;
}

function findTask(tasks, id) {
  const index = tasks.findIndex((item) => String(item.id) === String(id));
  if (index < 0) {
    throw new ScheduledMessageError('SCHEDULED_MESSAGE_NOT_FOUND', 404, '定时发送任务不存在');
  }
  return index;
}

export function listScheduledMessages({ store }) {
  if (!store) throw new Error('store is required');
  return readTasks(store).sort((left, right) => {
    const leftAt = Number.isFinite(Number(left.nextRunAt)) ? Number(left.nextRunAt) : Number.MAX_SAFE_INTEGER;
    const rightAt = Number.isFinite(Number(right.nextRunAt)) ? Number(right.nextRunAt) : Number.MAX_SAFE_INTEGER;
    if (leftAt !== rightAt) return leftAt - rightAt;
    return Number(right.createdAt || 0) - Number(left.createdAt || 0);
  });
}

export function createScheduledMessage({ store, input, now = Date.now() }) {
  if (!store) throw new Error('store is required');
  const tasks = readTasks(store);
  const task = normalizeTaskInput(input, { now });
  tasks.push(task);
  writeTasks(store, tasks);
  return task;
}

export function updateScheduledMessage({ store, id, input, now = Date.now() }) {
  if (!store) throw new Error('store is required');
  const tasks = readTasks(store);
  const index = findTask(tasks, id);
  tasks[index] = normalizeTaskInput(input, { now, existing: tasks[index] });
  writeTasks(store, tasks);
  return tasks[index];
}

export function deleteScheduledMessage({ store, id }) {
  if (!store) throw new Error('store is required');
  const tasks = readTasks(store);
  const index = findTask(tasks, id);
  const [removed] = tasks.splice(index, 1);
  writeTasks(store, tasks);
  return removed;
}

export function pauseScheduledMessage({ store, id, now = Date.now() }) {
  const tasks = readTasks(store);
  const index = findTask(tasks, id);
  tasks[index] = { ...tasks[index], enabled: false, nextRunAt: null, updatedAt: now };
  writeTasks(store, tasks);
  return tasks[index];
}

export function resumeScheduledMessage({ store, id, now = Date.now() }) {
  const tasks = readTasks(store);
  const index = findTask(tasks, id);
  const current = tasks[index];
  const nextRunAt = computeNextRunAt({ ...current, enabled: true }, now);
  if (nextRunAt === null || (current.scheduleType === 'once' && nextRunAt <= now)) {
    throw invalid('单次任务的发送时间已过，请编辑发送时间后再启用');
  }
  tasks[index] = { ...current, enabled: true, nextRunAt, updatedAt: now };
  writeTasks(store, tasks);
  return tasks[index];
}

// 同一任务的“立即发送”和定时触发必须串行：否则定时器与手动请求可能在同一个
// 到期点各发一次。按 store 隔离，测试/多实例互不影响。
const taskLocks = new WeakMap();

async function withTaskLock(store, id, task) {
  const key = String(id);
  let locks = taskLocks.get(store);
  if (!locks) {
    locks = new Map();
    taskLocks.set(store, locks);
  }
  const previous = locks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const handled = run.catch(() => {});
  locks.set(key, handled);
  try {
    return await run;
  } finally {
    if (locks.get(key) === handled) locks.delete(key);
  }
}

/**
 * 立即或按计划发送一条任务。
 *
 * - trigger='schedule'：单次任务发送后停用；周期任务推进 nextRunAt。
 * - trigger='manual'：成功后同样消耗当前计划（单次停用、周期顺延），避免
 *   手动发送后紧接着又被定时触发一次；失败时保留原计划，到点仍会重试。
 * - 两条路径对同一任务串行执行；计划刚发送完的短时间内再点“立即发送”不会重复。
 */
export function runScheduledMessage(options) {
  const { store, id } = options || {};
  if (!store) return Promise.reject(new Error('store is required'));
  const requestedAt = Number.isFinite(Number(options?.requestedAt))
    ? Number(options.requestedAt)
    : Date.now();
  return withTaskLock(store, id, () => runScheduledMessageLocked({ ...options, requestedAt }));
}

async function runScheduledMessageLocked({
  store, allbot, log, id, trigger = 'manual', now = Date.now(), requestedAt = now,
}) {
  if (!store) throw new Error('store is required');
  const tasks = readTasks(store);
  const index = findTask(tasks, id);
  const task = tasks[index];
  if (typeof task.content !== 'string' || !task.content.trim() || !task.conversationId) {
    throw invalid('任务内容不完整，无法发送');
  }

  if (trigger === 'schedule') {
    // 等锁期间，别的请求可能已经消耗了这个计划（单次完成/周期顺延/暂停）。
    if (task.enabled === false
      || !Number.isFinite(Number(task.nextRunAt))
      || Number(task.nextRunAt) > now) {
      return task;
    }
  }
  if (trigger === 'manual'
    && task.lastTrigger === 'schedule'
    && task.lastStatus === 'sent'
    && Number.isFinite(Number(task.lastRunAt))
    && Number(task.lastRunAt) > requestedAt) {
    // 用户的立即发送在等待锁期间，定时器先一步发完了这一轮：不再重复投递。
    return task;
  }

  const scheduledFor = trigger === 'schedule' && Number.isFinite(Number(task.nextRunAt))
    ? Number(task.nextRunAt)
    : now;
  const idempotencyKey = trigger === 'schedule'
    ? `scheduled:${task.id}:${scheduledFor}`
    : `scheduled:${task.id}:manual:${now}`;

  let errorMessage = null;
  let errorCode = null;
  let delivery = null;
  try {
    const sent = await sendViaAllBot({
      body: { content: task.content },
      uuid: task.conversationId,
      store,
      allbot,
      log,
      idempotencyKey,
    });
    delivery = sent?.delivery ?? null;
  } catch (error) {
    if (error instanceof SendError) {
      errorCode = error.code;
      errorMessage = error.message;
    } else {
      errorCode = error?.code ?? 'SEND_FAILED';
      errorMessage = error?.message ?? String(error);
    }
  }

  const finishedAt = Date.now();
  const fresh = readTasks(store);
  const freshIndex = fresh.findIndex((item) => String(item.id) === String(task.id));
  let updated = null;
  if (freshIndex >= 0) {
    updated = {
      ...fresh[freshIndex],
      lastRunAt: finishedAt,
      lastStatus: errorMessage ? 'failed' : 'sent',
      lastError: errorMessage,
      lastDelivery: delivery,
      lastTrigger: trigger,
      updatedAt: finishedAt,
    };
    if (trigger === 'schedule') {
      if (updated.scheduleType === 'once') {
        updated.enabled = false;
        updated.nextRunAt = null;
      } else if (updated.enabled) {
        updated.nextRunAt = computeNextRunAt(updated, finishedAt);
      }
    } else if (!errorMessage) {
      // 立即发送成功 = 消耗当前计划，避免稍后定时器再发一次。
      if (updated.scheduleType === 'once') {
        updated.enabled = false;
        updated.nextRunAt = null;
      } else if (updated.enabled) {
        // 立即发送替代当前待执行的这一轮：从当前 nextRunAt 之后取下一次，
        // 避免原定时间紧邻时马上又发一遍。
        const pending = Number.isFinite(Number(updated.nextRunAt))
          ? Number(updated.nextRunAt)
          : finishedAt;
        updated.nextRunAt = computeNextRunAt(updated, Math.max(pending, finishedAt));
      }
    }
    fresh[freshIndex] = updated;
    writeTasks(store, fresh);
  }

  if (errorMessage) {
    throw new ScheduledMessageError(errorCode || 'SEND_FAILED', 502, errorMessage, { task: updated });
  }
  return updated;
}

/** 读取渠道账号与会话，供“定时发送”页面选择目标。 */
export async function loadScheduledMessageTargets({ allbot }) {
  let channels = [];
  if (typeof allbot?.accounts === 'function') {
    try {
      const body = await allbot.accounts();
      channels = Array.isArray(body?.channels) ? body.channels : [];
    } catch (error) {
      if (typeof allbot?.channels !== 'function') throw error;
      const fallback = await allbot.channels();
      channels = (Array.isArray(fallback?.channels) ? fallback.channels : []).map((channel) => ({
        ...channel,
        accounts: (channel.accounts ?? []).map((id) => (typeof id === 'string' ? { id } : id)),
      }));
    }
  } else if (typeof allbot?.channels === 'function') {
    const fallback = await allbot.channels();
    channels = (Array.isArray(fallback?.channels) ? fallback.channels : []).map((channel) => ({
      ...channel,
      accounts: (channel.accounts ?? []).map((id) => (typeof id === 'string' ? { id } : id)),
    }));
  }

  const channelOptions = [];
  for (const channel of channels) {
    const channelId = cleanString(channel?.id ?? channel?.channelId ?? channel?.providerId ?? channel?.channel, 120);
    const label = cleanString(channel?.label ?? channel?.name ?? channelId, 120);
    const platform = cleanString(channel?.platform ?? channelId, 120);
    for (const account of Array.isArray(channel?.accounts) ? channel.accounts : []) {
      const accountId = cleanString(account?.id ?? account, 200);
      if (!channelId || !accountId) continue;
      channelOptions.push({
        key: `${channelId}|${accountId}`,
        channelId,
        accountId,
        name: `${label || channelId} · ${accountId}`,
        platform,
        state: account?.status?.state ?? account?.state ?? null,
      });
    }
  }

  let conversations = [];
  if (typeof allbot?.inbox === 'function') {
    const body = await allbot.inbox({ limit: 50 });
    conversations = (Array.isArray(body?.conversations) ? body.conversations : [])
      .map((summary) => {
        const channelId = cleanString(summary?.providerId ?? summary?.channelId ?? summary?.channel, 120);
        const accountId = cleanString(summary?.accountId ?? summary?.account, 200);
        const peerName = cleanString(
          summary?.peerName ?? summary?.peer_name ?? summary?.senderName ?? summary?.sender_name ?? summary?.name,
          200,
        ) || cleanString(summary?.peerId ?? summary?.peer_id, 200) || '未知会话';
        return {
          id: cleanString(summary?.id ?? summary?.conversationId, 200),
          name: peerName,
          channelKey: `${channelId}|${accountId}`,
          channelId,
          accountId,
          lastMessageAt: summary?.lastMessageAt ?? null,
        };
      })
      .filter((item) => item.id);
  }

  const knownChannels = new Set(channelOptions.map((item) => item.key));
  for (const conversation of conversations) {
    if (!conversation.channelKey || knownChannels.has(conversation.channelKey)) continue;
    knownChannels.add(conversation.channelKey);
    channelOptions.push({
      key: conversation.channelKey,
      channelId: conversation.channelId,
      accountId: conversation.accountId,
      name: [conversation.channelId || '渠道', conversation.accountId].filter(Boolean).join(' · '),
      platform: conversation.channelId,
      state: null,
    });
  }

  return { channels: channelOptions, conversations };
}

/** 轮询到期任务的后台调度器；每个被调度服务只创建一个实例。 */
export function createScheduledMessageScheduler({
  store, allbot, log, intervalMs = DEFAULT_TICK_MS, now = () => Date.now(),
}) {
  let timer = null;
  let initialTimer = null;
  let stopped = false;
  let inFlight = false;

  async function tick(tickNow = now()) {
    if (stopped || inFlight) return 0;
    inFlight = true;
    let fired = 0;
    try {
      const tasks = readTasks(store);
      const due = tasks.filter((task) => (
        task.enabled !== false
        && Number.isFinite(Number(task.nextRunAt))
        && Number(task.nextRunAt) <= tickNow
      ));
      for (const task of due) {
        try {
          await runScheduledMessage({
            store,
            allbot,
            log,
            id: task.id,
            trigger: 'schedule',
            now: tickNow,
          });
        } catch (error) {
          log?.warn?.(`scheduled message ${task.id} send failed: ${error?.message ?? error}`);
        }
        fired += 1;
      }
    } finally {
      inFlight = false;
    }
    return fired;
  }

  function start() {
    if (timer || stopped) return;
    const safeInterval = Math.max(1000, Number(intervalMs) || DEFAULT_TICK_MS);
    initialTimer = setTimeout(() => {
      void tick().catch((error) => log?.warn?.(`scheduled message tick failed: ${error?.message ?? error}`));
    }, Math.min(1000, safeInterval));
    initialTimer.unref?.();
    timer = setInterval(() => {
      void tick().catch((error) => log?.warn?.(`scheduled message tick failed: ${error?.message ?? error}`));
    }, safeInterval);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { tick, start, stop };
}
