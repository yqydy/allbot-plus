// catbus provider：一个包注册多个平台（闲鱼 / 淘宝 / 小红书 / 京东）。
// 平台差异只在 id、label 与是否支持群聊，能参数化就不复制代码。
// 抖音已迁到 provider-douyin，不再由本包注册。
//
// 上游（开源，MIT）：https://github.com/cv-cat/catbus（npm 包 catbus-cli，当前验证版本 0.3.0）
// 闲鱼平台说明：https://github.com/cv-cat/catbus/blob/master/docs/platforms/xianyu.md
// 输出契约（Message / Media / UserRef）：https://github.com/cv-cat/catbus/blob/master/AGENTS.md
// 升级 catbus 后先复核上述契约，再改本文件；字段差异见 docs/research/xianyu-catbus-msg-contract.md。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { cacheInboundUrl } from '../shared/inbound-media.js';
import { uploadPath } from '../shared/outbound-media.js';
import { isQuoteSchema, quoteSegmentsText } from '../shared/quote.js';
import { createCatbusClient } from './src/client.js';
import { createCatbusAccounts } from './src/accounts.js';
import { createXianyuWake } from './src/xianyu-im.js';
import { createXianyuPoller } from './src/xianyu-poll.js';
import {
  createTaobaoWake,
  pauseTaobaoWake,
  rememberSentMessageId,
  resumeTaobaoWake,
  stopTaobaoWake,
  taobaoWakeState,
} from './src/taobao-im.js';
import { createWakeLease } from './src/wake-lease.js';
import { JD_SOURCE, isJdSelfMessage, isJdSystemMessage, jdPlatformMeta, jdSendTargetError } from './src/jd.js';
import { TAOBAO_SOURCE, taobaoPlatformMeta, taobaoSendError, taobaoSendTarget } from './src/taobao.js';
import { XHS_SOURCE, isXhsSelfMessage, xhsPlatformMeta, xhsSendTargetError } from './src/xhs.js';

// media 按 catbus 实际支持声明：抖音支持图片/视频/文件，闲鱼/淘宝仅图片，小红书/京东仅文本。
const PLATFORMS = {
  xianyu: {
    label: '闲鱼',
    chatTypes: ['dm'],
    media: { inbound: ['image'], outbound: ['image'] },
    segments: { receive: ['text', 'image', 'custom', 'unsupported'], send: ['text', 'image'] },
  },
  // taobao 的差异（Cookie 登录、--item 发起、只支持文字/图片）集中在 src/taobao.js。
  taobao: taobaoPlatformMeta,
  // xhs 的差异（群聊只读、文本出站、自发消息识别）集中在 src/xhs.js。
  xhs: xhsPlatformMeta,
  // jd 的差异（买家侧咚咚、文本出站、系统消息/自发消息识别）集中在 src/jd.js。
  jd: jdPlatformMeta,
};

function platformMeta(id) {
  return PLATFORMS[id] ?? { label: id, chatTypes: ['dm'], media: { inbound: [], outbound: [] } };
}

// catbus Message.created_at 是 ISO 字符串；兼容旧样本里的秒/毫秒时间戳与字段别名。
function toTimestamp(item) {
  const value = item.created_at ?? item.timestamp ?? item.createdAt ?? item.time;
  if (typeof value === 'number') {
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  return value;
}

// catbus Media：{ id, type, url, width, height, duration }，duration 单位为秒。
// 入站允许缺 mime/size；width/height 必须是正整数才写入，避免 null 被 AMS 校验拒绝。
function toPositiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? number : null;
}

function toMedia(item, platform, accountId) {
  const hasMediaList = Array.isArray(item.media)
    || (item.media && typeof item.media === 'object');
  const list = Array.isArray(item.media)
    ? item.media
    : (item.media && typeof item.media === 'object' ? [item.media] : []);
  // 只有「消息自带 media」时才用这一项；media 明确为空数组时不能回退成消息本体，
  // 否则 xhs 的 type=image + media:[] 会把 message.id 当成媒体 id。
  const fromList = list[0] !== undefined;
  const raw = fromList ? list[0] : (hasMediaList ? null : item);
  const url = raw
    ? (typeof raw === 'string' ? raw : (raw?.url ?? item.url))
    : null;

  if (url) {
    const width = toPositiveInt(raw?.width);
    const height = toPositiveInt(raw?.height);
    const seconds = typeof raw?.duration === 'number' && raw.duration >= 0 ? raw.duration : null;
    const durationMs = typeof raw?.durationMs === 'number' && raw.durationMs >= 0
      ? Math.round(raw.durationMs)
      : (seconds === null ? null : Math.round(seconds * 1000));
    return {
      kind: 'url',
      url: String(url),
      ...(raw?.mime ? { mime: String(raw.mime) } : {}),
      ...(Number.isInteger(raw?.size) && raw.size >= 0 ? { size: raw.size } : {}),
      ...(width === null ? {} : { width }),
      ...(height === null ? {} : { height }),
      ...(durationMs === null ? {} : { durationMs }),
    };
  }

  const id = fromList ? raw?.id : item.mediaId;
  if (!id) return null;
  return {
    kind: 'native',
    native: { platform, connectionId: `${platform}|${accountId}`, id: String(id) },
  };
}

