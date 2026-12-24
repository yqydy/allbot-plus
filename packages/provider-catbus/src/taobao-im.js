// 淘宝 IMPaaS 唤醒监听 + 历史补拉。
//
// 背景：catbus 0.3.0 的 `taobao msg listen` 会跳过 contentType:8 sessionArouse；
// 真实新消息可能先以「会话唤醒」到达，正文要靠 `catbus taobao msg history <cid>` 拉。
// 这里只做两件事：捕获唤醒里的会话 ID、按 ID 调 catbus 拉正文；不解析/不解密消息正文，
// 也不复制 catbus 代码。凭证仍由 catbus 自己保存，本模块只读。
//
// 上游（MIT）：https://github.com/cv-cat/catbus
// 淘宝平台说明：https://github.com/cv-cat/catbus/blob/master/docs/platforms/taobao.md
// 输出契约：https://github.com/cv-cat/catbus/blob/master/AGENTS.md
import { createHash, randomBytes } from 'node:crypto';
import { decodeEntry } from './wake-codec.js';

export { decodeEntry };
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { connectWebSocket } from './ws.js';
import { createSerialQueue } from './serial-queue.js';

const APP_KEY = '12574478';
const IM_APP_KEY = '3ce2dacdc7c0c43ad7bc7f9bc7d7a1b8';
const WSS_URL = 'wss://wss-cntaobao.dingtalk.com/';
const TOKEN_URL = 'https://h5api.m.taobao.com/h5/mtop.taobao.login.token.get.h5/2.0/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
const WS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
const IM_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 DingTalk(2.1.5) OS(Windows/10) Browser(Chrome/146.0.0.0) DingWeb/2.1.5 IMPaaS DingWeb/2.1.5';
const HEARTBEAT_MS = 15_000;
const POLL_MS = 30_000;
const CID_RE = /\d{6,}\.\d+-\d{6,}\.\d+#\d+/g;
const CID_TEST = /\d{6,}\.\d+-\d{6,}\.\d+#\d+/;

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  }
  signal?.addEventListener('abort', done, { once: true });
});

export function credentialPath(account = {}) {
  const name = account.account ?? account.id ?? 'default';
  const home = process.env.CATBUS_HOME || homedir();
  const base = process.env.CATBUS_HOME ? home : join(home, '.catbus');
  return join(base, 'auth', 'taobao', 'web', `${name}.json`);
}

