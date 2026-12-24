// 微博网页版登录辅助的纯函数：Cookie 过滤与配置合并。
// 浏览器/HTTP 操作在 scripts/weibo-web-login.mjs，这里只做可单测的逻辑。

function normalizedDomain(domain) {
  return String(domain ?? '').trim().replace(/^\./, '').toLowerCase();
}

export function cookieAppliesToHost(cookie, host = 'api.weibo.com') {
  const domain = normalizedDomain(cookie?.domain);
  if (domain === '') return false;
  const target = String(host ?? '').trim().toLowerCase();
  return target === domain || target.endsWith(`.${domain}`);
}

function domainRank(cookie, host) {
  const domain = normalizedDomain(cookie?.domain);
  const target = String(host ?? '').toLowerCase();
  if (domain === target) return 3;
  if (target.endsWith(`.${domain}`)) return 2;
  return 1;
}

function isExpired(cookie, now) {
  const expires = Number(cookie?.expires);
  if (!Number.isFinite(expires) || expires <= 0) return false;
  return expires * 1000 <= now;
}

// 构造发送给 api.weibo.com 的 Cookie 头：只保留对该域名有效的 Cookie，
// 同名时优先更具体的域名/更长的 path；绝不把 m.weibo.cn 的 Cookie 混进来。
export function cookieHeaderFromJar(cookies, {
  host = 'api.weibo.com',
  now = Date.now,
} = {}) {
  const sorted = (Array.isArray(cookies) ? cookies : [])
    .filter((cookie) => cookie && typeof cookie.name === 'string' && cookie.name !== '')
    .filter((cookie) => cookieAppliesToHost(cookie, host))
    .filter((cookie) => !isExpired(cookie, now()))
    .sort((left, right) => {
      const rank = domainRank(right, host) - domainRank(left, host);
      if (rank !== 0) return rank;
      const domain = normalizedDomain(right.domain).length - normalizedDomain(left.domain).length;
      if (domain !== 0) return domain;
      return String(right.path ?? '').length - String(left.path ?? '').length;
    });

  const jar = new Map();
  for (const cookie of sorted) {
    if (jar.has(cookie.name)) continue;
    jar.set(cookie.name, String(cookie.value ?? ''));
  }
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

export function cookieNames(header) {
  return String(header ?? '')
    .split(';')
    .map((part) => part.split('=')[0].trim())
    .filter((name) => name !== '');
}

// 把登录得到的 Cookie/uid 合并进 allbot.config.json 的结构；保留其他渠道配置。
export function mergeWeiboWebAccount(config, {
  id = 'weibo-friends',
  cookie,
  uid,
} = {}) {
  const next = JSON.parse(JSON.stringify(config ?? {}));
  if (!next.weibo || typeof next.weibo !== 'object' || Array.isArray(next.weibo)) {
    next.weibo = {};
  }
  if (!next.weibo.web || typeof next.weibo.web !== 'object' || Array.isArray(next.weibo.web)) {
    next.weibo.web = {};
  }
  if (!Array.isArray(next.weibo.web.accounts)) next.weibo.web.accounts = [];

  let account = next.weibo.web.accounts.find((item) => item && item.id === id);
  if (!account) {
    account = { id };
    next.weibo.web.accounts.push(account);
  }
  if (typeof cookie === 'string' && cookie !== '') account.cookie = cookie;
  if (uid !== undefined && uid !== null && String(uid) !== '') account.uid = String(uid);
  if (account.pollSeconds === undefined) account.pollSeconds = 20;
  return next;
}
