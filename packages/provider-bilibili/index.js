// B站私信 provider：外部调用 bili-cli（MIT），不复制上游代码。
// 上游：https://github.com/kukemc/bili-cli  ·  PyPI: bili-agent  ·  命令: bili
// 入站 `bili dm watch`（推送 + 兜底轮询，JSONL），出站 `bili dm send`（文字 + 图片）。
// bili-cli 自己负责扫码登录、Cookie 续期、限流与风控即停；本 provider 只做 AMS 映射与错误分类。
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { mediaBytes } from '../shared/outbound-media.js';
import { isQuoteSchema, quoteSegmentsText } from '../shared/quote.js';
import { createBiliCli } from './src/cli.js';
import { cacheInboundMedia, toDraft } from './src/mapper.js';

const SOURCE = 'bili-cli / MIT · https://github.com/kukemc/bili-cli';
const MAX_TEXT = 500;
const MAX_IMAGES = 3;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_QR_BYTES = 450_000;

// 二维码由 bili-cli 生成为本地 PNG；页面只接受 data URI 或 https URL。
async function qrDataUri(path) {
  if (typeof path !== 'string' || path === '') return null;
  try {
    const bytes = await readFile(path);
    if (bytes.length === 0 || bytes.length > MAX_QR_BYTES) return null;
    return `data:image/png;base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

function countCodepoints(text) {
  return [...String(text ?? '')].length;
}

function imageExtension(mime) {
  const normal = String(mime ?? '').toLowerCase();
  if (normal === 'image/png') return 'png';
  if (normal === 'image/jpeg' || normal === 'image/jpg') return 'jpg';
  if (normal === 'image/gif') return 'gif';
  if (normal === 'image/webp') return 'webp';
  return null;
}

function mapSendError(result, { multiPart = false } = {}) {
  const code = result.code;
  const message = result.error ?? 'bili-cli 发送失败';
  const hint = result.hint;
  const base = {
    ok: false,
    error: message,
    ...(hint ? { hint } : {}),
  };
  // 文字 + 图片会拆成多条平台消息；中途失败时无法确认前几条是否已发出。
  const preSend = code === 'rate_limited' || code === 'invalid_argument' || code === 'SPAWN_ERROR';
  const outcomeForPart = multiPart && !preSend ? false : undefined;

  if (code === 'rate_limited') {
    const seconds = Number(/(\d+)\s*秒/.exec(message)?.[1] ?? 0);
    return {
      ...base,
      code: 'RATE_LIMITED',
      retryable: true,
      retryAfterMs: seconds > 0 ? seconds * 1000 : 10_000,
      outcomeKnown: true,
    };
  }
  if (code === 'risk_control' || code === 'captcha_required') {
    return { ...base, code: 'RISK_CONTROL', retryable: false, outcomeKnown: outcomeForPart ?? true };
  }
  if (code === 'not_logged_in' || code === 'auth_expired' || code === 'login_expired' || code === 'login_pending') {
    return { ...base, code: 'AUTH', retryable: false, outcomeKnown: outcomeForPart ?? true };
  }
  if (code === 'invalid_argument') {
    const needNew = /没有给你发过私信|不是互关/.test(message);
    return {
      ...base,
      code: needNew ? 'NEED_ALLOW_NEW' : 'INVALID_ARGUMENT',
      retryable: false,
      outcomeKnown: true,
    };
  }
  if (code === 'network_error') {
    return { ...base, code: 'NETWORK', retryable: true, outcomeKnown: false };
  }
  if (code === 'SPAWN_ERROR') {
    return { ...base, code: 'UPSTREAM_UNAVAILABLE', retryable: true, outcomeKnown: true };
  }
  return {
    ...base,
    code: code ?? 'UPSTREAM',
    retryable: Boolean(result.retryable),
    outcomeKnown: outcomeForPart ?? result.outcomeKnown ?? false,
  };
}

async function runInbound(account, emit, signal, cli, logger, state, fetchImpl) {
  const pollSeconds = Math.max(10, Number(account.pollSeconds ?? 20));
  const args = ['--poll', String(pollSeconds)];
  if (account.backlog === true) args.push('--backlog');
  if (account.markRead !== false) args.push('--mark-read');
  // 默认不接收自发消息：AllBot 自己的出站已经由 Outbox 记录，再让 watch 收一次会重复。
  // 需要把手机端发出的消息也收进来时，显式配置 includeSelf: true。
  if (account.includeSelf === true) args.push('--include-self');
  if (account.noPush === true) args.push('--no-push');
  if (account.resyncSeconds !== undefined) {
    args.push('--resync', String(Math.max(30, Number(account.resyncSeconds))));
  }

  // 媒体落盘是异步的；用串行队列保持原有消息顺序，失败时仍发出原草稿。
  let queue = Promise.resolve();
  const enqueue = (task) => {
    queue = queue.then(task).catch((error) => {
      logger.warn?.(`[bilibili] 入站媒体处理失败：${error.message ?? error}`);
    });
  };

  try {
    await cli.watch({
      args,
      signal,
      onEvent: (event) => {
        if (event.event === 'ready') {
          if (event.me) state.selfUid = String(event.me);
          logger.info?.(`[bilibili] bili-cli 已就绪（uid ${state.selfUid || '未知'}）`);
          return;
        }
        if (event.event === 'message') {
          enqueue(async () => {
            const draft = toDraft(event, {
              selfUid: state.selfUid,
              selfName: account.selfName ?? '',
            });
            await cacheInboundMedia(draft, { fetchImpl });
            emit(draft);
          });
          return;
        }
        if (event.event === 'error') {
          const detail = event.error ?? {};
          const error = new Error(detail.message ?? 'bili-cli 监听到错误');
          error.code = detail.code;
          throw error;
        }
        if (event.event === 'warning' || event.event === 'push_lost') {
          const detail = event.error?.message ?? event.reason ?? '';
          logger.warn?.(`[bilibili] ${event.event}${detail ? `：${detail}` : ''}`);
          return;
        }
        if (event.event === 'recovered' || event.event === 'push_connected' || event.event === 'push_restored') {
          logger.info?.(`[bilibili] ${event.event}`);
        }
      },
      onStderr: (chunk) => {
        const text = String(chunk ?? '').trim();
        if (text !== '') logger.warn?.(`[bilibili] ${text}`);
      },
    });
  } finally {
    // 子进程退出后仍要等排队的媒体落盘完成，避免丢最后几条消息。
    await queue;
  }
}

export function createBilibiliProviders({
  binPath = 'bili',
  nodePath = process.execPath,
  cliPath = null,
  env = null,
  accounts = [],
} = {}, deps = {}) {
  const list = accounts.filter((account) => account && account.id);
  const cli = deps.cli ?? createBiliCli({
    binPath,
    nodePath,
    cliPath,
    env,
    spawnImpl: deps.spawnImpl,
  });
  const logger = deps.logger ?? console;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const states = new Map(list.map((account) => [account.id, {
    selfUid: String(account.selfId ?? account.uid ?? ''),
    identity: null,
  }]));
  const loginFlows = new Map();

  function resolveAccount(accountId) {
    const account = list.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  async function cleanupFlow(flowId) {
    const flow = loginFlows.get(flowId);
    if (!flow) return;
    loginFlows.delete(flowId);
    if (flow.qrPath) await unlink(flow.qrPath).catch(() => {});
  }

  function buildAccount(accountId, user) {
    const mid = String(user?.mid ?? '').trim();
    const name = String(user?.name ?? '').trim();
    const existing = accountId ? resolveAccount(accountId) : null;
    const base = existing ?? {
      pollSeconds: 20,
      backlog: false,
      markRead: true,
      includeSelf: false,
      allowNew: false,
    };
    return {
      id: accountId ?? (mid ? `bilibili-${mid}` : `bilibili-${randomUUID().slice(0, 8)}`),
      ...(base.pollSeconds !== undefined ? { pollSeconds: base.pollSeconds } : {}),
      ...(base.backlog !== undefined ? { backlog: base.backlog } : {}),
      ...(base.markRead !== undefined ? { markRead: base.markRead } : {}),
      ...(base.includeSelf !== undefined ? { includeSelf: base.includeSelf } : {}),
      ...(base.allowNew !== undefined ? { allowNew: base.allowNew } : {}),
      ...(base.noPush !== undefined ? { noPush: base.noPush } : {}),
      ...(base.resyncSeconds !== undefined ? { resyncSeconds: base.resyncSeconds } : {}),
      ...(base.selfName ? { selfName: base.selfName } : {}),
      ...(base.selfId ? { selfId: base.selfId } : {}),
      ...(mid ? { uid: mid } : {}),
      ...(name ? { name, label: name } : {}),
    };
  }

  function describeAccount(accountId) {
    const account = resolveAccount(accountId);
    const identity = states.get(accountId)?.identity;
    const label = account.label || account.name || identity?.name || account.id;
    const uid = account.uid || identity?.uid;
    return {
      id: accountId,
      ...(label ? { label } : {}),
      ...(uid ? { detail: `UID ${uid}` } : {}),
    };
  }

  async function resolvePeerName(accountId, { kind = 'dm', nativeId, lastMessageText = null } = {}) {
    if (kind !== 'dm') return null;
    const uid = String(nativeId ?? '');
    if (!/^\d+$/.test(uid)) return null;
    try {
      resolveAccount(accountId);
    } catch {
      return null;
    }
    // B站官方通知/系统账号（84442493013xxxx）没有公开用户资料；
    // 通知正文本身是标题（如「UP主荣誉周报」），优先用它作为会话名。
    if (uid.startsWith('84442493013')) {
      const title = typeof lastMessageText === 'string' ? lastMessageText.trim() : '';
      return title ? title.slice(0, 30) : 'B站官方通知';
    }
    try {
      const result = await cli.run(['user', 'info', uid], {
        signal: AbortSignal.timeout?.(5000),
      });
      if (!result.ok) return null;
      const name = result.data?.name;
      return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
    } catch {
      return null;
    }
  }

  async function statusAccount(accountId) {
    const account = resolveAccount(accountId);
    let result;
    try {
      result = await cli.run(['auth', 'status'], {
        signal: AbortSignal.timeout?.(6000),
      });
    } catch {
      return { state: 'unknown', detail: '状态检测超时' };
    }
    if (!result.ok) {
      if (result.code === 'not_logged_in') return { state: 'offline', detail: 'bili-cli 未登录' };
      if (result.code === 'auth_expired' || result.code === 'login_expired') {
        return { state: 'expired', detail: '登录已失效' };
      }
      if (result.code === 'login_pending') return { state: 'offline', detail: '等待扫码登录' };
      return { state: 'unknown', detail: result.error ?? '状态检测失败' };
    }
    const data = result.data ?? {};
    if (data.logged_in !== true) return { state: 'unknown', detail: 'bili-cli 未返回登录状态' };
    const user = data.user ?? {};
    const mid = String(user.mid ?? '');
    const name = String(user.name ?? '');
    if (account.uid && mid && String(account.uid) !== mid) {
      return { state: 'expired', detail: `当前登录 UID ${mid} 与配置 ${account.uid} 不一致` };
    }
    const state = states.get(accountId);
    if (state) state.identity = { uid: mid, name };
    return { state: 'online', ...(mid ? { detail: `UID ${mid}` } : {}) };
  }

  async function startLogin({ accountId = null } = {}) {
    if (accountId) resolveAccount(accountId);
    const flowId = randomUUID();
    const qrPath = join(tmpdir(), `allbot-bili-qr-${flowId}.png`);
    const result = await cli.run(['auth', 'login', '--qr-out', qrPath], {
      signal: AbortSignal.timeout?.(15000),
    });
    if (!result.ok) {
      await unlink(qrPath).catch(() => {});
      return {
        flowId,
        kind: 'external',
        state: 'failed',
        title: 'B站登录失败',
        message: result.error ?? 'bili auth login 失败',
        instructions: '先安装 bili-cli 并运行 bili auth login，然后点“检测”。',
      };
    }
    const data = result.data ?? {};
    const image = await qrDataUri(data.qr_image ?? qrPath);
    const expiresAt = new Date(Date.now() + (Number(data.expires_in) || 180) * 1000).toISOString();
    const flow = { id: flowId, accountId, qrPath, expiresAt, kind: image ? 'qr' : 'external' };
    loginFlows.set(flowId, flow);
    if (!image) {
      return {
        flowId,
        kind: 'external',
        state: 'pending',
        title: 'B站扫码登录',
        instructions: '在终端运行 bili auth login，用 B站 App 扫码；完成后点“检测”。',
        message: '未能从 bili-cli 获取二维码图片',
        ...(typeof data.qr_url === 'string' ? { url: data.qr_url } : {}),
      };
    }
    return {
      flowId,
      kind: 'qr',
      state: 'pending',
      title: 'B站扫码登录',
      instructions: '用 B站 App 扫描二维码',
      qr: { image, expiresAt },
      pollMs: 2000,
    };
  }

  async function pollLogin(flowId) {
    const flow = loginFlows.get(flowId);
    if (!flow) {
      return { flowId, kind: 'external', state: 'failed', message: '登录流程已失效，请重新发起' };
    }

    let result;
    try {
      result = await cli.run(['auth', 'status'], {
        signal: AbortSignal.timeout?.(6000),
      });
    } catch {
      return { flowId, kind: flow.kind, state: 'pending', message: '登录状态查询超时，稍后重试' };
    }

    if (result.ok) {
      const data = result.data ?? {};
      if (data.logged_in === true) {
        const user = data.user ?? {};
        if (!user.mid) {
          await cleanupFlow(flowId);
          return { flowId, kind: flow.kind, state: 'failed', message: 'bili-cli 未返回 UID' };
        }
        let account;
        try {
          account = buildAccount(flow.accountId, user);
        } catch (error) {
          await cleanupFlow(flowId);
          return { flowId, kind: flow.kind, state: 'failed', message: error.message };
        }
        await cleanupFlow(flowId);
        return {
          flowId,
          kind: flow.kind,
          state: 'success',
          message: '登录成功',
          result: {
            config: {
              path: ['bilibili', 'accounts'],
              account,
            },
          },
        };
      }
      const image = flow.qrPath ? await qrDataUri(flow.qrPath) : null;
      return {
        flowId,
        kind: flow.kind,
        state: 'pending',
        message: '登录状态尚未生效，稍后重试',
        ...(image ? { qr: { image, expiresAt: flow.expiresAt } } : {}),
      };
    }

    if (result.code === 'login_pending') {
      const scanned = Boolean(result.detail?.scanned);
      const image = flow.qrPath ? await qrDataUri(flow.qrPath) : null;
      return {
        flowId,
        kind: flow.kind,
        state: scanned ? 'scanned' : 'pending',
        message: scanned ? '已扫码，等待手机确认' : '等待扫码',
        ...(image ? { qr: { image, expiresAt: flow.expiresAt } } : {}),
      };
    }
    if (result.code === 'login_expired') {
      await cleanupFlow(flowId);
      return { flowId, kind: flow.kind, state: 'expired', message: result.error ?? '二维码已过期' };
    }
    if (result.code === 'not_logged_in') {
      return { flowId, kind: flow.kind, state: 'pending', message: '等待扫码登录' };
    }
    if (result.code === 'auth_expired') {
      await cleanupFlow(flowId);
      return { flowId, kind: flow.kind, state: 'failed', message: result.error ?? '登录失败' };
    }
    return { flowId, kind: flow.kind, state: 'pending', message: '登录状态暂时无法确认，稍后重试' };
  }

  async function cancelLogin(flowId) {
    await cleanupFlow(flowId);
  }

  async function logoutAccount(accountId) {
    resolveAccount(accountId);
    // bili-cli 只有一个本地登录态；解绑时一并清理，失败不阻断配置删除。
    await cli.run(['auth', 'logout'], { signal: AbortSignal.timeout?.(6000) });
  }

  async function sendSegments(accountId, peer, outgoing, signal) {
    const account = resolveAccount(accountId);
    const receiverId = typeof peer === 'string' ? peer : peer?.id;
    if (!/^\d+$/.test(String(receiverId ?? ''))) {
      return { ok: false, error: 'B站私信目标必须是数字 UID', retryable: false, code: 'INVALID_TARGET' };
    }
    if (peer && typeof peer === 'object' && peer.messageType && peer.messageType !== 'dm') {
      return { ok: false, error: 'B站只支持私聊', retryable: false, code: 'UNSUPPORTED_TARGET' };
    }

    const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
    const text = quoteSegmentsText(segments)
      + segments
        .filter((segment) => segment.type === 'text')
        .map((segment) => segment.text ?? '')
        .join('');
    const images = segments.filter((segment) => segment.type === 'image');
    const unsupported = segments.find((segment) => (
      !['text', 'image'].includes(segment.type)
      && !(segment.type === 'custom' && isQuoteSchema(segment.schema))
    ));
    if (unsupported) {
      return {
        ok: false,
        error: `B站不支持发送 ${unsupported.type} 段`,
        retryable: false,
        code: 'UNSUPPORTED_SEGMENT',
      };
    }
    if (text === '' && images.length === 0) {
      return { ok: false, error: '没有可发送的内容', retryable: false, code: 'USAGE' };
    }
    if (countCodepoints(text) > MAX_TEXT) {
      return {
        ok: false,
        error: `B站私信最多 ${MAX_TEXT} 字，当前 ${countCodepoints(text)} 字`,
        retryable: false,
        code: 'TEXT_TOO_LONG',
      };
    }
    if (images.length > MAX_IMAGES) {
      return {
        ok: false,
        error: `B站一次最多发送 ${MAX_IMAGES} 张图片`,
        retryable: false,
        code: 'TOO_MANY_IMAGES',
      };
    }

    const args = [String(receiverId)];
    if (text !== '') args.push('--file', '-');
    let tempDir = null;
    try {
      if (images.length > 0) {
        tempDir = await mkdtemp(join(tmpdir(), 'allbot-bili-'));
        for (const [index, segment] of images.entries()) {
          const resolved = await mediaBytes(segment.media, {
            fetchImpl: deps.fetchImpl ?? globalThis.fetch,
            signal,
          });
          if (!resolved.ok) return resolved;
          const extension = imageExtension(resolved.mime);
          if (!extension) {
            return {
              ok: false,
              error: `B站图片格式不支持：${resolved.mime ?? '未知'}`,
              retryable: false,
              code: 'UNSUPPORTED_MEDIA',
            };
          }
          if (resolved.bytes.length > MAX_IMAGE_BYTES) {
            return {
              ok: false,
              error: 'B站图片超过 20MB',
              retryable: false,
              code: 'MEDIA_TOO_LARGE',
            };
          }
          const path = join(tempDir, `image-${index}.${extension}`);
          await writeFile(path, resolved.bytes);
          args.push('--image', path);
        }
      }

      if (account.allowNew === true || deps.allowNew === true) args.push('--allow-new');

      const result = await cli.send(args, {
        signal,
        ...(text !== '' ? { input: text } : {}),
      });
      if (!result.ok) {
        return mapSendError(result, { multiPart: (text !== '' ? 1 : 0) + images.length > 1 });
      }

      const data = result.data ?? {};
      if (data.sent !== true) {
        return {
          ok: false,
          error: 'bili-cli 没有确认发送成功',
          retryable: false,
          outcomeKnown: true,
          code: 'UPSTREAM',
        };
      }
      const keys = Array.isArray(data.msg_keys) ? data.msg_keys.filter((key) => key !== null && key !== undefined) : [];
      return {
        ok: true,
        ...(keys.length > 0 ? { platformMessageId: String(keys[keys.length - 1]) } : {}),
      };
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return [defineProvider({
    id: 'bilibili',
    label: 'B站私信',
    platform: 'B站',
    way: WAY.cli,
    access: { type: 'cli', capabilities: ['cli'] },
    status: STATUS.implemented,
    risk: RISK.high,
    source: SOURCE,
    login: {
      kind: 'qr',
      hint: '页面可直接扫码绑定/重新登录；也可先在终端运行 bili auth login',
    },
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: ['image'], outbound: ['image'] },
      segments: {
        receive: ['text', 'image', 'sticker', 'custom', 'unsupported'],
        send: ['text', 'image', 'custom'],
      },
      custom: ['bilibili.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
      maxTextLength: { value: MAX_TEXT, unit: 'codepoints' },
    },
    accounts: {
      listAccountIds: () => list.map((account) => account.id),
      resolveAccount,
      describe: describeAccount,
      status: statusAccount,
      resolvePeerName,
      configPath: () => ['bilibili', 'accounts'],
      logout: logoutAccount,
      login: {
        start: startLogin,
        poll: pollLogin,
        cancel: cancelLogin,
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        const state = states.get(accountId);
        // bili dm watch 是外部长进程；退出（网络、风控、CLI 重启）后在本进程内有界重连，
        // 否则 hub 只会记录一次异常退出，入站就永久停了。
        let backoff = 5000;
        while (!signal.aborted) {
          try {
            await runInbound(account, emit, signal, cli, logger, state, fetchImpl);
            return;
          } catch (error) {
            if (signal.aborted) return;
            // 登录态/凭据类错误重试没有意义，交给上层和账号面板处理。
            if (/^(auth_expired|not_logged_in|login_expired|login_pending)$/.test(String(error.code ?? ''))) {
              throw error;
            }
            logger.error?.(`[bilibili] dm watch 退出：${error.message}`);
          }
          if (signal.aborted) return;
          await new Promise((resolve) => {
            if (signal.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, backoff);
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          backoff = Math.min(backoff * 2, 60000);
        }
      },
    },
    outbound: {
      send: sendSegments,
      async sendText(accountId, peer, message, signal) {
        return sendSegments(accountId, peer, {
          segments: [{ type: 'text', text: String(message?.text ?? '') }],
        }, signal);
      },
    },
  })];
}
