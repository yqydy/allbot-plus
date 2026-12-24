// 抖音 provider：通过 scripts/douyin-bridge 子进程调用 @alemonjs/douyin 的桌面 IM SDK。
// 上游（MIT）：https://github.com/lemonade-lab/alemonjs  ·  npm: @alemonjs/douyin
// 选型与真机证据：docs/research/douyin-sdk-integration.md
import { spawn } from 'node:child_process';
import { createDecipheriv, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { basename, dirname, resolve } from 'node:path';
import {
  cacheInboundUrl,
  ensureImageFilename,
  isPublicHttpUrl,
  saveInboundBytes,
  sniffImageMime,
} from '../shared/inbound-media.js';
import { extensionForMime, readUploadMeta, uploadPath } from '../shared/outbound-media.js';
import { isQuoteSchema, quoteBlockText, quoteSegmentsText } from '../shared/quote.js';
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';

const DEFAULT_BRIDGE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'scripts',
  'douyin-bridge',
  'index.mjs',
);

const CONFIG_PATH = ['douyin', 'accounts'];
const LOGIN_TTL_MS = 5 * 60 * 1000;
const INBOUND_MEDIA_MAX_BYTES = 8 * 1024 * 1024;
const INBOUND_MEDIA_TIMEOUT_MS = 8000;

/**
 * 抖音图片容器：iv(12) + AES-256-GCM 密文 + tag(16)，密钥为 64 位十六进制 skey。
 * 只依赖 node:crypto，失败时给出可读原因；绝不把 skey 写进错误信息或日志。
 */
export function decryptDouyinImage(encrypted, skeyHex) {
  if (typeof skeyHex !== 'string' || !/^[0-9a-fA-F]{64}$/.test(skeyHex)) {
    throw new Error('图片解密密钥（skey）缺失或格式不正确');
  }
  const input = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted ?? []);
  if (input.length <= 28) throw new Error('加密图片数据不完整');
  const key = Buffer.from(skeyHex, 'hex');
  if (key.length !== 32) throw new Error('图片解密密钥（skey）长度不正确');
  const iv = input.subarray(0, 12);
  const tag = input.subarray(input.length - 16);
  const ciphertext = input.subarray(12, input.length - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new Error('图片 AES-256-GCM 解密失败（密钥不匹配或数据损坏）', { cause: error });
  }
}

function toPositiveInt(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 ? number : null;
}

function toTimestamp(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return new Date(number > 1e12 ? number : number * 1000).toISOString();
}

function toSegments(content = {}, { accountId = '' } = {}) {
  const kind = content.kind ?? 'other';
  const connectionId = `douyin|${accountId}`;
  const size = Number.isInteger(content.size) && content.size >= 0 ? content.size : null;
  if (kind === 'text') {
    return typeof content.text === 'string' && content.text !== ''
      ? [{ type: 'text', text: content.text }]
      : [];
  }
  if (kind === 'image') {
    const width = toPositiveInt(content.width);
    const height = toPositiveInt(content.height);
    const dims = {
      ...(width === null ? {} : { width }),
      ...(height === null ? {} : { height }),
      ...(size === null ? {} : { size }),
    };
    if (content.imageUrl) {
      return [{ type: 'image', media: { kind: 'url', url: String(content.imageUrl), ...dims } }];
    }
    if (content.imageId) {
      // 没有可访问 URL 的图片无法取回原图（native 预览也需要远端下载能力）。
      // 明确降级为可读错误，不再产出永远 404 的 native 图片占位。
      return [{
        type: 'unsupported',
        nativeType: 'image',
        summary: '[图片：SDK 未提供可访问 URL，无法取回原图]',
      }];
    }
    return [{ type: 'unsupported', nativeType: 'image', summary: '[图片：SDK 未提供可访问 URL]' }];
  }
  if (kind === 'video') {
    return [{ type: 'unsupported', nativeType: 'video', summary: '[视频：SDK 未提供可访问 URL]' }];
  }
  if (kind === 'file') {
    const name = content.fileName ?? '';
    if (content.fileUri) {
      return [{
        type: 'file',
        ...(name ? { filename: String(name) } : {}),
        media: {
          kind: 'native',
          native: { platform: 'douyin', connectionId, id: String(content.fileUri) },
          ...(Number.isInteger(content.fileSize) && content.fileSize >= 0 ? { size: content.fileSize } : {}),
          ...(name ? { filename: String(name) } : {}),
        },
      }];
    }
    return [{
      type: 'unsupported',
      nativeType: 'file',
      summary: `[文件: ${name}]`,
    }];
  }
  if (kind === 'link') {
    const url = /^https?:\/\//i.test(String(content.linkUrl ?? '')) ? String(content.linkUrl) : null;
    if (url) {
      return [{
        type: 'link',
        url,
        ...(content.linkTitle ? { title: String(content.linkTitle) } : {}),
        ...(content.text ? { description: String(content.text) } : {}),
      }];
    }
    return [{
      type: 'custom',
      platform: 'douyin',
      schema: 'douyin.link.v1',
      description: '抖音链接卡片：payload 携带 url/title，text 是纯文本兜底',
      payload: { url: content.linkUrl ?? null, title: content.linkTitle ?? null },
      fallbackText: content.text || content.linkTitle || '[链接]',
    }];
  }
  if (kind === 'user') {
    return [{
      type: 'custom',
      platform: 'douyin',
      schema: 'douyin.userCard.v1',
      description: '抖音用户名片：payload 携带 uid/name',
      payload: { uid: content.userUid ?? null, name: content.userName ?? null },
      fallbackText: content.text || '[用户名片]',
    }];
  }
  if (kind === 'emoji') {
    return content.text
      ? [{ type: 'text', text: content.text }]
      : [{ type: 'unsupported', nativeType: 'emoji', summary: '[表情]' }];
  }
  return [{ type: 'unsupported', nativeType: kind, summary: '[暂不支持的消息段]' }];
}

const CACHEABLE_SEGMENT_TYPES = new Set(['image', 'video', 'audio', 'file']);

