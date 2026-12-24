// Webhook 接入适配器：校验回调草稿对象与可选回调信封元数据（draft.webhook），保持 pass-through。
// 不修改草稿协议字段；预留 verify 验签扩展位（平台验签仍在插件内）。
import { ACCESS_TYPES } from '../../../contracts/index.js';
import { defineAccessAdapter, isPlainRecord, normalizeHookResult } from '../adapter.js';

export function createWebhookAdapter(options = {}) {
  const config = options ?? {};
  if (!isPlainRecord(config)) {
    throw new TypeError('createWebhookAdapter 的 options 必须是对象');
  }
  if (config.verify !== undefined && typeof config.verify !== 'function') {
    throw new TypeError('createWebhookAdapter.verify 必须是函数');
  }
  for (const key of ['attach', 'detach']) {
    if (config[key] !== undefined && typeof config[key] !== 'function') {
      throw new TypeError(`createWebhookAdapter.${key} 必须是函数`);
    }
  }

  return defineAccessAdapter({
    type: ACCESS_TYPES.WEBHOOK,
    ...(config.apiVersion !== undefined ? { apiVersion: config.apiVersion } : {}),
    ...(config.attach !== undefined ? { attach: config.attach } : {}),
    ...(config.detach !== undefined ? { detach: config.detach } : {}),
    adaptInbound(input) {
      const { plugin, accountId, accessType, draft, now } = input ?? {};
      if (!isPlainRecord(draft)) {
        return { ok: false, problem: 'INVALID_DRAFT' };
      }
      // 预留回调信封元数据校验（如 draft.webhook）：只校验形状，不改写草稿。
      if (draft.webhook !== undefined && draft.webhook !== null && !isPlainRecord(draft.webhook)) {
        return { ok: false, problem: 'INVALID_WEBHOOK_METADATA' };
      }
      if (config.verify) {
        const checked = normalizeHookResult(
          config.verify({ plugin, accountId, accessType, draft, now }),
          'WEBHOOK_REJECTED',
        );
        if (!checked.ok) return checked;
      }
      return { ok: true, draft };
    },
  });
}
