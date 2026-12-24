#!/usr/bin/env node
// AllBot 抖音 bridge：把 @alemonjs/douyin 的桌面 IM 能力转成稳定的子进程协议。
// 上游（MIT）：https://github.com/lemonade-lab/alemonjs  ·  npm: @alemonjs/douyin
// 子命令：
//   login   [--force]                 扫码登录并持久化会话
//   status                            输出当前账号
//   listen                            持续输出 JSONL 消息
//   send --conversation <id> [--text <t>] [--image <path|url>]... [--file <path|url>] [--name <n>]
// 约定：stdout 只放 JSON / JSONL；调试信息走 stderr。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import qrcodeTerminal from 'qrcode-terminal';
import {
  createAccountManager,
  contact,
  listConversations,
  listCookieThreads,
  message,
  parsePeerFromConversationId,
  profile,
} from '@alemonjs/douyin/sdk';
import { chooseSendAddress } from './address.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    const assigned = hasValue ? next : true;
    if (hasValue) index += 1;
    if (key === 'image' || key === 'file') {
      (flags[key] ??= []).push(assigned);
    } else {
      flags[key] = assigned;
    }
  }
  return { positional, flags };
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

// 退出前等 stdout 真正 flush，避免 process.exit 截断 JSON 信封导致上层只看到「退出码 1」。
function exitWith(value, code) {
  const line = `${JSON.stringify(value)}\n`;
  const timer = setTimeout(() => process.exit(code), 500);
  timer.unref?.();
  process.stdout.write(line, () => {
    clearTimeout(timer);
    process.exit(code);
  });
}

function log(value) {
  process.stderr.write(`[douyin-bridge] ${value}\n`);
}

class ExitSignal extends Error {}

