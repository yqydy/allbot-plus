// 闲鱼 IMPaaS 唤醒监听：只为拿到 catbus msg listen 会跳过的 contentType:8 sessionArouse。
// 真正的消息正文仍由 catbus msg history 拉取；这里不解析 MessagePack，也不复制 catbus 代码。
import { randomBytes } from 'node:crypto';

import { connectWebSocket } from './ws.js';
import { decodeEntry } from './wake-codec.js';
import { cookieHeader, IM_APP_KEY, loadCredential, loginToken, UA } from './xianyu-poll.js';

export { decodeEntry };

const WSS_URL = 'wss://wss-goofish.dingtalk.com/';
const HEARTBEAT_MS = 15_000;

function mid() {
  return `${Math.floor(1000 * Math.random())}${Date.now()} 0`;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function wakeTimeOf(payload) {
  const arouse = payload?.operation?.content?.sessionArouse?.sessionArouseInfo;
  const value = arouse?.arouseTimeStamp
    ?? payload?.operation?.sessionInfo?.createTime
    ?? payload?.createTime
    ?? 0;
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function sessionIdOf(payload) {
  const content = payload?.operation?.content;
  if (!content) return '';
  const arouse = content.sessionArouse ?? content.sessionArousal;
  if (!arouse) return '';
  return String(
    payload?.sessionId
    ?? payload?.operation?.sessionId
    ?? content?.sessionInfo?.sessionId
    ?? arouse?.sessionArouseInfo?.sessionId
    ?? '',
  );
}

// 返回 null 表示没有可用登录态；有登录态时返回 { start, stop }。
export function createXianyuWake({
  account = {},
  fetchImpl = globalThis.fetch,
  signal,
  onSession,
  logger = console,
} = {}) {
  let initial;
  try {
    initial = loadCredential(account);
  } catch {
    return null;
  }
  const deviceId = String(account.deviceId ?? initial.deviceId ?? `allbot-${randomBytes(8).toString('hex')}`);
  const cookies = initial.cookies;
  // 建连时服务端会补发一批历史会话唤醒；只接受启动后 60 秒内的新唤醒，
  // 否则会把旧会话全部拉一遍，直接触发风控。
  const since = Date.now() - 60_000;
  let stopped = false;
  let pausedUntil = 0;
  let connectedAnnounced = false;
  let cachedToken = '';
  let socket = null;
  let heartbeat = null;

  async function waitPaused(signal) {
    while (!stopped && !signal?.aborted && pausedUntil > Date.now()) {
      await sleep(Math.min(250, pausedUntil - Date.now()), signal);
    }
  }

  async function runOnce() {
    const token = cachedToken || await loginToken(cookies, deviceId, fetchImpl);
    if (!token) throw new Error('闲鱼 IM token 为空');
    cachedToken = token;
    socket = await connectWebSocket(WSS_URL, {
      signal,
      headers: {
        cookie: cookieHeader(cookies),
        origin: 'https://www.goofish.com',
        'user-agent': UA,
        'accept-encoding': 'identity',
        'accept-language': 'zh-CN,zh;q=0.9',
        pragma: 'no-cache',
        'cache-control': 'no-cache',
      },
    });

    const send = (frame) => socket.send(JSON.stringify(frame));
    send({
      lwp: '/reg',
      headers: {
        'cache-header': 'app-key token ua wv',
        'app-key': IM_APP_KEY,
        token,
        ua: UA,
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
      body: [{
        pipeline: 'sync',
        tooLong2Tag: 'PNM,1',
        channel: 'sync',
        topic: 'sync',
        highPts: 0,
        pts: now * 1000,
        seq: 0,
        timestamp: now,
      }],
    });
    send({ lwp: '/!', headers: { mid: mid() } });
    if (!connectedAnnounced) {
      connectedAnnounced = true;
      logger.warn?.('[xianyu] 唤醒监听已连接');
    }
    heartbeat = setInterval(() => {
      try {
        send({ lwp: '/!', headers: { mid: mid() } });
      } catch {
        // 断线由 close 事件处理
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    await new Promise((resolve) => {
      socket.on('message', (text) => {
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          return;
        }
        const headers = frame?.headers;
        if (headers && typeof headers === 'object') {
          try {
            // 与 catbus 的 ackFrame 一致：mid/sid/app-key/ua/dt 都在 headers 里。
            const ackHeaders = { mid: headers.mid ?? mid(), sid: headers.sid ?? '' };
            for (const key of ['app-key', 'ua', 'dt']) {
              if (headers[key] !== undefined) ackHeaders[key] = headers[key];
            }
            send({ code: 200, headers: ackHeaders });
          } catch {
            // ack 失败不影响推送
          }
        }
        for (const entry of frame?.body?.syncPushPackage?.data ?? []) {
          const payload = decodeEntry(entry?.data);
          const time = wakeTimeOf(payload);
          // 历史排队唤醒（建连时补发）不拉历史，避免一启动就批量触发风控。
          if (time && time < since) continue;
          const sessionId = sessionIdOf(payload);
          if (sessionId) onSession?.(sessionId, time || Date.now());
        }
      });
      socket.on('close', resolve);
      socket.on('error', () => resolve());
    });
  }

  return {
    async start() {
      let backoff = 5000;
      while (!stopped && !signal?.aborted) {
        await waitPaused(signal);
        if (stopped || signal?.aborted) break;
        let risk = false;
        try {
          await runOnce();
          backoff = 5000;
        } catch (error) {
          if (signal?.aborted) break;
          if (/AUTH|TOKEN|FAIL_SYS_USER_VALIDATE|RISK_CONTROL|RGV587/i.test(error.message)) {
            cachedToken = '';
          }
          risk = /FAIL_SYS_USER_VALIDATE|RISK_CONTROL|RGV587/.test(error.message);
          logger.warn?.(`[xianyu] 唤醒监听断开：${error.message}`);
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = null;
          try {
            socket?.close();
          } catch {
            // 已关闭
          }
          socket = null;
        }
        if (stopped || signal?.aborted) break;
        if (risk) {
          backoff = 5 * 60 * 1000;
          logger.warn?.('[xianyu] 触发风控，唤醒监听暂停 5 分钟');
        }
        await sleep(backoff, signal);
        if (!risk) backoff = Math.min(backoff * 2, 30_000);
      }
    },
    // 出站前让出同账号的 IM 连接，避免 catbus msg send 被服务端 reset。
    pause(ms = 12000) {
      pausedUntil = Math.max(pausedUntil, Date.now() + ms);
      try {
        socket?.close();
      } catch {
        // 已关闭
      }
    },
    resume() {
      pausedUntil = 0;
    },
    stop() {
      stopped = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      try {
        socket?.close();
      } catch {
        // 已关闭
      }
    },
  };
}
