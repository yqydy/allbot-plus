// 接入类型适配层公共入口：注册表、预置共享适配器、同步入站 pipeline 与 RPA 辅助判断。
import { ACCESS_TYPES, resolveAccessType } from '../contracts/index.js';

export { defineAccessAdapter } from './src/adapter.js';
export {
  createAccessAdapterRegistry,
  createDefaultAccessRegistry,
} from './src/registry.js';
export { createHttpAdapter } from './src/adapters/http.js';
export { createWebhookAdapter } from './src/adapters/webhook.js';
export { createGenericAccessAdapter } from './src/adapters/generic.js';
export { createIngressPipeline } from './src/pipeline.js';

// 判断接入类型值或插件（可按 context 动态 resolve）是否走 RPA 路径。
// RPA 是接入方式而非适配器：pipeline 会跳过适配器但照常进入日志层。
export function isRpaAccess(pluginOrType, context = {}) {
  if (typeof pluginOrType === 'string') return pluginOrType === ACCESS_TYPES.RPA;
  if (!pluginOrType || typeof pluginOrType !== 'object') return false;
  if ('access' in pluginOrType) {
    try {
      return resolveAccessType(pluginOrType, context) === ACCESS_TYPES.RPA;
    } catch {
      return false;
    }
  }
  // 兼容直接传入 access 声明对象（如 { type: 'rpa' }）。
  return typeof pluginOrType.type === 'string' && pluginOrType.type === ACCESS_TYPES.RPA;
}
