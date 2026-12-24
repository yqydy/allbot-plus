// 适配器工厂与公共校验：统一维护共享实例的绑定插件集合、attach/detach 钩子与调用计数。
import { ACCESS_TYPES, PLUGIN_API_VERSION } from '../../contracts/index.js';

export const ACCESS_TYPE_PATTERN = /^[a-z][a-z0-9_-]*$/;

export function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function assertAdapterType(type, label = 'adapter.type') {
  if (typeof type !== 'string' || !ACCESS_TYPE_PATTERN.test(type)) {
    throw new TypeError(`${label} 非法：必须是匹配 [a-z][a-z0-9_-]* 的字符串`);
  }
  if (type === ACCESS_TYPES.RPA) {
    throw new Error('rpa 是接入方式而非适配器类型，永远不注册适配器');
  }
}

export function assertAdapter(adapter) {
  if (!isPlainRecord(adapter)) {
    throw new TypeError('适配器必须是对象');
  }
  assertAdapterType(adapter.type);
  if (typeof adapter.adaptInbound !== 'function') {
    throw new TypeError(`适配器 ${adapter.type} 缺少 adaptInbound 函数`);
  }
  if (adapter.apiVersion !== undefined
    && (typeof adapter.apiVersion !== 'string' || adapter.apiVersion === '')) {
    throw new TypeError(`适配器 ${adapter.type} 的 apiVersion 必须是非空字符串`);
  }
  return adapter;
}

// 把扩展校验钩子的返回值归一化为适配器结果；无法识别的返回值直接抛错，由 pipeline 转 ACCESS_ERROR。
export function normalizeHookResult(result, fallbackProblem) {
  if (result === undefined || result === true) return { ok: true };
  if (result === false) return { ok: false, problem: fallbackProblem };
  if (typeof result === 'string') {
    return { ok: false, problem: result === '' ? fallbackProblem : result };
  }
  if (result !== null
    && (typeof result === 'object' || typeof result === 'function')
    && typeof result.then === 'function') {
    // 扩展钩子也必须同步；吞掉可能的 rejection，避免产生 unhandledRejection。
    try {
      result.then(undefined, () => {});
    } catch {
      // 非标准 thenable 忽略
    }
    throw new TypeError('适配器扩展校验必须同步返回');
  }
  if (isPlainRecord(result)) {
    if (result.ok === true) return { ok: true };
    if (result.ok === false) {
      const problem = typeof result.problem === 'string' && result.problem !== ''
        ? result.problem
        : fallbackProblem;
      return { ok: false, problem };
    }
  }
  throw new TypeError('适配器扩展校验返回值非法：应为 boolean、字符串或 { ok, problem }');
}

// 适配器工厂：所有由本工厂创建的适配器都共享同一套绑定集合/调用计数语义，
// 可选的 attach/detach 钩子用于插件注册/卸载时的额外处理。
export function defineAccessAdapter(spec) {
  if (!isPlainRecord(spec)) {
    throw new TypeError('适配器定义必须是对象');
  }
  assertAdapterType(spec.type);
  if (typeof spec.adaptInbound !== 'function') {
    throw new TypeError(`适配器 ${spec.type} 缺少 adaptInbound 函数`);
  }
  if (spec.apiVersion !== undefined
    && (typeof spec.apiVersion !== 'string' || spec.apiVersion === '')) {
    throw new TypeError(`适配器 ${spec.type} 的 apiVersion 必须是非空字符串`);
  }
  for (const key of ['attach', 'detach']) {
    if (spec[key] !== undefined && typeof spec[key] !== 'function') {
      throw new TypeError(`适配器 ${spec.type} 的 ${key} 必须是函数`);
    }
  }

  const { type } = spec;
  const apiVersion = spec.apiVersion ?? PLUGIN_API_VERSION;
  const attachHook = spec.attach;
  const detachHook = spec.detach;
  const adaptHook = spec.adaptInbound;
  const attached = new Set();
  let calls = 0;

  const adapter = {
    type,
    apiVersion,
    attach(plugin) {
      if (!isPlainRecord(plugin)) {
        throw new TypeError('attach(plugin) 需要插件对象');
      }
      if (attached.has(plugin)) return adapter;
      attached.add(plugin);
      if (attachHook) {
        try {
          attachHook.call(adapter, plugin);
        } catch (error) {
          // 钩子失败时回滚绑定集合，避免共享适配器留下半绑定状态。
          attached.delete(plugin);
          throw error;
        }
      }
      return adapter;
    },
    detach(plugin) {
      const existed = attached.delete(plugin);
      if (existed && detachHook) detachHook.call(adapter, plugin);
      return adapter;
    },
    adaptInbound(input) {
      calls += 1;
      return adaptHook.call(adapter, input);
    },
    get attached() {
      return [...attached];
    },
    get attachedCount() {
      return attached.size;
    },
    get calls() {
      return calls;
    },
    get adaptCalls() {
      return calls;
    },
    stats() {
      return { type, calls, attached: attached.size };
    },
    resetStats() {
      calls = 0;
    },
  };
  return adapter;
}
