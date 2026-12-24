// 闲鱼入站兜底：catbus 0.3.0 的 msg listen 只输出带正文的推送，真实新消息先到的
// contentType:8 sessionArouse 会被跳过。这里用 catbus 的登录态调 session.sync 发现会话，
// 再用 catbus msg history 拉正文；只读、不改 catbus、不保存 Cookie。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const H5API = 'https://h5api.m.goofish.com/h5';
const APP_KEY = '34839810';
export const IM_APP_KEY = '444e9908a51d1cb236a27862abc769c9';
const SESSION_API = 'mtop.taobao.idlemessage.pc.session.sync';
const SESSION_TYPES = '[1]';
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

function defaultCredentialPath(account = {}) {
  const name = account.account ?? account.id ?? 'default';
  const home = process.env.CATBUS_HOME || homedir();
  const base = process.env.CATBUS_HOME ? home : join(home, '.catbus');
  return join(base, 'auth', 'xianyu', 'web', `${name}.json`);
}

export function loadCredential(account = {}) {
  if (account.cookie) {
    const cookies = cookiesFromString(account.cookie);
    return {
      cookies,
      selfId: String(account.selfId ?? cookies.find((cookie) => cookie.name === 'unb')?.value ?? ''),
      deviceId: String(account.deviceId ?? ''),
    };
  }
  return credentialFromFile(account.credentialPath ?? defaultCredentialPath(account));
}

function credentialFromFile(path) {
  const credential = JSON.parse(readFileSync(path, 'utf8'));
  const cookies = credential?.scopes?.main?.cookies;
  if (!Array.isArray(cookies)) throw new Error(`catbus 登录态里没有 cookies：${path}`);
  return {
    cookies: cookies
      .filter((cookie) => cookie && typeof cookie.name === 'string' && typeof cookie.value === 'string')
      .map((cookie) => ({ name: cookie.name, value: cookie.value })),
    selfId: String(credential?.user?.id ?? ''),
    deviceId: String(credential?.device?.device_id ?? ''),
  };
}

function cookiesFromString(value) {
  return String(value)
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf('=');
      return index > 0 ? { name: part.slice(0, index), value: part.slice(index + 1) } : null;
    })
    .filter(Boolean);
}

export function cookieHeader(cookies) {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

function mtopToken(cookies) {
  const cookie = cookies.find((item) => item.name === '_m_h5_tk');
  if (!cookie) throw new Error('catbus 登录态里没有 _m_h5_tk，无法调用 mtop');
  return String(cookie.value).split('_')[0];
}

function isTokenError(body) {
  const ret = Array.isArray(body?.ret) ? body.ret.join(' ') : String(body?.ret ?? '');
  return /TOKEN_EXOIRED|TOKEN_EMPTY|ILLEGAL_ACCESS|令牌过期|令牌为空/i.test(ret);
}

function assertMtopOk(body, api = 'mtop') {
  const ret = Array.isArray(body?.ret) ? body.ret : [];
  const first = String(ret[0] ?? '');
  if (!first.startsWith('SUCCESS')) {
    throw new Error(`${api} 失败：${ret.join('; ') || 'empty ret'}`);
  }
}

async function mtopRequest({ api, version, data, cookies, fetchImpl, spmCnt = 'a21ybx.im.0.0' }) {
  const t = String(Date.now());
  const sign = createHash('md5').update(`${mtopToken(cookies)}&${t}&${APP_KEY}&${data}`).digest('hex');
  const query = new URLSearchParams({
    jsv: '2.7.2',
    appKey: APP_KEY,
    t,
    sign,
    v: version,
    type: 'originaljson',
    accountSite: 'xianyu',
    dataType: 'json',
    timeout: '20000',
    api,
    sessionOption: 'AutoLoginOnly',
    spm_cnt: spmCnt,
  });
  const response = await fetchImpl(`${H5API}/${api}/${version}/?${query}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(cookies),
      'user-agent': UA,
      origin: 'https://www.goofish.com',
      referer: 'https://www.goofish.com/',
    },
    body: `data=${encodeURIComponent(data)}`,
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${api} 返回非 JSON：HTTP ${response.status}`);
  }
  if (isTokenError(body)) {
    const error = new Error(`${api} token 过期`);
    error.code = 'TOKEN_EXPIRED';
    throw error;
  }
  assertMtopOk(body, api);
  return body.data ?? {};
}

