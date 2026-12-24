// OneBot 11 provider：只走协议，不内嵌任何 NapCat / Lagrange / LLOneBot 代码。
// 入站是正向 WebSocket 客户端，出站是 HTTP API。
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { isQuoteSchema, quoteBlockText } from '../shared/quote.js';
import { uploadPath } from '../shared/outbound-media.js';
import { startWebSocketInboundServer } from './src/ws-server.js';

function fileUri(path) {
  const normalized = String(path).replace(/\\/g, '/');
  return normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`;
}

const MAX_INBOUND_BODY_BYTES = 1024 * 1024;

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_INBOUND_BODY_BYTES) {
        reject(new Error('请求体过大'));
        request.destroy();
        return;
      }
      raw += chunk;
    });
    request.on('end', () => resolve(raw));
    request.on('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeWebSockets?.();
    } catch {
      // 连接可能已经结束
    }
    try {
      server.closeAllConnections?.();
    } catch {
      // 连接可能已经结束
    }
    server.close(() => resolve());
  });
}

function segmentsToText(message) {
  if (typeof message === 'string') return message;
  if (!Array.isArray(message)) return '';

  return message.map((segment) => {
    const data = segment?.data ?? {};
    switch (segment?.type) {
      case 'text':
        return data.text ?? '';
      case 'face':
        return '[表情]';
      case 'image':
        return '[图片]';
      case 'record':
        return '[语音]';
      case 'video':
        return '[视频]';
      case 'file':
        return '[文件]';
      case 'at':
        return String(data.qq) === 'all' ? '@所有人' : (data.name ? `@${data.name}` : '@某人');
      case 'reply':
        return '';
      default:
        return `[${segment?.type ?? '未知'}]`;
    }
  }).join('');
}

function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function accountVersion(account) {
  return Number(account?.version) === 12 ? 12 : 11;
}

const CQ_UNESCAPE = {
  '&#91;': '[',
  '&#93;': ']',
  '&#44;': ',',
  '&amp;': '&',
};

function unescapeCq(value) {
  return String(value).replace(/&#91;|&#93;|&#44;|&amp;/g, (token) => CQ_UNESCAPE[token]);
}

// OneBot 11 允许 message 是 CQ 码字符串；解析成与段数组相同的 {type,data} 形态，
// 后续映射复用同一份逻辑。
function parseCqString(raw) {
  const segments = [];
  let text = '';
  let index = 0;
  const flushText = () => {
    if (text === '') return;
    segments.push({ type: 'text', data: { text: unescapeCq(text) } });
    text = '';
  };

  while (index < raw.length) {
    const start = raw.indexOf('[CQ:', index);
    if (start === -1) {
      text += raw.slice(index);
      break;
    }
    text += raw.slice(index, start);
    const end = raw.indexOf(']', start + 4);
    if (end === -1) {
      text += raw.slice(start);
      break;
    }
    const body = raw.slice(start + 4, end);
    const comma = body.indexOf(',');
    const type = comma === -1 ? body : body.slice(0, comma);
    if (type === '') {
      text += raw.slice(start, end + 1);
      index = end + 1;
      continue;
    }
    flushText();
    const data = {};
    if (comma !== -1) {
      for (const part of body.slice(comma + 1).split(',')) {
        if (part === '') continue;
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        data[part.slice(0, eq)] = unescapeCq(part.slice(eq + 1));
      }
    }
    segments.push({ type, data });
    index = end + 1;
  }
  flushText();
  return segments;
}

function nativeMedia(data, accountId) {
  const fileId = data.file_id ?? data.file ?? '';
  const size = finiteNumber(data.file_size);
  const width = finiteNumber(data.width);
  const height = finiteNumber(data.height);
  const duration = finiteNumber(data.duration);
  const media = {
    // 有 file id 时优先 native：临时 url（QQ CDN 带 rkey）会过期，native 可在页面按需 get_image/get_file。
    ...(fileId
      ? {
        kind: 'native',
        native: {
          platform: 'onebot',
          connectionId: `onebot|${accountId}`,
          id: String(fileId),
        },
      }
      : (data.url
        ? { kind: 'url', url: String(data.url) }
        : { kind: 'url', url: '' })),
    ...(data.mime ? { mime: String(data.mime) } : {}),
    ...(size !== null ? { size } : {}),
    ...(width !== null ? { width } : {}),
    ...(height !== null ? { height } : {}),
    ...(duration !== null ? { durationMs: duration * 1000 } : {}),
    ...(data.name ?? data.file_name ?? data.file
      ? { filename: String(data.name ?? data.file_name ?? data.file) }
      : {}),
  };
  return media;
}

function segmentsToAms(rawMessage, accountId) {
  const segments = [];
  let replyTo;

  if (typeof rawMessage === 'string') {
    return segmentsToAms(parseCqString(rawMessage), accountId);
  }
  if (!Array.isArray(rawMessage)) return { segments, replyTo };

  for (const segment of rawMessage) {
    const data = segment?.data ?? {};
    switch (segment?.type) {
      case 'text':
        if (typeof data.text === 'string') segments.push({ type: 'text', text: data.text });
        break;
      case 'at':
        if (String(data.qq) === 'all') {
          segments.push({ type: 'mention_all' });
        } else {
          segments.push({
            type: 'mention',
            ...(data.qq !== undefined ? { nativeId: String(data.qq) } : {}),
            ...(data.name ? { name: String(data.name) } : {}),
          });
        }
        break;
      case 'reply':
        // 入站时内部 messageId 还不存在：messageId 暂填平台 ID 以通过 schema，
        // nativeMessageId 才是平台引用 ID，出站以它为准。
        if (data.id !== undefined) {
          replyTo = { messageId: String(data.id), nativeMessageId: String(data.id), mode: 'quote' };
        }
        break;
      case 'image':
        segments.push({ type: 'image', media: nativeMedia(data, accountId) });
        break;
      case 'record':
        segments.push({ type: 'audio', media: nativeMedia(data, accountId), audioKind: 'voice' });
        break;
      case 'video':
        segments.push({ type: 'video', media: nativeMedia(data, accountId) });
        break;
      case 'file':
        segments.push({
          type: 'file',
          media: nativeMedia(data, accountId),
          ...(data.name ? { filename: String(data.name) } : {}),
        });
        break;
      case 'face':
        segments.push({
          type: 'sticker',
          kind: 'face',
          ...(data.id !== undefined ? { id: String(data.id) } : {}),
          alt: '[表情]',
        });
        break;
      case 'location':
        segments.push({
          type: 'location',
          latitude: Number(data.lat),
          longitude: Number(data.lon),
          ...(data.title ? { title: String(data.title) } : {}),
        });
        break;
      case 'share':
        segments.push({
          type: 'link',
          url: String(data.url ?? ''),
          ...(data.title ? { title: String(data.title) } : {}),
        });
        break;
      case 'json':
      case 'xml':
        segments.push({
          type: 'custom',
          platform: 'onebot',
          schema: `onebot.${segment.type}.v1`,
          description: segment.type === 'json' ? 'OneBot JSON 卡片消息' : 'OneBot XML 卡片消息',
          payload: data.data && typeof data.data === 'object'
            ? data.data
            : { raw: String(data.data ?? '') },
          fallbackText: segment.type === 'json' ? '[JSON 卡片]' : '[XML 卡片]',
        });
        break;
      default:
        segments.push({
          type: 'unsupported',
          nativeType: String(segment?.type ?? 'unknown'),
          summary: '[暂不支持的消息段]',
        });
    }
  }

  return { segments, replyTo };
}

// OneBot 11 通知事件里，目前只把撤回映射为 AMS message.deleted。
// 其他 notice（戳一戳、群成员变动等）留到事件扩展 P2，不在这里猜。
function toNoticeEvent11(event) {
  if (event?.post_type !== 'notice') return null;
  const messageId = event.message_id !== undefined && event.message_id !== null
    ? String(event.message_id)
    : null;
  if (!messageId) return null;
  const occurredAt = event.time ? new Date(event.time * 1000).toISOString() : undefined;

  if (event.notice_type === 'group_recall') {
    if (event.group_id === undefined) return null;
    return {
      eventId: `group_recall:${event.group_id}:${messageId}`,
      eventType: 'message.deleted',
      conversation: { kind: 'group', nativeId: String(event.group_id), threadId: null },
      messageRef: { nativeId: messageId },
      ...(occurredAt ? { occurredAt } : {}),
      data: {
        nativeId: messageId,
        ...(event.operator_id !== undefined
          ? { operator: { nativeId: String(event.operator_id) } }
          : {}),
      },
    };
  }

  if (event.notice_type === 'friend_recall') {
    if (event.user_id === undefined) return null;
    return {
      eventId: `friend_recall:${event.user_id}:${messageId}`,
      eventType: 'message.deleted',
      conversation: { kind: 'dm', nativeId: String(event.user_id), threadId: null },
      messageRef: { nativeId: messageId },
      ...(occurredAt ? { occurredAt } : {}),
      data: { nativeId: messageId },
    };
  }

  return null;
}

function toDraft11(event, accountId) {
  const isSent = event.post_type === 'message_sent';
  const messageType = event.message_type === 'group' ? 'group' : 'dm';
  const name = event.sender?.card || event.sender?.nickname;
  const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
  const isSelf = isSent || (event.self_id !== undefined && senderId === String(event.self_id));
  // message_sent 的 user_id 是自己，私聊对方在 target_id；缺 target_id 就交给 core 拒收，
  // 不能把自己当会话。
  const sessionId = messageType === 'group'
    ? event.group_id
    : (isSelf ? event.target_id : event.user_id);
  const onebotMessage = typeof event.message === 'string' ? parseCqString(event.message) : event.message;
  const { segments, replyTo } = segmentsToAms(onebotMessage, accountId);

  return {
    messageId: event.message_id,
    messageType,
    sessionId,
    sender: {
      id: senderId,
      ...(name ? { name } : {}),
    },
    messageStr: segmentsToText(onebotMessage),
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    ...(replyTo ? { replyTo } : {}),
    timestamp: event.time ? new Date(event.time * 1000).toISOString() : undefined,
    raw: event,
  };
}

function segmentsToAms12(rawMessage, accountId) {
  const segments = [];
  let replyTo;
  const list = typeof rawMessage === 'string'
    ? [{ type: 'text', data: { text: rawMessage } }]
    : rawMessage;
  if (!Array.isArray(list)) return { segments, replyTo };

  for (const segment of list) {
    const data = segment?.data ?? {};
    switch (segment?.type) {
      case 'text':
        if (typeof data.text === 'string') segments.push({ type: 'text', text: data.text });
        break;
      case 'mention':
        if (data.user_id !== undefined || data.name) {
          segments.push({
            type: 'mention',
            ...(data.user_id !== undefined ? { nativeId: String(data.user_id) } : {}),
            ...(data.name ? { name: String(data.name) } : {}),
          });
        }
        break;
      case 'mention_all':
        segments.push({ type: 'mention_all' });
        break;
      case 'image':
      case 'video':
      case 'voice':
      case 'audio':
      case 'file': {
        const media = nativeMedia({ ...data, file_id: data.file_id ?? data.file }, accountId);
        const type = segment.type === 'voice' || segment.type === 'audio' ? 'audio' : segment.type;
        segments.push({
          type,
          media,
          ...(segment.type === 'voice' ? { audioKind: 'voice' } : {}),
          ...(segment.type === 'audio' ? { audioKind: 'music' } : {}),
          ...(segment.type === 'file' && (data.file_name ?? data.name)
            ? { filename: String(data.file_name ?? data.name) }
            : {}),
        });
        break;
      }
      case 'location':
        segments.push({
          type: 'location',
          latitude: Number(data.latitude),
          longitude: Number(data.longitude),
          ...(data.title ? { title: String(data.title) } : {}),
          ...(data.content ? { address: String(data.content) } : {}),
        });
        break;
      case 'reply':
        if (data.message_id !== undefined) {
          replyTo = {
            messageId: String(data.message_id),
            nativeMessageId: String(data.message_id),
            mode: 'quote',
          };
        }
        break;
      default:
        segments.push({
          type: 'unsupported',
          nativeType: String(segment?.type ?? 'unknown'),
          summary: '[暂不支持的消息段]',
        });
    }
  }
  return { segments, replyTo };
}

function toDraft12(event, accountId) {
  if (event?.type !== 'message') return null;
  if (event.detail_type !== 'private' && event.detail_type !== 'group') return null;

  const messageType = event.detail_type === 'group' ? 'group' : 'dm';
  const senderId = String(event.user_id ?? '');
  const selfId = event.self?.user_id;
  const isSelf = selfId !== undefined && senderId === String(selfId);
  const sessionId = messageType === 'group' ? event.group_id : event.user_id;
  const { segments, replyTo } = segmentsToAms12(event.message, accountId);
  const name = event.sender?.nickname ?? event['qq.nickname'] ?? event.user_name;
  const timestamp = typeof event.time === 'number' && Number.isFinite(event.time)
    ? new Date(event.time * 1000).toISOString()
    : undefined;

  return {
    messageId: event.message_id,
    messageType,
    sessionId,
    sender: {
      id: senderId,
      ...(name ? { name: String(name) } : {}),
    },
    messageStr: typeof event.alt_message === 'string' ? event.alt_message : '',
    ...(segments.length > 0 ? { segments, segmentsFormat: 'ams' } : {}),
    direction: isSelf ? 'outbound' : 'inbound',
    isSelf,
    threadId: null,
    ...(replyTo ? { replyTo } : {}),
    timestamp,
    raw: event,
  };
}

function toDraft(event, accountId, version = 11) {
  return version === 12 ? toDraft12(event, accountId) : toDraft11(event, accountId);
}

const DEFAULT_HTTP = 'http://127.0.0.1:3000';
const DEFAULT_WS = 'ws://127.0.0.1:3001';
const LOGIN_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_QR_BYTES = 1_000_000;

export function createOnebotProviders({ accounts = [], launch: defaultLaunch = null } = {}, deps = {}) {
  const WebSocketImpl = deps.WebSocketImpl ?? globalThis.WebSocket;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const spawnImpl = deps.spawnImpl ?? spawn;
  const reconnectBaseMs = deps.reconnectBaseMs ?? 5000;
  const reconnectMaxMs = deps.reconnectMaxMs ?? 60000;

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  // 账号接入：协议端（NapCat 等）自己负责扫码；AllBot 只验证 HTTP API 是否已登录。
  const loginFlows = new Map();
  const inboundServers = new Map();
  let loginCounter = 0;

  function launchSpecFor(account) {
    const spec = account?.launch ?? defaultLaunch;
    return spec && typeof spec.command === 'string' && spec.command.trim() !== '' ? spec : null;
  }

  // 拉起 NapCat 等外部协议端；首次绑定还没有账号，account 可以为空。
  async function startProtocol(account, spec) {
    if (!spec) {
      return { ok: false, code: 'LAUNCH_NOT_CONFIGURED', error: '未配置协议端启动命令' };
    }
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    const extraEnv = spec.env && typeof spec.env === 'object'
      ? Object.fromEntries(Object.entries(spec.env).filter(([, value]) => typeof value === 'string'))
      : null;
    const cwd = typeof spec.cwd === 'string' && spec.cwd !== '' ? spec.cwd : undefined;
    // NapCat 等协议端在 Windows 上需要管理员权限注入 QQ；用 UAC 拉起，
    // 把环境变量写进同一条 PowerShell 命令，确保提权后的子进程也能拿到。
    const elevate = spec.elevate === true && process.platform === 'win32';
    let spawnCommand = spec.command;
    let spawnArgs = args;
    let logFd = null;
    let stdio = ['ignore', 'ignore', 'ignore'];
    if (elevate) {
      const psQuote = (value) => `'${String(value).replace(/'/g, "''")}'`;
      const envPrefix = extraEnv
        ? `${Object.entries(extraEnv).map(([key, value]) => `$env:${key}=${psQuote(value)};`).join(' ')} `
        : '';
      const argList = args.length > 0 ? ` -ArgumentList @(${args.map(psQuote).join(',')})` : '';
      const cwdPart = cwd ? ` -WorkingDirectory ${psQuote(cwd)}` : '';
      // 默认隐藏协议端控制台窗口，避免黑框干扰；需要排查时配置 showWindow: true。
      const windowStyle = spec.showWindow === true ? '' : ' -WindowStyle Hidden';
      const script = `${envPrefix}Start-Process -FilePath ${psQuote(spec.command)}${argList}${cwdPart}${windowStyle} -Verb RunAs`;
      spawnCommand = 'powershell.exe';
      spawnArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script];
    } else if (typeof spec.logFile === 'string' && spec.logFile.trim() !== '') {
      try {
        logFd = openSync(spec.logFile, 'a');
        stdio = ['ignore', logFd, logFd];
      } catch {
        logFd = null;
      }
    }
    // 提权模式不 detached：部分环境下 detached + stdio ignore 会让 UAC 窗口不可见，
    // 表现为「请求启动但永远没有二维码」。同时把 wrapper 的 stderr 留到 cache 里便于排查。
    // 继承 serve 的控制台，UAC 才能挂到当前桌面；stdio:ignore/pipe 时实测可能看不到提权窗口。
    if (elevate) stdio = 'inherit';
    const wrapperLog = elevate ? join(cwd ?? process.cwd(), 'cache', 'allbot-launch.log') : null;
    if (wrapperLog) {
      try { mkdirSync(join(cwd ?? process.cwd(), 'cache'), { recursive: true }); } catch { /* 尽力而为 */ }
    }
    try {
        const child = spawnImpl(spawnCommand, spawnArgs, {
          cwd,
          detached: !elevate,
          stdio,
          // 非提权时隐藏协议端/包装进程控制台；提权分支必须保持 UAC 弹窗可见。
          windowsHide: !elevate,
          ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
        });
      // 命令不存在等异步错误必须接住，否则会变成未处理的 'error' 事件杀掉 serve。
      child.once?.('error', (error) => {
        if (wrapperLog) {
          try { appendFileSync(wrapperLog, `spawn error: ${error?.message ?? error}\n`); } catch { /* 忽略 */ }
        }
      });
      if (elevate && child.stderr) {
        child.stderr.setEncoding?.('utf8');
        child.stderr.on('data', (chunk) => {
          try { appendFileSync(wrapperLog, String(chunk)); } catch { /* 忽略 */ }
        });
        child.once?.('exit', (code) => {
          if (code !== 0) {
            try { appendFileSync(wrapperLog, `\nwrapper exit ${code}\n`); } catch { /* 忽略 */ }
          }
        });
      }
      child.unref();
      return {
        ok: true,
        pid: child.pid ?? null,
        message: elevate
          ? '已请求以管理员身份启动协议端；请在 UAC 弹窗点「是」，首次登录再在 QQ 上确认'
          : '已启动协议端；首次登录请在 QQ 上确认，稍后状态会自动变为在线',
      };
    } catch (error) {
      return { ok: false, code: 'LAUNCH_FAILED', error: error.message };
    } finally {
      if (logFd !== null) {
        try { closeSync(logFd); } catch { /* 子进程已继承句柄 */ }
      }
    }
  }

  async function launch(accountId) {
    const account = resolveAccount(accountId);
    const spec = launchSpecFor(account);
    if (!spec) {
      return { ok: false, code: 'LAUNCH_NOT_CONFIGURED', error: '该账号未配置协议端启动命令' };
    }
    if ((await probe(account)).state === 'online') {
      return { ok: true, alreadyRunning: true, message: '协议端已在线，无需重复启动' };
    }
    return startProtocol(account, spec);
  }

  function qrFilePath(spec) {
    const base = typeof spec?.cwd === 'string' && spec.cwd !== '' ? spec.cwd : process.cwd();
    return join(base, 'cache', 'qrcode.png');
  }

  // NapCat 登录二维码会写到 <cwd>/cache/qrcode.png；只接受本次流程开始后刷新过的文件。
  function readQrImage(spec, startedAt, allowRecent) {
    try {
      const file = qrFilePath(spec);
      const stat = statSync(file);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_QR_BYTES) return null;
      const minMtime = startedAt - (allowRecent ? 120000 : 5000);
      if (stat.mtimeMs < minMtime) return null;
      return { image: `data:image/png;base64,${readFileSync(file).toString('base64')}` };
    } catch {
      return null;
    }
  }

  function waitFor(ms, signal) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }

  // 跑一条 WebSocket 直到关闭或 stop；opened 表示是否真的连上过。
  function runConnection(account, accountId, emit, signal) {
    return new Promise((resolve) => {
      let settled = false;
      let opened = false;
      let socket;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', abort);
        resolve(opened);
      };
      const abort = () => {
        try {
          socket?.close();
        } catch {
          // 连接可能尚未建立
        }
        finish();
      };

      try {
        socket = new WebSocketImpl(account.wsUrl);
      } catch {
        finish();
        return;
      }

      signal.addEventListener('abort', abort, { once: true });

      socket.onopen = () => { opened = true; };
      socket.onerror = () => {};
      socket.onclose = () => finish();
      socket.onmessage = (event) => {
        if (signal.aborted || typeof event?.data !== 'string') return;
        let payload;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        const version = accountVersion(account);
        if (dispatchNoticeEvent(account, emit, payload)) return;
        if (version === 12) {
          if (!payload || payload.type !== 'message') return;
        } else if (!payload || (payload.post_type !== 'message' && payload.post_type !== 'message_sent')) {
          return;
        }
        const draft = toDraft(payload, accountId, version);
        if (draft) emit(draft);
      };

      if (signal.aborted) abort();
    });
  }

  // WS 客户端与 HTTP/反向 WS 入站共用同一条通知分发，避免两份逻辑漂移。
  function dispatchNoticeEvent(account, emit, payload) {
    if (accountVersion(account) !== 11 || payload?.post_type !== 'notice') return false;
    const eventDraft = toNoticeEvent11(payload);
    if (eventDraft && typeof emit.event === 'function') emit.event(eventDraft);
    return true;
  }

  function handleEvent(account, accountId, emit, payload) {
    if (!payload || typeof payload !== 'object') return;
    const version = accountVersion(account);
    if (dispatchNoticeEvent(account, emit, payload)) return;
    if (version === 12) {
      if (payload.type !== 'message') return;
    } else if (payload.post_type !== 'message' && payload.post_type !== 'message_sent') {
      return;
    }
    const draft = toDraft(payload, accountId, version);
    if (draft) emit(draft);
  }

  function handlePayload(account, accountId, emit, payload) {
    if (Array.isArray(payload)) {
      for (const event of payload) handleEvent(account, accountId, emit, event);
      return;
    }
    handleEvent(account, accountId, emit, payload);
  }

  async function startHttpInbound(account, accountId, emit, signal) {
    const config = account.inbound ?? {};
    const expectedPath = config.path ?? '/onebot';
    const token = config.token ?? account.accessToken ?? '';
    const server = createServer(async (request, response) => {
      try {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname !== expectedPath) {
          response.writeHead(404).end();
          return;
        }
        if (request.method !== 'POST') {
          response.writeHead(405).end();
          return;
        }
        if (token) {
          const queryToken = url.searchParams.get('access_token');
          const provided = request.headers.authorization ?? (queryToken ? `Bearer ${queryToken}` : null);
          if (provided !== `Bearer ${token}`) {
            response.writeHead(401).end();
            return;
          }
        }
        const raw = await readBody(request);
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          response.writeHead(400).end();
          return;
        }
        handlePayload(account, accountId, emit, payload);
        response.writeHead(204).end();
      } catch {
        if (!response.headersSent) response.writeHead(500).end();
        else response.end();
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port ?? 0, config.host ?? '127.0.0.1', () => resolve());
    });
    inboundServers.set(accountId, server);

    if (signal.aborted) {
      await closeServer(server);
      inboundServers.delete(accountId);
      return;
    }

    await new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        closeServer(server).then(() => {
          inboundServers.delete(accountId);
          resolve();
        });
      }, { once: true });
    });
  }

  async function startWsServerInbound(account, accountId, emit, signal) {
    const config = account.inbound ?? {};
    const server = await startWebSocketInboundServer({
      port: config.port ?? 0,
      host: config.host ?? '127.0.0.1',
      path: config.path ?? '/onebot',
      token: config.token ?? account.accessToken ?? '',
      onText: (text) => {
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          return;
        }
        handlePayload(account, accountId, emit, payload);
      },
    });
    inboundServers.set(accountId, server);

    if (signal.aborted) {
      await closeServer(server);
      inboundServers.delete(accountId);
      return;
    }

    await new Promise((resolve) => {
      signal.addEventListener('abort', () => {
        closeServer(server).then(() => {
          inboundServers.delete(accountId);
          resolve();
        });
      }, { once: true });
    });
  }

  async function resolvePeerName(accountId, { kind = 'dm', nativeId } = {}) {
    const account = resolveAccount(accountId);
    const base = String(account.httpUrl ?? '').replace(/\/+$/, '');
    if (!base || !nativeId) return null;
    const headers = {};
    if (account.accessToken) headers.authorization = `Bearer ${account.accessToken}`;
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(4000)
      : undefined;
    try {
      if (kind === 'group') {
        const response = await fetchImpl(
          `${base}/get_group_info?group_id=${encodeURIComponent(String(nativeId))}`,
          { headers, ...(signal ? { signal } : {}) },
        );
        if (!response.ok) return null;
        const data = await response.json();
        return data?.status === 'ok' ? (data.data?.group_name ?? null) : null;
      }
      const response = await fetchImpl(`${base}/get_friend_list`, { headers, ...(signal ? { signal } : {}) });
      if (!response.ok) return null;
      const data = await response.json();
      const friend = Array.isArray(data?.data)
        ? data.data.find((item) => String(item?.user_id) === String(nativeId))
        : null;
      return friend?.remark || friend?.nickname || null;
    } catch {
      return null;
    }
  }

  async function listDirectory(accountId, peer) {
    if (peer?.messageType !== 'group' || !peer.id) {
      return { users: [], roles: [], special: [] };
    }
    const account = resolveAccount(accountId);
    const result = await postAction(account, 'get_group_member_list', {
      group_id: String(peer.id),
    });
    if (!result.ok) {
      return { users: [], roles: [], special: ['all'] };
    }
    const members = Array.isArray(result.data) ? result.data : [];
    return {
      users: members
        .filter((member) => member?.user_id !== undefined)
        .map((member) => ({
          id: String(member.user_id),
          name: String(member.card || member.nickname || member.user_id),
        })),
      roles: [],
      special: ['all'],
    };
  }

  async function postAction(account, action, params, signal) {
    const base = String(account?.httpUrl ?? '').replace(/\/+$/, '');
    if (!base) return { ok: false, error: '未配置 httpUrl', retryable: false };
    const headers = { 'content-type': 'application/json' };
    if (account.accessToken) headers.authorization = `Bearer ${account.accessToken}`;
    // OneBot 11 是「动作在 URL 路径、参数在 body」；OneBot 12 规范要求
    // 根路径 + {action, params, echo}。少数实现（如 onebots）在 v12 上仍走路径，
    // 可用账号字段 httpActionStyle 显式覆盖。
    const style = account.httpActionStyle === 'path' || account.httpActionStyle === 'body'
      ? account.httpActionStyle
      : (accountVersion(account) === 12 ? 'body' : 'path');
    const url = style === 'body' ? base : `${base}/${encodeURIComponent(action)}`;
    const body = style === 'body'
      ? { action, params: params ?? {}, echo: randomUUID() }
      : (params ?? {});
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: `HTTP ${response.status}`, retryable: false };
      }
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
          ...(response.status >= 500 ? { outcomeKnown: false } : {}),
        };
      }
      const data = await response.json();
      if (data?.status === 'ok' || data?.retcode === 0) {
        const messageId = data.data?.message_id;
        return {
          ok: true,
          data: data.data ?? {},
          ...(messageId !== undefined ? { platformMessageId: String(messageId) } : {}),
        };
      }
      return {
        ok: false,
        error: data?.message ?? `retcode ${data?.retcode}`,
        retryable: false,
        platformCode: data?.retcode,
      };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, outcomeKnown: false };
    }
  }

  async function probe(account) {
    const base = String(account?.httpUrl ?? '').replace(/\/+$/, '');
    if (!base) return { state: 'unknown', detail: '未配置 httpUrl' };
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(4000)
      : undefined;

    if (accountVersion(account) === 12) {
      const result = await postAction(account, 'get_self_info', {}, signal);
      if (!result.ok) {
        return {
          state: result.error === 'HTTP 401' || result.error === 'HTTP 403' ? 'expired' : 'offline',
          detail: result.error ?? '协议端未响应',
        };
      }
      const userId = result.data?.user_id;
      const name = result.data?.user_name ?? result.data?.nickname;
      if (userId !== undefined) {
        return { state: 'online', detail: `QQ ${userId}${name ? ` · ${name}` : ''}` };
      }
      return { state: 'offline', detail: '未返回 user_id' };
    }

    const headers = {};
    if (account.accessToken) headers.authorization = `Bearer ${account.accessToken}`;
    try {
      const response = await fetchImpl(`${base}/get_login_info`, { headers, ...(signal ? { signal } : {}) });
      if (response.status === 401 || response.status === 403) {
        return { state: 'expired', detail: `HTTP ${response.status}` };
      }
      if (!response.ok) return { state: 'offline', detail: `HTTP ${response.status}` };
      const data = await response.json();
      const userId = data?.data?.user_id;
      if (data?.status === 'ok' && userId !== undefined) {
        const nickname = data.data.nickname ? ` · ${data.data.nickname}` : '';
        return { state: 'online', detail: `QQ ${userId}${nickname}` };
      }
      return { state: 'offline', detail: data?.message ?? '协议端未登录' };
    } catch (error) {
      return {
        state: 'offline',
        detail: error?.name === 'TimeoutError' ? '连接协议端超时' : (error?.message ?? '无法连接协议端'),
      };
    }
  }

  async function postMessage(accountId, peer, message, signal) {
    const account = resolveAccount(accountId);
    const isGroup = peer?.messageType === 'group';
    if (accountVersion(account) === 12) {
      return postAction(account, 'send_message', {
        detail_type: isGroup ? 'group' : 'private',
        ...(isGroup ? { group_id: String(peer?.id) } : { user_id: String(peer?.id) }),
        message,
      }, signal);
    }
    const endpoint = isGroup ? 'send_group_msg' : 'send_private_msg';
    const url = `${String(account.httpUrl ?? '').replace(/\/+$/, '')}/${endpoint}`;
    const body = isGroup
      ? { group_id: peer?.id, message }
      : { user_id: peer?.id, message };
    const headers = { 'content-type': 'application/json' };
    if (account.accessToken) headers.authorization = `Bearer ${account.accessToken}`;

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          error: `HTTP ${response.status}`,
          retryable: response.status === 429 || response.status >= 500,
          ...(response.status >= 500 ? { outcomeKnown: false } : {}),
        };
      }
      const data = await response.json();
      if (data?.status === 'ok') {
        const id = data.data?.message_id;
        return { ok: true, ...(id !== undefined ? { platformMessageId: String(id) } : {}) };
      }
      return {
        ok: false,
        error: data?.message ?? `retcode ${data?.retcode}`,
        retryable: false,
      };
    } catch (error) {
      return { ok: false, error: error.message, retryable: true, outcomeKnown: false };
    }
  }

  function toOnebot12Message(outgoing) {
    const segments = [];
    if (outgoing?.replyTo) {
      segments.push({
        type: 'reply',
        data: { message_id: String(outgoing.replyTo.nativeMessageId ?? outgoing.replyTo.messageId) },
      });
    }

    for (const segment of outgoing?.segments ?? []) {
      switch (segment.type) {
        case 'text':
          segments.push({ type: 'text', data: { text: segment.text ?? '' } });
          break;
        case 'mention': {
          const userId = segment.nativeId ?? segment.userId;
          if (userId === undefined) return null;
          segments.push({ type: 'mention', data: { user_id: String(userId) } });
          break;
        }
        case 'mention_all':
          segments.push({ type: 'mention_all', data: {} });
          break;
        case 'image':
        case 'video':
        case 'audio':
        case 'file': {
          const media = segment.media ?? {};
          if (media.kind !== 'native' || !media.native?.id) return null;
          const type = segment.type === 'audio'
            ? (segment.audioKind === 'music' ? 'audio' : 'voice')
            : segment.type;
          segments.push({
            type,
            data: {
              file_id: String(media.native.id),
              ...(segment.filename ?? media.filename
                ? { file_name: String(segment.filename ?? media.filename) }
                : {}),
            },
          });
          break;
        }
        case 'location':
          segments.push({
            type: 'location',
            data: {
              latitude: segment.latitude,
              longitude: segment.longitude,
              ...(segment.title ? { title: segment.title } : {}),
              ...(segment.address ? { content: segment.address } : {}),
            },
          });
          break;
        case 'custom':
          if (!isQuoteSchema(segment.schema)) return null;
          segments.push({ type: 'text', data: { text: quoteBlockText(segment) } });
          break;
        default:
          return null;
      }
    }

    return segments.length > 0 ? segments : [{ type: 'text', data: { text: outgoing?.text ?? '' } }];
  }

  function toOnebotMessage(outgoing, version = 11) {
    if (version === 12) return toOnebot12Message(outgoing);
    const segments = [];
    if (outgoing?.replyTo) {
      segments.push({
        type: 'reply',
        data: { id: String(outgoing.replyTo.nativeMessageId ?? outgoing.replyTo.messageId) },
      });
    }

    for (const segment of outgoing?.segments ?? []) {
      switch (segment.type) {
        case 'text':
          segments.push({ type: 'text', data: { text: segment.text ?? '' } });
          break;
        case 'mention':
          segments.push({
            type: 'at',
            data: {
              qq: segment.nativeId ?? segment.userId ?? 'all',
              ...(segment.name ? { name: segment.name } : {}),
            },
          });
          break;
        case 'mention_all':
          segments.push({ type: 'at', data: { qq: 'all' } });
          break;
        case 'image':
        case 'video':
        case 'audio':
        case 'file': {
          const media = segment.media ?? {};
          const localPath = media.kind === 'uploadId' ? uploadPath(media.uploadId) : null;
          const file = media.kind === 'url'
            ? media.url
            : media.kind === 'data'
              ? `base64://${media.data}`
              : media.kind === 'uploadId'
                ? (localPath ? fileUri(localPath) : null)
                : media.native?.id;
          if (!file) break;
          const type = segment.type === 'audio' ? 'record' : segment.type;
          segments.push({
            type,
            data: {
              file: String(file),
              ...(segment.filename ?? media.filename ? { name: String(segment.filename ?? media.filename) } : {}),
            },
          });
          break;
        }
        case 'sticker':
          if (segment.kind === 'face' && segment.id !== undefined) {
            segments.push({ type: 'face', data: { id: String(segment.id) } });
          } else {
            segments.push({ type: 'text', data: { text: segment.alt ?? '[表情]' } });
          }
          break;
        case 'location':
          segments.push({
            type: 'location',
            data: {
              lat: String(segment.latitude),
              lon: String(segment.longitude),
              ...(segment.title ? { title: segment.title } : {}),
            },
          });
          break;
        case 'link':
          segments.push({
            type: 'share',
            data: { url: segment.url, ...(segment.title ? { title: segment.title } : {}) },
          });
          break;
        case 'custom':
          if (isQuoteSchema(segment.schema)) {
            segments.push({ type: 'text', data: { text: quoteBlockText(segment) } });
          } else if (segment.platform === 'onebot' && /^onebot\.(json|xml)\./.test(segment.schema)) {
            segments.push({
              type: segment.schema.startsWith('onebot.json') ? 'json' : 'xml',
              data: { data: segment.payload },
            });
          } else {
            segments.push({ type: 'text', data: { text: segment.fallbackText ?? '' } });
          }
          break;
        default:
          // AMS §15.2：provider 不得静默降级未声明的段；交回 core 按 fallbackPolicy 处理。
          return null;
      }
    }

    return segments.length > 0 ? segments : [{ type: 'text', data: { text: outgoing?.text ?? '' } }];
  }

  return [defineProvider({
    id: 'onebot',
    label: 'QQ 真实号（OneBot 11/12）',
    platform: 'QQ',
    way: WAY.protocol,
    access: { type: 'websocket', capabilities: ['websocket'] },
    status: STATUS.implemented,
    risk: RISK.high,
    source: 'OneBot 11 / 12 规范',
    login: { kind: 'external', hint: '自建 OneBot 11/12 协议端，填 wsUrl 与 httpUrl' },
    note: '账号 version=12 时走 send_message 动作并支持 detail_type；媒体出站仅支持 native file_id，URL/data/uploadId 返回 UNSUPPORTED_SEGMENT；custom/card/link/sticker 出站不支持。',
    capabilities: {
      chatTypes: ['dm', 'group'],
      media: {
        inbound: ['image', 'video', 'audio', 'file'],
        outbound: ['image', 'video', 'audio', 'file'],
      },
      segments: {
        receive: [
          'text', 'mention', 'mention_all', 'image', 'video', 'audio',
          'file', 'sticker', 'location', 'link', 'custom', 'unsupported',
        ],
        send: ['text', 'mention', 'mention_all', 'image', 'video', 'audio', 'file', 'sticker', 'location', 'link', 'custom'],
      },
      custom: ['onebot.json.v1', 'onebot.xml.v1', 'onebot.quote.v1'],
      reply: { quote: true, thread: false, passive: false },
      mentions: { users: true, all: true, requiresGroup: false },
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
      delete: true,
    },
    directory: { list: listDirectory },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe: (accountId) => {
        const account = resolveAccount(accountId);
        return { id: account.id, label: account.id, detail: account.httpUrl ?? '' };
      },
      status: (accountId) => probe(resolveAccount(accountId)),
      launch,
      resolvePeerName,
      configPath: () => ['onebot', 'accounts'],
      async logout() {},
      login: {
        async start({ accountId = null } = {}) {
          const flowId = `onebot-${++loginCounter}`;
          const existing = accountId ? resolveAccount(accountId) : null;
          const spec = launchSpecFor(existing);
          if (spec) {
            // 有一键启动配置：拉起 NapCat，页面改走二维码流程。
            const flow = { accountId, existing, spec, startedAt: Date.now() };
            loginFlows.set(flowId, flow);
            const probeAccount = existing ?? { httpUrl: DEFAULT_HTTP, wsUrl: DEFAULT_WS };
            const status = await probe(probeAccount);
            const recentQr = readQrImage(spec, flow.startedAt, true);
            let message = '协议端已在线，正在确认 QQ 登录…';
            if (status.state !== 'online' && !recentQr) {
              const started = await startProtocol(existing, spec);
              if (!started.ok) {
                loginFlows.delete(flowId);
                return { flowId, kind: 'qr', state: 'failed', message: started.error ?? '启动协议端失败' };
              }
              message = started.message;
            } else if (status.state !== 'online') {
              message = '检测到协议端正在等待登录，请用手机 QQ 扫码';
            }
            const qr = readQrImage(spec, flow.startedAt, true);
            return {
              flowId,
              kind: 'qr',
              state: 'pending',
              title: existing ? `重新登录 ${existing.id}` : '扫码绑定 OneBot',
              instructions: `${message}。二维码出现后用手机 QQ 扫码；UAC 弹窗请点「是」。`,
              helpUrl: 'https://im.qq.com/pcqq/index.shtml',
              pollMs: 1500,
              ...(qr ? { qr } : {}),
            };
          }

          loginFlows.set(flowId, { accountId, existing });
          return {
            flowId,
            kind: 'form',
            title: accountId ? '重新连接协议端' : '绑定 OneBot 协议端',
            instructions: '先安装官方 QQ 和 NapCat（可运行 npm run setup:onebot），在协议端登录 QQ；默认 HTTP 3000、WebSocket 3001，地址可留空直接提交。也可以返回账号列表点「启动协议端」。',
            helpUrl: 'https://im.qq.com/pcqq/index.shtml',
            fields: [
              {
                name: 'httpUrl',
                label: 'HTTP API 地址',
                type: 'url',
                required: false,
                placeholder: existing?.httpUrl ?? 'http://127.0.0.1:3000',
                help: existing ? '留空沿用当前地址' : '默认 http://127.0.0.1:3000；NapCat 网络配置里查看',
              },
              {
                name: 'wsUrl',
                label: 'WebSocket 地址',
                type: 'url',
                required: false,
                placeholder: existing?.wsUrl ?? 'ws://127.0.0.1:3001',
                help: existing ? '留空沿用当前地址' : '默认 ws://127.0.0.1:3001；NapCat 网络配置里查看',
              },
              {
                name: 'accessToken',
                label: 'Access Token（可选）',
                type: 'password',
                required: false,
                ...(existing?.accessToken ? { placeholder: '已保存，留空沿用', help: '留空沿用当前 Token' } : {}),
              },
            ],
          };
        },
        async poll(flowId) {
          const flow = loginFlows.get(flowId);
          if (!flow) return { state: 'failed', message: '登录流程不存在' };
          if (!flow.spec) return { state: 'pending' };

          const probeAccount = flow.existing ?? { httpUrl: DEFAULT_HTTP, wsUrl: DEFAULT_WS };
          const status = await probe(probeAccount);
          if (status.state === 'online') {
            loginFlows.delete(flowId);
            const account = flow.existing
              ? { ...flow.existing }
              : {
                // 首个 OneBot 账号用固定 id，重新扫码不会换连接、不会让旧会话变成孤儿。
                id: accounts.length === 0 ? 'qq-main' : `onebot-${randomUUID().slice(0, 8)}`,
                httpUrl: DEFAULT_HTTP,
                wsUrl: DEFAULT_WS,
                launch: flow.spec,
              };
            return {
              state: 'success',
              result: { config: { path: ['onebot', 'accounts'], account } },
            };
          }

          const qr = readQrImage(flow.spec, flow.startedAt, true);
          if (qr) {
            return { state: 'pending', qr, message: '请用手机 QQ 扫码登录', pollMs: 1500 };
          }
          if (Date.now() - flow.startedAt > LOGIN_TIMEOUT_MS) {
            loginFlows.delete(flowId);
            return { state: 'expired', message: '等待扫码超时，请重新开始' };
          }
          return { state: 'pending', message: '正在等待 NapCat 生成二维码…', pollMs: 1500 };
        },
        async submit(flowId, values = {}) {
          const flow = loginFlows.get(flowId) ?? { accountId: null };
          const existing = flow.existing ?? (flow.accountId ? resolveAccount(flow.accountId) : null);
          const httpUrl = String(values.httpUrl ?? '').trim()
            || String(existing?.httpUrl ?? '') || 'http://127.0.0.1:3000';
          const wsUrl = String(values.wsUrl ?? '').trim()
            || String(existing?.wsUrl ?? '') || 'ws://127.0.0.1:3001';
          const accessToken = String(values.accessToken ?? '').trim() || String(existing?.accessToken ?? '');
          let http;
          let ws;
          try {
            http = new URL(httpUrl);
            ws = new URL(wsUrl);
          } catch {
            return { state: 'failed', message: 'HTTP / WebSocket 地址格式不正确' };
          }
          if (!['http:', 'https:'].includes(http.protocol)) {
            return { state: 'failed', message: 'HTTP API 地址必须以 http:// 或 https:// 开头' };
          }
          if (!['ws:', 'wss:'].includes(ws.protocol)) {
            return { state: 'failed', message: 'WebSocket 地址必须以 ws:// 或 wss:// 开头' };
          }

          const account = {
            id: flow.accountId ?? `onebot-${randomUUID().slice(0, 8)}`,
            wsUrl,
            httpUrl,
            ...(accessToken ? { accessToken } : {}),
          };
          const result = await probe(account);
          if (result.state !== 'online') {
            return { state: 'failed', message: `无法连接协议端：${result.detail ?? result.state}` };
          }
          loginFlows.delete(flowId);
          return {
            state: 'success',
            result: { config: { path: ['onebot', 'accounts'], account } },
          };
        },
        async cancel(flowId) {
          loginFlows.delete(flowId);
        },
      },
    },
    media: {
      // 入站媒体没有 URL 时，向协议端要一次：图片走 get_image，其他走 get_file。
      async fetch({ accountId, segment, signal }) {
        const fileId = segment?.media?.native?.id;
        if (!fileId) return null;
        const account = resolveAccount(accountId);
        const action = segment.type === 'image' ? 'get_image' : 'get_file';
        const result = await postAction(account, action, { file: String(fileId), file_id: String(fileId) }, signal);
        if (!result.ok) return null;
        const data = result.data ?? {};
        if (typeof data.base64 === 'string' && data.base64 !== '') {
          return { bytes: Buffer.from(data.base64, 'base64'), mime: data.mime };
        }
        if (typeof data.url === 'string' && data.url !== '') return { url: data.url };
        if (typeof data.file === 'string' && /^https?:\/\//i.test(data.file)) return { url: data.file };
        return null;
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        // 可能早于启动就被 stop：已 abort 就不建连接
        if (signal.aborted) return;
        const account = resolveAccount(accountId);
        if (account.inbound?.mode === 'http') {
          await startHttpInbound(account, accountId, emit, signal);
          return;
        }
        if (account.inbound?.mode === 'ws-server') {
          await startWsServerInbound(account, accountId, emit, signal);
          return;
        }
        if (typeof WebSocketImpl !== 'function') throw new Error('当前运行时没有 WebSocket 实现');

        // NapCat 等协议端可能晚于 AllBot 启动，断线后按 5s→60s 退避重连；
        // 页面点「启动协议端」后无需再重启 serve。
        let backoff = reconnectBaseMs;
        while (!signal.aborted) {
          const connected = await runConnection(account, accountId, emit, signal);
          if (signal.aborted) return;
          backoff = connected ? reconnectBaseMs : Math.min(backoff * 2, reconnectMaxMs);
          await waitFor(backoff, signal);
          if (signal.aborted) return;
        }
      },
      address(accountId) {
        const server = inboundServers.get(accountId);
        const address = server?.address();
        return typeof address === 'object' && address ? { port: address.port } : null;
      },
    },
    outbound: {
      async send(accountId, peer, outgoing, signal) {
        const version = accountVersion(resolveAccount(accountId));
        const message = toOnebotMessage(outgoing, version);
        if (message === null) {
          return { ok: false, error: 'OneBot 不支持的消息段', retryable: false, code: 'UNSUPPORTED_SEGMENT' };
        }
        return postMessage(accountId, peer, message, signal);
      },
      async sendText(accountId, peer, message, signal) {
        return postMessage(accountId, peer, message?.text ?? '', signal);
      },
    },
  })];
}
