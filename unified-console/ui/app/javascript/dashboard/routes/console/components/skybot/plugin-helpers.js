// SkyBot 插件相关的小工具：列表归一化、插件名称/来源/失败信息展示。
//
// 数据都来自适配层 /api/console/skybot/*；这里只做防御式读取与文案映射，
// 不伪造任何状态。插件市场已禁用，不再有市场搜索/安装/引导端点。

import { ApiError, describeError } from '../../console-api';
import {
  brandText,
  isBrandedPlugin,
  pluginDisplayNameOf,
} from '../../branding';
import {
  labelOf,
  pluginAuthor,
  pluginIdentity,
  pluginLabel,
  pluginName,
  pluginVersion,
} from './skybot-helpers';

// 适配层安装接口有 180s 服务端硬 deadline（超时返回 INSTALL_TIMEOUT）；
// 客户端多留 60s，确保是服务端先判定超时并清理临时包，而不是 UI 先放弃。
export const INSTALL_TIMEOUT_MS = 240000;
export const INSTALL_BUDGET_SECONDS = 180;

// 推荐插件：知识库引擎 + 智能体 Runner。
export const RECOMMENDED_PACKAGES = [
  'langbot-team/LangRAG',
  'langbot-team/LocalAgent',
];

const LIST_KEYS = ['plugins', 'models', 'installed', 'items', 'list', 'data'];

