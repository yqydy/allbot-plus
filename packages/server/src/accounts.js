// 渠道账号接入：统一登录流程、状态检测与配置写入。
// provider 只提供平台相关的 start/poll/submit 与 status；写 allbot.config.json、热加载、脱敏在这里。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const FLOW_STATES = new Set(['pending', 'scanned', 'authorized', 'success', 'failed', 'expired']);
const FLOW_KINDS = new Set(['qr', 'browser', 'form', 'external']);
const STATUS_STATES = new Set(['online', 'offline', 'expired', 'unknown']);
// 扫码/浏览器登录经常超过 5 分钟；太短的 TTL 会让用户扫码后被判「流程失效」。
const FLOW_TTL_MS = 10 * 60 * 1000;
const STATUS_TTL_MS = 15 * 1000;
const PROBE_TIMEOUT_MS = 6000;
const MAX_QR_LENGTH = 700_000;
// 解绑时先等运行中的渠道服务停止；超时只告警，不阻止后续清理配置。
const STOP_CHANNEL_TIMEOUT_MS = 8000;

function fail(code, status = 400, message = undefined) {
  return { ok: false, code, status, ...(message ? { message } : {}) };
}

function text(value, max = 500) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, max);
}

function iso(at) {
  return new Date(at).toISOString();
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('检测超时')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 只允许写配置里已存在的对象结构；路径由 provider 提供，不允许空段或原型键。
function assertConfigPath(path) {
  if (!Array.isArray(path) || path.length === 0) return null;
  for (const key of path) {
    if (typeof key !== 'string' || key === '' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return null;
    }
  }
  return path;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function createAccountManager({
  configPath = './allbot.config.json',
  getProviders = () => [],
  reload = null,
  backupDir = resolve('./temp'),
  now = Date.now,
  logger = { error() {} },
  store = null,
  tenantId = 'default',
  hub = null,
} = {}) {
  const flows = new Map();
  const statusCache = new Map();
  // 同一次探测可能被页面多个定时器、SSE 重连和登录轮询同时触发：
  // 合并成一次真实请求，避免 catbus 反复 spawn、iPad HTTP 把接口拖到 6 秒。
  const statusInflight = new Map();
  // 配置文件是读-改-写：两个渠道同时登录/解绑时串行执行，避免后写覆盖先写。
  let configWriteQueue = Promise.resolve();
  function serializeConfigWrite(task) {
    const run = configWriteQueue.then(task, task);
    configWriteQueue = run.catch(() => {});
    return run;
  }

  function providers() {
    return Array.from(getProviders());
  }

  function providerFor(channelId) {
    return providers().find((provider) => provider.id === channelId) ?? null;
  }

  function describe(provider, accountId) {
    let described = null;
    try {
      described = provider.accounts?.describe?.(accountId) ?? null;
    } catch {
      described = null;
    }
    return {
      id: accountId,
      label: text(described?.label, 120) ?? accountId,
      detail: text(described?.detail, 200),
    };
  }

  async function statusOf(provider, accountId, { refresh = false } = {}) {
    const key = `${provider.id}|${accountId}`;
    const cached = statusCache.get(key);
    if (!refresh && cached && now() - cached.at < STATUS_TTL_MS) return { ...cached.value };
    if (typeof provider.accounts?.status !== 'function') {
      return { state: 'unknown', detail: '该渠道暂未提供在线状态检测' };
    }
    const inflight = statusInflight.get(key);
    if (inflight) return { ...(await inflight) };

    const probe = (async () => {
      let raw;
      try {
        raw = await withTimeout(Promise.resolve(provider.accounts.status(accountId)), PROBE_TIMEOUT_MS);
      } catch (error) {
        raw = { state: 'unknown', detail: error?.message ?? '状态检测失败' };
      }
      let value = {
        state: STATUS_STATES.has(raw?.state) ? raw.state : 'unknown',
        checkedAt: iso(now()),
        ...(text(raw?.detail, 200) ? { detail: text(raw.detail, 200) } : {}),
      };
      // 凭据有效不等于在收消息：回调端口冲突、子进程退出后监听会消失，
      // 此时页面必须显示「监听未启动」，否则看起来在线但消息永远进不来。
      if (typeof hub?.isChannelRunning === 'function'
        && typeof provider.inbound?.start === 'function'
        && !hub.isChannelRunning(provider.id, accountId)) {
        value = {
          state: 'offline',
          checkedAt: value.checkedAt,
          detail: `渠道监听未启动${value.detail ? `：${value.detail}` : ''}`,
        };
      }
      statusCache.set(key, { at: now(), value });
      return value;
    })();
    statusInflight.set(key, probe);
    try {
      return { ...(await probe) };
    } finally {
      statusInflight.delete(key);
    }
  }

  async function list({ refresh = false } = {}) {
    // 渠道之间并行探测，避免 14 个渠道叠加出几十秒；单账号仍有 6 秒上限。
    const channels = await Promise.all(providers()
      .filter((provider) => provider.status === 'implemented')
      .map(async (provider) => {
        const accountIds = provider.accounts.listAccountIds();
        const accounts = await Promise.all(accountIds.map(async (accountId) => ({
          ...describe(provider, accountId),
          status: await statusOf(provider, accountId, { refresh }),
        })));
        return {
          id: provider.id,
          label: provider.label,
          platform: provider.platform,
          way: provider.way,
          risk: provider.risk,
          note: provider.note,
          accounts,
          canAdd: typeof provider.accounts.login?.start === 'function',
          canLogin: typeof provider.accounts.login?.start === 'function',
          canLogout: typeof provider.accounts.configPath === 'function',
          canLaunch: typeof provider.accounts.launch === 'function',
          statusSupported: typeof provider.accounts.status === 'function',
        };
      }));
    return channels;
  }

  async function status(channelId, accountId, { refresh = false } = {}) {
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);
    if (!provider.accounts.listAccountIds().includes(accountId)) return fail('ACCOUNT_NOT_FOUND', 404);
    return { ok: true, status: await statusOf(provider, accountId, { refresh }) };
  }

  function cleanupFlows() {
    const current = now();
    for (const flow of [...flows.values()]) {
      if (flow.state === 'pending' && flow.expiresAt <= current) {
        flow.state = 'expired';
        flows.delete(flow.id);
        const provider = providerFor(flow.channelId);
        try {
          provider?.accounts.login?.cancel?.(flow.providerFlowId);
        } catch (error) {
          logger.error('取消过期登录流程失败', error);
        }
      }
    }
  }

  function normalizeFields(fields) {
    if (!Array.isArray(fields)) return undefined;
    const normalized = fields
      .filter((field) => typeof field?.name === 'string' && field.name !== '')
      .slice(0, 12)
      .map((field) => ({
        name: field.name,
        label: text(field.label, 80) ?? field.name,
        type: ['text', 'password', 'url', 'tel'].includes(field.type) ? field.type : 'text',
        required: field.required !== false,
        ...(text(field.placeholder, 120) ? { placeholder: text(field.placeholder, 120) } : {}),
        ...(text(field.help, 200) ? { help: text(field.help, 200) } : {}),
      }));
    return normalized.length > 0 ? normalized : undefined;
  }

  function normalizeFlow(raw, base) {
    const kind = FLOW_KINDS.has(raw?.kind) ? raw.kind : 'external';
    const rawQr = raw?.qr;
    const image = typeof rawQr?.image === 'string' && rawQr.image.length <= MAX_QR_LENGTH
      ? rawQr.image
      : undefined;
    return {
      ...base,
      kind,
      state: FLOW_STATES.has(raw?.state) ? raw.state : 'pending',
      ...(text(raw?.title, 120) ? { title: text(raw.title, 120) } : {}),
      ...(text(raw?.instructions, 800) ? { instructions: text(raw.instructions, 800) } : {}),
      ...(text(raw?.message, 200) ? { message: text(raw.message, 200) } : {}),
      ...(text(raw?.url, 2000) ? { url: text(raw.url, 2000) } : {}),
      ...(/^https?:\/\//i.test(String(raw?.helpUrl ?? '')) ? { helpUrl: text(raw.helpUrl, 500) } : {}),
      ...(image ? { qr: { image, ...(rawQr.expiresAt ? { expiresAt: rawQr.expiresAt } : {}) } } : {}),
      ...(normalizeFields(raw?.fields) ? { fields: normalizeFields(raw.fields) } : {}),
      ...(Number.isFinite(raw?.pollMs) ? { pollMs: Math.min(Math.max(Number(raw.pollMs), 1000), 10000) } : {}),
    };
  }

  function publicFlow(flow) {
    return {
      flowId: flow.id,
      channel: flow.channelId,
      accountId: flow.accountId,
      kind: flow.kind,
      state: flow.state,
      createdAt: iso(flow.createdAt),
      expiresAt: iso(flow.expiresAt),
      ...(flow.title ? { title: flow.title } : {}),
      ...(flow.instructions ? { instructions: flow.instructions } : {}),
      ...(flow.message ? { message: flow.message } : {}),
      ...(flow.url ? { url: flow.url } : {}),
      ...(flow.helpUrl ? { helpUrl: flow.helpUrl } : {}),
      ...(flow.qr ? { qr: flow.qr } : {}),
      ...(flow.fields ? { fields: flow.fields } : {}),
      ...(flow.pollMs ? { pollMs: flow.pollMs } : {}),
    };
  }

  function validateResult(result) {
    const config = result?.config;
    const path = assertConfigPath(config?.path);
    const account = config?.account;
    if (!path || !account || typeof account !== 'object' || typeof account.id !== 'string' || account.id === '') {
      return null;
    }
    return { path, account: clone(account) };
  }

  function readConfigFile() {
    const file = resolve(configPath);
    if (!existsSync(file)) return { file, raw: null, config: {} };
    const raw = readFileSync(file, 'utf8');
    return { file, raw, config: raw.trim() === '' ? {} : JSON.parse(raw) };
  }

  function backup(raw, file) {
    if (raw === null) return null;
    try {
      mkdirSync(backupDir, { recursive: true });
      const target = resolve(backupDir, `config-backup-${now()}-${randomUUID().slice(0, 8)}.json`);
      writeFileSync(target, raw, { mode: 0o600 });
      return target;
    } catch (error) {
      logger.error(`备份配置失败（${file}）`, error);
      return null;
    }
  }

  function writeConfigFile(file, config) {
    const body = `${JSON.stringify(config, null, 2)}\n`;
    const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, file);
  }

  function upsertAccount(config, path, account) {
    const next = clone(config);
    let cursor = next;
    for (const key of path.slice(0, -1)) {
      if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) cursor[key] = {};
      cursor = cursor[key];
    }
    const last = path[path.length - 1];
    if (!Array.isArray(cursor[last])) cursor[last] = [];
    const list = cursor[last];
    const index = list.findIndex((item) => item && item.id === account.id);
    if (index >= 0) list[index] = { ...list[index], ...account };
    else list.push(account);
    return next;
  }

  function removeAccount(config, path, accountId) {
    const next = clone(config);
    let cursor = next;
    for (const key of path.slice(0, -1)) {
      if (!cursor?.[key] || typeof cursor[key] !== 'object') return null;
      cursor = cursor[key];
    }
    const last = path[path.length - 1];
    if (!Array.isArray(cursor?.[last])) return null;
    const before = cursor[last].length;
    cursor[last] = cursor[last].filter((item) => item?.id !== accountId);
    return cursor[last].length === before ? null : next;
  }

  async function persist(nextConfig, { file, raw }, channelId = null, { reload: shouldReload = true } = {}) {
    backup(raw, file);
    writeConfigFile(file, nextConfig);
    try {
      if (shouldReload && typeof reload === 'function') await reload(nextConfig, { channelId });
    } catch (error) {
      if (raw === null) {
        try {
          writeConfigFile(file, {});
        } catch (restoreError) {
          logger.error('回滚配置失败', restoreError);
        }
      } else {
        try {
          writeConfigFile(file, JSON.parse(raw));
          if (shouldReload && typeof reload === 'function') await reload(JSON.parse(raw), { channelId });
        } catch (restoreError) {
          logger.error('回滚配置失败', restoreError);
        }
      }
      throw error;
    }
  }

  async function applyLoginResult(result, channelId = null) {
    const entry = validateResult(result);
    if (!entry) return fail('LOGIN_RESULT_INVALID', 500);
    await serializeConfigWrite(async () => {
      const { file, raw, config } = readConfigFile();
      const next = upsertAccount(config, entry.path, entry.account);
      await persist(next, { file, raw }, channelId);
    });

    // 新账号绑定后，把同渠道旧连接下的会话并回来，历史消息不会因为换绑而丢
    if (channelId) {
      try {
        const provider = providerFor(channelId);
        const accountIds = typeof provider?.accounts?.listAccountIds === 'function'
          ? provider.accounts.listAccountIds()
          : [];
        store?.mergeOrphanedConnections?.({ tenantId, providerId: channelId, accountIds });
      } catch (error) {
        logger.error(`合并 ${channelId} 的历史会话失败`, error);
      }
    }

    return { ok: true, account: { id: entry.account.id, label: describeAccountEntry(entry.account) } };
  }

  function describeAccountEntry(account) {
    return text(account.label, 120) ?? account.name ?? account.nickname ?? account.id;
  }

  async function startLogin(channelId, { accountId = null } = {}) {
    cleanupFlows();
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);
    if (typeof provider.accounts?.login?.start !== 'function') return fail('LOGIN_UNSUPPORTED', 422);
    if (accountId !== null && !provider.accounts.listAccountIds().includes(accountId)) {
      return fail('ACCOUNT_NOT_FOUND', 404);
    }
    // 同一渠道/账号重复点「登录」时先取消旧流程：多数平台的浏览器登录是单实例，
    // 旧流程留着既占名额，又会让新流程拿到同一个登录进程而互相干扰。
    const active = [];
    for (const flow of [...flows.values()]) {
      if (flow.channelId !== channelId || flow.state !== 'pending' || flow.accountId !== accountId) continue;
      active.push(flow);
    }
    if (active.length > 0) {
      for (const flow of active) {
        flows.delete(flow.id);
        try {
          await withTimeout(
            Promise.resolve(provider.accounts.login.cancel?.(flow.providerFlowId)),
            3000,
          );
        } catch (error) {
          logger.error(`取消 ${channelId} 旧登录流程失败`, error);
        }
      }
    }

    let raw;
    try {
      // 拉起浏览器/子进程可能卡住；不设上限会让登录按钮永远转圈。
      raw = await withTimeout(Promise.resolve(provider.accounts.login.start({ accountId })), 15000);
    } catch (error) {
      logger.error(`启动 ${channelId} 登录失败`, error);
      return fail('LOGIN_START_FAILED', 502, '登录流程启动失败，请查看服务日志');
    }
    if (!raw || typeof raw !== 'object') return fail('LOGIN_START_FAILED', 502);

    const id = randomUUID();
    const createdAt = now();
    const providerFlowId = typeof raw.flowId === 'string' && raw.flowId !== '' ? raw.flowId : id;
    const flow = normalizeFlow(raw, {
      id,
      providerFlowId,
      channelId,
      accountId,
      createdAt,
      expiresAt: createdAt + FLOW_TTL_MS,
    });
    flows.set(id, flow);
    return { ok: true, flow: publicFlow(flow) };
  }

  function flowFor(channelId, flowId) {
    const flow = flows.get(flowId);
    if (!flow || flow.channelId !== channelId) return null;
    return flow;
  }

  async function pollLogin(channelId, flowId) {
    cleanupFlows();
    const flow = flowFor(channelId, flowId);
    if (!flow) return fail('LOGIN_FLOW_NOT_FOUND', 404);
    if (flow.state !== 'pending' && flow.state !== 'scanned') {
      return { ok: true, flow: publicFlow(flow) };
    }
    // 页面定时器与手动点击可能同时轮询：同一流程只允许一个在飞，
    // 避免重复调用 provider.poll 和重复热加载。
    if (flow.polling) return { ok: true, flow: publicFlow(flow) };
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);

    flow.polling = true;
    try {
      let raw;
      try {
        raw = await withTimeout(Promise.resolve(provider.accounts.login.poll(flow.providerFlowId)), 10000);
      } catch (error) {
        logger.error(`轮询 ${channelId} 登录失败`, error);
        return fail('LOGIN_POLL_FAILED', 502, '登录状态查询失败');
      }
      const next = normalizeFlow(raw, flow);
      Object.assign(flow, next);

      if (flow.state === 'success') {
        const applied = await applyLoginResult(raw?.result ?? raw, channelId);
        if (!applied.ok) {
          flow.state = 'failed';
          flow.message = applied.message ?? '账号写回配置失败';
        } else {
          flow.accountId = applied.account.id;
          flow.accountLabel = applied.account.label;
          statusCache.clear();
        }
      } else if (flow.state === 'failed' || flow.state === 'expired') {
        flows.delete(flow.id);
      }
      return { ok: true, flow: { ...publicFlow(flow), ...(flow.accountLabel ? { accountLabel: flow.accountLabel } : {}) } };
    } finally {
      flow.polling = false;
    }
  }

  async function submitLogin(channelId, flowId, values = {}) {
    cleanupFlows();
    const flow = flowFor(channelId, flowId);
    if (!flow) return fail('LOGIN_FLOW_NOT_FOUND', 404);
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);
    if (typeof provider.accounts.login.submit !== 'function') return fail('LOGIN_SUBMIT_UNSUPPORTED', 422);

    const payload = {};
    for (const field of flow.fields ?? []) {
      const value = values?.[field.name];
      if (field.required && (typeof value !== 'string' || value.trim() === '')) {
        return fail('INVALID_INPUT', 400, `缺少字段：${field.label}`);
      }
      if (typeof value === 'string') payload[field.name] = value;
    }

    let raw;
    try {
      raw = await withTimeout(
        Promise.resolve(provider.accounts.login.submit(flow.providerFlowId, payload)),
        15000,
      );
    } catch (error) {
      logger.error(`提交 ${channelId} 登录信息失败`, error);
      return fail('LOGIN_SUBMIT_FAILED', 502, '登录信息提交失败');
    }
    const next = normalizeFlow(raw, flow);
    Object.assign(flow, next);
    if (flow.state === 'success') {
      const applied = await applyLoginResult(raw?.result ?? raw, channelId);
      if (!applied.ok) {
        flow.state = 'failed';
        flow.message = applied.message ?? '账号写回配置失败';
      } else {
        flow.accountId = applied.account.id;
        flow.accountLabel = applied.account.label;
        statusCache.clear();
      }
    }
    return { ok: true, flow: { ...publicFlow(flow), ...(flow.accountLabel ? { accountLabel: flow.accountLabel } : {}) } };
  }

  async function cancelLogin(channelId, flowId) {
    const flow = flowFor(channelId, flowId);
    if (!flow) return fail('LOGIN_FLOW_NOT_FOUND', 404);
    flows.delete(flowId);
    const provider = providerFor(channelId);
    try {
      await provider?.accounts.login?.cancel?.(flow.providerFlowId);
    } catch (error) {
      logger.error(`取消 ${channelId} 登录流程失败`, error);
    }
    return { ok: true };
  }

  // 启动外部协议端（如 NapCat）：provider 只负责拉起本机进程，连接与状态仍走原有检测。
  async function launch(channelId, accountId) {
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);
    if (!provider.accounts.listAccountIds().includes(accountId)) return fail('ACCOUNT_NOT_FOUND', 404);
    if (typeof provider.accounts.launch !== 'function') return fail('LAUNCH_UNSUPPORTED', 422);

    let raw;
    try {
      raw = await withTimeout(Promise.resolve(provider.accounts.launch(accountId)), 15000);
    } catch (error) {
      logger.error(`启动 ${channelId}/${accountId} 协议端失败`, error);
      return fail('LAUNCH_FAILED', 502, '启动协议端失败，请查看服务日志');
    }
    if (!raw?.ok) {
      return fail(raw?.code ?? 'LAUNCH_FAILED', 502, text(raw?.error, 300) ?? '启动协议端失败');
    }
    statusCache.delete(`${channelId}|${accountId}`);
    return {
      ok: true,
      launch: {
        pid: Number.isFinite(raw.pid) ? raw.pid : null,
        alreadyRunning: Boolean(raw.alreadyRunning),
        ...(text(raw.message, 300) ? { message: text(raw.message, 300) } : {}),
      },
    };
  }

  async function logout(channelId, accountId) {
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);
    if (typeof provider.accounts.configPath !== 'function') return fail('LOGOUT_UNSUPPORTED', 422);
    const path = assertConfigPath(provider.accounts.configPath(accountId));
    if (!path) return fail('LOGOUT_UNSUPPORTED', 422);
    // 解绑是幂等的：账号已经不在（例如重复点击或并发刷新）时，只要确保运行服务已停止，
    // 就直接返回成功，避免页面弹出「账号不存在」并保留已经失效的旧账号行。
    if (!provider.accounts.listAccountIds().includes(accountId)) {
      await stopRunningChannel(channelId, accountId);
      statusCache.delete(`${channelId}|${accountId}`);
      return { ok: true, alreadyUnbound: true };
    }

    // 解绑必须先停掉该账号正在运行的监听/长连接，再清除登录态和配置，
    // 避免旧连接在「解绑」后继续收发消息；即使停止超时也继续完成解绑。
    await stopRunningChannel(channelId, accountId);

    try {
      await provider.accounts.logout?.(accountId);
    } catch (error) {
      logger.error(`解绑 ${channelId}/${accountId} 时 provider 清理失败`, error);
    }

    const removed = await serializeConfigWrite(async () => {
      const { file, raw, config } = readConfigFile();
      const next = removeAccount(config, path, accountId);
      if (!next) return false;
      await persist(next, { file, raw }, channelId);
      return true;
    });
    if (!removed) {
      statusCache.delete(`${channelId}|${accountId}`);
      return { ok: true, alreadyUnbound: true };
    }
    statusCache.clear();
    // 解绑只从配置里移除账号，会话记录保留：旧连接会被收件箱过滤隐藏，
    // 重新绑定同一渠道时再并回来（见 applyLoginResult）。
    return { ok: true };
  }

  async function stopRunningChannel(channelId, accountId) {
    if (!hub || typeof hub.stopChannel !== 'function') return;
    let stopped;
    try {
      stopped = hub.stopChannel(channelId, accountId);
    } catch (error) {
      logger.error(`解绑 ${channelId}/${accountId} 时停止渠道服务失败`, error);
      return;
    }
    const pending = stopped?.promise;
    if (!pending) return;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, STOP_CHANNEL_TIMEOUT_MS);
      timer.unref?.();
    });
    const settled = await Promise.race([
      Promise.resolve(pending).then(() => true, () => true),
      timeout.then(() => false),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!settled) {
      logger.error(`解绑 ${channelId}/${accountId}：等待渠道服务停止超时（${STOP_CHANNEL_TIMEOUT_MS}ms）`);
    }
  }

  // provider 从平台事件里学到可持久化字段（如钉钉 robotCode）时写回配置。
  // 默认不触发渠道热加载：调用方已在内存里更新账号，重启后仍能从配置恢复。
  async function updateAccount({ channelId, accountId, patch } = {}) {
    const provider = providerFor(channelId);
    if (!provider) return fail('PROVIDER_NOT_FOUND', 404);
    if (!provider.accounts.listAccountIds().includes(accountId)) return fail('ACCOUNT_NOT_FOUND', 404);
    if (typeof provider.accounts.configPath !== 'function') return fail('UPDATE_UNSUPPORTED', 422);
    const path = assertConfigPath(provider.accounts.configPath(accountId));
    if (!path) return fail('UPDATE_UNSUPPORTED', 422);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return fail('INVALID_INPUT', 400);
    }
    const safe = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'id' || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        safe[key] = value;
      }
    }
    if (Object.keys(safe).length === 0) return fail('INVALID_INPUT', 400);

    await serializeConfigWrite(async () => {
      const { file, raw, config } = readConfigFile();
      const next = upsertAccount(config, path, { id: accountId, ...safe });
      await persist(next, { file, raw }, channelId, { reload: false });
    });
    try {
      const account = provider.accounts.resolveAccount?.(accountId);
      if (account && typeof account === 'object') Object.assign(account, safe);
    } catch {
      // 只做内存同步；失败时下次入站仍会重试写配置。
    }
    statusCache.delete(`${channelId}|${accountId}`);
    return { ok: true };
  }

  return { list, status, launch, startLogin, pollLogin, submitLogin, cancelLogin, logout, updateAccount };
}
