// 微博网页版账号状态/描述/登录结果：纯逻辑，不写真实配置、不返回凭据。
export const WEIBO_WEB_CONFIG_PATH = Object.freeze(['weibo', 'web', 'accounts']);
export const DEFAULT_SOURCE = '209678993';
export const DEFAULT_API_ORIGIN = 'https://api.weibo.com';
export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function cookieOf(account) {
  const value = account?.cookie ?? account?.cookies;
  if (typeof value === 'string') {
    return value.trim().replace(/^cookie:\s*/i, '');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([name, item]) => typeof name === 'string' && name !== '' && item !== undefined && item !== null)
      .map(([name, item]) => `${name}=${item}`)
      .join('; ');
  }
  return '';
}

function originOf(account) {
  return String(account?.apiOrigin ?? DEFAULT_API_ORIGIN).replace(/\/+$/, '');
}

function timeoutSignal(timeoutMs) {
  return AbortSignal.timeout(timeoutMs);
}

// 6 秒内快速判断：online / expired / offline / unknown。
// 不复用 client 的续期逻辑；登录态检测失败就是失败，不能在页面里卡住。
export async function probeAccount(account, {
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
} = {}) {
  const cookie = cookieOf(account);
  if (cookie === '') {
    return { state: 'offline', detail: '未配置 Cookie，请先登录' };
  }

  const origin = originOf(account);
  const source = account?.source ?? DEFAULT_SOURCE;
  let response;
  try {
    response = await fetchImpl(
      `${origin}/webim/query_primary_info.json?source=${encodeURIComponent(source)}`,
      {
        headers: {
          Cookie: cookie,
          Referer: `${origin}/chat`,
          'X-Requested-With': 'XMLHttpRequest',
          'User-Agent': account?.userAgent ?? DEFAULT_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
        },
        redirect: 'manual',
        signal: timeoutSignal(timeoutMs),
      },
    );
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      state: 'unknown',
      detail: timedOut ? '登录态检测超时' : '登录态检测失败',
    };
  }

  const status = Number(response?.status ?? 0);
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    return { state: 'expired', detail: 'Cookie 已失效，请重新登录' };
  }
  if (!response?.ok) {
    return { state: 'unknown', detail: `登录态检测接口 HTTP ${status}` };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    return { state: 'unknown', detail: '登录态检测接口返回非 JSON' };
  }

  if (Number(data?.error_code) === 21301) {
    return { state: 'expired', detail: 'Cookie 已失效，请重新登录' };
  }
  if (data?.error_code) {
    return { state: 'unknown', detail: `登录态检测接口错误 ${data.error_code}` };
  }

  const profile = data?.profile ?? data?.data?.profile;
  if (!profile || profile.id === undefined || profile.id === null) {
    return { state: 'expired', detail: 'Cookie 已失效（接口没有返回登录账号）' };
  }
  return {
    state: 'online',
    detail: `已登录：${profile.screen_name || '微博用户'} (uid ${profile.id})`,
    profile: {
      id: String(profile.id),
      name: String(profile.screen_name ?? ''),
    },
  };
}

// describe 只返回页面可展示的字段；cookie 永远不在这里出现。
export function describeAccount(account, info = null) {
  const id = String(account?.id ?? '');
  const label = account?.label ?? info?.name ?? '微博好友私信';
  const uid = info?.uid ?? account?.uid;
  const name = info?.name ?? account?.label;
  const detail = uid
    ? `${name && name !== label ? `${name} · ` : ''}uid ${uid}`
    : '未检测到登录账号';
  return { id, label: String(label), detail };
}

export function buildLoginAccount({
  accountId,
  cookie,
  profile,
  source = DEFAULT_SOURCE,
}) {
  return {
    id: String(accountId),
    ...(profile?.name ? { label: profile.name } : {}),
    cookie,
    uid: String(profile.id),
    pollSeconds: 20,
    includeSelf: false,
    source,
  };
}

export function chooseAccountId({
  requestedId = null,
  existingIds = [],
  uid,
} = {}) {
  if (requestedId) return requestedId;
  const base = 'weibo-friends';
  if (!existingIds.includes(base)) return base;
  const withUid = `${base}-${uid}`;
  if (!existingIds.includes(withUid)) return withUid;
  let index = 2;
  while (existingIds.includes(`${withUid}-${index}`)) index += 1;
  return `${withUid}-${index}`;
}
