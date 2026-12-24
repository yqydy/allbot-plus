#!/usr/bin/env node
// 出站对端捕获服务（测试用，非产品代码）。
//
// AllBot 的 x-local 渠道在 runtime/allbot.config.json 里配置了
// `replyUrl: http://127.0.0.1:8791/reply`；C3（页面回复）与 A2（AI 自动回复）
// 断言「对端收到文本」时读的就是本服务写的 jsonl。
//
// 上一轮验收时由 lead 手工起过同名服务；feat/fidelity 环境重建后 8791 未启动，
// 导致 C3/A2 误报失败。本脚本把它固化成可复现的测试夹具：
//
//   node tests/e2e/lib/peer-8791.mjs
//   # 或后台：Start-Process node ... -ArgumentList 'tests/e2e/lib/peer-8791.mjs'
//
// 只监听 127.0.0.1，只写日志文件，不碰产品数据。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const PORT = Number(process.env.E2E_PEER_PORT || 8791);
const HOST = process.env.E2E_PEER_HOST || '127.0.0.1';
const LOG = process.env.E2E_PEER_LOG || path.join(ROOT, 'logs', 'peer-8791.jsonl');

fs.mkdirSync(path.dirname(LOG), { recursive: true });

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'e2e-peer-8791' }));
      return;
    }
    const entry = { at: new Date().toISOString(), method: req.method, url: req.url, body };
    try {
      fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (error) {
      console.error(`[peer-8791] 写日志失败：${error?.message ?? error}`);
    }
    console.log(`[peer-8791] ${entry.method} ${entry.url} ${body.slice(0, 120)}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[peer-8791] listening on http://${HOST}:${PORT} → ${LOG}`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
