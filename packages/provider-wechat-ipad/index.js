// 微信 iPad 协议 provider：通过本机 iPad 协议网关（stay-windows-amd64.exe）收发消息。
//
// 链路（协议依据见 docs/research/wechat-ipad-gateway.md）：
//   收：WS ws://127.0.0.1:8099/ws/GetSyncMsg?key=<设备key>（必须带 Origin/UA/Referer），
//       每个 key 只允许一条 WS；另有 /other/GetRedisSyncMsg 定时拉取兜底；
//   发：纯 HTTP /message/SendTextMessage、/message/SendImageMessage（不建 WS）。
//
// 网关与 Redis 是独立进程，AllBot 只连网关、不负责启动；设备 key 是凭据，只展示前 4 位。
// 非官方协议，风险 high；一个账号一设备，多设备请增加 accounts 条目。
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { clearContactCache, readContactName } from './src/contact-store.js';
import { ensureGateway } from './src/gateway-lifecycle.js';
import {
  GATEWAY_USER_AGENT,
  createGatewayClient,
  gatewayBaseOf,
  maskDeviceKey,
  parseGatewayJson,
} from './src/gateway.js';
import { frameKeyOf, imageBase64Of, imageCdnOf, shouldAcceptFrame, str, toDraft } from './src/inbound-mapper.js';
import { sendOutgoing } from './src/outbound.js';
import { connectWebSocket } from './src/ws-client.js';

const SOURCE = '自研 · 本机 iPad 协议网关（stay-windows-amd64.exe）HTTP + WebSocket；'
  + '实现参考用户自有项目 guxiaozhi 的 ipad-channel.cjs / ipad-native-send.cjs（未复制第三方代码）';

const DEFAULT_RECONNECT_DELAYS_MS = [15000, 30000, 45000, 60000];
const DEFAULT_PULL_FALLBACK_MS = 15000;
const BUNDLED_GATEWAY_DIR = fileURLToPath(new URL('../../vendor/wxipad/', import.meta.url));
const DEDUPE_MAX = 5000;

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || !(ms > 0)) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function normalizeDelays(value) {
  const list = Array.isArray(value)
    ? value.map(Number).filter((item) => Number.isFinite(item) && item > 0)
    : [];
  return list.length > 0 ? list : DEFAULT_RECONNECT_DELAYS_MS;
}

function withJitter(base, random) {
  return Math.max(0, base * (0.8 + 0.4 * random()));
}

function wsUrlOf(account) {
  const explicit = String(account?.wsUrl ?? '').trim();
  if (explicit !== '') return explicit;
  const base = gatewayBaseOf(account).replace(/^http/, 'ws');
  return `${base}/ws/GetSyncMsg?key=${encodeURIComponent(String(account?.deviceKey ?? ''))}`;
}

function runSocketOnce({ account, emitFrame, signal, connect }) {
  const base = gatewayBaseOf(account);
  return new Promise((resolve, reject) => {
    const pending = connect(wsUrlOf(account), {
      headers: {
        Origin: base,
        Referer: `${base}/`,
        'User-Agent': GATEWAY_USER_AGENT,
      },
      signal,
    });
    pending.then((connection) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        connection.off?.('message', onMessage);
        connection.off?.('close', onClose);
        connection.off?.('error', onError);
        signal?.removeEventListener('abort', onAbort);
        try {
          connection.close();
        } catch {
          // 已关闭
        }
        resolve();
      };
      const onMessage = (text) => {
        const frame = parseGatewayJson(String(text));
        if (!frame) return;
        emitFrame(frame);
      };
      const onClose = () => finish();
      const onError = () => finish();
      const onAbort = () => finish();

      connection.on('message', onMessage);
      connection.on('close', onClose);
      connection.on('error', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    }, reject);
  });
}

async function wsLoop({ account, emitFrame, signal, connect, logger, random }) {
  const delays = normalizeDelays(account.reconnectDelaysMs);
  let attempt = 0;
  while (!signal.aborted) {
    let failure = null;
    try {
      await runSocketOnce({ account, emitFrame, signal, connect });
    } catch (error) {
      failure = error;
    }
    if (signal.aborted || failure?.message === 'aborted') break;
    if (failure) {
      logger.warn?.(`[wechat_ipad] WS 连接失败：${failure.message}`);
    } else {
      logger.warn?.('[wechat_ipad] WS 已断开');
    }
    const index = Math.min(attempt, delays.length - 1);
    const wait = withJitter(delays[index], random);
    attempt += 1;
    logger.warn?.(`[wechat_ipad] ${Math.round(wait)}ms 后重连`);
    await sleep(wait, signal);
  }
}

