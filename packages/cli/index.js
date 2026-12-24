#!/usr/bin/env node
// AllBot CLI：platforms / doctor / listen / send / serve。
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { createConsoleMailer } from '../auth/index.js';
import { createHub } from '../core/index.js';
import { createOutboxWorker } from '../core/outbox-worker.js';
import { backfillConversationNames } from '../core/peer-names.js';
import { createMessageLogFromConfig } from '../message-log/index.js';
import { createPlannedProviders } from '../planned/index.js';
import { createAccountManager, createAppServer } from '../server/index.js';
import { openStore } from '../store-sqlite/index.js';
import { createEventRetention } from './src/event-retention.js';
import { loadInstalledChannelProviders, resolveChannelPluginsDir } from './src/channel-plugins.js';
import { createBilibiliProviders } from '../provider-bilibili/index.js';
import { createCatbusProviders } from '../provider-catbus/index.js';
import { createDingtalkProviders } from '../provider-dingtalk/index.js';
import { createDouyinProviders } from '../provider-douyin/index.js';
import { createFeishuProviders } from '../provider-feishu/index.js';
import { createKookProviders } from '../provider-kook/index.js';
import { createHttpProviders } from '../provider-http/index.js';
import { createOnebotProviders } from '../provider-onebot/index.js';
import { createOpenimProviders } from '../provider-openim/index.js';
import { createQqbotProviders } from '../provider-qqbot/index.js';
import { createTaobaoMerchantProviders } from '../provider-taobao-merchant/index.js';
import { createWecomProviders } from '../provider-wecom/index.js';
import { createWecomAibotProviders } from '../provider-wecom-aibot/index.js';
import { createWecomKfProviders } from '../provider-wecom-kf/index.js';
import { createWechatIpadProviders } from '../provider-wechat-ipad/index.js';
import { createWechatSelkiesProviders } from '../provider-wechat-selkies/index.js';
import { createWeiboProviders } from '../provider-weibo/index.js';
import { createWeiboWebProviders } from '../provider-weibo-web/index.js';

const WAY_ORDER = ['official', 'protocol', 'cli', 'automation', 'webhook'];

