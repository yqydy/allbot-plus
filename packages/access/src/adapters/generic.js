// 通用接入适配器：websocket / cli / sdk / custom 以及后续扩展类型的共享 pass-through 实现。
// 同一实例可绑定多个插件，计数与绑定集合由 defineAccessAdapter 统一维护。
import { assertAdapterType, defineAccessAdapter, isPlainRecord, normalizeHookResult } from '../adapter.js';

export function createGenericAccessAdapter(type, options = {}) {
  assertAdapterType(type);
  const config = options ?? {};
  if (!isPlainRecord(config)) {
    throw new TypeError('createGenericAccessAdapter 的 options 必须是对象');
  }
  if (config.validate !== undefined && typeof config.validate !== 'function') {
    throw new TypeError('createGenericAccessAdapter.validate 必须是函数');
  }
  for (const key of ['attach', 'detach']) {
    if (config[key] !== undefined && typeof config[key] !== 'function') {
      throw new TypeError(`createGenericAccessAdapter.${key} 必须是函数`);
    }
  }

  return defineAccessAdapter({
    type,
    ...(config.apiVersion !== undefined ? { apiVersion: config.apiVersion } : {}),
    ...(config.attach !== undefined ? { attach: config.attach } : {}),
    ...(config.detach !== undefined ? { detach: config.detach } : {}),
    adaptInbound(input) {
      const { plugin, accountId, accessType, draft, now } = input ?? {};
      if (!isPlainRecord(draft)) {
        return { ok: false, problem: 'INVALID_DRAFT' };
      }
      if (config.validate) {
        const checked = normalizeHookResult(
          config.validate({ plugin, accountId, accessType, draft, now }),
          'ACCESS_REJECTED',
        );
        if (!checked.ok) return checked;
      }
      return { ok: true, draft };
    },
  });
}