function firstArray(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  for (const key of LIST_KEYS) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

export function searchResultOf(value) {
  if (Array.isArray(value)) return { plugins: value, total: value.length };
  const plugins = firstArray(value);
  const total = Number(value?.total);
  return {
    plugins,
    total: Number.isFinite(total) && total >= 0 ? total : plugins.length,
  };
}

export function installedListOf(value) {
  return firstArray(value);
}

export function embeddingModelsOf(value) {
  return firstArray(value);
}

/** 插件身份 `author/name`：市场项、内核插件、安装结果都能吃。 */
export function pluginKey(item) {
  const author = String(item?.author || pluginAuthor(item) || '').trim();
  const name = String(item?.name || pluginName(item) || '').trim();
  if (author && name) return `${author}/${name}`;
  return name || pluginIdentity(item) || '';
}

/** 在已安装列表里按 `author/name` 精确匹配（忽略大小写）。 */
export function findInstalled(installed, author, name) {
  const key = `${author || ''}/${name || ''}`.toLowerCase();
  if (!Array.isArray(installed) || !key) return null;
  return (
    installed.find(item => pluginKey(item).toLowerCase() === key) || null
  );
}

export function marketLabel(item) {
  const raw =
    String(item?.labelText || '').trim() ||
    labelOf(item?.label) ||
    labelOf(item?.display_name) ||
    pluginLabel(item) ||
    pluginKey(item) ||
    '未命名插件';
  return isBrandedPlugin(pluginKey(item))
    ? pluginDisplayNameOf(item, brandText(raw))
    : brandText(raw);
}

export function marketDescription(item) {
  const raw =
    String(item?.descriptionText || '').trim() ||
    labelOf(item?.description) ||
    labelOf(item?.summary) ||
    '';
  return brandText(raw);
}

/** 卡片身份行：品牌插件与上游官方团队（langbot-team）不展示 `author/name`。 */
export function marketIdentity(item) {
  const key = pluginKey(item);
  if (!key || isBrandedPlugin(key)) return '';
  if (/^langbot-team\//i.test(key)) return '';
  return key;
}

export function marketVersion(item) {
  return (
    String(item?.latest_version || item?.version || '').trim() ||
    pluginVersion(item) ||
    '—'
  );
}

/** 安装量：>=1 万用「万」，>=1000 用 k，避免长数字挤坏卡片。 */
export function installCountText(count) {
  const value = Number(count);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value >= 10000) return `${(value / 10000).toFixed(1)} 万`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

/** 兼容标记：市场返回 compatible_version；内核插件返回 compatibility 对象。 */
export function compatibilityOf(item) {
  const compatibility = item?.compatibility;
  const status = String(compatibility?.status || '').toLowerCase();
  if (status === 'incompatible') {
    return { state: 'error', label: '与当前内核不兼容' };
  }
  if (status === 'ok') {
    const current = String(compatibility?.current || '').trim();
    return { state: 'ok', label: current ? `兼容 v${current}` : '兼容' };
  }

  const compatible = item?.compatible_version;
  if (typeof compatible === 'string' && compatible.trim()) {
    return { state: 'ok', label: `兼容 v${compatible.trim()}` };
  }
  if (compatible === false) {
    return { state: 'warn', label: '兼容性未声明' };
  }

  const min = String(compatibility?.min || '').trim();
  const max = String(compatibility?.max || '').trim();
  if (min || max) {
    return { state: 'warn', label: `兼容 ${min || '*'} ~ ${max || '*'}` };
  }
  return { state: 'unknown', label: '兼容性未声明' };
}

/** 组件种类：搜索返回 `{Kind:count}`，内核返回 `[{kind}]`。 */
export function componentKinds(item) {
  const components = item?.components;
  if (Array.isArray(components)) {
    return components
      .map(entry => entry?.kind || entry?.manifest?.manifest?.kind || '')
      .filter(Boolean);
  }
  if (components && typeof components === 'object') {
    return Object.keys(components);
  }
  return [];
}

export function componentCount(item) {
  const components = item?.components;
  if (Array.isArray(components)) return components.length;
  if (components && typeof components === 'object') {
    return Object.keys(components).length;
  }
  return 0;
}

/** 安装来源：适配层的 `source` 是权威字段，`install_source` 只做兜底。 */
export function pluginSourceText(item) {
  const source = String(item?.source || '').toLowerCase();
  if (source === 'marketplace' || source === 'market') return '市场';
  if (source === 'builtin') return '内置';
  if (source === 'local') return '本地';
  const installSource = String(item?.install_source || '').toLowerCase();
  if (installSource === 'marketplace' || installSource === 'market') return '市场';
  if (installSource === 'builtin') return '内置';
  if (installSource === 'local') return '本地';
  return '—';
}

function detailText(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 把 ApiError / 普通错误整理成可展示、可复制的失败结构。 */
export function failureOf(error) {
  if (!error) return null;
  const apiError = error instanceof ApiError ? error : null;
  const payload = apiError?.payload || null;
  const detail =
    payload && typeof payload === 'object'
      ? detailText(payload.detail ?? payload.upstream ?? '')
      : '';
  return {
    code: brandText(String(apiError?.code || error?.code || 'UNKNOWN_ERROR')),
    message: apiError
      ? describeError(apiError)
      : brandText(String(error?.message || error)),
    detail: brandText(detail),
  };
}

export function failureClipboardText(failure) {
  if (!failure) return '';
  return failure.detail
    ? `[${failure.code}] ${failure.message}\n${failure.detail}`
    : `[${failure.code}] ${failure.message}`;
}

/** bootstrap 步骤归一化：`steps[].ok === false` 才视为失败，其余按成功展示。 */
export function bootstrapSummaryOf(payload) {
  const rawSteps = Array.isArray(payload?.steps) ? payload.steps : [];
  const steps = rawSteps.map((entry, index) => ({
    key: `${index}-${String(entry?.step ?? 'step')}`,
    label: String(entry?.step ?? `步骤 ${index + 1}`),
    ok: entry?.ok !== false,
    message: brandText(String(entry?.message ?? '')),
  }));
  const warnings = Array.isArray(payload?.warnings)
    ? payload.warnings.map(item => brandText(String(item)))
    : [];
  const failed = steps.filter(step => !step.ok).length;
  const installed = Array.isArray(payload?.installed)
    ? payload.installed
    : firstArray(payload?.installed);
  return {
    steps,
    warnings,
    failed,
    installed,
    embedding: payload?.embedding || null,
    partial: failed > 0 || warnings.length > 0,
  };
}

/** 剪贴板复制：优先 Clipboard API，不可用时退回 textarea + execCommand。 */
export async function copyText(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // 落到 textarea 兜底
  }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
