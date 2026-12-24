// 以生产构建产物方式托管统一控制台 UI（替代 Vite dev server）。
//
//   node scripts/ui-static-server.mjs
//
// 环境变量：
//   UI_STATIC_PORT   监听端口，默认 6178（与 Vite dev 相同，便于沿用旧地址）
//   UI_STATIC_HOST   监听地址，默认 127.0.0.1
//   UI_DIST_DIR      产物目录，默认 <repo>/ui/dist-standalone
//   ADAPTER_ORIGIN   BFF 地址，默认 http://127.0.0.1:6180
//
// 行为与 vite.standalone.config.ts 的 server.proxy 保持一致：/api、/auth、
// /enterprise/api、/cable 全部转发给适配层，其余路径走静态文件，找不到则回退 index.html。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(
  process.env.UI_DIST_DIR || path.join(HERE, '..', 'ui', 'dist-standalone')
);
const ADAPTER = new URL(process.env.ADAPTER_ORIGIN || 'http://127.0.0.1:6180');
const PORT = Number(process.env.UI_STATIC_PORT || 6178);
const HOST = process.env.UI_STATIC_HOST || '127.0.0.1';
const PROXY_PREFIXES = ['/api', '/auth', '/enterprise/api', '/cable'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
};

if (!fs.existsSync(path.join(ROOT, 'index.html'))) {
  console.error(
    `[ui-static] 找不到构建产物：${ROOT}\n` +
      '  先执行：cd ui && node node_modules\\vite\\bin\\vite.js build --config vite.standalone.config.ts --outDir dist-standalone'
  );
  process.exit(1);
}

function sendFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const isHashedAsset = filePath.includes(`${path.sep}assets${path.sep}`);
  const headers = {
    'content-type': MIME[ext] || 'application/octet-stream',
    // 带哈希的产物可以长缓存；index.html 必须每次回源，否则发版后用户会拿到旧壳。
    'cache-control': isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

function proxy(req, res) {
  const opts = {
    hostname: ADAPTER.hostname,
    port: ADAPTER.port || 80,
    path: req.url,
    method: req.method,
    headers: { ...req.headers, host: ADAPTER.host },
  };
  const upstream = http.request(opts, up => {
    const headers = { ...up.headers };
    // 上游已经压过/定长；交给 Node 重新算长度，避免与 chunked 冲突。
    delete headers['transfer-encoding'];
    res.writeHead(up.statusCode || 502, headers);
    up.pipe(res);
  });
  upstream.on('error', err => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    }
    res.end(
      JSON.stringify({
        error: 'ADAPTER_UNAVAILABLE',
        message: `适配层 ${ADAPTER.origin} 不可用：${err.message}`,
      })
    );
  });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  } catch {
    res.writeHead(400).end('bad request');
    return;
  }

  if (PROXY_PREFIXES.some(p => pathname === p || pathname.startsWith(`${p}/`))) {
    return proxy(req, res);
  }

  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.join(ROOT, path.normalize(rel));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.stat(filePath, (err, st) => {
    if (!err && st.isFile()) {
      sendFile(res, filePath);
      return;
    }
    // 带扩展名的路径按静态资源处理：缺文件就 404，不能回退成 HTML，
    // 否则浏览器会把 index.html 当脚本/图片加载（历史上就是这类 MIME 报错的来源）。
    if (path.extname(rel)) {
      res
        .writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        .end(`not found: /${rel}`);
      return;
    }
    // SPA 路由回退：/app/accounts/1/console/... 都交给 index.html
    const index = path.join(ROOT, 'index.html');
    fs.stat(index, (e2, s2) => {
      if (!e2 && s2.isFile()) sendFile(res, index);
      else res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[ui-static] ${ROOT}`);
  console.log(`[ui-static] listening on http://${HOST}:${PORT}  (BFF → ${ADAPTER.origin})`);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
