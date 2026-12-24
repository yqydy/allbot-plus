// 静态文件：固定映射，不做请求路径拼接。
import { createReadStream, statSync } from 'node:fs';
import { join } from 'node:path';

const CSP = "default-src 'self'; img-src 'self' data: blob: https: http:; media-src 'self' blob: https: http:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

const DEFAULT_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/reset-password', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/directory-state.js', ['directory-state.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/assets/login-scene.webp', ['assets/login-scene.webp', 'image/webp']],
  ['/assets/inbox-scene.webp', ['assets/inbox-scene.webp', 'image/webp']],
]);

const BASE_HEADERS = {
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'content-security-policy': CSP,
};

export function createStaticHandler({ publicDir, files = DEFAULT_FILES } = {}) {
  if (!publicDir) throw new Error('createStaticHandler 需要 publicDir');

  return {
    handle(req, res, pathname) {
      const entry = files.get(pathname);
      if (!entry) return false;

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...BASE_HEADERS, allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
        res.end('方法不允许');
        return true;
      }

      const [file, contentType] = entry;
      const fullPath = join(publicDir, file);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        res.writeHead(404, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
        res.end('文件不存在');
        return true;
      }
      if (!stat.isFile()) {
        res.writeHead(404, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
        res.end('文件不存在');
        return true;
      }

      res.writeHead(200, {
        ...BASE_HEADERS,
        'content-type': contentType,
        'content-length': stat.size,
      });
      if (req.method === 'HEAD') {
        res.end();
        return true;
      }

      const stream = createReadStream(fullPath);
      stream.on('error', () => {
        try {
          res.destroy();
        } catch {
          // 响应可能已结束
        }
      });
      stream.pipe(res);
      return true;
    },
  };
}
