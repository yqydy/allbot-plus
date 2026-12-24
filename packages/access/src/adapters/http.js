// HTTP 接入适配器：校验草稿对象与可选的请求级元数据（draft.http），保持 pass-through。
// 不修改草稿协议字段；预留 validateRequest 扩展位（不实现平台鉴权）。
import { ACCESS_TYPES } from '../../../contracts/index.js';
import { defineAccessAdapter, isPlainRecord, normalizeHookResult } from '../adapter.js';

export function createHttpAdapter(options = {}) {
  const config = options ?? {};
  if (!isPlainRecord(config)) {
    throw new TypeError('createHttpAdapter 的 options 必须是对象');
  }
  if (config.validateRequest !== undefined && typeof config.validateRequest !== 'function') {
    throw new TypeError('createHttpAdapter.validateRequest 必须是函数');
  }
  for (const key of ['attach', 'detach']) {
    if (config[key] !== undefined && typeof config[key] !== 'function') {
      throw new TypeError(`createHttpAdapter.${key} 必须是函数`);
    }
  }

  return defineAccessAdapter({
    type: ACCESS_TYPES.HTTP,
    ...(config.apiVersion !== undefined ? { apiVersion: config.apiVersion } : {}),
    ...(config.attach !== undefined ? { attach: config.attach } : {}),
    ...(config.detach !== undefined ? { detach: config.detach } : {}),
    adaptInbound(input) {
      const { plugin, accountId, accessType, draft, now } = input ?? {};
      if (!isPlainRecord(draft)) {
        return { ok: false, problem: 'INVALID_DRAFT' };
      }
      // 预留 HTTP 请求级元数据校验（如 draft.http）：只校验形状，不改写草稿。
      if (draft.http !== undefined && draft.http !== null && !isPlainRecord(draft.http)) {
        return { ok: false, problem: 'INVALID_HTTP_METADATA' };
      }
      if (config.validateRequest) {
        const checked = normalizeHookResult(
          config.validateRequest({ plugin, accountId, accessType, draft, now }),
          'HTTP_REJECTED',
        );
        if (!checked.ok) return checked;
      }
      return { ok: true, draft };
    },
  });
}
