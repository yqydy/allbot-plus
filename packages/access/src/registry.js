// 接入适配器注册表：按 type 单例注册；同类型插件共享同一个适配器实例。
import { ACCESS_TYPES, normalizeAccessDeclaration } from '../../contracts/index.js';
import { assertAdapter, isPlainRecord } from './adapter.js';
import { createHttpAdapter } from './adapters/http.js';
import { createWebhookAdapter } from './adapters/webhook.js';
import { createGenericAccessAdapter } from './adapters/generic.js';

export function createAccessAdapterRegistry({ adapters = [] } = {}) {
  if (!Array.isArray(adapters)) {
    throw new TypeError('adapters 必须是数组');
  }

  const adaptersByType = new Map();
  const typeBindings = new Map();
  const pluginBindings = new Map();

  function register(adapter) {
    assertAdapter(adapter);
    if (adapter.type === ACCESS_TYPES.RPA) {
      // assertAdapterType 已拒绝 rpa，这里保留显式防线，防止未来绕过工厂的适配器。
      throw new Error('rpa 是接入方式而非适配器类型，永远不注册适配器');
    }
    if (adaptersByType.has(adapter.type)) {
      throw new Error(`适配器类型已注册：${adapter.type}`);
    }
    adaptersByType.set(adapter.type, adapter);
    typeBindings.set(adapter.type, new Set());
    return adapter;
  }

  for (const adapter of adapters) register(adapter);

  function get(type) {
    return adaptersByType.get(type) ?? null;
  }

  function has(type) {
    return adaptersByType.has(type);
  }

  function types() {
    return [...adaptersByType.keys()];
  }

  function entries() {
    return [...adaptersByType.entries()];
  }

  // 按插件声明的默认 access.type 绑定；动态 resolve 只影响单条消息的路由。
  // rpa 是接入方式而非适配器类型，不绑定、返回 null。
  function bindPlugin(plugin) {
    if (!isPlainRecord(plugin)) {
      throw new TypeError('bindPlugin(plugin) 需要插件对象');
    }
    const declaration = normalizeAccessDeclaration(plugin.access);
    const type = declaration.type;

    const boundType = pluginBindings.get(plugin);
    if (type === ACCESS_TYPES.RPA) {
      if (boundType !== undefined) detachPlugin(plugin);
      return null;
    }

    const adapter = adaptersByType.get(type);
    if (!adapter) {
      const error = new Error(`接入类型没有可用适配器：${type}`);
      error.code = 'NO_ACCESS_ADAPTER';
      throw error;
    }
    if (boundType === type) return adapter;
    if (boundType !== undefined) detachPlugin(plugin);

    const boundSet = typeBindings.get(type);
    boundSet.add(plugin);
    if (typeof adapter.attach === 'function') {
      try {
        adapter.attach(plugin);
      } catch (error) {
        boundSet.delete(plugin);
        throw error;
      }
    }
    pluginBindings.set(plugin, type);
    return adapter;
  }

  function detachPlugin(plugin) {
    if (!isPlainRecord(plugin)) return [];
    const type = pluginBindings.get(plugin);
    if (type === undefined) return [];
    pluginBindings.delete(plugin);
    typeBindings.get(type)?.delete(plugin);
    const adapter = adaptersByType.get(type);
    if (adapter && typeof adapter.detach === 'function') {
      adapter.detach(plugin);
    }
    return [type];
  }

  function boundPlugins(type) {
    const set = typeBindings.get(type);
    return set ? [...set] : [];
  }

  return {
    register,
    get,
    has,
    types,
    entries,
    bindPlugin,
    detachPlugin,
    boundPlugins,
  };
}

// 默认注册表预注册六种内置适配器类型；rpa 永不注册适配器。
export function createDefaultAccessRegistry() {
  return createAccessAdapterRegistry({
    adapters: [
      createHttpAdapter(),
      createWebhookAdapter(),
      createGenericAccessAdapter(ACCESS_TYPES.WEBSOCKET),
      createGenericAccessAdapter(ACCESS_TYPES.CLI),
      createGenericAccessAdapter(ACCESS_TYPES.SDK),
      createGenericAccessAdapter(ACCESS_TYPES.CUSTOM),
    ],
  });
}