function readCredential(account = {}) {
  const credential = JSON.parse(readFileSync(account.credentialPath ?? credentialPath(account), 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const map = new Map();
  for (const cookie of credential?.scopes?.main?.cookies ?? []) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue;
    if (cookie.expires != null && cookie.expires > 0 && cookie.expires <= now) continue;
    map.set(cookie.name, cookie.value);
  }
  const cookies = [...map].map(([name, value]) => ({ name, value }));
  if (!cookies.length) throw new Error('catbus 登录态里没有可用 Cookie');
  return {
    cookies,
    selfId: String(credential?.user?.id ?? cookies.find((cookie) => cookie.name === 'unb')?.value ?? ''),
    deviceId: String(credential?.device?.device_id ?? ''),
  };
}

function cookieHeader(cookies) {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

function cookieValue(cookies, name) {
  return cookies.find((cookie) => cookie.name === name)?.value ?? '';
}

function updateCookies(cookies, setCookie) {
  for (const line of setCookie ?? []) {
    const pair = String(line).split(';')[0];
    const index = pair.indexOf('=');
    if (index <= 0) continue;
    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (name === '_m_h5_tk' || name === '_m_h5_tk_enc') {
      const found = cookies.find((cookie) => cookie.name === name);
      if (found) found.value = value;
      else cookies.push({ name, value });
    }
  }
}

function newDeviceId() {
  const alphabet = '0123456789abcdef';
  let text = '';
  for (const byte of randomBytes(32)) text += alphabet[byte % 16];
  return `${text}-${Date.now()}`;
}

function mid() {
  return `${Math.floor(Math.random() * 1000)}${Date.now()} 0`;
}

const TOKEN_HEADERS = [
  ['accept', '*/*'],
  ['accept-language', 'en,zh-CN;q=0.9,zh;q=0.8,zh-TW;q=0.7,ja;q=0.6'],
  ['cache-control', 'no-cache'],
  ['pragma', 'no-cache'],
  ['referer', 'https://market.m.taobao.com/'],
  ['sec-ch-ua', '"Chromium";v="146", "Not-A.Brand";v="24", "Google Chrome";v="146"'],
  ['sec-ch-ua-mobile', '?0'],
  ['sec-ch-ua-platform', '"Windows"'],
  ['sec-fetch-dest', 'script'],
  ['sec-fetch-mode', 'no-cors'],
  ['sec-fetch-site', 'same-site'],
  ['user-agent', UA],
];

// 淘宝 token 接口会按 HTTP/TLS 指纹拒绝 Node 原生 fetch（返回 SESSION_EXPIRED），
// 而 catbus 自己用 wreq-js 浏览器指纹可以过。这里只借用 catbus 的 HttpClient 发这一条请求；
// WSS、推送解析、history 拉取仍是本模块自己的实现。耦合 catbus 内部 core/http.js，
// 升级 catbus 时先复核该模块仍导出 HttpClient/closeTransports（当前验证 catbus-cli 0.3.0）。
function catbusDistOf(account = {}) {
  const candidates = [];
  if (process.env.CATBUS_DIST) candidates.push(process.env.CATBUS_DIST);
  for (const bin of [account.binPath, account.command]) {
    if (!bin) continue;
    const dir = dirname(String(bin));
    candidates.push(join(dir, 'node_modules', 'catbus-cli', 'dist'));
    candidates.push(join(dir, '..', 'lib', 'node_modules', 'catbus-cli', 'dist'));
  }
  candidates.push(join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', 'catbus-cli', 'dist'));
  candidates.push('/usr/local/lib/node_modules/catbus-cli/dist');
  candidates.push('/usr/lib/node_modules/catbus-cli/dist');
  return candidates.find((candidate) => existsSync(join(candidate, 'core', 'http.js'))) ?? null;
}

let httpModulePromise = null;
let decryptModulePromise = null;

// 淘宝推送是 base64 + MessagePack 加密的；catbus 用 static/taobao 脚本里的 decrypt 解码。
// 只借这一个纯函数，不复制消息解析逻辑；升级 catbus 后先复核 sign.js 仍导出 decrypt。
async function loadTaobaoDecrypt(account = {}) {
  const dist = catbusDistOf(account);
  if (!dist) return null;
  try {
    decryptModulePromise ??= import(pathToFileURL(join(dist, 'platforms', 'taobao', 'web', 'sign.js')).href);
    const mod = await decryptModulePromise;
    return typeof mod.decrypt === 'function' ? mod.decrypt : null;
  } catch {
    decryptModulePromise = null;
    return null;
  }
}

async function catbusHttpText({ url, query, headers, cookies }, account) {
  const dist = catbusDistOf(account);
  if (!dist) return null;
  httpModulePromise ??= import(pathToFileURL(join(dist, 'core', 'http.js')).href);
  let mod;
  try {
    mod = await httpModulePromise;
  } catch {
    httpModulePromise = null;
    return null;
  }
  if (typeof mod.HttpClient !== 'function') return null;
  const client = new mod.HttpClient({ browser: 'chrome_146', os: 'windows', timeout: 20 });
  const response = await client.request({ url, query, headers, cookies });
  const text = await response.text();
  // mtop 首次请求会通过 Set-Cookie 下发 _m_h5_tk；必须带回重试，否则签名永远用空 token。
  return { text, setCookie: response.headers.getSetCookie?.() ?? [] };
}

function parseJsonp(text) {
  const match = /^[^(]*\((.*)\)\s*;?\s*$/s.exec(String(text));
  if (!match) throw new Error('淘宝 token 返回不是 JSONP');
  return JSON.parse(match[1]);
}

async function accessToken(cookies, deviceId, fetchImpl, account) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const t = Math.floor(Date.now() / 1000) * 1000;
    const data = JSON.stringify({ domain: 'cntaobao', deviceId, locale: 'zh_CN', imAppKey: IM_APP_KEY });
    const tk = cookieValue(cookies, '_m_h5_tk').split('_')[0];
    const sign = createHash('md5').update(`${tk}&${t}&${APP_KEY}&${data}`).digest('hex');
    const query = [
      ['jsv', '2.7.0'],
      ['appKey', APP_KEY],
      ['t', String(t)],
      ['sign', sign],
      ['api', 'mtop.taobao.login.token.get.h5'],
      ['v', '2.0'],
      ['preventFallback', 'true'],
      ['type', 'jsonp'],
      ['dataType', 'jsonp'],
      ['callback', 'mtopjsonp3'],
      ['data', data],
    ];
    // 先走 catbus 的浏览器指纹客户端；不可用时退回 Node fetch。
    let text = null;
    let setCookie = [];
    try {
      const viaCatbus = await catbusHttpText({
        url: TOKEN_URL,
        query,
        headers: TOKEN_HEADERS,
        cookies: Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.value])),
      }, account);
      if (viaCatbus) {
        text = viaCatbus.text;
        setCookie = viaCatbus.setCookie ?? [];
      }
    } catch (error) {
      if (/SESSION_EXPIRED|AUTH/.test(error.message)) throw error;
    }
    if (text === null) {
      const search = new URLSearchParams(query);
      const response = await fetchImpl(`${TOKEN_URL}?${search}`, { headers: Object.fromEntries(TOKEN_HEADERS) });
      text = await response.text();
      setCookie = response.headers.getSetCookie?.() ?? [];
    }
    const body = parseJsonp(text);
    const ret = String(body?.ret?.[0] ?? '');
    if (/TOKEN_EXOIRED|TOKEN_EMPTY|令牌过期|令牌为空/i.test(ret) && attempt < 3) {
      updateCookies(cookies, setCookie);
      continue;
    }
    if (/SESSION_EXPIRED|NOT_LOGIN|ERR_SID_INVALID|FAIL_SYS_SESSION/i.test(ret)) {
      const error = new Error(`淘宝登录态失效：${ret}`);
      error.code = 'SESSION_EXPIRED';
      throw error;
    }
    if (!ret.startsWith('SUCCESS')) throw new Error(`淘宝 token 失败：${ret || 'empty ret'}`);
    const token = String(body?.data?.result?.accessToken ?? '');
    if (!token) throw new Error('淘宝 token 为空');
    return token;
  }
  throw new Error('淘宝 token 重试次数用尽');
}