// WS 假活（连着但 0 帧）兜底：定时拉网关 Redis 缓存；只处理水位之后的消息。
async function pullLoop({ client, emitFrame, signal, intervalMs, logger }) {
  let watermark = Math.floor(Date.now() / 1000);
  while (!signal.aborted) {
    await sleep(intervalMs, signal);
    if (signal.aborted) break;
    let messages;
    try {
      messages = await client.pullMessages({ signal });
    } catch (error) {
      logger.warn?.(`[wechat_ipad] 拉取兜底失败：${error.message}`);
      continue;
    }
    for (const frame of messages) {
      const createTime = Number(frame?.create_time) || 0;
      if (createTime <= watermark) continue;
      watermark = createTime;
      emitFrame(frame);
    }
  }
}

function createFrameEmitter({ account, selfWxid, client, emit, logger, mediaDir, signal, imageRetry }) {
  const seen = new Set();
  const order = [];
  const imageQueue = [];
  let drainingImages = false;
  let chain = Promise.resolve();

  function buildDraft(frame) {
    const draft = toDraft(frame, {
      selfWxid,
      includeSelf: account.includeSelf === true,
      ...(mediaDir ? { mediaDir } : {}),
    });
    if (!draft) return;
    try {
      emit(draft);
    } catch (error) {
      logger.error?.('[wechat_ipad] 入站草稿处理失败', error);
    }
  }

  async function hydrateImage(frame) {
    if (Number(frame?.msg_type) !== 3 || imageBase64Of(frame) !== '') return frame;
    const withBuffer = (base64) => ({ ...frame, img_buf: { ...(frame.img_buf ?? {}), buffer: base64 } });

    // 优先按图片 XML 的 CDN 参数直接下载；不依赖网关图库缓存，通常一次成功。
    const cdn = imageCdnOf(frame);
    if (cdn) {
      try {
        const base64 = await client.downloadImageByCdn({ ...cdn, signal });
        if (base64 !== '') return withBuffer(base64);
      } catch (error) {
        logger.warn?.(`[wechat_ipad] CDN 图片下载失败 msg_id=${frame?.msg_id}：${error.message}`);
      }
    }

    try {
      const base64 = await client.getMsgBigImage({
        msgId: Number(frame?.msg_id),
        fromUserName: str(frame?.from_user_name),
        toUserName: str(frame?.to_user_name),
        signal,
        ...(imageRetry ?? {}),
      });
      if (base64 === '') return frame;
      // 网关的 Redis/WS 帧只带 img_buf.len；补回 buffer 后走原有落盘路径。
      return withBuffer(base64);
    } catch (error) {
      logger.warn?.(`[wechat_ipad] 图片下载失败 msg_id=${frame?.msg_id}：${error.message}`);
      return frame;
    }
  }

  // 帧到达时图片可能还没进网关缓存；图片单独排队重试，不阻塞后面的文字消息。
  async function drainImages() {
    if (drainingImages) return;
    drainingImages = true;
    try {
      while (imageQueue.length > 0 && !signal?.aborted) {
        const frame = imageQueue.shift();
        const hydrated = await hydrateImage(frame);
        if (!signal?.aborted) buildDraft(hydrated);
      }
    } finally {
      drainingImages = false;
    }
  }

  return (frame) => {
    if (!frame || typeof frame !== 'object') return;
    if (!shouldAcceptFrame(frame)) return;
    const key = frameKeyOf(frame);
    if (key === null || seen.has(key)) return;
    seen.add(key);
    order.push(key);
    if (order.length > DEDUPE_MAX) seen.delete(order.shift());

    if (Number(frame?.msg_type) === 3 && imageBase64Of(frame) === '') {
      imageQueue.push(frame);
      drainImages().catch((error) => {
        logger.error?.('[wechat_ipad] 入站图片处理失败', error);
      });
      return;
    }

    chain = chain.then(() => {
      if (signal?.aborted) return;
      buildDraft(frame);
    }).catch((error) => {
      logger.error?.('[wechat_ipad] 入站帧处理失败', error);
    });
  };
}

