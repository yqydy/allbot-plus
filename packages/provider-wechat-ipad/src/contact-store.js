// 从网关 SQLite 的 mod_contact_db 读取联系人/群名称。
// 只读打开，名称优先级：备注 > 昵称 > 别名；拿不到返回 null，不伪造。
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const cache = new Map();
// 联系人/群名会变：缓存必须有上限，否则进程内永远显示旧昵称。
const CACHE_TTL_MS = 10 * 60 * 1000;

function pickName(data) {
  if (!data || typeof data !== 'object') return null;
  const candidates = [data?.remark?.str, data?.nickName?.str, data?.alias];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return null;
}

export function readContactName(dbPath, nativeId) {
  const path = String(dbPath ?? '');
  const id = String(nativeId ?? '').trim();
  if (path === '' || id === '') return null;

  const key = `${path}|${id}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.name;

  let name = null;
  try {
    if (!existsSync(path)) {
      cache.set(key, { name: null, at: Date.now() });
      return null;
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const row = db.prepare('SELECT data FROM mod_contact_db WHERE user_name = ? LIMIT 1').get(id);
      if (row?.data) {
        try {
          name = pickName(JSON.parse(String(row.data)));
        } catch {
          name = null;
        }
      }
    } finally {
      db.close();
    }
  } catch {
    name = null;
  }

  cache.set(key, { name, at: Date.now() });
  return name;
}

export function clearContactCache() {
  cache.clear();
}
