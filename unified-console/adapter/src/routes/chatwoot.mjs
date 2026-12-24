// 路由模块入口（server.mjs 扫描 adapter/src/routes/*.mjs）。
// 实现放 adapter/src/chatwoot/routes.mjs，这里只做注册转发。
export { name, register } from '../chatwoot/routes.mjs';