export function createWechatIpadProviders({ accounts = [], autoGenKey, keyReuseMs: configuredKeyReuseMs } = {}, deps = {}) {
  const list = accounts.filter((account) => account && account.id && account.enabled !== false);

  const logger = deps.logger ?? { warn() {}, error() {} };
  const imageRetry = deps.imageRetry ?? {};
  const autoGenerateKey = autoGenKey !== false && deps.autoGenKey !== false;
  const keyReuseMs = Number(configuredKeyReuseMs ?? deps.keyReuseMs ?? 10 * 60 * 1000);
  // 未完成扫码的 key 在内存里复用，避免每次重试都在网关 license_key 里新增一把 key。
  const pendingKeys = new Map();
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const connect = deps.connectWebSocket ?? connectWebSocket;
  const random = deps.random ?? Math.random;

  function resolveAccount(accountId) {
    const account = list.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function createClient(account) {
    return createGatewayClient({
      account,
      fetchImpl,
      requestTimeoutMs: deps.requestTimeoutMs,
    });
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group' || !peer.id) {
      return { users: [], roles: [], special: [] };
    }
    const account = resolveAccount(accountId);
    try {
      const client = createClient(account);
      const { members } = await client.getChatroomMemberDetail({ chatroomId: String(peer.id) });
      return { users: members, roles: [], special: ['all'] };
    } catch (error) {
      return {
        users: [],
        roles: [],
        special: ['all'],
        error: 'DIRECTORY_UNAVAILABLE',
        message: error?.message ?? '读取微信群成员失败',
      };
    }
  }

  // 页面绑定：优先扫码。网关在线时自动生成设备 key 并返回二维码；
  // 网关没跑时先尝试拉起内置网关；只有二维码失败才退回手填设备 key。
  const loginFlows = new Map();
  const LOGIN_FLOW_TTL_MS = 5 * 60 * 1000;

  function pruneLoginFlows() {
    const current = Date.now();
    for (const [flowId, flow] of loginFlows) {
      if (flow.expiresAt <= current) loginFlows.delete(flowId);
    }
  }

  function gatewayDirFor(account) {
    return String(deps.gatewayDir ?? account?.gatewayDir ?? BUNDLED_GATEWAY_DIR);
  }

  // 联系人库默认在网关目录下的 data/wechat.db；外部网关可用 gatewayDataDb 或 WXIPAD_DATA_DB 指定。
  function gatewayDataDbFor(account) {
    const explicit = String(account?.gatewayDataDb ?? deps.gatewayDataDb ?? process.env.WXIPAD_DATA_DB ?? '').trim();
    if (explicit !== '') return explicit;
    return join(gatewayDirFor(account), 'data', 'wechat.db');
  }

  function isLocalGateway(base) {
    return /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/i.test(String(base));
  }

  function resolveAdminKey(account) {
    const explicit = String(account?.adminKey ?? deps.adminKey ?? '').trim()
      || String(process.env.WXIPAD_ADMIN_KEY ?? '').trim();
    if (explicit !== '') return explicit;
    try {
      const setting = JSON.parse(readFileSync(new URL('../../vendor/wxipad/assets/setting.json', import.meta.url), 'utf8'));
      return String(setting.adminKey ?? '').trim();
    } catch {
      return '';
    }
  }

  function nextAccountId() {
    const used = new Set(list.map((account) => account.id));
    if (!used.has('wechat-ipad-main')) return 'wechat-ipad-main';
    for (let index = 2; index < 100; index += 1) {
      const id = `wechat-ipad-${index}`;
      if (!used.has(id)) return id;
    }
    return `wechat-ipad-${Date.now()}`;
  }

  function formFields(existing) {
    return [
      {
        name: 'deviceKey',
        label: '设备 key（高级）',
        type: 'password',
        required: false,
        placeholder: existing ? '留空沿用已保存的 key' : '网关侧的设备 key',
        help: '通常直接扫码即可，无需填写；仅在扫码不可用时使用',
      },
      {
        name: 'gatewayBase',
        label: '网关地址（高级）',
        type: 'url',
        required: false,
        placeholder: existing?.gatewayBase ?? 'http://127.0.0.1:8099',
      },
      {
        name: 'id',
        label: '账号 ID（高级）',
        type: 'text',
        required: false,
        placeholder: existing?.id ?? 'wechat-ipad-main',
        help: '同一渠道多台设备时用不同 ID',
      },
    ];
  }

  function accountFromFlow(flow, profile) {
    const existing = flow.existing;
    return {
      ...(existing ?? {}),
      id: existing ? existing.id : flow.newAccountId,
      deviceKey: flow.deviceKey,
      gatewayBase: flow.gatewayBase,
      ...(profile?.wxid ? { selfWxid: profile.wxid } : {}),
      ...(existing ? {} : {
        includeSelf: false,
        reconnectDelaysMs: DEFAULT_RECONNECT_DELAYS_MS,
        pullFallbackMs: DEFAULT_PULL_FALLBACK_MS,
      }),
    };
  }

  const login = {
    async start({ accountId = null } = {}) {
      pruneLoginFlows();
      const existing = accountId ? resolveAccount(accountId) : null;
      const flowId = randomUUID();
      const gatewayBase = String(existing?.gatewayBase ?? deps.gatewayBase ?? 'http://127.0.0.1:8099')
        .replace(/\/+$/, '');
      const flow = {
        accountId: existing?.id ?? null,
        existing,
        newAccountId: nextAccountId(),
        gatewayBase,
        expiresAt: Date.now() + LOGIN_FLOW_TTL_MS,
        mode: 'form',
      };
      loginFlows.set(flowId, flow);

      if (deps.loginMode !== 'form') {
        try {
          if (deps.autoStartGateway !== false && isLocalGateway(gatewayBase)) {
            const probe = createGatewayClient({ account: { deviceKey: 'probe', gatewayBase }, fetchImpl });
            if (!(await probe.reachable())) {
              const started = await ensureGateway({
                gatewayDir: gatewayDirFor(existing),
                waitMs: deps.gatewayStartTimeoutMs ?? 12000,
              });
              if (!started.ok) throw new Error(started.error);
            }
          }

          const client = createGatewayClient({
            account: { deviceKey: String(existing?.deviceKey ?? '').trim() || 'probe', gatewayBase },
            fetchImpl,
          });
          if (!(await client.reachable())) throw new Error('网关不可达');

          const slot = existing?.id ?? flow.newAccountId;
          let deviceKey = String(existing?.deviceKey ?? '').trim();
          let reusedKey = false;
          if (deviceKey === '') {
            const cached = pendingKeys.get(slot);
            if (cached && cached.gatewayBase === gatewayBase && Date.now() - cached.at < keyReuseMs) {
              deviceKey = cached.deviceKey;
              reusedKey = true;
            }
          }
          if (deviceKey === '' && !autoGenerateKey) {
            throw new Error('已关闭自动生成设备 key');
          }
          if (deviceKey === '') {
            const adminKey = resolveAdminKey(existing);
            if (adminKey === '') throw new Error('未配置网关 adminKey');
            deviceKey = await client.genAuthKey(adminKey);
            pendingKeys.set(slot, { deviceKey, at: Date.now(), gatewayBase });
          }

          let qr;
          try {
            qr = await client.getLoginQr(deviceKey);
          } catch (error) {
            if (!reusedKey || existing) throw error;
            // 复用的 key 可能已失效：重新生成一次再试。
            const adminKey = resolveAdminKey(existing);
            if (adminKey === '') throw error;
            deviceKey = await client.genAuthKey(adminKey);
            pendingKeys.set(slot, { deviceKey, at: Date.now(), gatewayBase });
            qr = await client.getLoginQr(deviceKey);
          }
          flow.mode = 'qr';
          flow.deviceKey = deviceKey;
          flow.keySlot = slot;
          flow.qr = qr;
          return {
            flowId,
            kind: 'qr',
            state: 'pending',
            title: existing ? '重新扫码登录微信ipad' : '扫码绑定微信ipad',
            instructions: '用 iPad 微信扫描二维码，并在手机端确认登录。',
            qr: { image: qr },
            pollMs: 2000,
          };
        } catch (error) {
          flow.fallbackReason = error.message;
          logger.warn?.(`[wechat_ipad] 扫码绑定不可用：${error.message}`);
        }
      }

      return {
        flowId,
        kind: 'form',
        state: 'pending',
        title: existing ? '重新登录微信ipad' : '绑定微信ipad',
        instructions: flow.fallbackReason
          ? `二维码不可用（${flow.fallbackReason}），可手动填写设备 key。`
          : '填写设备 key 完成绑定；设备 key 从网关侧获取。',
        fields: formFields(existing),
        pollMs: 1000,
      };
    },

    async poll(flowId) {
      const flow = loginFlows.get(flowId);
      if (!flow) return { flowId, kind: 'form', state: 'failed', message: '登录流程已过期，请重新开始' };
      if (flow.mode !== 'qr') return { flowId, kind: 'form', state: flow.state ?? 'pending' };
      if (flow.expiresAt <= Date.now()) {
        return { flowId, kind: 'qr', state: 'failed', message: '二维码已过期，请重新绑定' };
      }

      try {
        const client = createGatewayClient({
          account: { deviceKey: flow.deviceKey, gatewayBase: flow.gatewayBase },
          fetchImpl,
        });
        const status = await client.checkLoginStatus({ timeoutMs: deps.statusTimeoutMs ?? 4000 });
        if (status.state === 'online') {
          let profile = null;
          try {
            profile = await client.getProfile({ timeoutMs: deps.profileTimeoutMs ?? 5000 });
          } catch {
            profile = null;
          }
          flow.state = 'success';
          if (flow.keySlot) pendingKeys.delete(flow.keySlot);
          return {
            flowId,
            kind: 'qr',
            state: 'success',
            message: '已扫码登录并绑定',
            result: {
              config: {
                path: ['wechatIpad', 'accounts'],
                account: accountFromFlow(flow, profile),
              },
            },
          };
        }
        return {
          flowId,
          kind: 'qr',
          state: 'pending',
          message: '等待扫码确认…',
          qr: flow.qr ? { image: flow.qr } : undefined,
        };
      } catch (error) {
        return {
          flowId,
          kind: 'qr',
          state: 'pending',
          message: `等待扫码：${error.message}`,
          qr: flow.qr ? { image: flow.qr } : undefined,
        };
      }
    },

    async submit(flowId, values = {}) {
      const flow = loginFlows.get(flowId);
      if (!flow) return { flowId, kind: 'form', state: 'failed', message: '登录流程已过期，请重新开始' };
      const existing = flow.existing;
      const deviceKey = String(values.deviceKey ?? '').trim() || String(existing?.deviceKey ?? '').trim();
      const gatewayBase = String(values.gatewayBase ?? '').trim()
        || String(existing?.gatewayBase ?? '').trim()
        || flow.gatewayBase;
      const accountId = existing ? existing.id : (String(values.id ?? '').trim() || flow.newAccountId);

      if (deviceKey === '') {
        return { flowId, kind: 'form', state: 'failed', message: '缺少设备 key：先在网关完成授权' };
      }
      if (!existing && list.some((account) => account.id === accountId)) {
        return { flowId, kind: 'form', state: 'failed', message: `账号 ID 已存在：${accountId}` };
      }

      const client = createGatewayClient({ account: { deviceKey, gatewayBase }, fetchImpl, requestTimeoutMs: deps.requestTimeoutMs });
      const status = await client.checkLoginStatus({ timeoutMs: deps.statusTimeoutMs ?? 5000 });
      if (status.state !== 'online') {
        return {
          flowId,
          kind: 'form',
          state: 'failed',
          message: `设备未在线：${status.detail ?? '请先在 iPad 微信扫码登录'}`,
        };
      }

      let profile = null;
      try {
        profile = await client.getProfile({ timeoutMs: deps.profileTimeoutMs ?? 5000 });
      } catch {
        profile = null;
      }

      flow.deviceKey = deviceKey;
      flow.gatewayBase = gatewayBase;
      flow.newAccountId = accountId;
      flow.state = 'success';
      if (flow.keySlot) pendingKeys.delete(flow.keySlot);
      return {
        flowId,
        kind: 'form',
        state: 'success',
        message: '已绑定并检测在线',
        result: {
          config: {
            path: ['wechatIpad', 'accounts'],
            account: accountFromFlow(flow, profile),
          },
        },
      };
    },

    cancel(flowId) {
      loginFlows.delete(flowId);
    },
  };

  async function status(accountId) {
    const account = resolveAccount(accountId);
    const client = createClient(account);
    const result = await client.checkLoginStatus({ timeoutMs: deps.statusTimeoutMs ?? 5000 });
    return {
      state: result.state,
      ...(result.detail ? { detail: result.detail } : {}),
    };
  }

  function describe(accountId) {
    const account = resolveAccount(accountId);
    return {
      id: account.id,
      label: String(account.label ?? account.id),
      detail: `网关 ${gatewayBaseOf(account)} · 设备 key ${maskDeviceKey(account.deviceKey)}`,
    };
  }

  async function resolveSelfWxid(account, client, signal) {
    const configured = String(account.selfWxid ?? '').trim();
    if (configured !== '') return configured;
    try {
      const profile = await client.getProfile({
        signal,
        timeoutMs: deps.profileTimeoutMs ?? 5000,
      });
      return profile.wxid;
    } catch (error) {
      logger.warn?.(`[wechat_ipad] 获取本机 wxid 失败：${error.message}；暂不区分自己发送的消息`);
      return '';
    }
  }

  async function sendOutbound(accountId, peer, outgoing, signal) {
    const account = resolveAccount(accountId);
    return sendOutgoing({
      client: createClient(account),
      peer,
      outgoing,
      selfWxid: String(account.selfWxid ?? '').trim(),
      fetchImpl,
      signal,
    });
  }

  return [defineProvider({
    id: 'wechat_ipad',
    label: '微信ipad',
    platform: '微信',
    way: WAY.protocol,
    access: { type: 'websocket', capabilities: ['websocket'] },
    status: STATUS.implemented,
    risk: RISK.high,
    source: SOURCE,
    note: '依赖本机 iPad 协议网关（stay-windows-amd64.exe）与 Redis；每个设备 key 只允许一条 WS；'
      + '非官方协议，账号风险高；图片入站保存为 uploadId 媒体引用',
    login: {
      kind: 'external',
      hint: '先启动 iPad 网关并在 iPad 微信扫码登录，再在 allbot.config.json 填 wechatIpad.accounts[].deviceKey；AllBot 不代登录。',
    },
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: { inbound: ['image'], outbound: ['image'] },
      segments: {
        receive: ['text', 'mention', 'mention_all', 'image', 'custom', 'unsupported'],
        // 网关只有 SendTextMessage / SendImageMessage，不能声明支持原生 link。
        send: ['text', 'mention', 'mention_all', 'image', 'custom'],
      },
      custom: ['wechat-ipad.quote.v1'],
      mentions: { users: true, all: true, requiresGroup: true },
      reply: { quote: true, thread: false, passive: false },
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => list.map((account) => account.id),
      resolveAccount,
      describe,
      status,
      configPath: () => ['wechatIpad', 'accounts'],
      // 解绑/换号后不能继续用旧账号的昵称缓存。
      async logout() {
        clearContactCache();
      },
      async resolvePeerName(accountId, { nativeId } = {}) {
        const account = resolveAccount(accountId);
        try {
          return readContactName(gatewayDataDbFor(account), nativeId);
        } catch {
          return null;
        }
      },
      login,
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        if (String(account.deviceKey ?? '').trim() === '') {
          throw new Error(`微信 iPad 账号 ${accountId} 未配置 deviceKey`);
        }

        const client = createClient(account);
        const selfWxid = await resolveSelfWxid(account, client, signal);
        if (signal.aborted) return;

        const mediaDir = String(account.mediaDir ?? deps.mediaDir ?? '').trim() || undefined;
        const emitFrame = createFrameEmitter({
          account, selfWxid, client, emit, logger, mediaDir, signal, imageRetry,
        });
        const pullIntervalMs = Number(account.pullFallbackMs ?? DEFAULT_PULL_FALLBACK_MS);
        const tasks = [wsLoop({ account, emitFrame, signal, connect, logger, random })];
        if (Number.isFinite(pullIntervalMs) && pullIntervalMs > 0) {
          tasks.push(pullLoop({ client, emitFrame, signal, intervalMs: pullIntervalMs, logger }));
        }
        await Promise.all(tasks);
      },
    },
    outbound: {
      send: sendOutbound,
      async sendText(accountId, peer, message, signal) {
        return sendOutbound(accountId, peer, {
          segments: [{ type: 'text', text: message?.text ?? '' }],
        }, signal);
      },
    },
  })];
}
