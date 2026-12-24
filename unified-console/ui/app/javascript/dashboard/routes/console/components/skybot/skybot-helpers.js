// SkyBot 页面共用的小工具：列表归一化、状态映射、时间/错误文案与上传读取。
//
// 所有 SkyBot 数据都经适配层（/api/console/skybot/*）返回，列表端点的 `data`
// 是数组；这里只做防御式归一化与展示映射，不伪造任何状态。
import { ApiError, describeError, formatTime } from '../../console-api';

export const SKYBOT_START_HINT = 'shukeyun 未启动，运行 node scripts/start-all.mjs';

// 知识库上传上限与适配层保持一致（10MB，base64 后约 13.4MB）。
export const UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

const ADAPTER_FALLBACK_LABEL = '适配器';

/** 列表端点容错：数组 / `{list}` / `{data}` 都接受，其余返回空数组。 */
export function listOf(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.list)) return data.list;
    if (Array.isArray(data.data)) return data.data;
  }
  return [];
}

/** i18n 文案字段（SkyBot 的 label 可能是 `{zh_Hans, en_US, ...}`）。 */
export function labelOf(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') return value || fallback;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'object') {
    return (
      value.zh_Hans || value.en_US || value.zh_Hant || fallback || ''
    );
  }
  return fallback;
}

/** 适配器下拉文案：`中文名（adapter_id）`，缺失时退回 id。 */
export function adapterLabel(adapter) {
  const id = adapter?.name || adapter?.adapter || '';
  const label = labelOf(adapter?.label);
  if (label && id) return `${label}（${id}）`;
  return label || id || ADAPTER_FALLBACK_LABEL;
}

/**
 * 依据适配器 manifest 的 config 字段生成一份配置模板。
 * 只填 `default`，其余留空，用户仍需按渠道文档补全。
 */
export function adapterConfigTemplate(adapter) {
  const fields = Array.isArray(adapter?.spec?.config) ? adapter.spec.config : [];
  const config = {};
  fields.forEach(field => {
    if (!field?.name) return;
    if (field.default !== undefined && field.default !== null) {
      config[field.name] = field.default;
    }
  });
  return config;
}

/** 适配器必填字段列表（用于新建弹窗的提示）。 */
export function adapterRequiredFields(adapter) {
  const fields = Array.isArray(adapter?.spec?.config) ? adapter.spec.config : [];
  return fields.filter(field => field?.required).map(field => field.name || '');
}

export function errorText(error) {
  if (!error) return '';
  return describeError(error);
}

export function isApiError(error) {
  return error instanceof ApiError;
}

/** 适配层不可达 / 超时：用于整页「SkyBot 未启动」提示。 */
export function isSkybotUnreachable(error) {
  if (!error) return false;
  return (
    error.code === 'SKYBOT_UNREACHABLE' ||
    error.code === 'UPSTREAM_TIMEOUT' ||
    error.code === 'NETWORK_ERROR' ||
    error.code === 'REQUEST_TIMEOUT' ||
    error.status === 503 ||
    error.status === 504
  );
}

/** kit 未连接插件运行时：知识库引擎 / 扩展安装会返回该码。 */
export function isPluginRuntimeMissing(error) {
  if (!error) return false;
  if (typeof error === 'string') {
    return /plugin.?runtime|插件运行时/i.test(error);
  }
  const code = String(error.code ?? error.payload?.code ?? '');
  const message = String(error.message ?? '');
  return (
    code.includes('plugin_runtime_not_connected') ||
    /plugin.?runtime/i.test(message) ||
    message.includes('插件运行时')
  );
}

// ---------------------------------------------------------------- 状态映射
const BOT_STATUS = {
  running: { status: 'online', label: '运行中' },
  stopped: { status: 'offline', label: '已停止' },
};

/** 机器人状态：内核没有独立状态路由，`enable` 即 start/stop 的持久化结果。 */
export function botStatus(bot) {
  if (bot?.enable === true) return BOT_STATUS.running;
  return BOT_STATUS.stopped;
}

const SCHEDULE_STATUS = {
  active: { status: 'online', label: '生效中' },
  paused: { status: 'pending', label: '已暂停' },
  expired: { status: 'unbound', label: '已过期' },
  archived: { status: 'offline', label: '已归档' },
  disabled: { status: 'offline', label: '已停用' },
};