function toSegments(item, platform, accountId) {
  const type = item.type ?? (item.text ? 'text' : 'other');
  if (type === 'text') {
    // 空文本也保留一个 text 段，避免 core 因 segments 为空拒收整条消息。
    return [{ type: 'text', text: typeof item.text === 'string' ? item.text : '' }];
  }
  if (type === 'image' || (type === 'video' && platform === 'xhs')) {
    // catbus media 是数组：一张图/一个视频一个 AMS 段，不能只取第一项。
    const entries = Array.isArray(item.media)
      ? item.media
      : (item.media && typeof item.media === 'object' ? [item.media] : []);
    const segments = entries
      .map((entry) => toMedia({ media: [entry] }, platform, accountId))
      .filter(Boolean)
      .map((media) => ({ type, media }));
    // 旧样本可能把媒体放在消息顶层（item.url / item.mediaId），只在没有 media 字段时回退；
    // 明确 media:[] 时不能回退成消息本体，否则 message.id 会被当成媒体 id。
    if (segments.length === 0 && !item.media) {
      const media = toMedia(item, platform, accountId);
      if (media) segments.push({ type, media });
    }
    if (segments.length > 0) return segments;
    // catbus 可能只给类型不给可访问 URL（尤其 xhs/jd 视频）；保留 unsupported，
    // 不要静默丢整条消息，也不要把消息 id 当成媒体 id。
    return [{
      type: 'unsupported',
      nativeType: type,
      summary: type === 'image' ? '[图片：catbus 未提供可访问 URL]' : '[视频：catbus 未提供可访问 URL]',
    }];
  }
  if (type === 'video') {
    return [{ type: 'unsupported', nativeType: 'video', summary: '[视频：该平台不支持视频入站]' }];
  }
  if (type === 'card') {
    const card = item.card ?? item.data?.card ?? null;
    return [{
      type: 'custom',
      platform,
      schema: `${platform}.card.v1`,
      description: `${platform} 平台卡片消息：卡片结构见 payload，text 是纯文本兜底`,
      payload: card && typeof card === 'object' ? card : { raw: item },
      fallbackText: typeof item.text === 'string' && item.text !== '' ? item.text : '[卡片]',
    }];
  }
  // 平台给了原始文字时放进 summary：AMS §5.3 用 summary 生成 text，
  // 这样文件/系统通知等未支持类型仍然能在列表里显示可读内容。
  return [{
    type: 'unsupported',
    nativeType: String(type),
    summary: typeof item.text === 'string' && item.text.trim() !== '' ? item.text : '[暂不支持的消息段]',
  }];
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

// catbus 的 UserRef 字段各平台不完全一致：from.name / nickname / nickName / title；
// 入站 sender.name 会被共享层用作会话昵称（peerName），所以这里尽量填全。
function senderRef(item) {
  const raw = item.from ?? item.sender;
  if (raw && typeof raw === 'object') {
    const name = firstString(raw.name, raw.nickname, raw.nickName, raw.displayName, raw.title);
    return {
      id: String(raw.id ?? raw.userId ?? raw.uid ?? item.senderId ?? ''),
      ...(name ? { name } : {}),
    };
  }
  const name = firstString(item.senderName, item.senderNick, item.nickName, item.nickname);
  return {
    id: String(typeof raw === 'string' ? raw : (item.senderId ?? '')),
    ...(name ? { name } : {}),
  };
}

// 兼容两种 JSONL 形态：
// 1. catbus 现行契约：conversation_id / from / created_at / media[{ id,type,url,... }]
// 2. 早期样本：conversation / sender / timestamp / media[{ url,mime,size,... }]
function toDraft(item, platform, accountId, account) {
  const conversation = item.conversation_id
    ?? item.conversation
    ?? item.conversationId
    ?? item.sessionId
    ?? item.chatId;
  const hasGroupPrefix = typeof conversation === 'string' && conversation.startsWith('group:');
  const messageType = hasGroupPrefix || item.messageType === 'group' || (!conversation && item.groupId)
    ? 'group'
    : 'dm';
  const sessionId = conversation ?? (messageType === 'group' ? item.groupId : item.userId);
  const segments = Array.isArray(item.segments) ? item.segments : toSegments(item, platform, accountId);

  const from = senderRef(item);
  const text = item.text ?? item.content ?? item.messageStr;
  const isSystem = platform === 'jd' && isJdSystemMessage(item);
  const isSelf = !isSystem && (platform === 'xhs'
    ? isXhsSelfMessage(item, { messageType, sessionId, senderId: from?.id, account })
    : platform === 'jd'
      ? isJdSelfMessage(item, { senderId: from?.id, account })
      : Boolean(item.is_self ?? item.isSelf ?? (account?.selfId && from?.id && String(account.selfId) === String(from.id))));

  return {
    messageId: item.id ?? item.messageId,
    messageType,
    sessionId,
    sender: from,
    ...(typeof text === 'string' && text !== '' ? { messageStr: text } : {}),
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    // 不再把 catbus 原始 media 直接挂到 AMS 消息上；AMS media 由 segments 派生。
    direction: isSystem ? 'system' : (isSelf ? 'outbound' : 'inbound'),
    isSelf,
    threadId: null,
    timestamp: toTimestamp(item),
    raw: item,
  };
}

const CACHEABLE_SEGMENT_TYPES = new Set(['image', 'video', 'audio', 'file']);

// 入站临时 URL 在接收时落盘为 uploadId，避免平台链接过期后收件箱无法预览。
// 下载失败时保留原 url 媒体，绝不因此丢弃消息。
async function cacheSegmentMedia(segments, fetchImpl) {
  if (!Array.isArray(segments)) return segments;
  for (const segment of segments) {
    if (!CACHEABLE_SEGMENT_TYPES.has(segment?.type)) continue;
    const media = segment.media;
    if (!media || media.kind !== 'url' || !media.url) continue;
    const cached = await cacheInboundUrl({
      url: media.url,
      mime: media.mime,
      filename: media.filename ?? segment.filename,
      width: media.width,
      height: media.height,
      fetchImpl,
    });
    if (cached) {
      segment.media = {
        ...cached,
        ...(media.durationMs !== undefined ? { durationMs: media.durationMs } : {}),
        ...(media.thumbnail ? { thumbnail: media.thumbnail } : {}),
      };
    }
  }
  return segments;
}

// 出站白名单：catbus 各平台 `msg send` 支持的段不同，超出白名单的段在 spawn 前拒绝，
// 不允许把图片/视频悄悄降级成文本，也不把 CLI 的退出码 2 当成唯一的错误信号。
function sendSegmentError(platform, sendSegments, outgoing) {
  const allowed = new Set(sendSegments);
  for (const segment of outgoing?.segments ?? []) {
    if (allowed.has(segment.type)) continue;
    if (segment.type === 'custom' && isQuoteSchema(segment.schema)) continue;
    return {
      ok: false,
      error: `${platform} 不支持发送 ${segment.type} 段`,
      retryable: false,
      code: 'UNSUPPORTED_SEGMENT',
    };
  }
  return null;
}

export function createCatbusProviders({ binPath = 'catbus', accounts = [] } = {}, deps = {}) {
  // 即使配置里还没有账号，也注册四个平台，让新用户的「渠道账号」页面能看到可绑定入口。
  const groups = new Map([
    ['xianyu', []],
    ['taobao', []],
    ['xhs', []],
    ['jd', []],
  ]);
  for (const account of accounts) {
    if (!account?.platform) continue;
    // 抖音已迁到 provider-douyin（@alemonjs/douyin SDK）；旧配置里的 douyin 账号不再注册，避免渠道 id 冲突。
    if (account.platform === 'douyin') continue;
    if (!groups.has(account.platform)) groups.set(account.platform, []);
    groups.get(account.platform).push(account);
  }

  return [...groups].map(([platform, list]) => {
    const meta = platformMeta(platform);
    const sendSegments = meta.segments?.send
      ?? (platform === 'xianyu' || platform === 'taobao' ? ['text', 'image'] : ['text']);

    function resolveAccount(accountId) {
      const account = list.find((item) => item.id === accountId);
      if (!account) throw new Error(`未知账号：${accountId}`);
      return account;
    }

    function clientFor(account) {
      return createCatbusClient({
        binPath,
        platform,
        account,
        spawnImpl: deps.spawnImpl,
      });
    }

    const runtimes = new Map();
    const accountsApi = createCatbusAccounts({
      platform,
      accounts: list,
      resolveAccount,
      clientFor,
      binPath,
      spawnImpl: deps.spawnImpl,
      runtimes,
      taobaoWakeState,
      stopTaobaoWake,
      templateAccount: list[0] ?? accounts.find((account) => account.script) ?? null,
      logger: deps.logger ?? console,
      now: deps.now,
      env: deps.env,
      xhsStatusTimeoutMs: deps.xhsStatusTimeoutMs,
      xhsQrWaitMs: deps.xhsQrWaitMs,
      xhsLoginTimeoutMs: deps.xhsLoginTimeoutMs,
      jdStatusTimeoutMs: deps.jdStatusTimeoutMs,
      jdQrWaitMs: deps.jdQrWaitMs,
      jdPollStatusTimeoutMs: deps.jdPollStatusTimeoutMs,
    });

    const withWakePaused = createWakeLease({
      pauseMs: deps.wakePauseMs ?? 15000,
      settleMs: deps.wakeLeaseSettleMs ?? 1200,
      sleepImpl: deps.wakeLeaseSleep,
    });

    function wakeRuntime(accountId, account) {
      if (typeof deps.wakeRuntime === 'function') return deps.wakeRuntime(platform, accountId, account);
      if (platform === 'xianyu') return runtimes.get(accountId) ?? null;
      if (platform === 'taobao') {
        const key = account.account ?? accountId;
        const state = taobaoWakeState(key);
        // 没有正在运行的淘宝唤醒时不要人为等 1.2s。
        if (!state?.registered) return null;
        return {
          pause: (ms) => pauseTaobaoWake(key, ms),
          resume: () => resumeTaobaoWake(key),
        };
      }
      return null;
    }

    return defineProvider({
      id: platform,
      label: meta.label,
      platform: meta.label,
      way: WAY.cli,
      access: { type: 'cli', capabilities: ['cli'] },
      status: STATUS.implemented,
      risk: RISK.high,
      source: platform === 'xhs'
        ? XHS_SOURCE
        : (platform === 'jd'
          ? JD_SOURCE
          : (platform === 'taobao'
            ? TAOBAO_SOURCE
            : (platform === 'xianyu'
              ? 'catbus / MIT + 自研 IMPaaS 唤醒'
              : 'catbus / MIT'))),
      login: {
        kind: ['xianyu', 'xhs', 'jd'].includes(platform) ? 'qr' : 'external',
        hint: meta.loginHint ?? (platform === 'xianyu'
          ? '用闲鱼 App 扫码登录；AllBot 自动监听唤醒并拉历史'
          : platform === 'xhs'
            ? '在页面「渠道账号」扫码登录；或运行 catbus xhs auth login -a default'
            : '先用 catbus 登录该平台，再启动监听'),
      },
      ...(platform === 'taobao' ? {
        note: '会与手机淘宝 App 抢消息：建议 AllBot 使用专用淘宝账号，或在收到新会话时把 App 切后台',
      } : {}),
      capabilities: {
        chatTypes: meta.chatTypes,
        media: meta.media,
        segments: {
          receive: meta.segments?.receive ?? ['text', 'image', 'video', 'custom', 'unsupported'],
          send: [...new Set([...sendSegments, 'custom'])],
        },
        custom: [`${platform}.quote.v1`],
        reply: { quote: false, thread: false, passive: false },
      },
      accounts: {
        listAccountIds: () => list.map((account) => account.id),
        resolveAccount,
        ...(accountsApi ?? {}),
      },
      inbound: {
        async start(accountId, emit, signal) {
          // 可能早于启动就被 stop：已 abort 就不建子进程
          if (signal.aborted) return;
          const account = resolveAccount(accountId);
          const client = createCatbusClient({
            binPath,
            platform,
            account,
            spawnImpl: deps.spawnImpl,
          });

          // 入站媒体落盘是异步的：串行处理所有来源（listen / 轮询 / 唤醒），保持消息顺序。
          let inboundTail = Promise.resolve();
          const flushInbound = () => inboundTail.catch(() => {});
          const enqueueInbound = (task) => {
            inboundTail = inboundTail.then(task, task).catch(() => {});
          };
          const onItem = (item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return;
            enqueueInbound(async () => {
              const draft = toDraft(item, platform, accountId, account);
              await cacheSegmentMedia(draft.segments, deps.fetchImpl);
              emit(draft);
            });
          };

          const listen = () => client.listen({
            signal,
            onLine: (line) => {
              let item;
              try {
                item = JSON.parse(line);
              } catch {
                return;
              }
              onItem(item);
            },
          });

          // 淘宝：catbus 0.3.0 的 listen 同样会跳过 contentType:8 会话唤醒；
          // 有 catbus 登录态时走自研 IMPaaS 唤醒 + `msg history` 拉正文。
          if (platform === 'taobao') {
            const wake = createTaobaoWake({
              client,
              account,
              binPath,
              fetchImpl: deps.fetchImpl,
              signal,
              onDraft: onItem,
              logger: deps.logger ?? console,
            });
            if (wake) {
              await wake.start();
              await flushInbound();
              return;
            }
            (deps.logger ?? console).warn?.('[taobao] 没有可用 catbus 登录态，回退 catbus msg listen');
            await listen();
            await flushInbound();
            return;
          }

          // 闲鱼：catbus 0.3.0 的 listen 会跳过 contentType:8 会话唤醒。
          // 有登录态时改成「唤醒监听 + session.sync/history 轮询」：唤醒负责发现新会话，
          // 轮询负责拉正文；没有登录态时退回原来的 catbus msg listen。
          if (platform === 'xianyu') {
            const poller = createXianyuPoller({
              client,
              account,
              fetchImpl: deps.fetchImpl,
              intervalMs: deps.xianyuPollIntervalMs ?? 5000,
              onDraft: onItem,
              signal,
              logger: deps.logger ?? console,
            });
            const wake = createXianyuWake({
              account,
              fetchImpl: deps.fetchImpl,
              signal,
              onSession: (sessionId, time) => poller?.noteSession(sessionId, time),
              logger: deps.logger ?? console,
            });

            const runtime = {
              pause(ms) {
                wake?.pause?.(ms);
              },
              stop() {
                poller?.stop?.();
                wake?.stop?.();
              },
            };
            runtimes.set(accountId, runtime);
            const cleanup = () => {
              runtime.stop();
              if (runtimes.get(accountId) === runtime) runtimes.delete(accountId);
            };
            if (signal.aborted) {
              cleanup();
              return;
            }
            signal.addEventListener('abort', cleanup, { once: true });

            try {
              if (poller && wake) {
                await Promise.all([poller.start(), wake.start()]);
                return;
              }
              const tasks = [listen()];
              if (poller) tasks.push(poller.start());
              await Promise.all(tasks);
              return;
            } finally {
              cleanup();
              await flushInbound();
            }
          }

          // xhs / jd：catbus msg listen 是外部长进程；异常退出时在本进程内有界重连。
          let backoff = 5000;
          while (!signal.aborted) {
            try {
              await listen();
              await flushInbound();
              return;
            } catch (error) {
              if (signal.aborted) {
                await flushInbound();
                return;
              }
              (deps.logger ?? console).warn?.(`[${platform}] msg listen 退出：${error.message}`);
            }
            if (signal.aborted) {
              await flushInbound();
              return;
            }
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, backoff);
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve();
              }, { once: true });
            });
            backoff = Math.min(backoff * 2, 60000);
          }
          await flushInbound();
        },
      },
      outbound: {
        async send(accountId, peer, outgoing, signal) {
          const account = resolveAccount(accountId);
          const conversationId = typeof peer === 'string' ? peer : peer?.id;
          const targetError = platform === 'xhs'
            ? xhsSendTargetError(conversationId, peer?.messageType)
            : (platform === 'jd'
              ? jdSendTargetError(conversationId)
              : (platform === 'taobao' ? taobaoSendError(conversationId, outgoing?.segments) : null));
          if (targetError) return targetError;
          const segmentError = sendSegmentError(platform, sendSegments, outgoing);
          if (segmentError) return segmentError;
          const client = createCatbusClient({
            binPath,
            platform,
            account,
            spawnImpl: deps.spawnImpl,
          });

          const text = quoteSegmentsText(outgoing?.segments)
            + (outgoing?.segments ?? [])
              .filter((segment) => segment.type === 'text')
              .map((segment) => segment.text ?? '')
              .join('');

          const flags = {};
          const images = [];
          let tempDir = null;
          let mediaError = null;
          const mediaValue = (media, index) => {
            if (media?.kind === 'url') return media.url;
            if (media?.kind === 'uploadId') return uploadPath(media.uploadId);
            if (media?.kind === 'data' && typeof media.data === 'string' && media.data !== '') {
              try {
                if (!tempDir) tempDir = mkdtempSync(join(tmpdir(), 'allbot-catbus-'));
                const mime = String(media.mime ?? 'image/png').toLowerCase();
                const ext = mime.includes('jpeg') || mime.includes('jpg')
                  ? '.jpg'
                  : (mime.includes('png') ? '.png' : '.bin');
                const file = join(tempDir, `media-${index}${ext}`);
                writeFileSync(file, Buffer.from(media.data, 'base64'), { mode: 0o600 });
                return file;
              } catch (error) {
                mediaError = error.message;
                return null;
              }
            }
            return null;
          };

          try {
            let unresolvedMedia = null;
            for (const [index, segment] of (outgoing?.segments ?? []).entries()) {
              if (segment.type === 'image') {
                const value = mediaValue(segment.media, index);
                if (value) images.push(value);
                else unresolvedMedia ??= 'image';
              }
              if (segment.type === 'video') {
                const value = mediaValue(segment.media, index);
                if (value) flags.video = value;
                else unresolvedMedia ??= 'video';
              }
              if (segment.type === 'file') {
                const value = mediaValue(segment.media, index);
                if (value) flags.file = value;
                else unresolvedMedia ??= 'file';
              }
              if (segment.type === 'link') {
                if (segment.url) flags.share = segment.url;
                else unresolvedMedia ??= 'link';
              }
            }
            if (mediaError) {
              return { ok: false, error: `媒体数据写入失败：${mediaError}`, retryable: false, code: 'MEDIA_UNRESOLVED' };
            }
            // native 媒体无法转成本地文件时明确报错，不能静默只发文字。
            if (unresolvedMedia) {
              return {
                ok: false,
                error: `catbus 无法解析 ${unresolvedMedia} 媒体引用`,
                retryable: false,
                code: 'MEDIA_UNRESOLVED',
              };
            }

            const target = platform === 'taobao' ? taobaoSendTarget(conversationId) : null;
            const performSend = () => client.send(text, target?.conversation ?? conversationId, {
              signal,
              ...flags,
              ...(images.length > 0 ? { image: images } : {}),
              ...(target?.item !== undefined ? { item: target.item } : {}),
            });
            const runtime = wakeRuntime(accountId, account);
            const result = runtime ? await withWakePaused(runtime, performSend) : await performSend();
            if (platform === 'taobao' && result?.ok && result.platformMessageId) {
              rememberSentMessageId(result.platformMessageId);
            }
            return result;
          } finally {
            if (tempDir) {
              try {
                rmSync(tempDir, { recursive: true, force: true });
              } catch {
                // 临时目录清理失败不影响发送结果
              }
            }
          }
        },
        async sendText(accountId, peer, message, signal) {
          const account = resolveAccount(accountId);
          const conversationId = typeof peer === 'string' ? peer : peer?.id;
          const targetError = platform === 'xhs'
            ? xhsSendTargetError(conversationId, peer?.messageType)
            : (platform === 'jd'
              ? jdSendTargetError(conversationId)
              : (platform === 'taobao' ? taobaoSendError(conversationId) : null));
          if (targetError) return targetError;
          const client = createCatbusClient({
            binPath,
            platform,
            account,
            spawnImpl: deps.spawnImpl,
          });
          const target = platform === 'taobao' ? taobaoSendTarget(conversationId) : null;
          const performSend = () => client.send(message?.text ?? '', target?.conversation ?? conversationId, {
            signal,
            ...(target?.item !== undefined ? { item: target.item } : {}),
          });
          const runtime = wakeRuntime(accountId, account);
          const result = runtime ? await withWakePaused(runtime, performSend) : await performSend();
          if (platform === 'taobao' && result?.ok && result.platformMessageId) {
            rememberSentMessageId(result.platformMessageId);
          }
          return result;
        },
      },
    });
  });
}