export function sessionIdsOf(value) {
  return [...new Set(JSON.stringify(value ?? '').match(CID_RE) ?? [])];
}

export function sessionIdsOfFrame(frame, decrypt = null) {
  const ids = new Set(sessionIdsOf(frame));
  for (const entry of frame?.body?.syncPushPackage?.data ?? []) {
    let payload = decodeEntry(entry?.data);
    if (!payload && decrypt && typeof entry?.data === 'string') {
      try {
        payload = JSON.parse(decrypt(entry.data));
      } catch {
        payload = null;
      }
    }
    if (!payload) continue;
    for (const id of sessionIdsOf(payload)) ids.add(id);
    const sessionId = payload?.sessionId
      ?? payload?.operation?.sessionId
      ?? payload?.operation?.content?.sessionArouse?.sessionArouseInfo?.sessionId
      ?? payload?.operation?.content?.sessionArousal?.sessionArousalInfo?.sessionId;
    if (typeof sessionId === 'string' && CID_TEST.test(sessionId)) {
      ids.add(sessionId.match(CID_TEST)[0]);
    }
  }
  return [...ids];
}

// 出站时 catbus msg send 会另开同账号 IM 连接；先让出唤醒连接，避免被服务端 reset。
const wakeRegistry = new Map();

export function pauseTaobaoWake(accountKey, ms = 12000) {
  const entry = wakeRegistry.get(String(accountKey ?? 'default'));
  entry?.pause(ms);
}