export function scheduleStatus(schedule) {
  if (schedule?.archived_at) return SCHEDULE_STATUS.archived;
  const key = String(schedule?.status ?? '').toLowerCase();
  if (SCHEDULE_STATUS[key]) return SCHEDULE_STATUS[key];
  if (schedule?.enabled === false) return SCHEDULE_STATUS.disabled;
  return { status: 'pending', label: key || '未知' };
}

const RUN_STATUS = {
  running: { status: 'pending', label: '运行中' },
  queued: { status: 'pending', label: '排队中' },
  completed: { status: 'online', label: '成功' },
  succeeded: { status: 'online', label: '成功' },
  failed: { status: 'error', label: '失败' },
  skipped: { status: 'offline', label: '已跳过' },
  misfired: { status: 'offline', label: '已错过' },
  cancelled: { status: 'offline', label: '已取消' },
  interrupted: { status: 'error', label: '已中断' },
};

export function runStatus(value) {
  const key = String(value ?? '').toLowerCase();
  return RUN_STATUS[key] || { status: 'pending', label: key || '未知' };
}

const FILE_STATUS = {
  pending: { status: 'pending', label: '待处理' },
  processing: { status: 'pending', label: '处理中' },
  completed: { status: 'online', label: '已就绪' },
  failed: { status: 'error', label: '失败' },
  interrupted: { status: 'error', label: '已中断' },
};

export function fileStatus(value) {
  const key = String(value ?? '').toLowerCase();
  return FILE_STATUS[key] || { status: 'unbound', label: key || '未知' };
}

export function pipelineRunStatus(execution) {
  return runStatus(execution?.status);
}

// ------------------------------------------------------------------ 时间
/**
 * 解析 SkyBot 时间戳。
 * kit 的 schedule / run 时间是「naive UTC」ISO 字符串（无 Z / 无偏移），
 * 直接 `Date.parse` 会被当成本地时间，因此这里补 `Z` 再解析。
 */
export function parseSkybotTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? new Date(value < 1e12 ? value * 1000 : value) : null;
  }
  const text = String(value).trim();
  if (!text) return null;
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  const normalized = naive ? `${text.replace(' ', 'T')}Z` : text;
  const parsed = Date.parse(normalized);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed);
}

export function formatSkybotTime(value) {
  const date = parseSkybotTime(value);
  if (!date) return formatTime(value);
  const pad = item => String(item).padStart(2, '0');
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(' ');
}

/** 运行耗时：优先 finished_at - started_at，缺失时返回 —。 */
export function runDuration(run) {
  const started = parseSkybotTime(run?.started_at ?? run?.scheduled_for);
  const finished = parseSkybotTime(run?.finished_at);
  if (!started || !finished) return '—';
  const ms = finished.getTime() - started.getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${ms} 毫秒`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} 秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} 分 ${Math.round(seconds % 60)} 秒`;
}

/** 一次性任务的 run_at：本地时间 → kit 需要的 naive UTC ISO。 */
export function toNaiveUtc(localDateTime) {
  if (!localDateTime) return '';
  const date = new Date(localDateTime);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 19);
}

