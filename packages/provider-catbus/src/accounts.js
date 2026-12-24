// catbus 四平台账号接入统一分派：xianyu / taobao / xhs / jd。
// 平台差异留在各自模块；这里统一 6 秒超时、FAIL_SYS_SESSION_EXPIRED 映射、configPath 与解绑入口。
import { createJdAccountAdapter } from './jd-account.js';
import { createTaobaoAccounts } from './taobao-accounts.js';
import { createXhsAccounts } from './xhs-accounts.js';
import { createXianyuAccounts } from './xianyu-accounts.js';

const CONFIG_PATH = ['catbus', 'accounts'];
const STATUS_TIMEOUT_MS = 6000;
const PEER_NAME_TIMEOUT_MS = 5000;
const PEER_COMMAND_TIMEOUT_MS = 4500;
const SESSION_EXPIRED = /FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED/i;

function accountArg(account) {
  return String(account?.account ?? account?.id ?? 'default');
}

function nameOf(value) {
  if (!value || typeof value !== 'object') return null;
  const name = [value.name, value.nickname, value.nickName, value.displayName, value.title]
    .find((item) => typeof item === 'string' && item.trim() !== '');
  return name ? name.trim().slice(0, 200) : null;
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createCatbusAccounts({
  platform,
  accounts = [],
  resolveAccount,
  clientFor,
  binPath = 'catbus',
  spawnImpl,
  runtimes = new Map(),
  taobaoWakeState,
  stopTaobaoWake,
  templateAccount = null,
  logger = console,
  now = Date.now,
  env = process.env,
  xhsStatusTimeoutMs,
  xhsQrWaitMs,
  xhsLoginTimeoutMs,
  jdStatusTimeoutMs,
  jdQrWaitMs,
  jdPollStatusTimeoutMs,
} = {}) {
  let adapter = null;

  if (platform === 'xianyu') {
    adapter = createXianyuAccounts({
      list: accounts,
      resolveAccount,
      clientFor,
      runtimes,
      logger,
    });
  } else if (platform === 'xhs') {
    adapter = createXhsAccounts({
      accounts,
      clientFor,
      templateAccount: templateAccount ?? accounts[0] ?? null,
      logger,
      now,
      env,
      statusTimeoutMs: xhsStatusTimeoutMs,
      qrWaitMs: xhsQrWaitMs,
      loginTimeoutMs: xhsLoginTimeoutMs,
    });
  } else if (platform === 'taobao') {
    adapter = createTaobaoAccounts({
      accounts,
      binPath,
      spawnImpl,
      wakeState: taobaoWakeState,
      stopWake: stopTaobaoWake,
      now,
    });
  } else if (platform === 'jd') {
    adapter = createJdAccountAdapter({
      accounts,
      binPath,
      resolveAccount,
      spawnImpl,
      statusTimeoutMs: jdStatusTimeoutMs,
      qrWaitMs: jdQrWaitMs,
      pollStatusTimeoutMs: jdPollStatusTimeoutMs,
    });
  }

  if (!adapter) return null;

  async function resolvePeerNameFor(accountId, { kind = 'dm', nativeId } = {}) {
    if (nativeId === null || nativeId === undefined || nativeId === '') return null;
    // 群名只有上游明确给会话名时才可返回；catbus 四平台的 Message 没有群名字段。
    if (kind === 'group') return null;

    const account = resolveAccount(accountId);
    const client = clientFor(account);
    const id = String(nativeId);

    // xhs 的 nativeId 是对方用户 id，catbus 支持 user get 直接取昵称。
    if (platform === 'xhs') {
      const result = await client.exec(
        ['user', 'get', id, '-a', accountArg(account), '-o', 'json'],
        { timeoutMs: PEER_COMMAND_TIMEOUT_MS },
      );
      if (!result?.ok) return null;
      return nameOf(result.envelope?.data);
    }

    // xianyu / taobao / jd：一次轻量历史探测，取最近一条非自己的发送者昵称。
    const result = await client.history(id, { limit: 20, timeoutMs: PEER_COMMAND_TIMEOUT_MS });
    if (!result?.ok) return null;
    const selfId = account.selfId ?? account.pin;
    const selfName = account.label ?? account.nickname;
    const messages = Array.isArray(result.messages) ? result.messages : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const from = messages[index]?.from;
      if (!from || typeof from !== 'object') continue;
      const name = nameOf(from);
      if (!name) continue;
      if (selfId && from.id !== null && from.id !== undefined && String(from.id) === String(selfId)) continue;
      if (!selfId && selfName && name === String(selfName)) continue;
      return name;
    }
    return null;
  }

  async function resolvePeerName(accountId, peer = {}) {
    try {
      return await withTimeout(
        Promise.resolve(resolvePeerNameFor(accountId, peer)),
        PEER_NAME_TIMEOUT_MS,
        '补全会话名超时',
      );
    } catch {
      return null;
    }
  }

  return {
    describe: (accountId) => adapter.describe(accountId),
    resolvePeerName,

    async status(accountId) {
      let result;
      try {
        result = await withTimeout(
          Promise.resolve(adapter.status(accountId)),
          STATUS_TIMEOUT_MS,
          '账号状态检测超时',
        );
      } catch (error) {
        return { state: 'unknown', detail: error?.message ?? '账号状态检测失败' };
      }
      if (!result || typeof result !== 'object') {
        return { state: 'unknown', detail: '账号状态检测失败' };
      }
      // 各平台错误文案不统一；统一把 catbus 的会话过期码映射为 expired。
      if (result.state !== 'expired' && SESSION_EXPIRED.test(String(result.detail ?? ''))) {
        return { state: 'expired', detail: '登录态已失效，需要重新登录' };
      }
      return result;
    },

    configPath: () => [...CONFIG_PATH],
    logout: (accountId) => adapter.logout(accountId),
    login: adapter.login,
  };
}