// AllBot 自己发出的消息由 server/CLI 记录（本地 commandId）；历史补拉时跳过这些平台 messageId，
// 避免同一条消息在时间线里出现两次。手机端自己发的消息不在集合里，会作为 outbound 入库。
const sentMessageIds = new Set();

export function rememberSentMessageId(id) {
  const key = String(id ?? '');
  if (!key) return;
  sentMessageIds.add(key);
  while (sentMessageIds.size > 500) sentMessageIds.delete(sentMessageIds.values().next().value);
}

export function historyDraftOf(message, selfId, sentIds = sentMessageIds) {
  const isSelf = Boolean(selfId && String(message?.from?.id ?? '') === String(selfId));
  if (!isSelf) return message;
  const id = String(message?.id ?? '');
  if (!id || sentIds.has(id)) return null;
  return { ...message, isSelf: true };
}

export function resumeTaobaoWake(accountKey) {
  const entry = wakeRegistry.get(String(accountKey ?? 'default'));
  entry?.resume?.();
}

export function taobaoWakeState(accountKey) {
  const entry = wakeRegistry.get(String(accountKey ?? 'default'));
  const state = entry?.state?.();
  return state
    ? { ...state, registered: true }
    : { connected: false, stopped: true, lastError: null, registered: false };
}

export function stopTaobaoWake(accountKey) {
  const entry = wakeRegistry.get(String(accountKey ?? 'default'));
  entry?.stop?.();
}

const HISTORY_RETRYABLE = /token is not found|token.*not.*found|TIMEOUT|NETWORK|ECONN|socket hang up/i;
const HISTORY_NO_RETRY = /RISK_CONTROL|FAIL_SYS_USER_VALIDATE|RGV587|AUTH_REQUIRED|AUTH_EXPIRED|SESSION_EXPIRED/i;

// 历史补拉失败最多重试一次；风控/登录失效不重试，避免放大风控。
export async function fetchHistoryWithRetry(client, cid, options = {}, { sleepImpl = (ms) => sleep(ms) } = {}) {
  let result = await client.history(cid, options);
  if (result?.ok) return result;
  const error = String(result?.error ?? '');
  if (!HISTORY_RETRYABLE.test(error) || HISTORY_NO_RETRY.test(error)) return result;
  await sleepImpl(800);
  result = await client.history(cid, options);
  return result;
}