/** `<input type="datetime-local">` 需要的本地值（默认 10 分钟后）。 */
export function defaultOnceInput(afterMinutes = 10) {
  const date = new Date(Date.now() + afterMinutes * 60 * 1000);
  const pad = item => String(item).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// ------------------------------------------------------------- 插件/扩展
/** 插件身份：本地安装看 `owner`，市场安装看 manifest.metadata。 */
export function pluginIdentity(plugin) {
  if (!plugin || typeof plugin !== 'object') return '';
  const owner = String(plugin.owner || '').trim();
  if (owner) return owner;
  const metadata =
    plugin?.manifest?.manifest?.metadata || plugin?.manifest?.metadata || {};
  const author = String(metadata.author || plugin.author || '').trim();
  const name = String(metadata.name || plugin.name || '').trim();
  if (author && name) return `${author}/${name}`;
  return name;
}

export function pluginAuthor(plugin) {
  const identity = pluginIdentity(plugin);
  if (!identity.includes('/')) return '';
  return identity.split('/')[0];
}

export function pluginName(plugin) {
  if (!plugin || typeof plugin !== 'object') return '';
  const metadata =
    plugin?.manifest?.manifest?.metadata || plugin?.manifest?.metadata || {};
  return String(
    metadata.name || plugin.name || pluginIdentity(plugin).split('/')[1] || ''
  );
}

export function pluginLabel(plugin) {
  const metadata =
    plugin?.manifest?.manifest?.metadata || plugin?.manifest?.metadata || {};
  return (
    labelOf(metadata.display_name) ||
    labelOf(metadata.name) ||
    pluginName(plugin) ||
    pluginIdentity(plugin) ||
    '未命名插件'
  );
}

export function pluginVersion(plugin) {
  const metadata =
    plugin?.manifest?.manifest?.metadata || plugin?.manifest?.metadata || {};
  return metadata.version || plugin.version || '—';
}

export function pluginDescription(plugin) {
  const metadata =
    plugin?.manifest?.manifest?.metadata || plugin?.manifest?.metadata || {};
  return labelOf(metadata.description) || labelOf(plugin.description) || '';
}

export function pluginComponentCount(plugin) {
  if (!Array.isArray(plugin?.components)) return 0;
  return plugin.components.length;
}

const EXTENSION_TYPE = {
  plugin: '插件',
  mcp: 'MCP 服务',
  skill: '技能',
};

export function extensionTypeLabel(type) {
  const key = String(type ?? '').toLowerCase();
  return EXTENSION_TYPE[key] || key || '未知';
}

export function extensionTitle(item) {
  if (!item || typeof item !== 'object') return '未命名扩展';
  const metadata =
    item?.manifest?.manifest?.metadata || item?.manifest?.metadata || {};
  return (
    labelOf(metadata.display_name) ||
    labelOf(item.label) ||
    labelOf(metadata.name) ||
    item.name ||
    item.id ||
    pluginIdentity(item) ||
    '未命名扩展'
  );
}

export function extensionDescription(item) {
  if (!item || typeof item !== 'object') return '';
  const metadata =
    item?.manifest?.manifest?.metadata || item?.manifest?.metadata || {};
  return (
    labelOf(metadata.description) ||
    labelOf(item.description) ||
    labelOf(item.summary) ||
    ''
  );
}

export function extensionIdentity(item) {
  if (!item || typeof item !== 'object') return '';
  return (
    item.identity ||
    item.plugin_id ||
    pluginIdentity(item) ||
    item.name ||
    item.id ||
    ''
  );
}

/** 引擎下拉文案：`name（author/name）`。 */
export function engineLabel(engine) {
  const id = engine?.plugin_id || engine?.pluginId || engine?.id || '';
  const name = labelOf(engine?.name) || labelOf(engine?.label) || '';
  if (name && id) return `${name}（${id}）`;
  return name || id || '未知引擎';
}

export function engineId(engine) {
  return engine?.plugin_id || engine?.pluginId || engine?.id || '';
}

/** 检索结果正文：kit 的 content 是 `[{type:'text', text}]` 元素数组。 */
export function retrievalText(result) {
  const content = result?.content;
  if (Array.isArray(content)) {
    const text = content
      .filter(item => item && (item.type === 'text' || item.text))
      .map(item => item.text)
      .filter(Boolean)
      .join('\n');
    if (text) return text;
  }
  if (typeof content === 'string') return content;
  return result?.text || result?.page_content || '';
}

/** 检索片段来源文件：不同引擎字段不完全一致，做一次兜底。 */
export function retrievalSource(result) {
  return (
    result?.file_name ||
    result?.metadata?.file_name ||
    result?.metadata?.source ||
    result?.source ||
    result?.document_id ||
    '—'
  );
}

export function retrievalScore(result) {
  if (result?.score !== undefined && result?.score !== null) {
    const score = Number(result.score);
    return Number.isFinite(score) ? score : null;
  }
  return null;
}

// ------------------------------------------------------------------ 上传
export function fileSizeText(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 读取本地文件为 base64（不含 data: 前缀），供适配层 `{fileName, base64}` 使用。
 * 超过 `limitBytes` 直接拒绝，避免把大文件塞进请求体。
 */
export function readFileAsBase64(file, limitBytes = UPLOAD_LIMIT_BYTES) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('未选择文件'));
      return;
    }
    if (Number(file.size) > limitBytes) {
      reject(
        new Error(
          `文件 ${file.name} 为 ${fileSizeText(file.size)}，超过 ${fileSizeText(limitBytes)} 上限`
        )
      );
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`读取文件 ${file.name} 失败`));
    reader.onload = () => {
      const text = String(reader.result || '');
      const comma = text.indexOf(',');
      resolve({
        fileName: file.name,
        size: Number(file.size) || 0,
        base64: comma >= 0 ? text.slice(comma + 1) : text,
      });
    };
    reader.readAsDataURL(file);
  });
}
