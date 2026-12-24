// 微博私信 provider：官方 Open IM WebSocket（open-im.api.weibo.com）。
// 凭证通过微博私信 @微博龙虾助手 发送「连接龙虾」获取；无需公网回调。
// 协议取证与不确定性见 docs/research/weibo-open-im.md。
import { defineProvider, RISK, STATUS, WAY } from '../core/index.js';
import {
  createWeiboClient,
  WEIBO_DEFAULT_TOKEN_URL,
  WEIBO_DEFAULT_WS_URL,
} from './src/client.js';
import { planOutbound, toDraft } from './src/mapper.js';

function maskAppId(value) {
  const text = String(value ?? '');
  if (text === '') return '未配置';
  if (text.length <= 4) return '****';
  return `${text.slice(0, 2)}****${text.slice(-4)}`;
}

export function createWeiboProviders({ accounts = [] } = {}, deps = {}) {
  const clients = new Map();
  const loginFlows = new Map();
  let loginCounter = 0;
  const logger = deps.logger ?? { error() {} };

  function resolveAccount(accountId) {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未知账号：${accountId}`);
    return account;
  }

  function clientOptions(account) {
    return {
      account,
      fetchImpl: deps.fetchImpl,
      WebSocketImpl: deps.WebSocketImpl,
      logger,
      now: deps.now,
      random: deps.random,
      pingIntervalMs: deps.pingIntervalMs,
      pongTimeoutMs: deps.pongTimeoutMs,
      reconnectBaseMs: deps.reconnectBaseMs,
      reconnectMaxMs: deps.reconnectMaxMs,
      sendChunkDelayMs: deps.sendChunkDelayMs,
      maxTextLength: deps.maxTextLength,
      statusTimeoutMs: deps.statusTimeoutMs,
      loginTimeoutMs: deps.loginTimeoutMs,
    };
  }

  function clientFor(accountId) {
    if (!clients.has(accountId)) {
      clients.set(accountId, createWeiboClient(clientOptions(resolveAccount(accountId))));
    }
    return clients.get(accountId);
  }

  function describe(accountId) {
    const account = resolveAccount(accountId);
    return {
      id: accountId,
      label: account.label ?? '微博个人机器人',
      detail: `AppID ${maskAppId(account.appId)} · @微博龙虾助手`,
    };
  }

  async function startLogin({ accountId = null } = {}) {
    const existing = accountId ? resolveAccount(accountId) : null;
    const flowId = `weibo-login-${++loginCounter}`;
    loginFlows.set(flowId, { accountId, existing });
    return {
      flowId,
      kind: 'form',
      title: existing ? '重新登录微博个人机器人' : '绑定微博个人机器人',
      instructions: existing
        ? 'AppID 和 AppSecret 可留空沿用已保存值；需要换凭证时再填写新值。凭证由微博私信 @微博龙虾助手 发送「连接龙虾」获取。'
        : '用微博账号私信 @微博龙虾助手，发送「连接龙虾」，把回复的 AppID 和 AppSecret 填到下面。AppSecret 只写入本机 allbot.config.json；官方 Open IM 仅覆盖所有者本人 ↔ @微博龙虾助手，不接收第三方私信。',
      helpUrl: 'https://weibo.com/',
      fields: [
        {
          name: 'appId',
          label: 'AppID',
          type: 'text',
          required: !existing,
          placeholder: existing ? existing.appId : '龙虾助手回复的 AppID',
          help: existing ? '留空沿用已保存的 AppID' : '私信 @微博龙虾助手 发送「连接龙虾」后，回复里的 AppID',
        },
        {
          name: 'appSecret',
          label: 'AppSecret',
          type: 'password',
          required: !existing,
          placeholder: existing ? '已保存，留空沿用' : '龙虾助手回复的 AppSecret',
          help: existing ? '留空沿用已保存的 AppSecret' : '只保存在本机配置，不会回显',
        },
      ],
    };
  }

  async function pollLogin(flowId) {
    if (!loginFlows.has(flowId)) {
      return { state: 'expired', message: '登录流程已过期，请重新开始' };
    }
    return { state: 'pending', message: '填写 AppID 和 AppSecret 后提交' };
  }

  async function submitLogin(flowId, values = {}) {
    const flow = loginFlows.get(flowId);
    if (!flow) {
      return { state: 'expired', message: '登录流程已过期，请重新开始' };
    }
    const existing = flow.existing;
    const appId = String(values.appId ?? '').trim() || String(existing?.appId ?? '').trim();
    const appSecret = String(values.appSecret ?? '').trim() || String(existing?.appSecret ?? '').trim();
    if (appId === '' || appSecret === '') {
      return { state: 'failed', message: '请填写 AppID 和 AppSecret' };
    }

    const account = {
      id: flow.accountId ?? existing?.id ?? `weibo-${appId}`,
      appId,
      appSecret,
      tokenUrl: existing?.tokenUrl ?? WEIBO_DEFAULT_TOKEN_URL,
      wsUrl: existing?.wsUrl ?? WEIBO_DEFAULT_WS_URL,
    };

    const temp = createWeiboClient(clientOptions(account));
    try {
      await temp.probeToken({ timeoutMs: deps.loginTimeoutMs ?? 6000 });
    } catch (error) {
      return { state: 'failed', message: `验证失败：${error.message}` };
    } finally {
      temp.logout();
    }

    loginFlows.delete(flowId);
    return {
      state: 'success',
      result: {
        config: {
          path: ['weibo', 'accounts'],
          account,
        },
      },
    };
  }

  async function cancelLogin(flowId) {
    loginFlows.delete(flowId);
  }

  return [defineProvider({
    id: 'weibo',
    label: '微博个人机器人',
    platform: '微博',
    way: WAY.official,
    access: { type: 'websocket', capabilities: ['websocket'] },
    status: STATUS.implemented,
    risk: RISK.none,
    source: '微博开放平台 Open IM · https://open-im.api.weibo.com',
    note: '官方 Open IM 仅转发所有者本人与 @微博龙虾助手 的会话，不接收第三方用户私信',
    login: {
      kind: 'credentials',
      hint: '微博私信 @微博龙虾助手 发送「连接龙虾」获取 appId / appSecret',
    },
    capabilities: {
      chatTypes: ['dm'],
      media: { inbound: ['image', 'file'], outbound: ['image', 'file'] },
      segments: {
        receive: ['text', 'image', 'file', 'unsupported'],
        send: ['text', 'link', 'image', 'file', 'custom'],
      },
      custom: ['weibo.quote.v1'],
      reply: { quote: false, thread: false, passive: false },
      maxTextLength: 2000,
    },
    accounts: {
      listAccountIds: () => accounts.map((account) => account.id),
      resolveAccount,
      describe,
      status: (accountId) => clientFor(accountId).status(),
      // 官方 Open IM 只转发所有者 ↔ @微博龙虾助手 的会话，对方是固定的官方机器人。
      async resolvePeerName(accountId, { kind = 'dm' } = {}) {
        if (kind !== 'dm') return null;
        try {
          resolveAccount(accountId);
        } catch {
          return null;
        }
        return '微博龙虾助手';
      },
      configPath: () => ['weibo', 'accounts'],
      async logout(accountId) {
        const client = clients.get(accountId);
        if (!client) return;
        client.logout();
        clients.delete(accountId);
      },
      login: {
        start: startLogin,
        poll: pollLogin,
        submit: submitLogin,
        cancel: cancelLogin,
      },
    },
    inbound: {
      async start(accountId, emit, signal) {
        if (signal.aborted) return;
        await clientFor(accountId).connect({
          signal,
          onMessage: (frame) => emit(toDraft(frame)),
        });
      },
    },
    outbound: {
      async send(accountId, peer, outgoing, signal) {
        const toUserId = typeof peer === 'string' ? peer : peer?.id;
        if (typeof toUserId !== 'string' || toUserId === '') {
          return { ok: false, error: '缺少微博接收人 ID', retryable: false, code: 'INVALID_TARGET' };
        }
        if (peer?.messageType && peer.messageType !== 'dm') {
          return { ok: false, error: '微博仅支持私聊', retryable: false, code: 'UNSUPPORTED_CHAT_TYPE' };
        }

        const plan = planOutbound(outgoing);
        if (plan.error) return plan.error;

        const client = clientFor(accountId);
        let sentAny = false;
        if (plan.text !== '') {
          const result = await client.sendText({ toUserId, text: plan.text, signal });
          if (!result.ok) return result;
          sentAny = true;
        }
        for (const item of plan.media) {
          const result = await client.sendMedia({ toUserId, ...item, signal });
          if (!result.ok) return sentAny ? { ...result, outcomeKnown: false } : result;
          sentAny = true;
        }
        return { ok: true, confirmed: false };
      },
      async sendText(accountId, peer, message, signal) {
        const toUserId = typeof peer === 'string' ? peer : peer?.id;
        if (typeof toUserId !== 'string' || toUserId === '') {
          return { ok: false, error: '缺少微博接收人 ID', retryable: false, code: 'INVALID_TARGET' };
        }
        if (peer?.messageType && peer.messageType !== 'dm') {
          return { ok: false, error: '微博仅支持私聊', retryable: false, code: 'UNSUPPORTED_CHAT_TYPE' };
        }
        return clientFor(accountId).sendText({
          toUserId,
          text: message?.text ?? '',
          signal,
        });
      },
    },
  })];
}
