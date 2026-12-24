// 入站 pipeline：同步执行 resolveAccessType →（RPA 跳过）适配器 → 日志记录。
// 该文件只依赖 packages/contracts；不按渠道名做任何分支。
import { ACCESS_TYPES, LOG_API_VERSION, resolveAccessType } from '../../contracts/index.js';

const NOOP_LOGGER = Object.freeze({ error() {} });

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

// 同步契约不接受 Promise；吞掉 rejection，避免未等待的 Promise 变成 unhandledRejection。
function swallowThenable(value) {
  try {
    value.then(undefined, () => {});
  } catch {
    // 非标准 thenable 忽略
  }
}

function safeGet(target, key) {
  if (target === null || target === undefined) return undefined;
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

function toNullableString(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return null;
}

// 文本来源优先级与日志设计一致：messageStr ?? text ?? content；对象/数组不写入正文。
function readText(draft) {
  for (const key of ['messageStr', 'text', 'content']) {
    const value = safeGet(draft, key);
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') return value;
    if (typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol') continue;
    return String(value);
  }
  return '';
}

function readSegmentTypes(draft) {
  const segments = safeGet(draft, 'segments');
  if (!Array.isArray(segments)) return [];
  const types = [];
  for (const segment of segments) {
    const type = safeGet(segment, 'type');
    if (typeof type === 'string' && type !== '' && !types.includes(type)) types.push(type);
  }
  return types;
}

function readSender(draft) {
  const sender = safeGet(draft, 'sender');
  const fallbackId = toNullableString(safeGet(draft, 'senderId'));
  if (isPlainRecord(sender)) {
    return {
      id: toNullableString(safeGet(sender, 'id')) ?? fallbackId,
      name: toNullableString(safeGet(sender, 'name')),
    };
  }
  return { id: fallbackId, name: null };
}

function toIsoTime(value) {
  let ms = NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    ms = Date.parse(value);
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value;
  } else if (value instanceof Date && Number.isFinite(value.getTime())) {
    ms = value.getTime();
  }
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function readOccurredAt(draft, fallbackIso) {
  const value = safeGet(draft, 'timestamp');
  return toIsoTime(value) ?? fallbackIso;
}

function currentTime(now) {
  try {
    const value = now();
    if (value instanceof Date && Number.isFinite(value.getTime())) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
      return new Date(Date.parse(value));
    }
  } catch {
    // 时钟注入异常时退回系统时间，保证主链路不因日志字段失败
  }
  return new Date();
}

// 从 adaptedDraft 安全提取 canonical 日志字段；只读不修改 draft，不写入 raw/token/headers。
function buildLogEntry({
  provider,
  accountId,
  accessType,
  viaAdapter,
  adapterType,
  draft,
  occurredAt,
  createdAt,
}) {
  const source = isPlainRecord(draft) ? draft : {};
  const sender = readSender(source);
  const text = readText(source);
  const rawMessageType = safeGet(source, 'messageType');
  const messageType = rawMessageType === 'dm' || rawMessageType === 'group' ? rawMessageType : null;
  return {
    apiVersion: LOG_API_VERSION,
    direction: 'inbound',
    stage: 'ingress',
    status: 'received',
    channelId: toNullableString(safeGet(provider, 'id')) ?? '',
    accountId: toNullableString(accountId) ?? '',
    accessType,
    viaAdapter,
    adapterType,
    messageId: toNullableString(safeGet(source, 'messageId') ?? safeGet(source, 'id')),
    sessionId: toNullableString(safeGet(source, 'sessionId') ?? safeGet(source, 'conversationId')),
    messageType,
    senderId: sender.id,
    senderName: sender.name,
    segmentTypes: readSegmentTypes(source),
    content: text,
    contentLength: text.length,
    occurredAt,
    createdAt,
    metadata: {},
  };
}

export function createIngressPipeline({
  registry,
  log,
  strictLog = false,
  logger,
  now = Date.now,
} = {}) {
  if (!registry || typeof registry.get !== 'function') {
    throw new TypeError('createIngressPipeline 需要 registry（含 get 方法）');
  }
  // 日志层是入站强制环节：缺失属于配置错误，构造时立即抛错而不是静默绕过。
  if (!log || typeof log.record !== 'function') {
    throw new TypeError('createIngressPipeline 需要 log（含 record 方法）');
  }
  if (typeof now !== 'function') {
    throw new TypeError('createIngressPipeline 的 now 必须是函数');
  }
  if (logger !== undefined && logger !== null && typeof logger.error !== 'function') {
    throw new TypeError('createIngressPipeline 的 logger.error 必须是函数');
  }
  const activeLogger = logger ?? NOOP_LOGGER;
  const failOnLogError = Boolean(strictLog);

  let ingress = 0;
  let adapterCalls = 0;
  let rpaBypass = 0;
  let logCalls = 0;
  let logFailures = 0;
  // 用无原型对象计数，避免自定义类型名与 Object.prototype 键冲突（如 constructor）。
  const accessTypes = Object.create(null);

  function reportError(message, detail) {
    try {
      activeLogger.error(message, detail);
    } catch {
      // logger 自身失败不影响主链路
    }
  }

  function noteAccessType(type) {
    accessTypes[type] = (accessTypes[type] ?? 0) + 1;
  }

  function runIngress(provider, accountId, draft) {
    ingress += 1;

    let accessType;
    try {
      accessType = resolveAccessType(provider, { accountId, draft, provider });
    } catch (error) {
      reportError('解析插件接入类型失败', error);
      return { ok: false, problem: 'ACCESS_ERROR' };
    }
    noteAccessType(accessType);

    let viaAdapter;
    let adapterType;
    let adaptedDraft;

    if (accessType === ACCESS_TYPES.RPA) {
      // RPA 路径：不访问 registry、不调用任何适配器，直接进入日志层。
      rpaBypass += 1;
      viaAdapter = false;
      adapterType = null;
      adaptedDraft = draft;
    } else {
      let adapter;
      try {
        adapter = registry.get(accessType);
      } catch (error) {
        reportError('读取接入适配器失败', error);
        adapter = null;
      }
      if (!adapter || typeof adapter.adaptInbound !== 'function') {
        return { ok: false, problem: 'NO_ACCESS_ADAPTER' };
      }
      adapterCalls += 1;
      let adapted;
      try {
        adapted = adapter.adaptInbound({ plugin: provider, accountId, accessType, draft, now });
      } catch (error) {
        reportError('接入适配器执行失败', error);
        return { ok: false, problem: 'ACCESS_ERROR' };
      }
      if (isThenable(adapted)) {
        swallowThenable(adapted);
        reportError('接入适配器必须同步返回', new TypeError('adaptInbound returned a Promise'));
        return { ok: false, problem: 'ACCESS_ERROR' };
      }
      if (!adapted || adapted.ok !== true) {
        const problem = adapted && typeof adapted.problem === 'string' && adapted.problem !== ''
          ? adapted.problem
          : 'ACCESS_ERROR';
        return { ok: false, problem };
      }
      // 适配器契约要求返回 draft；未返回时按未改写的原文继续，避免丢失消息。
      adaptedDraft = adapted.draft === undefined ? draft : adapted.draft;
      viaAdapter = true;
      adapterType = accessType;
    }

    const recordedAt = currentTime(now);
    const createdAt = recordedAt.toISOString();
    let entry;
    try {
      entry = buildLogEntry({
        provider,
        accountId,
        accessType,
        viaAdapter,
        adapterType,
        draft: adaptedDraft,
        occurredAt: readOccurredAt(adaptedDraft, createdAt),
        createdAt,
      });
    } catch (error) {
      reportError('构建入站日志字段失败', error);
      entry = {
        apiVersion: LOG_API_VERSION,
        direction: 'inbound',
        stage: 'ingress',
        status: 'received',
        channelId: toNullableString(safeGet(provider, 'id')) ?? '',
        accountId: toNullableString(accountId) ?? '',
        accessType,
        viaAdapter,
        adapterType,
        messageId: null,
        sessionId: null,
        messageType: null,
        senderId: null,
        senderName: null,
        segmentTypes: [],
        content: '',
        contentLength: 0,
        occurredAt: createdAt,
        createdAt,
        metadata: {},
      };
    }

    logCalls += 1;
    let recordResult = null;
    let logFailed = false;
    let logError = null;
    try {
      const result = log.record(entry);
      if (isThenable(result)) {
        swallowThenable(result);
        logFailed = true;
        logError = new TypeError('log.record 必须同步返回');
      } else if (!result || result.ok !== true) {
        logFailed = true;
        logError = result && typeof result.error === 'string' && result.error !== ''
          ? result.error
          : 'log.record 返回失败';
        recordResult = result ?? null;
      } else {
        recordResult = result;
      }
    } catch (error) {
      logFailed = true;
      logError = error;
    }

    if (logFailed) {
      logFailures += 1;
      reportError('入站日志记录失败', logError);
      if (failOnLogError) {
        return { ok: false, problem: 'LOG_ERROR' };
      }
    }

    return {
      ok: true,
      accessType,
      viaAdapter,
      adapterType,
      draft: adaptedDraft,
      log: recordResult,
      logFailed,
    };
  }

  function stats() {
    return {
      ingress,
      adapterCalls,
      rpaBypass,
      logCalls,
      logFailures,
      byAccessType: { ...accessTypes },
      accessTypes: { ...accessTypes },
    };
  }

  return { runIngress, stats };
}