export function createProviders(config = {}, {
  store = null,
  tenantId = 'default',
  userId = 'default',
  logger = null,
  updateAccount = null,
} = {}) {
  return [
    ...createCatbusProviders(config.catbus ?? {}),
    ...createDouyinProviders(config.douyin ?? {}),
    ...createOnebotProviders(config.onebot ?? {}),
    ...createOpenimProviders(config.openim ?? {}),
    ...createHttpProviders(config.http ?? {}),
    ...createQqbotProviders(config.qqbot ?? {}),
    ...createWecomKfProviders(config.wecomKf ?? {}, {
      store,
      tenantId,
      ...(logger ? { logger } : {}),
    }),
    ...createWecomProviders(config.wecom ?? {}),
    ...createWecomAibotProviders(config.wecomAibot ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createFeishuProviders(config.feishu ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createDingtalkProviders(config.dingtalk ?? {}, {
      ...(logger ? { logger } : {}),
      ...(updateAccount ? { updateAccount } : {}),
    }),
    ...createKookProviders(config.kook ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createTaobaoMerchantProviders(config.taobaoMerchant ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createBilibiliProviders(config.bilibili ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createWeiboProviders(config.weibo ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createWeiboWebProviders(config.weibo?.web ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createWechatIpadProviders(config.wechatIpad ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    ...createWechatSelkiesProviders(config.wechatSelkies ?? {}, {
      ...(logger ? { logger } : {}),
    }),
    // planned / unavailable 永远注册：没配置也能看到完整渠道目录。
    ...createPlannedProviders(),
  ];
}

// 同一个 allbot.db 只允许一个 serve：避免两套 outbox worker 和渠道监听互踢。
export function acquireDbLock(dbPath) {
  const path = `${dbPath}.lock`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return { ok: true, path };
    } catch (error) {
      if (error.code !== 'EEXIST') return { ok: false, error: error.message };
      let pid = null;
      try { pid = Number(readFileSync(path, 'utf8').trim()); } catch { pid = null; }
      let alive = false;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (killError) {
          alive = killError.code === 'EPERM';
        }
      }
      if (alive) {
        return { ok: false, pid, error: `数据库已被进程 ${pid} 占用：${dbPath}` };
      }
      try { unlinkSync(path); } catch { /* 已被移除 */ }
    }
  }
  return { ok: false, error: `无法获取数据库锁：${dbPath}` };
}

export function releaseDbLock(lock) {
  if (!lock?.ok) return;
  try { unlinkSync(lock.path); } catch { /* 已释放 */ }
}

// 消息日志保留清理：启动时立即清理一次，之后周期执行；定时器 unref，stop 时清除。
export const MESSAGE_LOG_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export function createMessageLogRetention({
  messageLog = null,
  intervalMs = MESSAGE_LOG_PRUNE_INTERVAL_MS,
  logger = { error() {} },
} = {}) {
  let enabled = false;
  try {
    enabled = Boolean(messageLog && typeof messageLog.prune === 'function');
  } catch {
    enabled = false;
  }
  const numericInterval = Number(intervalMs);
  const period = Number.isFinite(numericInterval) && numericInterval > 0
    ? numericInterval
    : MESSAGE_LOG_PRUNE_INTERVAL_MS;
  let timer = null;
  let stopped = false;

  async function run() {
    if (!enabled) return { ok: false, skipped: true };
    try {
      // 不传 before：使用日志对象自身的 retentionDays（配置/环境变量已解析）。
      const result = await messageLog.prune();
      return { ok: true, result };
    } catch (error) {
      try {
        logger?.error?.('消息日志清理失败', error);
      } catch {
        // 日志通道自身异常也不能影响启动或服务
      }
      return { ok: false, error };
    }
  }

  async function start() {
    if (!enabled || timer || stopped) return;
    // 启动时立即清理一次；run 已捕获并记录异常，清理失败不阻断启动。
    await run();
    if (stopped || timer) return;
    timer = setInterval(() => {
      if (stopped) return;
      run().catch(() => {});
    }, period);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { enabled, start, stop, run };
}

export function assemble(config = {}, {
  store = null,
  tenantId = 'default',
  userId = 'default',
  logger = null,
  updateAccount = null,
  messageLog = null,
  strictLog = false,
} = {}) {
  const hub = createHub({
    store,
    tenantId,
    userId,
    ...(logger ? { logger } : {}),
    ...(messageLog ? { messageLog } : {}),
    strictLog,
  });
  const providers = createProviders(config, { store, tenantId, userId, logger, updateAccount });
  for (const provider of providers) hub.register(provider);
  return { hub, providers };
}

/**
 * 加载本次运行生效的 provider：
 *   - 已安装渠道插件目录存在 → 只加载已安装插件（外加 planned 占位）；卸载插件后其 provider 不再出现；
 *   - 插件目录不存在（未初始化插件化的旧工作区/测试环境）→ 回退旧静态装配，保持兼容。
 */
export async function loadActiveProviders(config = {}, {
  store = null,
  tenantId = 'default',
  userId = 'default',
  logger = null,
  updateAccount = null,
  pluginsDir = null,
  dbPath = null,
} = {}) {
  const dir = pluginsDir ?? resolveChannelPluginsDir({ dbPath });
  if (!existsSync(dir)) {
    return {
      mode: 'legacy',
      pluginsDir: dir,
      plugins: [],
      providers: createProviders(config, { store, tenantId, userId, logger, updateAccount }),
    };
  }
  const result = await loadInstalledChannelProviders(config, {
    pluginsDir: dir,
    context: { store, tenantId, userId, logger, updateAccount },
    logger,
  });
  return {
    mode: 'plugins',
    pluginsDir: dir,
    plugins: result.plugins,
    providers: [...result.providers, ...createPlannedProviders()],
  };
}

export async function assembleInstalled(config = {}, {
  store = null,
  tenantId = 'default',
  userId = 'default',
  logger = null,
  updateAccount = null,
  messageLog = null,
  strictLog = false,
  pluginsDir = null,
  dbPath = null,
} = {}) {
  const hub = createHub({
    store,
    tenantId,
    userId,
    ...(logger ? { logger } : {}),
    ...(messageLog ? { messageLog } : {}),
    strictLog,
  });
  const loaded = await loadActiveProviders(config, {
    store, tenantId, userId, logger, updateAccount, pluginsDir, dbPath,
  });
  for (const provider of loaded.providers) hub.register(provider);
  return { ...loaded, hub };
}

export function loadConfig(path) {
  if (!path || !existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function renderPlatforms(channels, { json = false } = {}) {
  if (json) return JSON.stringify(channels, null, 2);
  return channels
    .map((channel) => `${channel.id}\t${channel.label}\t${channel.way}\t${channel.status}\t${channel.risk}`)
    .join('\n');
}

export function renderDoctor(channels, { json = false } = {}) {
  const total = channels.length;
  const implemented = channels.filter((channel) => channel.status === 'implemented').length;
  const planned = channels.filter((channel) => channel.status === 'planned').length;
  const unavailable = channels.filter((channel) => channel.status === 'unavailable').length;

  const byWay = {};
  for (const way of WAY_ORDER) {
    const count = channels.filter((channel) => channel.way === way).length;
    if (count > 0) byWay[way] = count;
  }

  const implementedHighRisk = channels
    .filter((channel) => channel.status === 'implemented' && channel.risk === 'high')
    .map((channel) => channel.id);
  const unimplementedHighRisk = channels
    .filter((channel) => channel.status !== 'implemented' && channel.risk === 'high')
    .map((channel) => channel.id);
  const unimplemented = channels
    .filter((channel) => channel.status !== 'implemented')
    .sort((a, b) => {
      if (a.status === b.status) return 0;
      return a.status === 'unavailable' ? -1 : 1;
    })
    .map((channel) => `${channel.id}(${channel.status})`);

  if (json) {
    return JSON.stringify({
      total,
      implemented,
      planned,
      unavailable,
      byWay,
      implementedHighRisk,
      unimplementedHighRisk,
      unimplemented,
    }, null, 2);
  }

  const lines = [
    `已装配渠道: ${total}（实现 ${implemented} / planned ${planned} / unavailable ${unavailable}）`,
    `按方式: ${JSON.stringify(byWay)}`,
  ];
  if (implementedHighRisk.length > 0) {
    lines.push(`已实现里的高风险渠道: ${implementedHighRisk.join(', ')}`);
  }
  if (unimplementedHighRisk.length > 0) {
    lines.push(`尚未实现的高风险渠道: ${unimplementedHighRisk.join(', ')}`);
  }
  if (unimplemented.length > 0) {
    lines.push(`未实现: ${unimplemented.join(', ')}`);
  }
  return lines.join('\n');
}

export function parseArgs(argv) {
  const options = {
    config: './allbot.config.json',
    db: null,
    json: false,
    jsonl: false,
    port: null,
    host: null,
    rest: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--jsonl') options.jsonl = true;
    else if (arg === '--config') {
      options.config = argv[index + 1];
      index += 1;
    } else if (arg === '--db') {
      options.db = argv[index + 1];
      index += 1;
    } else if (arg === '--port') {
      options.port = Number(argv[index + 1]);
      index += 1;
    } else if (arg === '--host') {
      options.host = argv[index + 1];
      index += 1;
    } else {
      options.rest.push(arg);
    }
  }
  return options;
}

function usage() {
  return [
    '用法：',
    '  allbot platforms [--json]',
    '  allbot doctor [--json]',
    '  allbot listen [--jsonl] [--db <path>]',
    '  allbot send <channel> <account> <dm|group> <peerId> <text...>',
    '  allbot serve [--port <n>] [--host <addr>] [--db <path>]',
    '公共选项：--config <path>（默认 ./allbot.config.json）',
  ].join('\n');
}

function commandListen(hub, {
  jsonl,
  io,
  store = null,
  worker = null,
  dbLock = null,
  messageLog = null,
  messageLogRetention = null,
}) {
  hub.onMessage((message) => {
    io.stdout.write(jsonl
      ? `${JSON.stringify(message)}\n`
      : `${message.sessionKey}\t${message.messageStr}\n`);
  });

  const { started } = hub.startAll();
  io.stdout.write(`已启动 ${started} 个渠道，等待入站消息…\n`);

  return new Promise((resolve) => {
    // listen 是常驻进程：渠道子进程退出（例如 catbus 登录态失效）后，
    // 不能因为事件循环空了就静默退出，把 outbox 里的待发命令丢掉。
    const keepAlive = setInterval(() => {}, 60_000);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearInterval(keepAlive);
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      // 与 serve 一致：先等各渠道监听真正退出（含子进程）再关库，否则退出瞬间的入站会写失败。
      const pending = hub.stopAll();
      const drained = Promise.allSettled(pending);
      const timeout = new Promise((done) => {
        const timer = setTimeout(done, 5000);
        timer.unref?.();
      });
      Promise.race([drained, timeout])
        .then(async () => {
          worker?.stop();
          messageLogRetention?.stop();
          // 先等日志 flush 落库，再关闭业务库与释放锁。
          try {
            await messageLog?.close();
          } catch (error) {
            io.stderr.write(`消息日志关闭失败：${error.message ?? error}\n`);
          } finally {
            store?.close();
            releaseDbLock(dbLock);
          }
          resolve(0);
        })
        .catch((error) => {
          io.stderr.write(`listen 退出失败：${error.message ?? error}\n`);
          resolve(1);
        });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

export async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const options = parseArgs(argv);
  const [command, ...args] = options.rest;

  if (!command || command === 'help') {
    io.stdout.write(`${usage()}\n`);
    return 0;
  }

  const config = loadConfig(options.config);

  switch (command) {
    case 'platforms': {
      const { hub } = await assembleInstalled(config);
      io.stdout.write(`${renderPlatforms(hub.channels(), { json: options.json })}\n`);
      return 0;
    }
    case 'doctor': {
      const { hub } = await assembleInstalled(config);
      io.stdout.write(`${renderDoctor(hub.channels(), { json: options.json })}\n`);
      return 0;
    }
    case 'listen': {
      const dbPath = options.db ?? config.storage?.path ?? './allbot.db';
      // listen 与 serve 共用同一个库锁：否则两套渠道监听和 Outbox worker 会互踢，
      // 同一条入站被写两次、同一条出站被发两次。
      const dbLock = acquireDbLock(dbPath);
      if (!dbLock.ok) {
        io.stderr.write(`${dbLock.error}\n`);
        return 1;
      }
      process.once('exit', () => releaseDbLock(dbLock));
      const logger = {
        error: (message, error) => {
          const detail = error ? `: ${error.message ?? error}` : '';
          io.stderr.write(`${message}${detail}\n`);
        },
      };
      let messageLog = null;
      let store = null;
      let messageLogRetention = null;
      const closeMessageLog = async () => {
        messageLogRetention?.stop();
        if (!messageLog) return;
        try {
          await messageLog.close();
        } catch (error) {
          logger.error('关闭消息日志失败', error);
        }
      };
      try {
        // 先打开业务库再初始化统一日志（默认 SQLite，与业务库共用同一个 allbot.db）；
        // 初始化失败直接退出，不降级到其他后端。
        store = openStore({ path: dbPath });
        try {
          messageLog = createMessageLogFromConfig({
            config,
            env: process.env,
            sqlitePath: dbPath,
            logger,
          });
          await messageLog.init();
        } catch (error) {
          io.stderr.write(`消息日志初始化失败（backend=${messageLog?.backend ?? 'unknown'}）：${error.message ?? error}\n`);
          await closeMessageLog();
          try { store.close(); } catch { /* 库可能已关闭 */ }
          releaseDbLock(dbLock);
          return 1;
        }
        // 启动时立即清理一次过期日志，并启动周期清理；失败只记日志，不阻断启动。
        messageLogRetention = createMessageLogRetention({ messageLog, logger });
        try {
          await messageLogRetention.start();
        } catch (error) {
          try { logger.error('启动消息日志清理失败', error); } catch { /* 日志异常不能影响启动 */ }
        }
        const { hub, providers } = await assembleInstalled(config, {
          store,
          messageLog,
          strictLog: messageLog.strict === true,
          pluginsDir: resolveChannelPluginsDir({ dbPath }),
          dbPath,
        });
        const worker = createOutboxWorker({
          store,
          providers: new Map(providers.map((provider) => [provider.id, provider])),
          logger,
          messageLog,
        });
        worker.start();
        io.stdout.write(`SQLite: ${dbPath}\n`);
        return await commandListen(hub, {
          jsonl: options.jsonl,
          io,
          store,
          worker,
          dbLock,
          messageLog,
          messageLogRetention,
        });
      } catch (error) {
        await closeMessageLog();
        try { store?.close(); } catch { /* 库可能尚未打开或已关闭 */ }
        releaseDbLock(dbLock);
        throw error;
      }
    }
    case 'send': {
      const [channel, accountId, type, peerId, ...words] = args;
      if (!channel || !accountId || !type || !peerId || words.length === 0) {
        io.stderr.write(`${usage()}\n`);
        return 1;
      }

      const dbPath = options.db ?? config.storage?.path ?? './allbot.db';
      const store = openStore({ path: dbPath });
      try {
        const { providers } = await assembleInstalled(config, { store, dbPath });
        const provider = providers.find((item) => item.id === channel);
        if (!provider) {
          io.stderr.write(`未知渠道：${channel}\n`);
          return 1;
        }
        if (!provider.accounts.listAccountIds().includes(accountId)) {
          io.stderr.write(`未知账号：${accountId}\n`);
          return 1;
        }

        const connection = store.getConnectionByAccount({
          tenantId: 'default',
          providerId: channel,
          accountId,
        }) ?? store.ensureConnection({
          tenantId: 'default',
          userId: 'default',
          providerId: channel,
          accountId,
        });
        const kind = type === 'group' ? 'group' : 'dm';
        const conversation = store.ensureConversation({
          tenantId: 'default',
          connectionId: connection.id,
          kind,
          nativeId: peerId,
        });
        const text = words.join(' ');
        const result = store.enqueueCommand({
          tenantId: 'default',
          botAppId: 'cli',
          idempotencyKey: `cli:${randomUUID()}`,
          action: 'message.send',
          target: { connectionId: connection.id, conversationId: conversation.id },
          payload: { segments: [{ type: 'text', text }] },
          outboundMessage: {
            text,
            segments: [{ type: 'text', text }],
            senderId: 'cli',
            senderName: 'CLI',
          },
        });
        io.stdout.write(`${JSON.stringify(result)}\n`);
        return result.ok ? 0 : 1;
      } finally {
        store.close();
      }
    }
    case 'serve': {
      const dbPath = options.db ?? config.storage?.path ?? './allbot.db';
      const tenantId = config.auth?.tenantId ?? 'default';
      const logger = {
        info: (message, ...args) => {
          io.stdout.write(`${message}${args.length ? ` ${args.map(String).join(' ')}` : ''}\n`);
        },
        warn: (message, ...args) => {
          io.stderr.write(`${message}${args.length ? ` ${args.map(String).join(' ')}` : ''}\n`);
        },
        error: (message, error) => {
          const detail = error ? `: ${error.message ?? error}` : '';
          io.stderr.write(`${message}${detail}\n`);
        },
        // provider 的轮询/降级告警走 warn；serve 必须落 stderr，否则问题被静默吞掉。
        warn: (message) => {
          io.stderr.write(`${message}\n`);
        },
      };
      const dbLock = acquireDbLock(dbPath);
      if (!dbLock.ok) {
        io.stderr.write(`${dbLock.error}\n`);
        return 1;
      }
      process.once('exit', () => releaseDbLock(dbLock));

      let store = null;
      let messageLog = null;
      let eventRetention = null;
      let messageLogRetention = null;
      let hub = null;
      let worker = null;
      const stopMessageLog = async () => {
        messageLogRetention?.stop();
        if (!messageLog) return;
        try {
          await messageLog.close();
        } catch (error) {
          logger.error('关闭消息日志失败', error);
        }
      };
      try {
        // 先打开业务库再初始化统一日志（默认 sqlite，与业务库同一个 allbot.db），
        // 初始化失败必须显式报错退出，不静默降级到其他后端。
        store = openStore({ path: dbPath });
        try {
          messageLog = createMessageLogFromConfig({
            config,
            env: process.env,
            sqlitePath: dbPath,
            logger,
          });
          await messageLog.init();
        } catch (error) {
          io.stderr.write(`消息日志初始化失败（backend=${messageLog?.backend ?? 'unknown'}）：${error.message ?? error}\n`);
          await stopMessageLog();
          try { store.close(); } catch { /* 库可能已关闭 */ }
          releaseDbLock(dbLock);
          return 1;
        }
        // 启动时立即清理一次过期日志，并启动周期清理；失败只记日志，不阻断启动。
        messageLogRetention = createMessageLogRetention({ messageLog, logger });
        try {
          await messageLogRetention.start();
        } catch (error) {
          try { logger.error('启动消息日志清理失败', error); } catch { /* 日志异常不能影响启动 */ }
        }
        const strictLog = messageLog.strict === true;
        eventRetention = createEventRetention({
          store,
          retentionDays: config.events?.retentionDays ?? 30,
          logger,
          onPrune: (result) => {
            if (result.deleted > 0) {
              io.stdout.write(`事件清理：删除 ${result.deleted} 条（保留 ${result.retentionDays} 天）\n`);
            }
          },
        });
        eventRetention.start();
        // provider 学到可持久化账号字段时写回配置；manager 在 assemble 之后才创建。
        let accountManager = null;
        const updateAccount = (payload) => accountManager?.updateAccount(payload);
        const channelPluginsDir = resolveChannelPluginsDir({ dbPath });
        const pluginRuntime = { mode: 'legacy', plugins: [], pluginsDir: channelPluginsDir };
        const initial = await assembleInstalled(config, {
          store,
          tenantId,
          userId: 'default',
          logger,
          updateAccount,
          messageLog,
          strictLog,
          pluginsDir: channelPluginsDir,
          dbPath,
        });
        hub = initial.hub;
        const providers = initial.providers;
        pluginRuntime.mode = initial.mode;
        pluginRuntime.plugins = initial.plugins;
        const providerMap = new Map(providers.map((provider) => [provider.id, provider]));

        // 换绑会换账号 id，旧连接下的会话会变成孤儿；启动时并回当前账号，历史不丢。
        for (const provider of providers) {
          if (provider.status !== 'implemented' || provider.accounts.preserveAccountIds) continue;
          try {
            store.mergeOrphanedConnections({
              tenantId,
              providerId: provider.id,
              accountIds: typeof provider.accounts?.listAccountIds === 'function'
                ? provider.accounts.listAccountIds()
                : [],
            });
          } catch (error) {
            logger.error(`合并 ${provider.id} 的历史会话失败`, error);
          }
        }

        worker = createOutboxWorker({ store, providers: providerMap, logger, messageLog });
        const mailer = createConsoleMailer({ write: (line) => io.stdout.write(line) });

        // 停止旧监听要有上限：平台子进程偶尔不退，登录/解绑请求不能被它无限挂住。
        async function stopWithTimeout(promises, label) {
          if (!promises || promises.length === 0) return;
          let timer = null;
          const timeout = new Promise((resolve) => {
            timer = setTimeout(() => {
              logger.error(`${label}：等待旧监听退出超时（8s），继续启动新监听`);
              resolve();
            }, 8000);
            timer.unref?.();
          });
          try {
            await Promise.race([Promise.allSettled(promises), timeout]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }

        // 账号接入写回配置后热替换：只重启发生变化的渠道，避免全量重启造成监听/子进程短暂重叠。
        async function reloadProviders(nextConfig, { channelId = null } = {}) {
          // 插件目录存在后走插件加载器（安装/卸载插件也经由此处热替换）；目录缺失时沿用旧静态装配。
          const previousPlugins = Array.isArray(pluginRuntime.plugins) ? pluginRuntime.plugins : [];
          const loadNext = await loadActiveProviders(nextConfig, {
            store,
            tenantId,
            userId: 'default',
            logger,
            updateAccount,
            pluginsDir: channelPluginsDir,
          });
          pluginRuntime.mode = loadNext.mode;
          pluginRuntime.plugins = loadNext.plugins;
          const next = loadNext.providers;

          const startProvider = (provider) => {
            if (provider.status !== 'implemented') return;
            const accountIds = provider.accounts.listAccountIds();
            // 重新扫码/换绑会生成新的账号 id；热加载后立刻把旧会话并回新账号。
            if (!provider.accounts.preserveAccountIds) {
              try {
                store.mergeOrphanedConnections({ tenantId, providerId: provider.id, accountIds });
              } catch (error) {
                logger.error(`合并 ${provider.id} 的历史会话失败`, error);
              }
            }
            for (const accountId of accountIds) hub.startChannel(provider.id, accountId);
          };

          if (channelId) {
            // 一个渠道插件可能产出多个 provider（如 http 插件还会产出 x-* 本地测试通道）：
            // 以插件为粒度收集受影响 provider id（旧插件实际产出的 + 新插件实际产出的 + channelId 本身）。
            const affected = new Set([channelId]);
            for (const plugin of previousPlugins) {
              if (plugin?.id === channelId) {
                for (const id of plugin.providers ?? []) affected.add(id);
              }
            }
            for (const plugin of loadNext.plugins ?? []) {
              if (plugin?.id === channelId) {
                for (const id of plugin.providers ?? []) affected.add(id);
              }
            }
            // 先等旧监听真正退出，再注册/启动新账号。
            const stopPromises = [];
            for (const id of affected) {
              if (providerMap.get(id)) stopPromises.push(...hub.stopProviderChannels(id));
            }
            if (stopPromises.length > 0) await stopWithTimeout(stopPromises, `${channelId} 热加载`);
            for (const id of affected) {
              const nextProvider = next.find((provider) => provider.id === id) ?? null;
              if (nextProvider) {
                hub.register(nextProvider, { replace: true });
                providerMap.set(nextProvider.id, nextProvider);
              } else {
                hub.unregister(id);
                providerMap.delete(id);
              }
            }
            server.updateProviders([...providerMap.values()]);
            for (const id of affected) {
              const provider = providerMap.get(id);
              if (provider) startProvider(provider);
            }
            return;
          }

          // 没有指明渠道时保守全量替换，但同样等旧监听退出。
          const stopPromises = [];
          for (const old of providerMap.values()) stopPromises.push(...hub.stopProviderChannels(old.id));
          await stopWithTimeout(stopPromises, '全量热加载');
          providerMap.clear();
          for (const provider of next) {
            hub.register(provider, { replace: true });
            providerMap.set(provider.id, provider);
          }
          server.updateProviders(next);
          for (const provider of next) startProvider(provider);
        }

        accountManager = createAccountManager({
          configPath: options.config ?? './allbot.config.json',
          getProviders: () => providerMap.values(),
          reload: reloadProviders,
          logger,
          store,
          tenantId,
          hub,
        });

        const server = createAppServer({
          store,
          config: config.auth ?? {},
          mailer,
          hub,
          providers,
          accounts: accountManager,
          tenantId,
          logger,
          channelPlugins: {
            list: () => ({
              mode: pluginRuntime.mode,
              pluginsDir: pluginRuntime.pluginsDir,
              plugins: pluginRuntime.plugins,
            }),
            reload: async ({ channelId = null } = {}) => {
              const nextConfig = loadConfig(options.config ?? './allbot.config.json');
              await reloadProviders(nextConfig, { channelId: channelId ?? null });
              return {
                mode: pluginRuntime.mode,
                pluginsDir: pluginRuntime.pluginsDir,
                plugins: pluginRuntime.plugins,
              };
            },
          },
        });
        const port = Number.isFinite(options.port) ? options.port : (config.server?.port ?? 8788);
        const host = options.host ?? config.server?.host ?? '127.0.0.1';

        const address = await server.listen({ port, host });

        const { started } = hub.startAll();
        worker.start();
        // 历史会话没有昵称时，按平台接口在后台补名；失败只记日志，不阻塞服务。
        backfillConversationNames({
          store,
          providers: providerMap,
          tenantId,
          logger,
        }).then((result) => {
          if (result.total > 0) {
            io.stdout.write(`会话名补全：${result.resolved}/${result.total}（${result.failed} 个未获取到）\n`);
          }
        }).catch((error) => logger.error('会话名补全失败', error));
        io.stdout.write([
          `SQLite: ${dbPath}`,
          `Web UI: http://${address.host}:${address.port}/`,
          `已启动 ${started} 个渠道`,
          '',
        ].join('\n'));

        let stopping = false;
        return new Promise((resolve) => {
          const stop = () => {
            if (stopping) return;
            stopping = true;
            process.removeListener('SIGINT', stop);
            process.removeListener('SIGTERM', stop);
            Promise.resolve()
              .then(() => server.close())
              .then(async () => {
                // 等各 provider 的入站监听真正退出（含 catbus/bili/douyin 子进程）再刷日志、关库。
                await Promise.all(hub.stopAll());
                worker.stop();
                eventRetention.stop();
                await stopMessageLog();
                store.close();
                releaseDbLock(dbLock);
                resolve(0);
              })
              .catch(async (error) => {
                io.stderr.write(`${error.message ?? error}\n`);
                try {
                  await Promise.allSettled(hub.stopAll());
                  worker.stop();
                  eventRetention.stop();
                  await stopMessageLog();
                  try { store.close(); } catch { /* 库可能已关闭 */ }
                  releaseDbLock(dbLock);
                } finally {
                  resolve(1);
                }
              });
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
      } catch (error) {
        // 启动阶段异常：停止已启动的监听/worker、刷盘并关闭日志与业务库，再释放锁。
        try {
          if (hub) await Promise.allSettled(hub.stopAll());
          worker?.stop();
          eventRetention?.stop();
          await stopMessageLog();
          try { store?.close(); } catch (closeError) { logger.error('关闭数据库失败', closeError); }
        } finally {
          releaseDbLock(dbLock);
        }
        throw error;
      }
    }
    default:
      io.stderr.write(`未知命令：${command}\n${usage()}\n`);
      return 1;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main()
    .then((code) => {
      if (code !== 0) process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error.stack ?? error.message}\n`);
      process.exitCode = 1;
    });
}
