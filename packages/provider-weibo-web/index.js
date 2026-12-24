// 微博好友私信 provider：网页版 WebIM（api.weibo.com/webim）+ 浏览器 Cookie。
// 与官方 Open IM（provider-weibo）并存：官方通道只覆盖所有者 ↔ @微博龙虾助手，
// 本渠道用于第三方好友/互关私信。协议取证见 docs/research/weibo-web-dm.md。
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import { createAccountLogin } from './src/account-login.js';
import { describeAccount, probeAccount, WEIBO_WEB_CONFIG_PATH } from './src/account.js';
import { createWeiboWebClient } from './src/client.js';
import { planOutbound } from './src/mapper.js';

const SOURCE = '微博网页版 WebIM · https://api.weibo.com/webim/ · 协议参考 '
  + 'https://github.com/Tsingyun/bili-weibo-dm-backup (MIT) / '
  + 'https://github.com/alloevil/weibo-chat-auto (MIT)';

export function createWeiboWebProviders({ accounts = [] } = {}, deps = {}) {
  const list = accounts.filter((account) => account && account.id && account.enabled !== false);
  const clients = new Map();
  const accountInfo = new Map();
  const login = createAccountLogin({ accounts: list, deps });
  const logger = deps.logger ?? { error() {} };

  function resolveAccount(accountId) {
    const account = list.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  async function status(accountId) {
    const account = resolveAccount(accountId);
    const result = await probeAccount(account, {
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.statusTimeoutMs,
    });
    if (result.profile) {
      accountInfo.set(accountId, {
        uid: result.profile.id,
        name: result.profile.name,
      });
    }
    return {
      state: result.state,
      ...(result.detail ? { detail: result.detail } : {}),
    };
  }

  function describe(accountId) {
    const account = resolveAccount(accountId);
    return describeAccount(account, accountInfo.get(accountId));
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      const account = resolveAccount(accountId);
      clients.set(accountId, createWeiboWebClient({
        account,
        fetchImpl: deps.fetchImpl,
        logger,
        now: deps.now,
        pollIntervalMs: deps.pollIntervalMs
          ?? (Number(account.pollSeconds) > 0 ? Number(account.pollSeconds) * 1000 : 20000),
        retryDelayMs: deps.retryDelayMs,
        requestTimeoutMs: deps.requestTimeoutMs,
        maxTextLength: deps.maxTextLength,
        pageCount: deps.pageCount,
        includeSelf: deps.includeSelf ?? account.includeSelf === true,
        mediaDir: deps.mediaDir ?? account.mediaDir,
        mediaOrigin: deps.mediaOrigin ?? account.mediaOrigin,
        maxInboundImages: deps.maxInboundImages,
        maxInboundImageBytes: deps.maxInboundImageBytes,
      }));
    }
    return clients.get(accountId);
  }

  function targetOf(peer) {
    const id = typeof peer === 'string' ? peer : peer?.id;
    if (!/^\d+$/.test(String(id ?? ''))) {
      return { error: { ok: false, error: '微博接收人必须是数字 UID', retryable: false, code: 'INVALID_TARGET' } };
    }
    if (peer && typeof peer === 'object' && peer.messageType && peer.messageType !== 'dm') {
      return { error: { ok: false, error: '微博只支持私聊', retryable: false, code: 'UNSUPPORTED_CHAT_TYPE' } };
    }
    return { id: String(id) };
  }

  return [defineProvider({
    id: 'weibo_web',
    label: '微博好友私信',
    platform: '微博',
    way: WAY.automation,
    access: { type: 'http', capabilities: ['http'] },
    status: STATUS.implemented,
    risk: RISK.high,
    source: SOURCE,
    note: '网页版私信接口（Cookie 鉴权），支持好友/互关私信收发；非官方开放 API，Cookie 失效需重新复制；只收单聊，群聊跳过',
    login: {
      kind: 'credentials',
      hint: '在浏览器登录 weibo.com，打开开发者工具 → Network，复制任意请求的 Cookie（含 SUB / SUBP / SCF）到 weibo.web.accounts[].cookie',
    },
    capabilities: {
      chatTypes: ['dm'],
      events: { receive: ['message.created', 'message.deleted'], interactions: [] },
      media: { inbound: ['image'], outbound: ['image'] },
      segments: {
        receive: ['text', 'image', 'unsupported'],
        send: ['text', 'link', 'image', 'custom'],
      },
      custom: ['weibo-web.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
      maxTextLength: 2000,
    },
    accounts: {
      listAccountIds: () => list.map((account) => account.id),
      resolveAccount,
      describe,
      status,
      configPath: () => [...WEIBO_WEB_CONFIG_PATH],
      async logout(accountId) {
        accountInfo.delete(accountId);
      },
      async resolvePeerName(accountId, { kind = 'dm', nativeId } = {}) {
        try {
          return await clientFor(accountId).resolvePeerName({
            kind,
            nativeId,
            timeoutMs: deps.peerNameTimeoutMs ?? 5000,
          });
        } catch {
          return null;
        }
      },
      login,
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        await clientFor(accountId).connect({ signal, onMessage: emit });
      },
    },
    outbound: {
      async send(accountId, peer, outgoing, signal) {
        const target = targetOf(peer);
        if (target.error) return target.error;

        const plan = planOutbound(outgoing);
        if (plan.error) return plan.error;

        const client = clientFor(accountId);
        let platformMessageId = null;
        let sentAny = false;

        if (plan.text !== '') {
          const result = await client.sendText({
            toUserId: target.id,
            text: plan.text,
            signal,
          });
          if (!result.ok) return sentAny ? { ...result, outcomeKnown: false } : result;
          sentAny = true;
          if (result.platformMessageId) platformMessageId = result.platformMessageId;
        }

        for (const image of plan.images) {
          const result = await client.sendImage({
            toUserId: target.id,
            kind: 'image',
            media: image.media,
            filename: image.filename,
            signal,
          });
          if (!result.ok) return sentAny ? { ...result, outcomeKnown: false } : result;
          sentAny = true;
          if (result.platformMessageId) platformMessageId = result.platformMessageId;
        }

        return { ok: true, ...(platformMessageId ? { platformMessageId } : {}) };
      },
      async sendText(accountId, peer, message, signal) {
        const target = targetOf(peer);
        if (target.error) return target.error;
        return clientFor(accountId).sendText({
          toUserId: target.id,
          text: message?.text ?? '',
          signal,
        });
      },
    },
  })];
}
