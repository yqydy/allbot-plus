// 假插件 fixture：只依赖 packages/contracts 的公共契约，不 import packages/access 的任何适配器实现。
// 测试会静态扫描本文件的 import，确保插件侧不依赖具体适配器。
import { ACCESS_TYPES, defineAccessDeclaration } from '../../../contracts/index.js';

export function createFakePlugin(id, access) {
  return {
    id,
    platform: 'fake',
    way: 'protocol',
    ...(access === undefined ? {} : { access }),
  };
}

export function createHttpPlugin(id) {
  return createFakePlugin(
    id,
    defineAccessDeclaration({ type: ACCESS_TYPES.HTTP, capabilities: [ACCESS_TYPES.HTTP] }),
  );
}

export function createWebhookPlugin(id) {
  return createFakePlugin(
    id,
    defineAccessDeclaration({ type: ACCESS_TYPES.WEBHOOK, capabilities: [ACCESS_TYPES.WEBHOOK] }),
  );
}

export function createRpaPlugin(id) {
  return createFakePlugin(
    id,
    defineAccessDeclaration({ type: ACCESS_TYPES.RPA, capabilities: [ACCESS_TYPES.RPA] }),
  );
}

// 可扩展声明：默认一种接入类型，resolve 可按账号/消息切换（包括 RPA）。
export function createCapabilityPlugin(id, options = {}) {
  const {
    defaultType = ACCESS_TYPES.HTTP,
    capabilities = [ACCESS_TYPES.HTTP, ACCESS_TYPES.RPA],
    resolve,
  } = options;
  const declaration = { type: defaultType, capabilities };
  if (resolve !== undefined) declaration.resolve = resolve;
  return createFakePlugin(id, defineAccessDeclaration(declaration));
}
