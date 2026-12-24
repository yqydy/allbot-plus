// AllBot 公共契约：渠道插件 access 声明、默认值与同步解析。
// 约束：ESM、零第三方依赖；渠道插件只能依赖本文件与 core 的既有接口，
// 不得 import packages/access 的具体适配器实现。

export const PLUGIN_API_VERSION = '1.0';
export const LOG_API_VERSION = '1.0';

export const ACCESS_TYPES = Object.freeze({
  HTTP: 'http',
  WEBHOOK: 'webhook',
  RPA: 'rpa',
  WEBSOCKET: 'websocket',
  CLI: 'cli',
  SDK: 'sdk',
  CUSTOM: 'custom',
});

const ACCESS_TYPE_PATTERN = /^[a-z][a-z0-9_-]*$/;
const ACCESS_TYPE_HINT = '[a-z][a-z0-9_-]*';

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAccessType(type, label) {
  if (typeof type !== 'string' || !ACCESS_TYPE_PATTERN.test(type)) {
    throw new TypeError(`${label} 非法：必须是匹配 ${ACCESS_TYPE_HINT} 的字符串`);
  }
}

function isAsyncFunction(value) {
  return typeof value === 'function'
    && (value.constructor?.name === 'AsyncFunction'
      || Object.prototype.toString.call(value) === '[object AsyncFunction]');
}

// 校验并冻结 access 声明。额外字段原样保留，便于按 minor 语义向后兼容扩展。
export function defineAccessDeclaration(input) {
  if (!isPlainRecord(input)) {
    throw new TypeError('access 声明必须是对象');
  }
  assertAccessType(input.type, 'access.type');
  const { type } = input;

  const rawCapabilities = input.capabilities === undefined ? [type] : input.capabilities;
  if (!Array.isArray(rawCapabilities) || rawCapabilities.length === 0) {
    throw new TypeError('access.capabilities 必须是非空数组');
  }
  const capabilities = [];
  for (const rawCapability of rawCapabilities) {
    assertAccessType(rawCapability, 'access.capabilities 项');
    if (!capabilities.includes(rawCapability)) capabilities.push(rawCapability);
  }
  if (!capabilities.includes(type)) {
    throw new TypeError(`access.capabilities 必须包含默认类型：${type}`);
  }
  if (input.resolve !== undefined && typeof input.resolve !== 'function') {
    throw new TypeError('access.resolve 必须是函数');
  }
  // async 函数必然返回 Promise，与同步主链路冲突；在声明阶段就拒绝，运行时仍会再校验 thenable。
  if (isAsyncFunction(input.resolve)) {
    throw new TypeError('access.resolve 必须是同步函数，不能是 async 函数');
  }
  if (input.note !== undefined && typeof input.note !== 'string') {
    throw new TypeError('access.note 必须是字符串');
  }

  return Object.freeze({
    ...input,
    type,
    capabilities: Object.freeze(capabilities),
  });
}

const DEFAULT_ACCESS_DECLARATION = defineAccessDeclaration({ type: ACCESS_TYPES.CUSTOM });

// 归一化声明形态：缺省（undefined/null）→ custom；字符串 → { type }；对象 → 校验后冻结。
export function normalizeAccessDeclaration(input) {
  if (input === undefined || input === null) return DEFAULT_ACCESS_DECLARATION;
  if (typeof input === 'string') return defineAccessDeclaration({ type: input });
  return defineAccessDeclaration(input);
}

function isThenable(value) {
  return value !== null
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function';
}

// 同步解析插件默认/当前接入类型。resolve 抛错、返回 Promise 或越界值均抛错，
// 由入站 pipeline 转为 ACCESS_ERROR，不向渠道线程外泄。
export function resolveAccessType(plugin, context = {}) {
  if (!isPlainRecord(plugin)) {
    throw new TypeError('插件必须是对象');
  }
  const declaration = normalizeAccessDeclaration(plugin.access);
  if (declaration.resolve === undefined) return declaration.type;

  const resolved = declaration.resolve(context);
  if (isThenable(resolved)) {
    // 同步主链路不接受 Promise；顺手消化 rejection，避免产生 unhandledRejection。
    try {
      resolved.then(undefined, () => {});
    } catch {
      // 非标准 thenable 的异常不影响后续抛出的同步契约错误
    }
    throw new TypeError('access.resolve 必须同步返回接入类型');
  }
  if (typeof resolved !== 'string' || !declaration.capabilities.includes(resolved)) {
    throw new Error(`access.resolve 返回值不在 capabilities 内：${String(resolved)}`);
  }
  return resolved;
}