// 返回 null 表示没有可用登录态；有登录态时返回 { start, stop }。
export function createTaobaoWake({
  client,
  account = {},
  binPath = null,
  fetchImpl = globalThis.fetch,
  signal,
  onDraft,
  logger = console,
} = {}) {
  let credential;
  try {
    credential = readCredential(account);
  } catch {
    return null;
  }
  const distAccount = binPath ? { ...account, binPath } : account;
  const deviceId = credential.deviceId || newDeviceId();
  const selfId = credential.selfId;
  const since = new Map();
  const lastPoll = new Map();
  const enqueueHistory = createSerialQueue({
    gapMs: 800,
    sleepImpl: (ms) => sleep(ms, signal),
  });
  const startedAt = Date.now();
  let stopped = false;

  async function waitHistoryPause(signal) {
    while (!stopped && !signal?.aborted && historyPauseUntil > Date.now()) {
      await sleep(Math.min(250, historyPauseUntil - Date.now()), signal);
    }
  }
  let socket = null;
  let heartbeat = null;
  let announcedPush = false;
  let decryptFn = null;
  let historyPauseUntil = 0;
  let connected = false;
  let lastError = null;

  async function emitHistory(cid, { wakeAt = null } = {}) {
    const at = wakeAt ?? Date.now();
    // 新会话的 sessionArouse 可能晚于消息本身；回看 60 秒，避免把用户刚发出的消息过滤掉。
    if (!since.has(cid)) since.set(cid, Math.max(startedAt, at - (wakeAt == null ? 2000 : 60000)));
    const sinceAt = since.get(cid);
    logger.warn?.(`[taobao] 补拉历史 ${cid}`);
    const result = await fetchHistoryWithRetry(
      client,
      cid,
      { limit: Number(account.historyLimit ?? 50), signal },
      { sleepImpl: (ms) => sleep(ms, signal) },
    );
    if (!result?.ok) {
      if (/RISK_CONTROL|FAIL_SYS_USER_VALIDATE|RGV587/.test(result?.error ?? '')) {
        logger.warn?.(`[taobao] 历史拉取触发风控：${cid}`);
      } else {
        logger.warn?.(`[taobao] 历史拉取失败（${cid}）：${result?.error ?? 'unknown'}`);
      }
      return;
    }
    let newest = sinceAt;
    let emitted = 0;
    for (const message of result.messages ?? []) {
      const draft = historyDraftOf(message, selfId);
      if (!draft) continue;
      const time = Date.parse(message.created_at ?? message.timestamp ?? message.createdAt ?? '');
      if (Number.isFinite(time) && time > sinceAt) {
        onDraft?.(draft);
        newest = Math.max(newest, time);
        emitted += 1;
      }
    }
    if (emitted > 0) logger.warn?.(`[taobao] 入站 ${emitted} 条（${cid}）`);
    since.set(cid, newest);
    lastPoll.set(cid, Date.now());
  }

  async function runOnce() {
    const token = await accessToken(credential.cookies, deviceId, fetchImpl, distAccount);
    socket = await connectWebSocket(WSS_URL, {
      signal,
      headers: {
        cookie: cookieHeader(credential.cookies),
        origin: 'https://www.cntaobao.com',
        'user-agent': WS_UA,
        'accept-encoding': 'identity',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
    });
    const send = (frame) => socket.send(JSON.stringify(frame));
    send({
      lwp: '/reg',
      headers: {
        'cache-header': 'app-key token ua wv',
        'app-key': IM_APP_KEY,
        token,
        ua: IM_UA,
        dt: 'j',
        wv: 'im:3,au:3,sy:6',
        sync: '0,0;0;0;',
        did: deviceId,
        mid: mid(),
      },
    });
    const now = Date.now();
    send({
      lwp: '/r/SyncStatus/ackDiff',
      headers: { mid: mid() },
      body: [{ pipeline: 'sync', tooLong2Tag: 'PNM,1', channel: 'sync', topic: 'sync', highPts: 0, pts: now * 1000, seq: 0, timestamp: now }],
    });
    send({ lwp: '/!', headers: { mid: mid() } });
    connected = true;
    lastError = null;
    logger.warn?.('[taobao] IMPaaS 唤醒已连接');
    heartbeat = setInterval(() => {
      try { send({ lwp: '/!', headers: { mid: mid() } }); } catch { /* close 事件处理 */ }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    const poll = setInterval(() => {
      if (Date.now() < historyPauseUntil) return;
      const due = [...since.keys()].filter(
        (cid) => Date.now() - (lastPoll.get(cid) ?? 0) >= POLL_MS - 1000,
      );
      if (due.length === 0) return;
      // 与推送路径一致：先让出唤醒连接，否则 catbus msg history 会被 reset。
      historyPauseUntil = Date.now() + 15000;
      try { socket?.close(); } catch { /* 已关闭 */ }
      setTimeout(() => {
        // catbus 的历史查询共用同一个 mtop token；串行执行，避免并发互相刷失效。
        void (async () => {
          for (const cid of due) {
            try {
              await enqueueHistory(() => emitHistory(cid));
            } catch (error) {
              logger.warn?.(`[taobao] 轮询补拉异常（${cid}）：${error.message}`);
            }
          }
        })();
      }, 1200);
    }, POLL_MS);
    poll.unref?.();

    await new Promise((resolve) => {
      socket.on('message', (text) => {
        let frame;
        try { frame = JSON.parse(text); } catch { return; }
        const headers = frame?.headers;
        if (headers && typeof headers === 'object') {
          const ackHeaders = { mid: headers.mid ?? mid(), sid: headers.sid ?? '' };
          for (const key of ['app-key', 'ua', 'dt']) if (headers[key] !== undefined) ackHeaders[key] = headers[key];
          try { send({ code: 200, headers: ackHeaders }); } catch { /* 关闭 */ }
        }
        const ids = sessionIdsOfFrame(frame, decryptFn);
        if (!announcedPush && (frame?.body?.syncPushPackage?.data?.length ?? 0) > 0) {
          announcedPush = true;
          const first = frame?.body?.syncPushPackage?.data?.[0]?.data;
          let decoded = decodeEntry(first);
          if (!decoded && decryptFn) {
            try { decoded = JSON.parse(decryptFn(first)); } catch { decoded = null; }
          }
          logger.warn?.(`[taobao] 收到推送：cids=${ids.length}，payload=${decoded ? 'decoded' : 'undecoded'}，keys=${JSON.stringify(decoded ? Object.keys(decoded) : [])}`);
        }
        if (ids.length > 0) {
          // catbus msg history 会另开一条同账号 IM 连接；先让出当前连接，避免被服务端 reset。
          historyPauseUntil = Date.now() + 15000;
          try { socket?.close(); } catch { /* 已关闭 */ }
          setTimeout(() => {
            void (async () => {
              for (const cid of ids) {
                try {
                  await enqueueHistory(() => emitHistory(cid, { wakeAt: Date.now() }));
                } catch (error) {
                  logger.warn?.(`[taobao] 补拉历史异常（${cid}）：${error.message}`);
                }
              }
            })();
          }, 1200);
        }
      });
      socket.on('close', resolve);
      socket.on('error', () => resolve());
      signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    clearInterval(poll);
    connected = false;
  }

  const wake = {
    async start() {
      decryptFn = await loadTaobaoDecrypt(distAccount);
      // 启动时同步已配置会话的最近历史，保证重启后收件箱能直接看到已有对话。
      const seeds = Array.isArray(account.conversationIds) ? account.conversationIds.filter(Boolean) : [];
      if (seeds.length > 0) {
        const lookback = Number(account.lookbackMs ?? 24 * 60 * 60 * 1000);
        for (const cid of seeds) {
          const id = String(cid);
          since.set(id, Date.now() - Math.max(0, lookback));
          try {
            await enqueueHistory(() => emitHistory(id));
          } catch (error) {
            logger.warn?.(`[taobao] 初始历史同步失败（${id}）：${error.message}`);
          }
        }
      }
      let backoff = 5000;
      while (!stopped && !signal?.aborted) {
        await waitHistoryPause(signal);
        let risk = false;
        try {
          await runOnce();
          backoff = 5000;
        } catch (error) {
          if (signal?.aborted) break;
          connected = false;
          lastError = error.message;
          risk = /RISK_CONTROL|FAIL_SYS_USER_VALIDATE|RGV587/.test(error.message);
          logger.warn?.(`[taobao] 唤醒监听断开：${error.message}`);
          if (error.code === 'SESSION_EXPIRED') {
            logger.warn?.('[taobao] 登录态过期，请重新 catbus taobao auth login');
            break;
          }
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = null;
          try { socket?.close(); } catch { /* 已关闭 */ }
          socket = null;
        }
        if (stopped || signal?.aborted) break;
        if (risk) {
          backoff = 5 * 60 * 1000;
          logger.warn?.('[taobao] 触发风控，唤醒监听暂停 5 分钟');
        }
        await sleep(backoff, signal);
        if (!risk) backoff = Math.min(backoff * 2, 30_000);
      }
    },
    pause(ms = 12000) {
      historyPauseUntil = Math.max(historyPauseUntil, Date.now() + ms);
      connected = false;
      try { socket?.close(); } catch { /* 已关闭 */ }
    },
    resume() {
      historyPauseUntil = 0;
    },
    state() {
      return { connected, stopped, lastError };
    },
    stop() {
      stopped = true;
      connected = false;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      try { socket?.close(); } catch { /* 已关闭 */ }
      wakeRegistry.delete(String(account.account ?? account.id ?? 'default'));
      if (account.id) wakeRegistry.delete(String(account.id));
    },
  };
  const key = String(account.account ?? account.id ?? 'default');
  wakeRegistry.set(key, wake);
  if (account.id) wakeRegistry.set(String(account.id), wake);
  return wake;
}