export async function loginToken(cookies, deviceId, fetchImpl) {
  const data = JSON.stringify({ appKey: IM_APP_KEY, deviceId });
  const result = await mtopRequest({
    api: 'mtop.taobao.idlemessage.pc.login.token',
    version: '1.0',
    data,
    cookies,
    fetchImpl,
  });
  return String(result.accessToken ?? '');
}

async function sessionSync(cookies, fetchImpl) {
  const data = JSON.stringify({
    sessionTypes: SESSION_TYPES,
    fetchNum: 100,
    sortIndex: null,
    sessionId: null,
  });
  return mtopRequest({ api: SESSION_API, version: '3.0', data, cookies, fetchImpl });
}

function sessionsOf(data) {
  const list = data?.sessions ?? data?.sessionList ?? data?.sessionModels ?? [];
  return Array.isArray(list) ? list : [];
}

function sessionIdOf(item) {
  return String(item?.session?.sessionId ?? item?.sessionId ?? item?.cid ?? '');
}

function lastMsgTimeOf(item) {
  // 现行 session.sync 返回：item.message.summary.ts（毫秒）。
  const value = item?.message?.summary?.ts
    ?? item?.session?.lastMsgTime
    ?? item?.lastMsgTime
    ?? item?.modifyTime
    ?? 0;
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function messageTime(message) {
  const value = message?.created_at ?? message?.timestamp ?? message?.createdAt;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}


// 返回 null 表示没有可用登录态；有登录态时返回 { start, stop }。
export function createXianyuPoller({
  client,
  account = {},
  fetchImpl = globalThis.fetch,
  intervalMs = 5000,
  limit = 20,
  onDraft,
  signal,
  logger = console,
} = {}) {
  let initial;
  try {
    initial = loadCredential(account);
  } catch {
    return null;
  }
  const selfId = String(account.selfId ?? initial.selfId ?? '');

  const seenTime = new Map();
  const watched = new Set();
  const pinned = new Set((account.watchConversations ?? []).map(String).filter(Boolean));
  const pinnedLast = new Map();
  // 首次基线默认从“现在”开始；account.lookbackMs 可回看一小段时间，用于首次接入补最近消息。
  const startedAt = Date.now() - Math.max(0, Number(account.lookbackMs) || 0);
  for (const sessionId of pinned) seenTime.set(sessionId, startedAt);
  let baseline = true;
  let announced = false;
  let stopped = false;
  let timer = null;
  let wakeUp = null;
  let blockedUntil = 0;

  function waitForNext(ms) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        if (wakeUp === done) wakeUp = null;
        resolve();
      };
      timer = setTimeout(done, ms);
      wakeUp = done;
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  function enterRiskBackoff(message) {
    blockedUntil = Date.now() + 5 * 60 * 1000;
    logger.warn?.(`[xianyu] 触发风控，暂停 5 分钟：${message}`);
  }

  async function poll() {
    if (Date.now() < blockedUntil) return;
    let cookies;
    try {
      cookies = loadCredential(account).cookies;
    } catch {
      return;
    }
    let data;
    try {
      data = await sessionSync(cookies, fetchImpl);
    } catch (error) {
      if (error.code === 'TOKEN_EXPIRED' && !account.cookie) {
        // catbus 的 msg history 会刷新 _m_h5_tk；下一次轮询重新读登录态即可。
        return;
      }
      if (/FAIL_SYS_USER_VALIDATE|RISK_CONTROL|RGV587/.test(error.message)) {
        enterRiskBackoff(error.message);
        return;
      }
      logger.warn?.(`[xianyu] session.sync 失败：${error.message}`);
      return;
    }

    const sessions = sessionsOf(data);
    if (!announced) {
      announced = true;
      logger.warn?.(`[xianyu] 入站轮询已启动（session.sync 返回 ${sessions.length} 个会话）`);
    }

    const targets = sessions.filter((item) => {
      // 1 = 单聊；系统通知（sessionType 3）等不进入收件箱。
      const sessionType = Number(item?.session?.sessionType ?? item?.sessionType ?? 1);
      return sessionType === 1 && sessionIdOf(item);
    });
    const known = new Set(targets.map(sessionIdOf));
    for (const sessionId of pinned) {
      if (!known.has(sessionId)) {
        targets.push({ session: { sessionId, sessionType: 1 }, _pinned: true });
      }
    }
    for (const sessionId of watched) {
      if (!known.has(sessionId)) {
        targets.push({ session: { sessionId, sessionType: 1 }, _watched: true });
      }
    }

    for (const item of targets) {
      const sessionId = sessionIdOf(item);
      if (!sessionId) continue;
      const isPinned = Boolean(item._pinned);
      const isWatched = Boolean(item._watched);
      const latest = isPinned || isWatched ? Infinity : lastMsgTimeOf(item);
      const previous = seenTime.get(sessionId);

      if (baseline) {
        // 首轮只建基线：从本次启动时间开始算新消息，不把历史全部灌进收件箱。
        seenTime.set(sessionId, startedAt);
        continue;
      }
      const since = previous ?? startedAt;
      if (!isWatched && !isPinned && latest <= since) continue;
      if (isPinned) {
        // 固定会话低频补拉；实时唤醒失效时兜底，默认 30 秒一次。
        const last = pinnedLast.get(sessionId) ?? 0;
        if (Date.now() - last < (Number(account.pinnedPollMs) || 30_000)) continue;
        pinnedLast.set(sessionId, Date.now());
      }

      const result = await client.history(sessionId, { limit, signal });
      if (!result?.ok) {
        if (/RISK_CONTROL|FAIL_SYS_USER_VALIDATE|RGV587/.test(result?.error ?? '')) {
          enterRiskBackoff(result.error);
          continue;
        }
        logger.warn?.(`[xianyu] 历史拉取失败（${sessionId}）：${result?.error ?? 'unknown'}`);
        continue;
      }
      let newest = since;
      for (const message of result.messages) {
        // 历史接口也包含自己发的消息：标成 outbound 入库，这样页面能看到完整会话；
        // 不能当成 inbound，否则会被误判为对方发来。
        if (selfId && String(message.from?.id ?? '') === selfId) message.is_self = true;
        const time = messageTime(message);
        if (time > since) {
          onDraft?.(message);
          newest = Math.max(newest, time);
        }
      }
      // 历史还没追上时保留旧基线，下一轮继续拉。
      if (newest > since) seenTime.set(sessionId, newest);
      // 唤醒只触发一次补拉；后续新消息会再唤醒，不需要每 5 秒重复拉同一个会话。
      if (isWatched) watched.delete(sessionId);
    }
    baseline = false;
  }

  return {
    async start() {
      if (signal?.aborted) return;
      try {
        await poll();
      } catch (error) {
        logger.warn?.(`[xianyu] 首轮轮询失败：${error.message}`);
        baseline = false;
      }
      while (!stopped) {
        await waitForNext(intervalMs);
        if (stopped || signal?.aborted) break;
        try {
          await poll();
        } catch (error) {
          logger.warn?.(`[xianyu] 轮询失败：${error.message}`);
        }
      }
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      wakeUp?.();
    },
    // 唤醒监听发现 session.sync 还没列出的新会话时，直接把它加入轮询并立即拉一次。
    noteSession(sessionId, at = Date.now()) {
      const id = String(sessionId ?? '');
      if (!id) return;
      watched.add(id);
      // 只从唤醒时间往前 2 秒开始找，避免把旧历史重新灌进来。
      const since = Math.max(startedAt, Number(at || Date.now()) - 2000);
      if (!seenTime.has(id) || seenTime.get(id) < since) seenTime.set(id, since);
      while (watched.size > 200) watched.delete(watched.values().next().value);
      wakeUp?.();
    },
  };
}