async function fetchInboundBytes(url, fetchImpl) {
  if (!isPublicHttpUrl(url) || typeof fetchImpl !== 'function') {
    return { ok: false, error: '图片地址不可下载' };
  }
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(INBOUND_MEDIA_TIMEOUT_MS)
    : undefined;
  try {
    const response = await fetchImpl(url, signal ? { signal } : {});
    if (!response?.ok) return { ok: false, error: `下载图片失败：HTTP ${response?.status ?? 'unknown'}` };
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) return { ok: false, error: '下载图片失败：内容为空' };
    if (bytes.length > INBOUND_MEDIA_MAX_BYTES) return { ok: false, error: '图片超过 8MB 上限' };
    return { ok: true, bytes };
  } catch (error) {
    return { ok: false, error: `下载图片失败：${error?.message ?? error}` };
  }
}

// 浏览器 <img> 可解码的图片格式；HEIC 等格式需回退到其它候选地址或保留原文件。
const BROWSER_DISPLAYABLE_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);

function imageBaseFilename(value, fallback = 'douyin-image') {
  const name = String(value ?? '').replace(/[\\/]/g, '_').trim();
  const stripped = name.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  return (stripped || fallback).slice(0, 110);
}

function candidateImageUrls(media, urls) {
  const list = [];
  for (const value of [...(Array.isArray(urls) ? urls : []), media?.url]) {
    if (typeof value === 'string' && value !== '' && !list.includes(value)) list.push(value);
  }
  return list;
}

/** 浏览器可显示图片：落盘为 uploadId，保留宽高。 */
function saveDisplayableImage(segment, media, bytes, mime) {
  const filename = ensureImageFilename(
    imageBaseFilename(media.filename ?? segment.filename, 'douyin-image'),
    mime,
    'douyin-image',
  );
  const cached = saveInboundBytes({
    bytes,
    mime,
    filename,
    width: media.width,
    height: media.height,
  });
  if (!cached) {
    return { type: 'unsupported', nativeType: 'image', summary: '[图片：保存失败（可能超过 8MB 上限）]' };
  }
  return {
    ...segment,
    media: {
      ...cached,
      ...(media.durationMs !== undefined ? { durationMs: media.durationMs } : {}),
      ...(media.thumbnail ? { thumbnail: media.thumbnail } : {}),
    },
  };
}

// HEIC 无法被 Chromium <img> 解码：保留真实 MIME/扩展名与原文件，改为文件附件 + 可读说明，
// 不伪装成可显示图片（否则 UI 只会显示「此图片不再可用」）。
function saveHeicFallback(media, bytes, mime) {
  const filename = ensureImageFilename(
    imageBaseFilename(media.filename, 'douyin-image'),
    mime,
    'douyin-image',
  );
  const cached = saveInboundBytes({
    bytes,
    mime,
    filename,
    width: media.width,
    height: media.height,
  });
  if (!cached) {
    return [{ type: 'unsupported', nativeType: 'image', summary: '[图片：HEIC 原文件保存失败（可能超过 8MB 上限）]' }];
  }
  return [
    {
      type: 'unsupported',
      nativeType: 'image',
      summary: '[图片：HEIC 格式，浏览器暂不支持直接预览，原文件已保留为附件]',
    },
    {
      type: 'file',
      filename,
      media: {
        ...cached,
        ...(media.durationMs !== undefined ? { durationMs: media.durationMs } : {}),
      },
    },
  ];
}

// 抖音图片下载下来是 AES-256-GCM 密文：skey 存在时先解密，再按魔数决定真实 MIME/扩展名。
// 同一图片可能有多个候选 URL（origin/large/medium/thumb）：逐个尝试，优先选浏览器可解码格式；
// 只有 HEIC 时保留原文件并给可读说明。全部下载失败保留原 url（既有契约），绝不把密文写成伪图片。
async function cacheDouyinImage(segment, skey, fetchImpl, imageUrls = []) {
  const media = segment.media;
  if (!media || media.kind !== 'url' || !media.url) return segment;
  const candidates = candidateImageUrls(media, imageUrls);
  if (candidates.length === 0) return segment;

  let fetchedAny = false;
  let lastError = null;
  let heic = null;
  for (const url of candidates) {
    const loaded = await fetchInboundBytes(url, fetchImpl);
    if (!loaded.ok) {
      lastError = loaded.error;
      continue;
    }
    fetchedAny = true;
    let bytes = loaded.bytes;
    let decryptError = null;
    if (typeof skey === 'string' && skey !== '') {
      try {
        bytes = decryptDouyinImage(loaded.bytes, skey);
      } catch (error) {
        decryptError = error?.message ?? String(error);
      }
    }
    let mime = sniffImageMime(bytes);
    if (!mime) {
      // 极少数图片本身未加密（或密文解出前已是合法图片）：以实际字节为准。
      const rawMime = sniffImageMime(loaded.bytes);
      if (rawMime) {
        bytes = loaded.bytes;
        mime = rawMime;
      }
    }
    if (!mime) {
      lastError = decryptError
        ? `解密失败：${decryptError}`
        : (skey ? '解密后不是可识别的图片格式' : '缺少解密密钥（skey），无法取得原图');
      continue;
    }
    if (BROWSER_DISPLAYABLE_IMAGE_MIMES.has(mime)) {
      return saveDisplayableImage(segment, media, bytes, mime);
    }
    if (mime === 'image/heic' && !heic) heic = { bytes, mime };
  }

  if (heic) return saveHeicFallback(media, heic.bytes, heic.mime);
  if (!fetchedAny) return segment;
  const reason = lastError ?? '解密/格式识别失败';
  return { type: 'unsupported', nativeType: 'image', summary: `[图片：${reason}]` };
}

// 入站临时 URL 在接收时落盘为 uploadId，避免平台链接过期后收件箱无法预览。
// 下载失败时保留原 url 媒体，绝不因此丢弃消息。
async function cacheSegmentMedia(segments, fetchImpl, { imageSkey = '', imageUrls = [] } = {}) {
  if (!Array.isArray(segments)) return segments;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!CACHEABLE_SEGMENT_TYPES.has(segment?.type)) continue;
    if (segment.type === 'image') {
      const replaced = await cacheDouyinImage(segment, imageSkey, fetchImpl, imageUrls);
      if (Array.isArray(replaced)) {
        segments.splice(index, 1, ...replaced);
        index += replaced.length - 1;
      } else if (replaced !== segment) {
        segments[index] = replaced;
      }
      continue;
    }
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