function fail(code, message, extra = {}) {
  exitWith({ ok: false, code, error: message, statusCode: null, ...extra }, 1);
  // exitWith 是异步 flush；用哨兵异常阻止后续代码继续执行。
  throw new ExitSignal(message);
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const command = positional[0];
const accountsDir = resolve(
  String(flags['accounts-dir'] ?? process.env.ALLBOT_DOUYIN_ACCOUNTS ?? resolve(homedir(), '.allbot', 'douyin', 'accounts')),
);

function createManager() {
  return createAccountManager({ accountsDir });
}

async function restoreAccount(manager) {
  await manager.restore();
  const account = [...manager.accounts.values()][0];
  if (!account) fail('AUTH_REQUIRED', `没有可用登录态，请先运行：node ${HERE}/index.mjs login`);
  return account;
}

async function readMedia(input) {
  if (/^https?:\/\//i.test(String(input))) {
    const response = await fetch(String(input));
    if (!response.ok) throw new Error(`下载媒体失败：HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
  return new Uint8Array(await readFile(String(input)));
}

function normalizeContent(parsed, fallbackText) {
  const kind = parsed?.kind ?? 'other';
  const content = { kind, text: parsed?.text ?? fallbackText ?? '' };
  if (kind === 'image' && parsed.image) {
    const image = parsed.image;
    // 同一图片可能有 origin/large/medium/thumb 多个候选地址（iPhone 原图可能是 HEIC，
    // 其它尺寸/列表可能提供 JPEG/WebP）。按优先级保留去重后的候选列表，由 provider
    // 解密后逐个嗅探，优先选浏览器可解码的字节；URL 不写日志、不落库。
    const candidates = [
      ...(Array.isArray(image.originUrls) ? image.originUrls : []),
      ...(Array.isArray(image.largeUrls) ? image.largeUrls : []),
      ...(Array.isArray(image.mediumUrls) ? image.mediumUrls : []),
      ...(Array.isArray(image.thumbUrls) ? image.thumbUrls : []),
    ].filter((url) => typeof url === 'string' && url.trim() !== '').map((url) => url.trim());
    const uniqueUrls = [...new Set(candidates)];
    content.imageUrl = uniqueUrls[0] ?? null;
    content.imageUrls = uniqueUrls;
    content.imageId = image.oid ?? image.md5 ?? null;
    // 图片字节是 AES-256-GCM 密文，skey 是解密密钥；只随事件交给 provider，
    // 不写日志、不落库。旧消息没有 skey 无法回溯。
    content.imageSkey = typeof image.skey === 'string' && image.skey !== '' ? image.skey : null;
    content.width = image.width ?? null;
    content.height = image.height ?? null;
    content.size = image.dataSize ?? null;
  }
  if (kind === 'video' && parsed.video) {
    content.width = parsed.video.width ?? null;
    content.height = parsed.video.height ?? null;
    content.posterUrl = parsed.video.poster?.originUrls?.[0] ?? null;
  }
  if (kind === 'file' && parsed.file) {
    content.fileName = parsed.file.name ?? null;
    content.fileSize = parsed.file.dataSize ?? null;
    content.fileUri = parsed.file.uri ?? null;
  }
  if (kind === 'link' && parsed.link) {
    content.linkUrl = parsed.link.url ?? null;
    content.linkTitle = parsed.link.title ?? null;
  }
  if (kind === 'user' && parsed.user) {
    content.userName = parsed.user.name ?? null;
    content.userUid = parsed.user.uid ?? null;
  }
  if (kind === 'emoji' && parsed.url) content.emojiUrl = parsed.url;
  return content;
}

async function commandLogin() {
  const manager = createManager();
  await manager.restore();
  let account = [...manager.accounts.values()][0];
  if (account && !flags.force) {
    writeJson({ ok: true, command: 'login', reused: true, account: { uid: account.platformUid } });
    return;
  }
  await mkdir(accountsDir, { recursive: true });
  account = await manager.loginByQr({
    onQr(info) {
      const base64 = String(info.qrcodeBase64 ?? '').replace(/^data:image\/\w+;base64,/, '');
      if (base64) {
        const png = resolve(accountsDir, 'qrcode.png');
        writeFile(png, Buffer.from(base64, 'base64')).catch((error) => log(`写二维码失败：${error.message}`));
        log(`QR_PNG ${png}`);
      }
      if (info.qrcodeIndexUrl) {
        log(`QR_URL ${info.qrcodeIndexUrl}`);
        qrcodeTerminal.generate(String(info.qrcodeIndexUrl), { small: true }, (art) => process.stderr.write(art));
      }
      log('请用抖音 App 扫码并确认');
    },
    onStatus(status) {
      log(`QR_STATUS ${JSON.stringify(status)}`);
    },
    onVerifyUrl(url) {
      log(`VERIFY_URL ${url}`);
    },
    onMfa(info) {
      throw new Error(`需要二次验证（${info.kind ?? 'unknown'}），当前 bridge 非交互，无法完成`);
    },
  });
  writeJson({ ok: true, command: 'login', account: { uid: account.platformUid } });
}

async function commandStatus() {
  const manager = createManager();
  const account = await restoreAccount(manager);
  const client = account.client;
  // 只检查本地账号存在会把失效会话误报为在线；用一次真实列表请求确认服务端仍接受该会话。
  try {
    await listCookieThreads(client.inboxCtx, client.deviceId, { inboxType: 1, count: 1 });
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up/i.test(message)) {
      fail('NETWORK', message);
    }
    if (/auth|session|login|unauthorized|expired|401|unexepcted/i.test(message)) {
      fail('AUTH_REQUIRED', message);
    }
    fail('UPSTREAM', message);
  }
  writeJson({ ok: true, command: 'status', account: { uid: account.platformUid } });
}

// 按 uid 查好友/陌生人昵称。不启动 WS：ImClient 的 inboxCtx 在构造时就绪，HTTP 列表查询够用。
async function commandResolveName() {
  const uid = flags.uid;
  if (!uid || uid === true) fail('USAGE', '缺少 --uid <uid>');
  const conversationId = flags.conversation && flags.conversation !== true
    ? String(flags.conversation)
    : '';
  const manager = createManager();
  const account = await restoreAccount(manager);
  const client = account.client;
  let name = null;
  try {
    const [friends, strangers] = await Promise.all([
      contact.getFriendList(client).catch(() => []),
      contact.getStrangerList(client).catch(() => []),
    ]);
    const hit = [...friends, ...strangers].find((item) => String(item?.uid ?? '') === String(uid));
    if (hit?.nickname) name = String(hit.nickname);
    // 会话列表里的 nickname 可能为空，但常带 secUid，可再查一次资料。
    if (!name && hit?.secUid) {
      const info = await profile.fetchUserProfile(account.http, hit.secUid).catch(() => null);
      if (info?.nickname) name = String(info.nickname);
    }

    // 好友/陌生人列表覆盖不到时，再从会话列表和资料接口兜底。
    if (!name) {
      const conversations = await listConversations(client.inboxCtx, client.deviceId, { count: 100 })
        .catch(() => []);
      const thread = conversations.find((item) => item && (
        (conversationId && String(item.conversationId ?? '') === conversationId)
        || (Array.isArray(item.members) && item.members.some((member) => String(member.uid ?? '') === String(uid)))
      ));
      if (thread?.name) name = String(thread.name);
      if (!name && thread) {
        const member = (thread.members ?? []).find((item) => String(item.uid ?? '') === String(uid) && item.secUid);
        if (member?.secUid) {
          const info = await profile.fetchUserProfile(account.http, member.secUid).catch(() => null);
          if (info?.nickname) name = String(info.nickname);
        }
      }
    }
  } catch (error) {
    log(`解析昵称失败：${error.message}`);
  }
  writeJson({ ok: true, command: 'resolve-name', uid: String(uid), name });
}

async function commandListen() {
  const manager = createManager();
  const account = await restoreAccount(manager);
  const client = account.client;

  // 昵称不在消息推送上，只能从好友/陌生人会话列表补；按 uid 缓存，未知发送者再限频刷新。
  const names = new Map();
  let namesAt = 0;
  let namesReady = false;
  const pending = [];

  async function refreshNames(force = false) {
    const current = Date.now();
    if (!force && current - namesAt < 60_000) return;
    namesAt = current;
    try {
      const [friends, strangers] = await Promise.all([
        contact.getFriendList(client).catch(() => []),
        contact.getStrangerList(client).catch(() => []),
      ]);
      for (const item of [...friends, ...strangers]) {
        const uid = item?.uid ? String(item.uid) : '';
        const name = item?.nickname ? String(item.nickname) : '';
        if (uid && name) names.set(uid, name);
      }
    } catch (error) {
      log(`拉取昵称失败：${error.message}`);
    }
  }

  function emit(event) {
    const senderUid = String(event.senderUid ?? '');
    writeJson({
      type: 'message',
      id: event.serverMessageId ?? null,
      conversationId: event.conversationId,
      conversationType: event.conversationType,
      senderUid,
      senderSecUid: event.senderSecUid ?? null,
      senderName: names.get(senderUid) ?? null,
      createTime: event.createTime ?? null,
      text: event.text ?? '',
      content: normalizeContent(event.parsed, event.text),
    });
  }

  client.on('message', (event) => {
    if (!namesReady) {
      pending.push(event);
      return;
    }
    const senderUid = String(event.senderUid ?? '');
    if (!names.has(senderUid)) refreshNames().catch(() => {});
    emit(event);
  });
  client.on('error', (error) => writeJson({ type: 'error', code: 'UPSTREAM', message: error.message }));
  client.on('close', (event) => writeJson({ type: 'close', event }));

  await client.start();
  // 首条消息也要带昵称：先尽量拉一次列表，最多等 4 秒，失败不影响收消息。
  await Promise.race([
    refreshNames(true),
    new Promise((resolveWait) => setTimeout(resolveWait, 4000)),
  ]);
  namesReady = true;
  for (const event of pending.splice(0)) emit(event);
  writeJson({ type: 'ready', uid: account.platformUid });

  const shutdown = () => {
    try {
      client.stop();
    } catch {
      // 已停止
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  setInterval(() => {}, 60_000);
}

async function commandSend() {
  const conversationId = flags.conversation;
  if (!conversationId || conversationId === true) {
    fail('USAGE', '缺少 --conversation <id>');
  }
  const texts = flags.text === undefined || flags.text === true ? [] : [String(flags.text)];
  const images = flags.image ?? [];
  const files = flags.file ?? [];
  if (texts.length === 0 && images.length === 0 && files.length === 0) {
    fail('USAGE', '至少提供 --text / --image / --file 之一');
  }

  const manager = createManager();
  const account = await restoreAccount(manager);
  const client = account.client;
  // 发送走 sendCookieProto（HTTP），不需要启动 WS；否则会和常驻 listen 抢同一账号的长连接。

  const peerUid = parsePeerFromConversationId(String(conversationId), account.platformUid);
  const friend = await contact.resolveFriendAddress(client, peerUid).catch(() => undefined);
  let threadError = null;
  const threads = await listCookieThreads(client.inboxCtx, client.deviceId, { inboxType: 1, count: 100 })
    .catch((error) => {
      threadError = error;
      return [];
    });
  const thread = threads.find((item) => item && (
    String(item.threadId ?? '') === String(conversationId)
    || String(item.peer?.id ?? '') === String(peerUid)
  ));
  const address = chooseSendAddress({
    conversationId: String(conversationId),
    peerUid,
    thread,
    friend,
  });
  if (!address) {
    const message = String(threadError?.message ?? '');
    if (/auth|session|login|unauthorized|expired|401|unexepcted/i.test(message)) {
      fail('AUTH_REQUIRED', message);
    }
    fail('PEER_NOT_FOUND', `无法解析会话对方：${peerUid}`);
  }

  let last = null;
  for (const text of texts) {
    last = await message.sendText(client, address, text);
  }
  for (const image of images) {
    last = await message.sendImage(client, address, await readMedia(image));
  }
  for (const file of files) {
    const name = String(flags.name ?? (typeof file === 'string' && !/^https?:\/\//i.test(file) ? basename(file) : 'file.bin'));
    last = await message.sendFile(client, address, await readMedia(file), name);
  }

  const envelope = {
    ok: last?.statusCode === 0,
    statusCode: last?.statusCode ?? null,
    statusMsg: last?.statusMsg ?? null,
    checkCode: last?.checkCode ?? null,
    platformMessageId: last?.serverMessageId ?? null,
    clientMessageId: last?.clientMessageId ?? null,
  };
  if (envelope.ok) {
    exitWith(envelope, 0);
    return;
  }
  // statusMsg 有时是无意义的 "OK"，必须把 statusCode/checkCode 写进 error，否则上层只剩退出码。
  const reason = last?.statusMsg && !/^ok$/i.test(String(last.statusMsg))
    ? String(last.statusMsg)
    : `抖音发送被拒 statusCode=${last?.statusCode ?? 'unknown'}${last?.checkCode !== undefined ? ` checkCode=${last.checkCode}` : ''}`;
  exitWith({ ...envelope, code: 'UPSTREAM', error: reason }, 1);
}

async function main() {
  if (command === 'login') return commandLogin();
  if (command === 'status') return commandStatus();
  if (command === 'resolve-name') return commandResolveName();
  if (command === 'listen') return commandListen();
  if (command === 'send') return commandSend();
  fail('USAGE', `未知命令：${command ?? '(none)'}；支持 login / status / resolve-name / listen / send`);
}

main().catch((error) => {
  if (error instanceof ExitSignal) return;
  const message = String(error?.message ?? error);
  const code = /AUTH_REQUIRED|AUTH_EXPIRED|没有可用登录态/.test(message) ? 'AUTH_REQUIRED'
    : /下载媒体失败/.test(message) ? 'MEDIA_UNRESOLVED'
      : /ECONN|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND|socket hang up|fetch failed/i.test(message) ? 'NETWORK'
        : 'UPSTREAM';
  exitWith({
    ok: false,
    code,
    error: message,
    statusCode: error?.statusCode ?? null,
  }, 1);
});