function toDraft(event, state, accountId) {
  const content = event.content ?? {};
  const segments = toSegments(content, { accountId });
  const text = event.text ?? content.text ?? '';
  const senderId = String(event.senderUid ?? '');
  const senderName = String(event.senderName ?? '').trim() || senderId;
  const isSelf = Boolean(state.selfUid && senderId === String(state.selfUid));

  return {
    messageId: event.id ?? undefined,
    messageType: Number(event.conversationType) === 1 ? 'dm' : 'group',
    sessionId: event.conversationId,
    sender: { id: senderId, ...(senderName ? { name: senderName } : {}) },
    ...(typeof text === 'string' && text !== '' ? { messageStr: text } : {}),
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    ...(toTimestamp(event.createTime) ? { timestamp: toTimestamp(event.createTime) } : {}),
    raw: event,
  };
}

function parseLastJson(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // 继续找上一行
    }
  }
  return null;
}

function readQrImage(dir) {
  try {
    const file = resolve(dir, 'qrcode.png');
    if (!existsSync(file)) return null;
    const bytes = readFileSync(file);
    if (bytes.length === 0) return null;
    return `data:image/png;base64,${bytes.toString('base64')}`;
  } catch {
    return null;
  }
}

export function createDouyinProviders({
  accounts = [],
  nodePath = process.execPath,
  bridgePath = DEFAULT_BRIDGE,
  accountsDir = '',
} = {}, deps = {}) {
  const list = accounts.filter((account) => account && account.id);
  const spawnImpl = deps.spawnImpl ?? spawn;
  const now = deps.now ?? Date.now;
  const statusTimeoutMs = deps.statusTimeoutMs ?? 5500;
  const loginQrTimeoutMs = deps.loginQrTimeoutMs ?? 8000;
  const resolvePeerNameTimeoutMs = deps.resolvePeerNameTimeoutMs ?? 5000;
  const sendRetryDelayMs = deps.sendRetryDelayMs ?? 300;
  const rpaPath = deps.rpaPath
    ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'douyin-rpa', 'send.mjs');
  const rpaDaemonPath = deps.rpaDaemonPath
    ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'douyin-rpa', 'daemon.mjs');
  const rpaDaemonState = deps.rpaDaemonState
    ?? resolve(homedir(), '.allbot', 'douyin', 'rpa-daemon.json');
  const rpaDaemonEnabled = deps.rpaDaemonEnabled ?? true;
  const rpaDaemonStartupMs = deps.rpaDaemonStartupMs ?? 20000;
  const rpaDaemonTimeoutMs = deps.rpaDaemonTimeoutMs ?? 15000;
  const rpaEnabled = deps.rpaEnabled ?? true;
  const rpaProfile = deps.rpaProfile ?? '';
  const rpaTimeoutMs = deps.rpaTimeoutMs ?? 90000;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const rpaDirectCooldownMs = deps.rpaDirectCooldownMs ?? 5 * 60 * 1000;
  const peerNameCache = new Map();
  const desktopBlockedUntil = new Map();
  const logger = deps.logger ?? { error() {} };
  const theFlows = new Map();
  const states = new Map();
  let activeFlowId = null;

  function resolveAccount(accountId) {
    const account = list.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function dirFor(account) {
    // 新绑定没有 account 对象时，沿用首个账号的登录态目录；未配置时用用户目录，避免首次扫码直接失败。
    return account?.accountsDir || accountsDir || list[0]?.accountsDir
      || resolve(homedir(), '.allbot', 'douyin');
  }

  function stateFor(account) {
    if (!states.has(account.id)) {
      states.set(account.id, { selfUid: account.selfId ? String(account.selfId) : '' });
    }
    return states.get(account.id);
  }

  function spawnBridge(account, extra, { signal, dir } = {}) {
    const directory = dir ?? dirFor(account);
    const args = [account?.bridgePath ?? bridgePath, ...extra];
    if (directory) args.push('--accounts-dir', String(directory));
      const child = spawnImpl(
        account?.nodePath ?? nodePath,
        args,
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
    const abort = () => {
      try {
        child.kill();
      } catch {
        // 进程已退出
      }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    return child;
  }

  function runSendOnce(account, extra, signal) {
    return new Promise((resolveResult) => {
      let child;
      try {
        child = spawnBridge(account, ['send', ...extra], { signal });
      } catch (error) {
        resolveResult({ ok: false, error: error.message, retryable: true, code: 'NETWORK' });
        return;
      }
      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
      child.once('error', (error) => resolveResult({
        ok: false, error: error.message, retryable: true, code: 'NETWORK',
      }));
      child.once('close', (code) => {
        const envelope = parseLastJson(stdout);
        if (envelope?.ok === true) {
          resolveResult({
            ok: true,
            ...(envelope.platformMessageId ? { platformMessageId: String(envelope.platformMessageId) } : {}),
          });
          return;
        }
        const resultCode = envelope?.code ?? 'UPSTREAM';
        const statusDetail = (() => {
          if (!envelope || envelope.statusCode === undefined || envelope.statusCode === null) return null;
          const msg = typeof envelope.statusMsg === 'string'
            && envelope.statusMsg !== ''
            && !/^ok$/i.test(envelope.statusMsg)
            ? envelope.statusMsg
            : '抖音发送被拒';
          const check = envelope.checkCode !== undefined ? ` checkCode=${envelope.checkCode}` : '';
          return `${msg}（statusCode=${envelope.statusCode}${check}）`;
        })();
        resolveResult({
          ok: false,
          error: envelope?.error ?? statusDetail ?? (stderr.trim() || `douyin bridge 退出码 ${code}`),
          retryable: resultCode === 'NETWORK',
          code: resultCode,
          ...(envelope?.statusCode !== undefined && envelope?.statusCode !== null
            ? { statusCode: envelope.statusCode }
            : {}),
        });
      });
    });
  }

  // 只对瞬时网络错误重试一次；登录失效、媒体/参数/上游拒绝都直接返回真实原因。
  async function runSend(account, extra, signal) {
    const first = await runSendOnce(account, extra, signal);
    if (first.ok || !first.retryable || signal?.aborted) return first;
    await new Promise((resolveWait) => setTimeout(resolveWait, sendRetryDelayMs));
    if (signal?.aborted) return first;
    return runSendOnce(account, extra, signal);
  }

  // 桌面 HTTP 被平台风控拒绝（statusCode 3 / checkCode 10509）时，走官方网页版 UI 兜底。
  function isPlatformRisk(result) {
    if (!result || result.ok) return false;
    return result.code === 'UPSTREAM'
      && (result.statusCode === 3 || /10509/.test(String(result.error ?? '')));
  }

  // 10509 后短期直接走网页版，省掉必然失败的桌面 HTTP 尝试；冷却后重新探测。
  function shouldSkipDesktop(account, { text }) {
    // 纯媒体先试 SDK（实测文件可成功）；只有带文本时才受 10509 冷却影响。
    if (!text) return false;
    return now() < (desktopBlockedUntil.get(account.id) ?? 0);
  }

  function platformRiskResult() {
    return {
      ok: false,
      code: 'UPSTREAM',
      statusCode: 3,
      error: '抖音发送被拒 statusCode=3 checkCode=10509（冷却中直接走网页版）',
    };
  }

  function delay(ms) {
    return new Promise((resolveWait) => setTimeout(resolveWait, ms));
  }

  function timeoutSignal(ms) {
    return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
  }

  function readDaemonState() {
    try {
      const state = JSON.parse(readFileSync(rpaDaemonState, 'utf8'));
      if (Number.isInteger(state.port) && typeof state.token === 'string' && state.token !== '') return state;
    } catch {
      // 未启动或文件损坏
    }
    return null;
  }

  async function daemonHealth(state) {
    if (!state || typeof fetchImpl !== 'function') return null;
    try {
      const response = await fetchImpl(`http://127.0.0.1:${state.port}/health`, {
        ...(timeoutSignal(1200) ? { signal: timeoutSignal(1200) } : {}),
      });
      if (!response.ok) return null;
      const envelope = await response.json();
      return envelope?.ok ? envelope : null;
    } catch {
      return null;
    }
  }

  function startDaemon() {
    try {
      const env = { ...process.env, DOUYIN_RPA_STATE: rpaDaemonState };
      if (rpaProfile) env.DOUYIN_BROWSER_PROFILE = rpaProfile;
        const child = spawnImpl(process.execPath, [rpaDaemonPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env,
        });
      child.unref?.();
    } catch {
      // 启动失败则回退一次性浏览器
    }
  }

  // 常驻 daemon：Chrome 只启动一次，后续发送走本地 HTTP；首次启动最多等 rpaDaemonStartupMs。
  // 返回时保留 RPA 的回执字段（nativeQuote / platformMessageId / note），引用发送依赖它们判断真实结果。
  async function tryDaemonSend({ peerName, text, media = [], quote = false, requireRpa = false }, signal) {
    const unavailable = () => (requireRpa
      ? {
        ok: false,
        code: 'RPA_UNAVAILABLE',
        error: rpaDaemonEnabled && typeof fetchImpl === 'function'
          ? '抖音网页版 RPA 服务不可用（守护进程未启动或未就绪）'
          : '抖音网页版 RPA 未启用，无法发送原生引用',
        retryable: false,
        outcomeKnown: true,
        ...(quote ? { nativeQuote: false } : {}),
      }
      : null);
    if (!rpaDaemonEnabled || typeof fetchImpl !== 'function') return unavailable();
    let state = readDaemonState();
    let health = await daemonHealth(state);
    if (!health) {
      startDaemon();
      const deadline = Date.now() + rpaDaemonStartupMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) return unavailable();
        await delay(500);
        state = readDaemonState();
        health = await daemonHealth(state);
        if (health) break;
      }
      if (!health) return unavailable();
    }
    if (!health.loggedIn) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: '抖音网页版未登录，请在后台上打开的 Chrome 窗口扫码',
        retryable: false,
        outcomeKnown: true,
        ...(quote ? { nativeQuote: false } : {}),
      };
    }
    let response;
    try {
      response = await fetchImpl(`http://127.0.0.1:${state.port}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rpa-token': state.token },
        body: JSON.stringify({
          peerName,
          text,
          ...(Array.isArray(media) && media.length > 0 ? { media } : {}),
          ...(quote ? { quote: true } : {}),
        }),
        ...(timeoutSignal(rpaDaemonTimeoutMs) ? { signal: timeoutSignal(rpaDaemonTimeoutMs) } : {}),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      if (timedOut) {
        return {
          ok: false,
          code: 'RPA_TIMEOUT',
          error: '抖音网页版 RPA 发送超时，消息结果未确认',
          retryable: false,
          // 普通消息按结果未知处理；引用发送要求失败可重发，由调用方决定最终语义。
          outcomeKnown: false,
          ...(quote ? { nativeQuote: false } : {}),
        };
      }
      // 请求可能已经到达 daemon 并执行了发送，按结果未知处理。
      return {
        ok: false,
        code: 'RPA_UNAVAILABLE',
        error: error?.message ?? String(error),
        retryable: false,
        outcomeKnown: false,
        ...(quote ? { nativeQuote: false } : {}),
      };
    }
    const envelope = await response.json().catch(() => null);
    if (envelope?.ok === true) {
      return {
        ok: true,
        method: envelope.method ?? 'rpa-web-daemon',
        ...(envelope.nativeQuote === true ? { nativeQuote: true } : quote ? { nativeQuote: false } : {}),
        ...(envelope.platformMessageId ? { platformMessageId: String(envelope.platformMessageId) } : {}),
        ...(typeof envelope.note === 'string' && envelope.note !== '' ? { note: envelope.note } : {}),
      };
    }
    return {
      ok: false,
      code: envelope?.code ?? 'RPA_FAILED',
      error: envelope?.error ?? `网页版 daemon HTTP ${response.status}`,
      retryable: false,
      outcomeKnown: envelope?.outcomeKnown ?? false,
      ...(quote ? { nativeQuote: false } : {}),
    };
  }

  function runRpaSend(account, { text, peerName }, signal) {
    return new Promise((resolveResult) => {
      if (!rpaEnabled || !existsSync(rpaPath)) {
        resolveResult({ ok: false, code: 'RPA_UNAVAILABLE', error: '网页版兜底脚本不可用', retryable: false });
        return;
      }
      let child;
      try {
          child = spawnImpl(process.execPath, [
            rpaPath,
            '--peer-name', String(peerName),
            '--text', String(text),
            ...(rpaProfile ? ['--profile', String(rpaProfile)] : []),
          ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        resolveResult({ ok: false, code: 'RPA_UNAVAILABLE', error: error.message, retryable: false });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // 已退出
        }
        resolveResult(value);
      };
      const timer = setTimeout(() => finish({
        ok: false, code: 'RPA_TIMEOUT', error: '网页版发送超时', retryable: false,
      }), rpaTimeoutMs);
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
      child.once('error', (error) => finish({
        ok: false, code: 'RPA_UNAVAILABLE', error: error.message, retryable: false,
      }));
      child.once('close', () => {
        const envelope = parseLastJson(stdout);
        if (envelope?.ok === true) {
          finish({ ok: true, method: 'rpa-web' });
          return;
        }
        finish({
          ok: false,
          code: envelope?.code ?? 'RPA_FAILED',
          error: envelope?.error ?? (stderr.trim() || '网页版发送失败'),
          retryable: false,
          outcomeKnown: envelope?.outcomeKnown !== false,
        });
      });
      // 不跟随 outbox 的 30s 单次超时 signal：网页版启动 Chrome 本身就要十几秒。
      // RPA 由 rpaTimeoutMs 控制，Outbox 租约 60s 内完成。
    });
  }

  async function withRpaFallback(account, { conversationId, text, result, media = [] }, signal) {
    const items = Array.isArray(media) ? media : [];
    if (!result || result.ok) return result;
    if ((!text || text === '') && items.length === 0) return result;
    if (!isPlatformRisk(result)) return result;
    desktopBlockedUntil.set(account.id, now() + rpaDirectCooldownMs);
    const peerName = await resolvePeerNameWithRetry(account, conversationId);
    if (!peerName) {
      return { ...result, error: `${result.error ?? '发送失败'}；网页版兜底需要对方昵称，但未解析到` };
    }
    const daemon = await tryDaemonSend({ peerName, text, media: items }, signal);
    if (daemon) {
      if (daemon.ok) return daemon;
      if (daemon.code !== 'RPA_UNAVAILABLE') return daemon;
    }
    if (items.length > 0) {
      return { ...result, error: `${result.error ?? '发送失败'}；网页版 daemon 不可用，带媒体的兜底需要 daemon 运行` };
    }
    const rpa = await runRpaSend(account, { text, peerName }, signal);
    if (rpa.ok) return rpa;
    return {
      ...result,
      error: `${result.error ?? '发送失败'}；网页版兜底失败：${rpa.error}`,
      ...(rpa.outcomeKnown === false ? { outcomeKnown: false } : {}),
    };
  }

  // 首次解析可能超时（bridge 冷启动）；短重试一次再放弃。
  async function resolvePeerNameWithRetry(account, conversationId) {
    let peerName = null;
    try {
      peerName = await resolvePeerName(account.id, { kind: 'dm', nativeId: conversationId });
    } catch {
      peerName = null;
    }
    if (!peerName) {
      await delay(300);
      try {
        peerName = await resolvePeerName(account.id, { kind: 'dm', nativeId: conversationId });
      } catch {
        peerName = null;
      }
    }
    return peerName;
  }

  function sanitizeFilename(value, fallback) {
    const name = basename(String(value ?? '').replace(/\\/g, '/')).trim();
    return name && name !== '.' && name !== '..' ? name.slice(0, 120) : fallback;
  }

  // url / uploadId 直接交给 bridge；data 落临时文件，发完统一清理；native 无法直发。
  function resolveMediaSource(media, kind, filename, temp) {
    if (media?.kind === 'url') return typeof media.url === 'string' && media.url !== '' ? media.url : null;
    if (media?.kind === 'uploadId') {
      const path = uploadPath(media.uploadId);
      return path && existsSync(path) ? path : null;
    }
    if (media?.kind === 'data') {
      const bytes = Buffer.from(String(media.data ?? ''), 'base64');
      if (bytes.length === 0) return null;
      if (!temp.dir) temp.dir = mkdtempSync(resolve(tmpdir(), 'allbot-douyin-'));
      const file = resolve(temp.dir, sanitizeFilename(filename, `media-${kind}.bin`));
      writeFileSync(file, bytes);
      return file;
    }
    return null;
  }

  // 出站媒体尽量恢复原始文件名/扩展名/MIME：优先 segment.filename，其次 upload 元数据，
  // 最后按字节嗅探图片魔数或 MIME 表补齐扩展名。结果同时给 bridge 与 RPA 使用。
  function outboundMediaFor(segment, kind, temp) {
    const media = segment?.media ?? {};
    const meta = media.kind === 'uploadId' ? readUploadMeta(media.uploadId) : null;
    let filename = sanitizeFilename(
      segment?.filename ?? media.filename ?? meta?.filename,
      kind === 'image' ? 'image' : 'file',
    );
    let mime = String(media.mime ?? meta?.mime ?? '').split(';')[0].trim().toLowerCase();
    const value = resolveMediaSource(media, kind, filename, temp);
    if (!value) return { value: null, filename, mime };

    let sniffedMime = '';
    if (kind === 'image' && !/^https?:\/\//i.test(value)) {
      try {
        sniffedMime = sniffImageMime(readFileSync(value)) ?? '';
        if (sniffedMime && (!mime || mime === 'application/octet-stream')) mime = sniffedMime;
      } catch {
        // 字节不可读时由后续 bridge / RPA 返回真实错误
      }
    }
    if (!/\.[A-Za-z0-9]{2,5}$/.test(filename)) {
      const extension = extensionForMime(mime) || extensionForMime(sniffedMime);
      if (extension) filename = `${filename}${extension}`;
    }
    return { value, filename, mime };
  }

  // ---------------------------------------------------------------- accounts

  function describe(accountId) {
    const account = resolveAccount(accountId);
    const selfId = account.selfId ? String(account.selfId) : '';
    return {
      id: account.id,
      label: account.label ?? account.name ?? (selfId || account.id),
      ...(selfId ? { detail: `selfId ${selfId}` } : {}),
    };
  }

  function status(accountId) {
    const account = resolveAccount(accountId);
    return new Promise((resolveStatus) => {
      let child;
      try {
        child = spawnBridge(account, ['status']);
      } catch (error) {
        resolveStatus({ state: 'unknown', detail: error.message });
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // 已退出
        }
        resolveStatus(value);
      };
      const timer = setTimeout(() => finish({ state: 'unknown', detail: '检测超时' }), statusTimeoutMs);
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', (chunk) => { stderr += chunk; });
      child.once('error', (error) => finish({ state: 'unknown', detail: error.message }));
      child.once('close', () => {
        const envelope = parseLastJson(stdout);
        if (envelope?.ok === true) {
          finish({
            state: 'online',
            ...(envelope.account?.uid ? { detail: `uid ${envelope.account.uid}` } : {}),
          });
          return;
        }
        if (envelope?.code === 'AUTH_REQUIRED') {
          finish({ state: 'expired', detail: '登录态失效，请重新登录' });
          return;
        }
        if (envelope?.code === 'NETWORK' || /network|ECONN|ENOTFOUND|timeout/i.test(`${envelope?.error ?? ''} ${stderr}`)) {
          finish({ state: 'offline', detail: '网络不可达' });
          return;
        }
        finish({
          state: 'unknown',
          ...(envelope?.error ? { detail: String(envelope.error).slice(0, 200) } : {}),
        });
      });
    });
  }

  function configPath() {
    return [...CONFIG_PATH];
  }

  // 会话 nativeId = 0:1:<uid>:<uid>；优先取非 selfId 的那一段，拿不到 selfId 时回退最后一段。
  function peerUidFromNativeId(nativeId, account) {
    const parts = String(nativeId ?? '').split(':');
    if (parts.length !== 4) return null;
    const ids = parts.slice(2).filter((item) => /^\d+$/.test(item));
    if (ids.length === 0) return null;
    const selfId = account?.selfId ? String(account.selfId) : '';
    return ids.find((id) => id !== selfId) ?? ids[ids.length - 1];
  }

  function resolvePeerName(accountId, { kind, nativeId } = {}) {
    if (kind !== 'dm') return Promise.resolve(null);
    let account;
    try {
      account = resolveAccount(accountId);
    } catch {
      return Promise.resolve(null);
    }
    const uid = peerUidFromNativeId(nativeId, account);
    if (!uid) return Promise.resolve(null);
    const cacheKey = `${account.id}|${uid}`;
    const cached = peerNameCache.get(cacheKey);
    if (cached && now() - cached.at < 10 * 60 * 1000) return Promise.resolve(cached.name);

    return new Promise((resolveName) => {
      let child;
      try {
        child = spawnBridge(account, [
          'resolve-name',
          '--uid', uid,
          '--conversation', String(nativeId ?? ''),
        ]);
      } catch {
        resolveName(null);
        return;
      }
      let stdout = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // 已退出
        }
        if (value) peerNameCache.set(cacheKey, { name: value, at: now() });
        resolveName(value);
      };
      const timer = setTimeout(() => finish(null), resolvePeerNameTimeoutMs);
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { stdout += chunk; });
      child.stderr?.resume?.();
      child.once('error', () => finish(null));
      child.once('close', () => {
        const envelope = parseLastJson(stdout);
        const name = envelope?.ok === true && typeof envelope.name === 'string' ? envelope.name.trim() : '';
        finish(name !== '' ? name : null);
      });
    });
  }

  async function logout(accountId) {
    const account = resolveAccount(accountId);
    const selfId = account.selfId ? String(account.selfId) : '';
    const directory = dirFor(account);
    if (!selfId || !directory) return;
    rmSync(resolve(directory, selfId), { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- login

  async function waitForQr(flow, timeoutMs) {
    const startedAt = now();
    while (now() - startedAt < timeoutMs) {
      if (flow.result?.ok || flow.closed) return null;
      const image = readQrImage(flow.dir);
      if (image) return image;
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    return null;
  }

  function buildLoginAccount(flow) {
    const uid = flow.result?.account?.uid;
    if (!uid) return null;
    const sameUid = list.find((item) => String(item.selfId ?? '') === String(uid));
    const base = flow.accountId
      ? list.find((item) => item.id === flow.accountId)
      : sameUid ?? null;
    const id = flow.accountId ?? base?.id ?? `douyin-${uid}`;
    return {
      ...(base ?? {}),
      id,
      selfId: String(uid),
      accountsDir: flow.dir,
    };
  }

  function cancel(flowId) {
    const flow = theFlows.get(flowId);
    if (!flow) return;
    theFlows.delete(flowId);
    if (activeFlowId === flowId) activeFlowId = null;
    try {
      flow.child.kill();
    } catch {
      // 已退出
    }
  }

  async function startLogin({ accountId = null } = {}) {
    const target = accountId ? resolveAccount(accountId) : null;
    const directory = dirFor(target);
    const flowId = randomUUID();
    if (!directory) {
      return { flowId, kind: 'qr', state: 'failed', message: '未配置 accountsDir，无法登录' };
    }
    if (activeFlowId) cancel(activeFlowId);

    let child;
    try {
      child = spawnBridge(target, ['login', '--force'], { dir: directory });
    } catch (error) {
      logger.error('启动抖音登录失败', error);
      return { flowId, kind: 'qr', state: 'failed', message: error.message };
    }

    const flow = {
      id: flowId,
      child,
      dir: directory,
      accountId,
      stdout: '',
      stderr: '',
      state: 'pending',
      qr: null,
      result: null,
      closed: false,
      failure: null,
      startedAt: now(),
    };
    theFlows.set(flowId, flow);
    activeFlowId = flowId;

    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      flow.stdout += chunk;
      const envelope = parseLastJson(flow.stdout);
      if (envelope?.ok === true) {
        flow.result = envelope;
        flow.state = 'success';
      }
    });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => {
      flow.stderr += chunk;
      if (/QR_STATUS\s+"?scanned"?/.test(flow.stderr)) flow.state = 'scanned';
      if (/QR_STATUS\s+"?confirmed"?/.test(flow.stderr)) flow.state = 'authorized';
    });
    child.once('error', (error) => {
      flow.closed = true;
      flow.failure = error.message;
      flow.state = 'failed';
    });
    child.once('close', (code) => {
      flow.closed = true;
      if (flow.result?.ok) {
        flow.state = 'success';
        return;
      }
      if (code === 0) {
        // 登录进程正常结束但结果/登录态可能稍后才落地，保持 pending 到 TTL。
        flow.state = 'pending';
        flow.failure = '登录进程已结束，正在确认登录态…';
        return;
      }
      flow.state = 'failed';
      const envelope = parseLastJson(flow.stdout);
      flow.failure = envelope?.error ?? (flow.stderr.trim().slice(-200) || `bridge 退出码 ${code}`);
    });

    const image = await waitForQr(flow, loginQrTimeoutMs);
    if (!image) {
      if (flow.result?.ok) {
        return { flowId, kind: 'qr', state: 'success', result: loginResult(flow) };
      }
      if (flow.closed && flow.state !== 'failed') {
        return {
          flowId,
          kind: 'qr',
          state: 'pending',
          message: flow.failure ?? '登录进程已结束，正在确认登录态…',
          ...(flow.qr ? { qr: { image: flow.qr } } : {}),
          pollMs: 2000,
        };
      }
      const message = flow.failure ?? (flow.closed ? '登录失败' : '未获取到二维码，请重试');
      if (!flow.closed) {
        try {
          child.kill();
        } catch {
          // 已退出
        }
        flow.state = 'failed';
        flow.failure = message;
      }
      return { flowId, kind: 'qr', state: 'failed', message };
    }

    flow.qr = image;
    return {
      flowId,
      kind: 'qr',
      state: flow.state === 'pending' ? 'pending' : flow.state,
      qr: { image },
      pollMs: 2000,
      title: '抖音扫码登录',
      instructions: '用抖音 App 扫码并确认',
    };
  }

  function loginResult(flow) {
    const account = buildLoginAccount(flow);
    if (!account) return null;
    return { config: { path: [...CONFIG_PATH], account } };
  }

  function pollLogin(flowId) {
    const flow = theFlows.get(flowId);
    if (!flow) return { flowId, kind: 'qr', state: 'failed', message: '登录流程不存在或已取消' };
    if (flow.result?.ok) {
      const result = loginResult(flow);
      if (!result) return { flowId, kind: 'qr', state: 'failed', message: '登录结果缺少 uid' };
      return { flowId, kind: 'qr', state: 'success', result };
    }
    if (now() - flow.startedAt > LOGIN_TTL_MS) {
      cancel(flowId);
      return { flowId, kind: 'qr', state: 'expired', message: '登录超时，请重试' };
    }
    if (flow.closed) {
      if (flow.state === 'failed') {
        return { flowId, kind: 'qr', state: 'failed', message: flow.failure ?? '登录失败' };
      }
      return {
        flowId,
        kind: 'qr',
        state: 'pending',
        message: flow.failure ?? '登录进程已结束，正在确认登录态…',
        ...(flow.qr ? { qr: { image: flow.qr } } : {}),
        pollMs: 2000,
      };
    }
    return {
      flowId,
      kind: 'qr',
      state: flow.state,
      ...(flow.qr ? { qr: { image: flow.qr } } : {}),
      pollMs: 2000,
    };
  }

  const provider = defineProvider({
    id: 'douyin',
    label: '抖音',
    platform: '抖音',
    way: WAY.protocol,
    access: { type: 'sdk', capabilities: ['sdk'] },
    status: STATUS.implemented,
    risk: RISK.high,
    source: '@alemonjs/douyin / MIT · https://github.com/lemonade-lab/alemonjs',
    login: { kind: 'qr', hint: '在页面扫码，或运行 node scripts/douyin-bridge/index.mjs login' },
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: ['image', 'file'], outbound: ['image', 'file'] },
      segments: {
        receive: ['text', 'image', 'file', 'link', 'custom', 'unsupported'],
        send: ['text', 'image', 'file', 'custom'],
      },
      custom: ['douyin.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
    },
    accounts: {
      listAccountIds: () => list.map((account) => account.id),
      resolveAccount,
      describe,
      status,
      configPath,
      resolvePeerName,
      logout,
      login: {
        start: startLogin,
        poll: pollLogin,
        cancel,
      },
    },
    media: {
      // 抖音 native 图片没有可访问 URL 和解密密钥（旧记录也未持久化 skey），无法按需取回；
      // 明确返回 null 让 API 给出 MEDIA_UNRESOLVED，不再让页面误以为可预览。
      async fetch() {
        return null;
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        const state = stateFor(account);
        if (!state.selfUid && account.selfId) state.selfUid = String(account.selfId);

        // 入站媒体落盘是异步的：串行处理 bridge 输出，保证消息顺序不变。
        let inboundTail = Promise.resolve();
        const enqueueInbound = (task) => {
          inboundTail = inboundTail.then(task, task).catch(() => {});
        };

        const child = spawnBridge(account, ['listen'], { signal });
        const lines = createInterface({ input: child.stdout });
        lines.on('line', (line) => {
          if (!line) return;
          let event;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          if (!event || typeof event !== 'object') return;
          if (event.type === 'ready') {
            if (event.uid) state.selfUid = String(event.uid);
            return;
          }
          if (event.type !== 'message') return;
          enqueueInbound(async () => {
            const imageSkey = typeof event.content?.imageSkey === 'string' ? event.content.imageSkey : '';
            const imageUrls = Array.isArray(event.content?.imageUrls)
              ? event.content.imageUrls.filter((url) => typeof url === 'string' && url !== '')
              : [];
            // skey 是解密密钥，候选 URL 列表也只用于下载：都不进入 raw / AMS / 日志 / 数据库。
            const needsSanitize = imageSkey !== '' || imageUrls.length > 0;
            const sanitized = needsSanitize
              ? { ...event, content: { ...event.content, imageSkey: undefined, imageUrls: undefined } }
              : event;
            const draft = toDraft(sanitized, state, accountId);
            await cacheSegmentMedia(draft.segments, fetchImpl, { imageSkey, imageUrls });
            emit(draft);
          });
        });
        child.stderr?.resume?.();

        await new Promise((resolveExit) => {
          child.once('error', resolveExit);
          child.once('close', resolveExit);
        });
        await inboundTail;
      },
    },
    outbound: {
      async send(accountId, peer, outgoing, signal) {
        const account = resolveAccount(accountId);
        const conversationId = typeof peer === 'string' ? peer : peer?.id;
        const segments = Array.isArray(outgoing?.segments) ? outgoing.segments : [];
        const quoteSegment = segments.some((segment) =>
          segment?.type === 'custom' && isQuoteSchema(segment.schema));
        const replyTo = outgoing?.replyTo ?? null;
        const replyToQuote = Boolean(replyTo && String(replyTo.mode ?? 'quote') === 'quote');
        // 引用请求必须走原生引用；不能静默发「引用…」字面模板文本。
        const quoteRequested = quoteSegment || replyToQuote;
        const bodyText = segments
          .filter((segment) => segment?.type === 'text')
          .map((segment) => segment.text ?? '')
          .join('');
        let text = quoteSegmentsText(segments) + bodyText;
        if (quoteRequested && !quoteSegment && replyToQuote) {
          const quotedText = replyTo.quotedText ?? replyTo.text ?? replyTo.fallbackText ?? '';
          text = quoteBlockText({
            payload: { senderName: replyTo.senderName ?? '', text: quotedText },
          }) + bodyText;
        }
        const args = ['--conversation', String(conversationId ?? '')];
        if (text) args.push('--text', text);

        const temp = { dir: null };
        const rpaMedia = [];
        try {
          let mediaCount = 0;
          for (const segment of segments) {
            if (segment.type === 'image') {
              const resolved = outboundMediaFor(segment, 'image', temp);
              if (!resolved.value) {
                return {
                  ok: false,
                  error: segment.media?.kind === 'native'
                    ? '抖音不支持 native 图片直发，请用 url / uploadId / data'
                    : '抖音图片需要可读取的 url / uploadId / data',
                  retryable: false,
                  code: 'MEDIA_UNRESOLVED',
                };
              }
              args.push('--image', resolved.value);
              rpaMedia.push({
                type: 'image',
                path: resolved.value,
                filename: resolved.filename,
                ...(resolved.mime ? { mime: resolved.mime } : {}),
              });
              mediaCount += 1;
            }
            if (segment.type === 'file') {
              const resolved = outboundMediaFor(segment, 'file', temp);
              if (!resolved.value) {
                return {
                  ok: false,
                  error: segment.media?.kind === 'native'
                    ? '抖音不支持 native 文件直发，请用 url / uploadId / data'
                    : '抖音文件需要可读取的 url / uploadId / data',
                  retryable: false,
                  code: 'MEDIA_UNRESOLVED',
                };
              }
              args.push('--file', resolved.value);
              args.push('--name', String(resolved.filename));
              rpaMedia.push({
                type: 'file',
                path: resolved.value,
                filename: resolved.filename,
                ...(resolved.mime ? { mime: resolved.mime } : {}),
              });
              mediaCount += 1;
            }
            if (segment.type === 'custom' && isQuoteSchema(segment.schema)) continue;
            if (!['text', 'image', 'file'].includes(segment.type)) {
              return { ok: false, error: `抖音不支持发送 ${segment.type} 段`, retryable: false, code: 'UNSUPPORTED_SEGMENT' };
            }
          }
          if (!text && mediaCount === 0) {
            return { ok: false, error: '没有可发送的内容', retryable: false, code: 'USAGE' };
          }
          if (quoteRequested) {
            if (mediaCount > 0) {
              return {
                ok: false,
                code: 'QUOTE_MEDIA_UNSUPPORTED',
                error: '抖音原生引用暂不支持同时发送图片或文件，请分开发送',
                retryable: false,
                outcomeKnown: true,
              };
            }
            const peerName = await resolvePeerNameWithRetry(account, String(conversationId ?? ''));
            if (!peerName) {
              return {
                ok: false,
                code: 'QUOTE_PEER_UNRESOLVED',
                error: '抖音原生引用需要对方昵称，但未解析到会话对方',
                retryable: false,
                outcomeKnown: true,
              };
            }
            const daemon = await tryDaemonSend({
              peerName,
              text,
              media: [],
              quote: true,
              requireRpa: true,
            }, signal);
            if (daemon?.ok === true && daemon.nativeQuote === true) {
              return {
                ...daemon,
                nativeQuote: true,
                method: daemon.method ?? 'rpa-web-daemon',
                note: daemon.note ?? 'rpa_native_quote',
              };
            }
            const reason = daemon?.ok === true
              ? '网页版 RPA 未确认原生引用块，消息未发送'
              : (daemon?.error ?? '抖音网页版 RPA 不可用');
            return {
              ok: false,
              code: daemon?.ok === true ? 'QUOTE_NOT_CONFIRMED' : (daemon?.code ?? 'QUOTE_RPA_FAILED'),
              error: `抖音原生引用未发送：${reason}`,
              retryable: false,
              // 引用请求明确落 failed，用户可重发；绝不静默降级为字面模板文本。
              outcomeKnown: true,
              nativeQuote: false,
            };
          }
          const result = shouldSkipDesktop(account, { text, hasMedia: mediaCount > 0 })
            ? platformRiskResult()
            : await runSend(account, args, signal);
          return await withRpaFallback(account, {
            conversationId: String(conversationId ?? ''),
            text,
            result,
            hasMedia: mediaCount > 0,
            media: rpaMedia,
          }, signal);
        } finally {
          if (temp.dir) rmSync(temp.dir, { recursive: true, force: true });
        }
      },
      async sendText(accountId, peer, message, signal) {
        const account = resolveAccount(accountId);
        const conversationId = typeof peer === 'string' ? peer : peer?.id;
        const text = String(message?.text ?? '');
        const result = shouldSkipDesktop(account, { text, hasMedia: false })
          ? platformRiskResult()
          : await runSend(account, [
            '--conversation', String(conversationId ?? ''),
            '--text', text,
          ], signal);
        return await withRpaFallback(account, {
          conversationId: String(conversationId ?? ''),
          text,
          result,
          hasMedia: false,
        }, signal);
      },
    },
  });

  return [provider];
}
