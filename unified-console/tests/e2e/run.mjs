#!/usr/bin/env node
// 统一控制台 E2E 验收脚本（可重复执行）
//
// 覆盖：S 服务级 / C Chatwoot 原生链路 / CH 渠道页 / L SkyBot 六功能 / A AI 托管 / E 浏览器截图
// 用法：
//   node tests/e2e/run.mjs                     # 全量（含真实模型 + 浏览器）
//   node tests/e2e/run.mjs --skip-real-model   # 跳过 A5 真实模型调用（仍恢复原规则）
//   node tests/e2e/run.mjs --skip-browser      # 跳过 E/C5/CH6（无 Edge CDP 时）
//   node tests/e2e/run.mjs --only=S,C          # 只跑指定分组
//
// 环境变量：E2E_ALLBOT / E2E_KIT / E2E_ADAPTER / E2E_UI / E2E_INBOUND / E2E_CDP_PORT / E2E_PEER_LOG
//
// 只写 output/ 与 logs/，不改产品源码。

import fs from 'node:fs';
import path from 'node:path';

import { connectCdp } from './lib/cdp.mjs';
import {
  BASE,
  INBOUND_ACCOUNT_ID,
  INBOUND_CHANNEL_ID,
  OUT,
  ROOT,
  adapter,
  adapterDel,
  adapterPost,
  adapterPut,
  createLogger,
  del,
  ensureDirs,
  expectQuiet,
  get,
  gitInfo,
  inboundHeaders,
  isoDate,
  peerTexts,
  post,
  readPeerLog,
  request,
  sleep,
  stamp,
  truncate,
  waitFor,
} from './lib/util.mjs';

// --------------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--') && !a.includes('=')));
const valueOf = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const skipRealModel = flags.has('--skip-real-model');
const skipBrowser = flags.has('--skip-browser');
const only = valueOf('only') ? valueOf('only').split(',').map((s) => s.trim()).filter(Boolean) : null;
const groupOf = (id) => (id.startsWith('CH') ? 'CH' : id[0]);
const enabled = (id) => !only || only.includes(groupOf(id));

ensureDirs();
const RUN_ID = stamp();
const LOG_PATH = path.join(OUT.logs, `e2e-${RUN_ID}.log`);
const log = createLogger(LOG_PATH);

const seq = { n: 0 };
const tag = () => `${stamp()}-${(seq.n += 1).toString(36)}`;

// --------------------------------------------------------------------- 状态
const state = {
  channels: [],
  conversations: [],
  c3ConversationId: null,
  c4ConversationId: null,
  c4Content: null,
  a5ConversationId: null,
  a5Reply: null,
  a2: null,
  originalRule: null,
  baselineRule: null,
  screenshots: [],
  observations: [],
};

// 任务要求的收尾状态（A5）：mode=auto + provider=openai，其余字段沿用原规则。
const RESTORE_STATE = { mode: 'auto', provider: 'openai' };

function restorePatch() {
  const original = state.originalRule ?? {};
  return {
    mode: RESTORE_STATE.mode,
    provider: RESTORE_STATE.provider,
    ...(original.systemPrompt !== undefined ? { systemPrompt: original.systemPrompt } : {}),
    ...(original.minIntervalMs !== undefined ? { minIntervalMs: original.minIntervalMs } : {}),
    ...(original.skipIfHumanReplied !== undefined
      ? { skipIfHumanReplied: original.skipIfHumanReplied }
      : {}),
  };
}

const results = [];

function record(id, title, status, evidence, extra = {}, ms = 0) {
  results.push({ id, title, status, evidence, extra, ms });
  const icon = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' }[status] ?? status;
  log.info(`${id} [${icon}] ${title} — ${truncate(evidence, 400)}`);
}

/** 统一执行一步，异常记为 fail 而不中断整轮。 */
async function step(id, title, fn) {
  if (!enabled(id)) return null;
  const startedAt = Date.now();
  log.step(`${id} ${title}`);
  try {
    const out = (await fn()) ?? {};
    record(id, title, out.status ?? 'pass', out.evidence ?? '', out.extra ?? {}, Date.now() - startedAt);
    return out;
  } catch (error) {
    record(id, title, 'fail', `未捕获异常：${error?.message ?? error}`, {}, Date.now() - startedAt);
    log.error(`${id} ${error?.stack ?? error}`);
    return null;
  }
}

// --------------------------------------------------------------------- 小工具
const jsonOf = (r) => r?.json ?? null;
const convUrl = () => `${BASE.adapter}/api/v1/accounts/1/conversations`;

async function fetchConversations() {
  const res = await get(`${convUrl()}?page=1`);
  return { res, list: jsonOf(res)?.data?.payload ?? [] };
}

async function fetchMessages(conversationId) {
  return get(`${convUrl()}/${conversationId}/messages`);
}

async function fetchBindings() {
  return jsonOf(await adapter('/api/console/bindings')) ?? {};
}

async function putBinding(patch) {
  const res = await adapterPut('/api/console/bindings', {
    channelId: INBOUND_CHANNEL_ID,
    accountId: INBOUND_ACCOUNT_ID,
    ...patch,
  });
  return { res, rule: jsonOf(res)?.rule };
}

async function fetchAiEvents(limit = 50) {
  return jsonOf(await get(`${BASE.adapter}/api/console/ai/events?limit=${limit}`))?.events ?? [];
}

/**
 * 发一条入站消息。
 *
 * AllBot 新式 `http.channels` 强制 `x-allbot-token`；sender 必须是对象
 * （`sender: {id,name}`）。历史写法 `from: {id,name}` 会被 provider-http 当成
 * “from 是字符串”的分支，最终 `senderId = String({...})` → `[object Object]`。
 */
async function sendInbound({ messageId, conversationId, content, senderName = 'E2E 用户 A', senderId = 'e2e_user_a' }) {
  return post(
    `${BASE.inbound}/inbound`,
    {
      messageId,
      conversationId,
      sender: { id: senderId, name: senderName },
      content,
      attachments: [],
    },
    { timeoutMs: 15000, headers: inboundHeaders() },
  );
}

const peerHas = (needle) => peerTexts().find((e) => e.text.includes(needle));
const peerCount = () => readPeerLog().length;

// 本栈自己的 AI 规则（mode=auto + 真实模型）会对任意入站自动回一条
// 「已收到入站编号 …，请问需要我为您处理什么问题？」。它不是外部 agent，而是
// 统一控制台的 AI 托管回复；统计对端回复时必须排除，否则断言会被污染。
// （C/CH/L 阶段用 ensureIsolated 把规则临时置 off，A 阶段才显式打开。）
const AI_AUTO_REPLY_ECHO = /^已收到(入站|订阅|长轮询|事件)/;
const peerTextsOwn = () => peerTexts().filter((e) => !AI_AUTO_REPLY_ECHO.test(e.text.trim()));
const ownPeerHas = (needle) => peerTextsOwn().find((e) => e.text.includes(needle));

/** 按「消息内容」定位 Chatwoot 会话（不依赖 summary 的最后一条，避免被他人回复覆盖）。 */
async function findConversationByMessage(needle, max = 12) {
  const { list } = await fetchConversations();
  for (const conv of list.slice(0, max)) {
    const summaryHit = (conv.messages ?? []).some((m) => String(m.content ?? '').includes(needle));
    if (summaryHit) return conv;
    const res = await fetchMessages(conv.id);
    const payload = jsonOf(res)?.payload ?? [];
    if (payload.some((m) => String(m.content ?? '').includes(needle))) return conv;
  }
  return null;
}

/**
 * 测试隔离：C/CH/L 阶段把规则置 off，避免入站触发真实模型调用
 * （既省钱也不会让 AI 回复覆盖会话断言）。A2 起由各步骤显式设定模式。
 */
async function ensureIsolated(reason) {
  if (state.originalRule === null) {
    const bindings = await fetchBindings();
    state.originalRule = (bindings.rules ?? [])
      .find((r) => r.channelId === INBOUND_CHANNEL_ID
        && (r.accountId ?? INBOUND_ACCOUNT_ID) === INBOUND_ACCOUNT_ID) ?? null;
    state.baselineRule = state.originalRule;
  }
  const res = await putBinding({ mode: 'off' });
  log.info(`隔离（${reason}）：规则临时 mode=off → ${res.res.status} rule.mode=${res.rule?.mode}`);
  return res;
}

function note(text) {
  state.observations.push(text);
  log.warn(`观察：${text}`);
}

// --------------------------------------------------------------------- S 服务级
async function phaseS() {
  await step('S1', 'AllBot /api/health', async () => {
    const res = await get(`${BASE.allbot}/api/health`);
    const ok = res.status === 200 && jsonOf(res)?.ok === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.allbot}/api/health → ${res.status} ${truncate(res.text, 160)}`,
      extra: { status: res.status },
    };
  });

  await step('S2', 'SkyBot kit /healthz 含 resources', async () => {
    const res = await get(`${BASE.kit}/healthz`);
    const json = jsonOf(res);
    const runtimes = json?.resources?.runtimes;
    const ok = res.status === 200 && json?.code === 0 && !!runtimes
      && runtimes.plugin_runtime_connected === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.kit}/healthz → ${res.status} code=${json?.code} `
        + `resources.runtimes.plugin_runtime_connected=${runtimes?.plugin_runtime_connected}`,
      extra: { keys: runtimes ? Object.keys(runtimes).length : 0 },
    };
  });

  await step('S3', '/api/console/status 三服务 reachable', async () => {
    const res = await adapter('/api/console/status');
    const json = jsonOf(res) ?? {};
    const ok = res.status === 200
      && json.allbot?.reachable === true
      && json.skybot?.reachable === true
      && json.ui?.served === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.adapter}/api/console/status → ${res.status} `
        + `allbot.reachable=${json.allbot?.reachable} skybot.reachable=${json.skybot?.reachable} `
        + `pluginRuntimeConnected=${json.skybot?.pluginRuntimeConnected} ui.served=${json.ui?.served}`,
      extra: { statusJson: json },
    };
  });

  await step('S4', 'UI dev server 路由 200', async () => {
    const routes = ['/app/accounts/1/dashboard', '/app/accounts/1/console/dashboard'];
    const out = [];
    for (const route of routes) {
      const res = await get(BASE.ui + route);
      out.push(`${route} → ${res.status} (${res.headers['content-type'] ?? '?'}, ${res.text.length}B)`);
    }
    const first = await get(`${BASE.ui}${routes[0]}`);
    const ok = first.status === 200 && /<html/i.test(first.text);
    return { status: ok ? 'pass' : 'fail', evidence: `GET ${BASE.ui}${routes[0]}…\n${out.join('\n')}` };
  });

  await step('S5', '本地账号凭据存在且渠道接口可用', async () => {
    const credPath = path.join(ROOT, 'runtime', 'allbot-credentials.json');
    const exists = fs.existsSync(credPath);
    const res = await adapter('/api/console/channels');
    const channels = jsonOf(res)?.channels ?? [];
    state.channels = channels;
    const statusRes = jsonOf(await adapter('/api/console/status')) ?? {};
    const ok = exists && res.status === 200 && channels.length === 20
      && statusRes.allbot?.reachable === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `runtime/allbot-credentials.json exists=${exists}（内容不读取/不打印）\n`
        + `GET ${BASE.adapter}/api/console/channels → ${res.status} channels=${channels.length}\n`
        + `GET ${BASE.adapter}/api/console/status → allbot.reachable=${statusRes.allbot?.reachable}`,
    };
  });

  await step('S6', '上游错误不崩溃（只读验证，未停机）', async () => {
    const before = jsonOf(await adapter('/api/console/status'));
    // 注入一次上游 404（不存在的 flowId），确认适配层不崩溃且仍是可读错误
    const injected = await adapter('/api/console/channels/qqbot/login/00000000-0000-4000-8000-000000000000');
    const after = await adapter('/api/console/status');
    const afterJson = jsonOf(after);
    const readable = injected.status >= 400 && typeof jsonOf(injected)?.code === 'string';
    const ok = readable && after.status === 200 && afterJson?.allbot?.reachable === true
      && afterJson?.skybot?.reachable === true && before?.ok === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `（只读验证：未停止任何上游服务，避免影响其他 agent）\n`
        + `注入上游错误 GET /api/console/channels/qqbot/login/<bogus> → ${injected.status} `
        + `${truncate(injected.text, 120)}\n`
        + `复检 GET /api/console/status → ${after.status} allbot=${afterJson?.allbot?.reachable} `
        + `skybot=${afterJson?.skybot?.reachable}（进程未崩溃）`,
    };
  });
}

// --------------------------------------------------------------------- C Chatwoot 原生链路
async function phaseC() {
  // 入站会触发 AI 托管；先把规则置 off，保证 C 组断言只反映 Chatwoot 链路。
  await ensureIsolated('C 组开始');

  await step('C1', 'conversations 列表 ≥1 且含 inbox', async () => {
    const { res, list } = await fetchConversations();
    state.conversations = list;
    const inboxes = await get(`${BASE.adapter}/api/v1/accounts/1/inboxes`);
    const inboxList = jsonOf(inboxes)?.payload ?? [];
    const sample = list[0] ?? {};
    const ok = res.status === 200 && list.length >= 1 && inboxList.length >= 1
      && typeof sample.id === 'number' && typeof sample.uuid === 'string';
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET /api/v1/accounts/1/conversations?page=1 → ${res.status} payload=${list.length} `
        + `all_count=${jsonOf(res)?.data?.meta?.all_count}\n`
        + `GET /api/v1/accounts/1/inboxes → ${inboxes.status} payload=${inboxList.length} `
        + `name=${inboxList[0]?.name}\n`
        + `sample conversation id=${sample.id} uuid=${sample.uuid} status=${sample.status}`,
    };
  });

  await step('C2', '会话 messages 含 inbound', async () => {
    const candidates = state.conversations.slice(0, 6);
    const found = [];
    for (const conv of candidates) {
      const res = await fetchMessages(conv.id);
      const payload = jsonOf(res)?.payload ?? [];
      const inbound = payload.filter((m) => m.message_type === 0);
      if (inbound.length) {
        found.push({ conv, inbound, payload });
        if (!state.c3ConversationId) state.c3ConversationId = conv.id;
      }
    }
    const first = found[0];
    const ok = found.length >= 1;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: ok
        ? `GET /api/v1/accounts/1/conversations/:id/messages（抽查 ${candidates.length} 个会话）→ 含 inbound 的会话 ${found.length} 个\n`
          + `例：conversation ${first.conv.id} uuid=${first.conv.uuid} 共 ${first.payload.length} 条，`
          + `inbound=${first.inbound.length} 条，首条内容=${JSON.stringify(truncate(first.inbound[0]?.content, 40))}，`
          + `sender.name=${JSON.stringify(first.inbound[0]?.sender?.name)}`
        : `抽查 ${candidates.length} 个会话均无 message_type=0`,
      extra: { inboundConversations: found.map((f) => f.conv.id) },
    };
  });

  await step('C3', '页面回复 → 对端 8791 收到（UTF-8）', async () => {
    const convId = state.c3ConversationId ?? state.conversations[0]?.id;
    const text = `E2E 页面回复 ${tag()}`;
    const res = await post(`${convUrl()}/${convId}/messages`, {
      content: text,
      message_type: 'outgoing',
      private: false,
      content_attributes: {},
    });
    const echoed = jsonOf(res)?.content === text;
    const peer = await waitFor(() => ownPeerHas(text), { timeoutMs: 15000, intervalMs: 500 });
    const ok = (res.status === 200 || res.status === 201) && echoed && peer.ok;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `POST /api/v1/accounts/1/conversations/${convId}/messages `
        + `body={"content":${JSON.stringify(text)},"message_type":"outgoing"} → ${res.status}\n`
        + `响应 content 回显一致=${echoed}，message id=${jsonOf(res)?.id}\n`
        + `对端日志命中=${peer.ok} 等待 ${peer.elapsedMs}ms，`
        + `实际 text=${JSON.stringify(truncate(peer.value?.text, 80))}`,
      extra: { conversationId: convId, latencyMs: peer.elapsedMs },
    };
  });

  await step('C4', '新入站 → events 长轮询取到 message.created', async () => {
    const t = tag();
    const content = `E2E 入站 ${t}`;
    const messageId = `e2e-c4-msg-${t}`;
    const conversationId = `e2e-c4-conv-${t}`;
    const inbound = await sendInbound({ messageId, conversationId, content });
    const hit = await waitFor(async () => {
      const res = await get(`${BASE.adapter}/api/console/events?after=0&wait=1`, { timeoutMs: 15000 });
      const events = jsonOf(res)?.events ?? [];
      const match = events.find(
        (e) => e.type === 'message.created' && (e.data?.message?.content ?? '') === content,
      );
      return match || null;
    }, { timeoutMs: 6000, intervalMs: 500 });

    // 事件里的 data.conversation_id 就是该会话的 Chatwoot 数字 id，最可靠；
    // 若事件缺字段则退回按消息内容反查（容忍 2s 摘要缓存与他人回复覆盖 last message）。
    let convId = hit.value?.data?.conversation_id ?? null;
    if (!convId) {
      const found = await waitFor(() => findConversationByMessage(content), { timeoutMs: 8000, intervalMs: 1000 });
      convId = found.value?.id ?? null;
    }
    let conv = null;
    if (convId) {
      const detail = await get(`${convUrl()}/${convId}`);
      conv = jsonOf(detail)?.id ? jsonOf(detail) : { id: convId };
      const list = (await fetchConversations()).list;
      state.conversations = list;
      const inList = list.some((c) => c.id === convId);
      log.info(`C4 会话 id=${convId} 详情=${detail.status} 出现在列表=${inList}`);
    }
    state.c4ConversationId = convId;
    state.c4Content = content;

    const ok = (inbound.status === 200 || inbound.status === 201) && hit.ok && !!convId;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `POST ${BASE.inbound}/inbound → ${inbound.status} ${truncate(inbound.text, 80)}\n`
        + `body={"messageId":${JSON.stringify(messageId)},"conversationId":${JSON.stringify(conversationId)},`
        + `"sender":{"id":"e2e_user_a","name":"E2E 用户 A"},"content":${JSON.stringify(content)}}`
        + `（带 x-allbot-token）\n`
        + `GET /api/console/events?after=0&wait=1 → message.created 命中=${hit.ok} 等待 ${hit.elapsedMs}ms，`
        + `eventId=${hit.value?.eventId}\n`
        + `事件内 conversation_id=${convId}，GET /api/v1/accounts/1/conversations/${convId} → `
        + `${conv?.uuid ? '200' : '未取到'} uuid=${conv?.uuid}\n`
        + `注：本栈 AI 规则（mode=auto + 真实模型）会对入站回「已收到入站编号 …」，`
        + `因此不能以 summary 的最后一条消息判定会话归属。`,
      extra: { conversationId: convId, eventId: hit.value?.eventId ?? null },
    };
  });
}

// --------------------------------------------------------------------- CH 渠道页
async function phaseCH() {
  await step('CH1', 'channels 200 且 20 条，http/openim webVisible=false', async () => {
    const res = await adapter('/api/console/channels');
    const channels = jsonOf(res)?.channels ?? [];
    state.channels = channels;
    const byId = Object.fromEntries(channels.map((c) => [c.id, c]));
    const ok = res.status === 200 && channels.length === 20
      && byId.http?.webVisible === false && byId.openim?.webVisible === false;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.adapter}/api/console/channels → ${res.status} channels=${channels.length}\n`
        + `http.webVisible=${byId.http?.webVisible} openim.webVisible=${byId.openim?.webVisible}\n`
        + `loginKind 分布=${JSON.stringify(
          channels.reduce((acc, c) => ({ ...acc, [c.loginKind]: (acc[c.loginKind] ?? 0) + 1 }), {}),
        )}`,
      extra: { count: channels.length },
    };
  });

  await step('CH2', 'qqbot form 登录流 start/poll/cancel', async () => {
    const start = await adapterPost('/api/console/channels/qqbot/login', {});
    const json = jsonOf(start) ?? {};
    const flowId = json.flowId;
    const fields = json.fields ?? [];
    const poll = flowId ? await adapter(`/api/console/channels/qqbot/login/${flowId}`) : null;
    const pollJson = jsonOf(poll) ?? {};
    const cancel = flowId ? await adapterDel(`/api/console/channels/qqbot/login/${flowId}`) : null;
    const cancelJson = jsonOf(cancel) ?? {};
    const ok = start.status === 200 && !!flowId && json.kind === 'form' && fields.length >= 2
      && poll?.status === 200 && pollJson.status === 'pending'
      && cancel?.status === 200 && cancelJson.ok === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `POST /api/console/channels/qqbot/login {} → ${start.status} flowId=${flowId} `
        + `kind=${json.kind} status=${json.status} fields=${fields.map((f) => f.key).join(',')}\n`
        + `GET …/login/${flowId} → ${poll?.status} status=${pollJson.status}\n`
        + `DELETE …/login/${flowId} → ${cancel?.status} ${truncate(cancel?.text, 80)}`,
      extra: { fields: fields.map((f) => f.key) },
    };
  });

  await step('CH3', 'onebot qr 登录流：无二维码时给出可读失败', async () => {
    const start = await adapterPost('/api/console/channels/onebot/login', {});
    const json = jsonOf(start) ?? {};
    const flowId = json.flowId;
    const poll = flowId ? await adapter(`/api/console/channels/onebot/login/${flowId}`) : null;
    const pollJson = jsonOf(poll) ?? {};
    // 无协议端时提交空值，验证「不伪造成功」
    const submit = flowId
      ? await adapterPost(`/api/console/channels/onebot/login/${flowId}/submit`, { values: {} })
      : null;
    const submitJson = jsonOf(submit) ?? {};
    const cancel = flowId ? await adapterDel(`/api/console/channels/onebot/login/${flowId}`) : null;
    const qrImage = json.qr?.image ?? pollJson.qr?.image ?? submitJson.qr?.image;
    const readable = !!(submitJson.message ?? pollJson.message ?? json.message);
    const ok = start.status === 200 && !!flowId && cancel?.status === 200 && (!!qrImage || readable);
    return {
      status: ok ? (qrImage ? 'pass' : 'warn') : 'fail',
      evidence: `POST /api/console/channels/onebot/login {} → ${start.status} flowId=${flowId} `
        + `kind=${json.kind} loginKind=${json.loginKind} qr=${qrImage ? 'yes' : 'no'}\n`
        + `GET 轮询 → ${poll?.status} status=${pollJson.status} kind=${pollJson.kind}\n`
        + `POST …/submit {"values":{}} → ${submit?.status} status=${submitJson.status} `
        + `message=${JSON.stringify(truncate(submitJson.message, 120))}\n`
        + `DELETE → ${cancel?.status}\n`
        + `结论：本次无协议端（NapCat/Lagrange），未返回二维码；提交后如实返回 status=failed + 可读 message，`
        + `未伪造成功。kind 在 start(${json.kind}) 与 poll(${pollJson.kind}) 间由 form 变为 external（轻微不一致）。`,
      extra: { qr: !!qrImage, kindStart: json.kind, kindPoll: pollJson.kind },
    };
  });

  await step('CH4', 'taobao browser 登录流 steps 非空', async () => {
    const start = await adapterPost('/api/console/channels/taobao/login', {});
    const json = jsonOf(start) ?? {};
    const flowId = json.flowId;
    const steps = json.steps ?? [];
    const poll = flowId ? await adapter(`/api/console/channels/taobao/login/${flowId}`) : null;
    const cancel = flowId ? await adapterDel(`/api/console/channels/taobao/login/${flowId}`) : null;
    const ok = start.status === 200 && json.kind === 'browser' && steps.length > 0
      && poll?.status === 200 && cancel?.status === 200;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `POST /api/console/channels/taobao/login {} → ${start.status} flowId=${flowId} `
        + `kind=${json.kind} steps=${steps.length} url=${json.url} pollMs=${json.pollMs}\n`
        + `steps[0]=${JSON.stringify(truncate(steps[0], 80))}\n`
        + `GET 轮询 → ${poll?.status}，DELETE → ${cancel?.status}`,
      extra: { steps: steps.length },
    };
  });

  await step('CH5', `accounts/${INBOUND_CHANNEL_ID}/${INBOUND_ACCOUNT_ID}/status 200`, async () => {
    // 账号状态/解绑/启动只对真实渠道账号有意义。目录里的 20 条当前都没有绑定账号，
    // 唯一真实账号是入站联调通道 x-local（不在 Web 目录展示，但账号类 API 放行）。
    const res = await adapterPost(`/api/console/accounts/${INBOUND_CHANNEL_ID}/${INBOUND_ACCOUNT_ID}/status`);
    const json = jsonOf(res) ?? {};
    const ok = res.status === 200 && json.ok === true && json.account?.id === INBOUND_ACCOUNT_ID;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `POST ${BASE.adapter}/api/console/accounts/${INBOUND_CHANNEL_ID}/${INBOUND_ACCOUNT_ID}/status → ${res.status} `
        + `account.id=${json.account?.id} state=${json.account?.state} detail=${truncate(json.account?.detail, 60)}\n`
        + `（x-local 是入站联调通道：不出现在 /api/console/channels 目录，但会话/发送/账号状态照常）`,
    };
  });

  await step('CH7', '上游失败必须带 code/msg（不伪造成功）', async () => {
    const qq = await adapterPost('/api/console/channels/qqbot/login', {});
    const qqFlow = jsonOf(qq)?.flowId;
    const submitBad = qqFlow
      ? await adapterPost(`/api/console/channels/qqbot/login/${qqFlow}/submit`, { values: {} })
      : null;
    if (qqFlow) await adapterDel(`/api/console/channels/qqbot/login/${qqFlow}`);
    const unknownChannel = await adapterPost('/api/console/channels/notachannel/login', {});
    const bogusFlow = await adapter('/api/console/channels/qqbot/login/00000000-0000-4000-8000-000000000000');
    const unknownRoute = await adapter('/api/console/skybot/definitely-not-a-route');

    const checks = [
      ['qqbot submit 空值', submitBad],
      ['未知渠道', unknownChannel],
      ['不存在的 flowId', bogusFlow],
      ['不存在的适配层路由', unknownRoute],
    ].map(([label, res]) => {
      const json = jsonOf(res) ?? {};
      const codeOk = typeof json.code === 'string' && json.code.length > 0;
      const msgOk = typeof json.message === 'string' && json.message.length > 0;
      const notFakeSuccess = json.ok !== true;
      return { label, status: res?.status, code: json.code, message: truncate(json.message, 60), ok: codeOk && msgOk && notFakeSuccess };
    });
    const allOk = checks.every((c) => c.ok);
    return {
      status: allOk ? 'pass' : 'fail',
      evidence: checks.map((c) => `${c.label} → ${c.status} code=${c.code} message=${JSON.stringify(c.message)}`)
        .join('\n'),
      extra: { checks },
    };
  });
}

// --------------------------------------------------------------------- L SkyBot
async function phaseL() {
  await step('L1', 'skybot/health reachable=true', async () => {
    const res = await adapter('/api/console/skybot/health');
    const data = jsonOf(res)?.data ?? {};
    const ok = res.status === 200 && jsonOf(res)?.ok === true && data.reachable === true;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.adapter}/api/console/skybot/health → ${res.status} `
        + `reachable=${data.reachable} pluginRuntimeConnected=${data.pluginRuntimeConnected} baseUrl=${data.baseUrl}`,
    };
  });

  await step('L2', 'bots/pipelines/adapters 200 且 data 为数组', async () => {
    const rows = [];
    for (const p of ['/bots', '/pipelines', '/adapters']) {
      const res = await adapter(`/api/console/skybot${p}`);
      const data = jsonOf(res)?.data;
      rows.push({ p, status: res.status, ok: jsonOf(res)?.ok, isArray: Array.isArray(data), len: Array.isArray(data) ? data.length : -1 });
    }
    const ok = rows.every((r) => r.status === 200 && r.isArray);
    return {
      status: ok ? 'pass' : 'fail',
      evidence: rows.map((r) => `GET /api/console/skybot${r.p} → ${r.status} ok=${r.ok} array=${r.isArray} len=${r.len}`).join('\n'),
      extra: { rows },
    };
  });

  await step('L3', 'schedules 列表 200 数组', async () => {
    const res = await adapter('/api/console/skybot/schedules');
    const data = jsonOf(res)?.data;
    const ok = res.status === 200 && Array.isArray(data);
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET /api/console/skybot/schedules → ${res.status} array=${Array.isArray(data)} len=${Array.isArray(data) ? data.length : -1}`,
    };
  });

  await step('L4', 'knowledge/bases 与 engines 数组', async () => {
    const out = [];
    for (const p of ['/knowledge/bases', '/knowledge/engines']) {
      const res = await adapter(`/api/console/skybot${p}`);
      const data = jsonOf(res)?.data;
      out.push({ p, status: res.status, isArray: Array.isArray(data), len: Array.isArray(data) ? data.length : -1 });
    }
    const ok = out.every((r) => r.status === 200 && r.isArray);
    return {
      status: ok ? 'pass' : 'fail',
      evidence: out.map((r) => `GET /api/console/skybot${r.p} → ${r.status} array=${r.isArray} len=${r.len}`).join('\n')
        + `\n（engines=${out[1]?.len ?? '?'}：无知识库引擎，页面应禁用新建并提示，属外部依赖未满足）`,
      extra: { engines: out[1]?.len ?? null },
    };
  });

  await step('L5', 'extensions 与 plugins 200', async () => {
    const out = [];
    for (const p of ['/extensions', '/plugins']) {
      const res = await adapter(`/api/console/skybot${p}`);
      const data = jsonOf(res)?.data;
      out.push({ p, status: res.status, code: jsonOf(res)?.code, isArray: Array.isArray(data), len: Array.isArray(data) ? data.length : -1 });
    }
    const ok = out.every((r) => r.status === 200 && r.isArray);
    return {
      status: ok ? 'pass' : 'fail',
      evidence: out.map((r) => `GET /api/console/skybot${r.p} → ${r.status} code=${r.code} array=${r.isArray} len=${r.len}`).join('\n'),
    };
  });

  let scheduleUuid = null;
  await step('L6', '创建 once box_script 任务 → trigger → runs 有记录', async () => {
    const runAt = new Date(Date.now() + 120000).toISOString().slice(0, 19);
    const body = {
      name: `e2e-once-${tag()}`,
      description: 'e2e verifier 定时任务（临时）',
      schedule_type: 'once',
      timezone: 'UTC',
      run_at: runAt,
      action_spec: {
        type: 'box_script',
        language: 'python',
        script_body: "print('e2e scheduled task')",
      },
    };
    const created = await post(`${BASE.adapter}/api/console/skybot/schedules`, body, { timeoutMs: 40000 });
    const createdJson = jsonOf(created) ?? {};
    scheduleUuid = createdJson.uuid ?? createdJson.data?.uuid ?? null;
    if (!scheduleUuid) {
      return {
        status: 'fail',
        evidence: `POST /api/console/skybot/schedules → ${created.status} ${truncate(created.text, 400)}`,
      };
    }
    const trigger = await post(`${BASE.adapter}/api/console/skybot/schedules/${scheduleUuid}/trigger`, {}, { timeoutMs: 60000 });
    const triggerJson = jsonOf(trigger) ?? {};
    await sleep(1500);
    const runs = await adapter(`/api/console/skybot/schedules/${scheduleUuid}/runs`);
    const runList = jsonOf(runs)?.data ?? [];
    const runShapes = (Array.isArray(runList) ? runList : []).slice(0, 3).map((r) => ({
      status: r.status ?? r.result ?? r.state,
      error: truncate(r.error ?? r.message ?? '', 120),
    }));
    const boxUnavailable = JSON.stringify(triggerJson).includes('box') && triggerJson.ok !== true;
    const pass = created.status === 200 && Array.isArray(runList) && runList.length > 0;
    return {
      status: pass ? 'pass' : (boxUnavailable ? 'warn' : 'fail'),
      evidence: `POST /api/console/skybot/schedules → ${created.status} uuid=${scheduleUuid} `
        + `(run_at=${runAt}Z, action_spec.type=box_script)\n`
        + `POST …/schedules/${scheduleUuid}/trigger → ${trigger.status} ${truncate(trigger.text, 200)}\n`
        + `GET …/schedules/${scheduleUuid}/runs → ${runs.status} runs=${Array.isArray(runList) ? runList.length : 'not-array'}\n`
        + `runs 摘要=${JSON.stringify(runShapes)}`,
      extra: { uuid: scheduleUuid, runs: Array.isArray(runList) ? runList.length : null, trigger: truncate(trigger.text, 200) },
    };
  });

  await step('L7', '删除该 schedule 并确认消失', async () => {
    if (!scheduleUuid) {
      return { status: 'skip', evidence: 'L6 未创建成功，无 uuid 可删除' };
    }
    const removed = await adapterDel(`/api/console/skybot/schedules/${scheduleUuid}`);
    const after = await adapter(`/api/console/skybot/schedules/${scheduleUuid}`);
    const afterJson = jsonOf(after) ?? {};
    const gone = after.status === 404 || afterJson.data === null
      || (afterJson.ok === false && afterJson.code != null);
    const ok = removed.status === 200 && jsonOf(removed)?.ok !== false && gone;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `DELETE /api/console/skybot/schedules/${scheduleUuid} → ${removed.status} ${truncate(removed.text, 160)}\n`
        + `GET 复检 → ${after.status} ${truncate(after.text, 160)}`,
    };
  });

  await step('L8', '未知路由返回可读错误（替代停 kit 的 503 分支）', async () => {
    const res = await adapter('/api/console/skybot/no-such-endpoint');
    const json = jsonOf(res) ?? {};
    const ok = res.status === 404 && typeof json.code === 'string' && typeof json.message === 'string';
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.adapter}/api/console/skybot/no-such-endpoint → ${res.status} ${truncate(res.text, 160)}\n`
        + `（未停止 kit：停 kit 会波及其他 agent，故以 404 归一化验证替代 503 分支）`,
    };
  });
}

// --------------------------------------------------------------------- A AI 托管
async function phaseA() {
  await step('A1', `bindings 有规则（${INBOUND_CHANNEL_ID}/${INBOUND_ACCOUNT_ID}）且 provider=openai`, async () => {
    const bindings = await fetchBindings();
    const rules = bindings.rules ?? [];
    const rule = rules.find((r) => r.channelId === INBOUND_CHANNEL_ID
      && (r.accountId ?? INBOUND_ACCOUNT_ID) === INBOUND_ACCOUNT_ID);
    state.originalRule = rule ?? null;
    const baseline = state.baselineRule ?? rule;
    const model = bindings.settings?.model ?? {};
    // 全新检出没有历史规则：A1 只校验 bindings 接口可用，A2 会创建规则。
    // 已有规则时要求基线 provider=openai（真实模型路径）。
    const ok = !rule || rule.provider === 'openai';
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.adapter}/api/console/bindings → ${bindings.ok} rules=${rules.length}\n`
        + `rule: channelId=${rule?.channelId} accountId=${rule?.accountId} mode=${rule?.mode} `
        + `provider=${rule?.provider} minIntervalMs=${rule?.minIntervalMs} skipIfHumanReplied=${rule?.skipIfHumanReplied}\n`
        + (rule ? '' : '全新实例：暂无规则，A2 将创建；A1 仅校验接口可用。\n')
        + `（C 组为隔离入站已临时置 mode=off；本轮开始时基线 mode=${baseline?.mode ?? '?'} `
        + `provider=${baseline?.provider ?? '?'}，收尾会恢复为 mode=${RESTORE_STATE.mode} provider=${RESTORE_STATE.provider}）\n`
        + `settings.model: provider=${model.provider} baseUrl=${model.baseUrl} model=${model.model} `
        + `apiKeySet=${model.apiKeySet}（apiKey 只写不读，未打印）`,
      extra: { originalRule: rule ?? null },
    };
  });

  // 测试隔离：C/CH 阶段把规则置 off，避免入站触发真实模型调用干扰断言
  if ((await fetchBindings()).rules?.length) {
    await ensureIsolated('A 组开始');
  }

  await step('A2', 'mock 自动回复 → 对端收到 + 审计 ok', async () => {
    const put = await putBinding({ mode: 'auto', provider: 'mock' });
    const t = tag();
    const content = `E2E AI ${t}`;
    const messageId = `e2e-a2-msg-${t}`;
    const conversationId = `e2e-a2-conv-${t}`;
    const inbound = await sendInbound({ messageId, conversationId, content });
    state.a2 = { messageId, conversationId, content };
    const peer = await waitFor(
      () => peerTextsOwn().find((e) => e.text.includes('【模拟 AI】') && e.text.includes(content)),
      { timeoutMs: 15000, intervalMs: 500 },
    );
    const audit = await waitFor(async () => {
      const events = await fetchAiEvents(50);
      return events.find((e) => String(e.input ?? '').includes(content) && e.ok === true) || null;
    }, { timeoutMs: 10000, intervalMs: 500 });

    const ok = put.res.status === 200 && (inbound.status === 200 || inbound.status === 201)
      && peer.ok && audit.ok && audit.value?.provider === 'mock';
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `PUT /api/console/bindings {"channelId":"${INBOUND_CHANNEL_ID}","accountId":"${INBOUND_ACCOUNT_ID}",`
        + `"mode":"auto","provider":"mock"} → ${put.res.status}\n`
        + `POST /inbound → ${inbound.status} content=${JSON.stringify(content)}\n`
        + `对端命中=${peer.ok} 等待 ${peer.elapsedMs}ms text=${JSON.stringify(truncate(peer.value?.text, 120))}\n`
        + `审计命中=${audit.ok} id=${audit.value?.id} provider=${audit.value?.provider} ok=${audit.value?.ok} `
        + `latencyMs=${audit.value?.latencyMs} messageId=${audit.value?.messageId}\n`
        + `说明：入站 messageId(${messageId}) 由 AllBot 转换为内部 uuid（审计里的 messageId），故以 input 内容 + 会话对齐。`,
      extra: { auditId: audit.value?.id ?? null, latencyMs: peer.elapsedMs },
    };
  });

  await step('A3', '同一 messageId 重投 → 审计不新增', async () => {
    if (!state.a2) {
      return { status: 'skip', evidence: 'A2 未执行成功，无 messageId 可重投' };
    }
    const { messageId, conversationId, content } = state.a2;
    // 只统计「本消息」的审计与对端回复：
    // 全局计数会被延迟到达的其它入站审计（如 C4）以及本栈 AI 规则的自动回复污染。
    const auditsFor = async (needle) => (await fetchAiEvents(50)).filter((e) => String(e.input ?? '') === needle);
    const before = await auditsFor(content);
    const ownBefore = peerTextsOwn().filter((e) => e.text.includes(content)).length;
    const again = await sendInbound({ messageId, conversationId, content });
    await sleep(6000);
    const after = await auditsFor(content);
    const ownAfter = peerTextsOwn().filter((e) => e.text.includes(content)).length;
    const ok = again.status === 200 || again.status === 201;
    const noNewAudit = after.length === before.length;
    const noNewPeer = ownAfter === ownBefore;
    return {
      status: ok && noNewAudit && noNewPeer ? 'pass' : 'fail',
      evidence: `POST /inbound 重投 messageId=${messageId} content=${JSON.stringify(content)} → ${again.status}\n`
        + `本消息审计条数 ${before.length} → ${after.length}（新增 ${after.length - before.length}）\n`
        + `含本内容的对端回复条数 ${ownBefore} → ${ownAfter}（新增 ${ownAfter - ownBefore}）\n`
        + `结论：${noNewAudit && noNewPeer ? 'AllBot/adapter 去重生效（未重复回复）' : '重投产生了新回复/新审计'}`,
      extra: { beforeAudit: before.length, afterAudit: after.length },
    };
  });

  await step('A4', 'mode=off → 入站不回复', async () => {
    const put = await putBinding({ mode: 'off' });
    const t = tag();
    const content = `E2E AI-OFF ${t}`;
    const beforeAudit = (await fetchAiEvents(50)).length;
    const inbound = await sendInbound({
      messageId: `e2e-a4-msg-${t}`,
      conversationId: `e2e-a4-conv-${t}`,
      content,
    });
    const quiet = await expectQuiet(() => ownPeerHas(content), { ms: 15000, intervalMs: 1000 });
    const afterAudit = (await fetchAiEvents(50)).length;
    const ok = put.res.status === 200 && quiet.quiet && afterAudit === beforeAudit;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `PUT /bindings {"mode":"off"} → ${put.res.status} rule.mode=${put.rule?.mode}\n`
        + `POST /inbound → ${inbound.status} content=${JSON.stringify(content)}\n`
        + `15s 内对端无该文本回复=${quiet.quiet}（命中 ${quiet.hits.length} 次）\n`
        + `审计条数 ${beforeAudit} → ${afterAudit}`,
    };
  });

  await step('A6', '会话级覆盖 off → 不回复；恢复 auto → 再回复', async () => {
    const put = await putBinding({ mode: 'auto', provider: 'mock' });
    const t = tag();
    const conversationId = `e2e-a6-conv-${t}`;
    const t1 = `E2E 覆盖基线 ${t}`;
    const inbound1 = await sendInbound({ messageId: `e2e-a6-1-${t}`, conversationId, content: t1 });
    const reply1 = await waitFor(
      () => peerTextsOwn().find((e) => e.text.includes('【模拟 AI】') && e.text.includes(t1)),
      { timeoutMs: 15000, intervalMs: 500 },
    );
    const { list } = await fetchConversations();
    const target = list.find((c) => (c.messages ?? []).some((m) => String(m.content ?? '').includes(t1)));
    if (!target) {
      return {
        status: 'fail',
        evidence: `无法在会话列表定位覆盖目标（conversationId=${conversationId}，inbound1=${inbound1.status}，reply1=${reply1.ok}）`,
      };
    }
    const off = await adapterPut(`/api/console/ai/conversations/${target.uuid}`, { mode: 'off' });
    const t2 = `E2E 覆盖关闭 ${t}`;
    const inbound2 = await sendInbound({ messageId: `e2e-a6-2-${t}`, conversationId, content: t2 });
    const quiet = await expectQuiet(() => ownPeerHas(t2), { ms: 15000, intervalMs: 1000 });
    const auto = await adapterPut(`/api/console/ai/conversations/${target.uuid}`, { mode: 'auto' });
    const t3 = `E2E 覆盖恢复 ${t}`;
    const inbound3 = await sendInbound({ messageId: `e2e-a6-3-${t}`, conversationId, content: t3 });
    const reply3 = await waitFor(
      () => peerTextsOwn().find((e) => e.text.includes('【模拟 AI】') && e.text.includes(t3)),
      { timeoutMs: 15000, intervalMs: 500 },
    );
    const ok = put.res.status === 200 && reply1.ok && off.status === 200
      && quiet.quiet && auto.status === 200 && reply3.ok;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `PUT /bindings mock+auto → ${put.res.status}\n`
        + `inbound#1 (${inbound1.status}) → 基线回复 ${reply1.ok}（${reply1.elapsedMs}ms）\n`
        + `定位会话 uuid=${target.uuid} id=${target.id}\n`
        + `PUT /api/console/ai/conversations/${target.uuid} {"mode":"off"} → ${off.status} ${truncate(off.text, 120)}\n`
        + `inbound#2 (${inbound2.status}) → 15s 内无回复=${quiet.quiet}\n`
        + `PUT 覆盖 {"mode":"auto"} → ${auto.status}\n`
        + `inbound#3 (${inbound3.status}) → 恢复后回复=${reply3.ok}（${reply3.elapsedMs}ms）`,
      extra: { conversationUuid: target.uuid, conversationId: target.id },
    };
  });

  await step('A5', '真实模型回复（provider=openai）', async () => {
    const patch = restorePatch();
    const restored = await putBinding(patch);
    if (skipRealModel) {
      return {
        status: 'skip',
        evidence: `--skip-real-model：已恢复规则 mode=${patch.mode} provider=${patch.provider}`
          + `（PUT → ${restored.res.status}，返回 mode=${restored.rule?.mode} provider=${restored.rule?.provider}），`
          + `未发起真实模型调用`,
      };
    }
    const t = tag();
    const content = `E2E 真实模型 ${t} 请只回复 OK`;
    const beforePeer = peerCount();
    const beforeIds = new Set((await fetchAiEvents(50)).map((e) => e.id));
    const inbound = await sendInbound({
      messageId: `e2e-a5-msg-${t}`,
      conversationId: `e2e-a5-conv-${t}`,
      content,
    });
    const audit = await waitFor(async () => {
      const events = await fetchAiEvents(50);
      return events.find((e) => !beforeIds.has(e.id) && String(e.input ?? '').includes(content)) || null;
    }, { timeoutMs: 60000, intervalMs: 1000 });

    // 排除本栈 AI 规则的自动回显（「已收到入站编号 …」），只取本轮被测回复。
    // 审计落库与出站投递之间有几毫秒到数秒的间隔，必须轮询而不是立刻读。
    const peerWait = await waitFor(() => {
      const fresh = readPeerLog().slice(beforePeer)
        .filter((e) => !AI_AUTO_REPLY_ECHO.test(String(e.body?.text ?? '').trim()));
      return fresh.length ? fresh : null;
    }, { timeoutMs: 20000, intervalMs: 500 });
    const newPeer = readPeerLog().slice(beforePeer);
    const foreign = newPeer.filter((e) => AI_AUTO_REPLY_ECHO.test(String(e.body?.text ?? '').trim()));
    const ownPeer = peerWait.value ?? [];
    const replyText = ownPeer.map((e) => String(e.body?.text ?? '')).filter(Boolean).join(' | ');
    const realOk = audit.ok && audit.value?.ok === true && replyText.length > 0;

    if (realOk) {
      // 用入站内容反查会话（last message 会被他人回复覆盖，不能作为依据）
      const conv = await findConversationByMessage(content);
      state.a5ConversationId = conv?.id ?? null;
      state.a5Reply = replyText;
    }

    return {
      status: realOk ? 'pass' : 'warn',
      evidence: `PUT /bindings {"mode":"${patch.mode}","provider":"${patch.provider}"} → ${restored.res.status}`
        + `（systemPrompt 已按原值恢复，apiKey 未打印）\n`
        + `POST /inbound → ${inbound.status} content=${JSON.stringify(content)}\n`
        + `审计（60s 上限）命中=${audit.ok} 等待 ${audit.elapsedMs}ms `
        + `provider=${audit.value?.provider} ok=${audit.value?.ok} latencyMs=${audit.value?.latencyMs}\n`
        + `审计 error=${JSON.stringify(truncate(audit.value?.error, 160))}\n`
        + `对端新增回复=${ownPeer.length} 条（另有本栈 AI 自动回显 ${foreign.length} 条已排除）`
        + ` text=${JSON.stringify(truncate(replyText, 160))}\n`
        + `会话定位=${state.a5ConversationId ?? '未定位'}\n`
        + (realOk ? '' : '⚠️ 真实模型未在 60s 内产生成功回复，按实际错误记录，未伪造'),
      extra: {
        audit: audit.value ? {
          id: audit.value.id,
          provider: audit.value.provider,
          ok: audit.value.ok,
          latencyMs: audit.value.latencyMs,
          error: audit.value.error,
        } : null,
        reply: truncate(replyText, 200),
      },
    };
  });

  await step('A7', 'ai/events 结构与 suggested 字段', async () => {
    const res = await get(`${BASE.adapter}/api/console/ai/events?limit=50`);
    const events = jsonOf(res)?.events ?? [];
    const required = ['id', 'at', 'conversationId', 'messageId', 'ruleId', 'provider', 'ok', 'latencyMs', 'input', 'output', 'error'];
    const missing = [];
    let suggestedCount = 0;
    for (const event of events) {
      for (const key of required) if (!(key in event)) missing.push(`${event.id}:${key}`);
      if ('suggested' in event) suggestedCount += 1;
    }
    const desc = events.every((e, i) => i === 0 || String(events[i - 1].at) >= String(e.at));
    const ok = res.status === 200 && Array.isArray(events) && events.length > 0
      && missing.length === 0 && suggestedCount === events.length;
    return {
      status: ok ? 'pass' : 'fail',
      evidence: `GET ${BASE.adapter}/api/console/ai/events?limit=50 → ${res.status} events=${events.length}\n`
        + `字段齐全=${missing.length === 0}（缺失 ${missing.slice(0, 5).join(',') || '无'}）\n`
        + `含 suggested 字段=${suggestedCount}/${events.length}，按时间倒序=${desc}\n`
        + `样例 keys=${Object.keys(events[0] ?? {}).join(',')}`,
      extra: { count: events.length, suggestedCount },
    };
  });
}

// --------------------------------------------------------------------- E 浏览器
function classifyErrors(cdp) {
  const {
    uncaught,
    consoleErrors,
    httpErrors = [],
    consoleErrorEntries = [],
  } = cdp.errors();
  const known = /unsupported MIME type \('text\/html'\)/;
  return {
    uncaught,
    consoleErrors: consoleErrors.filter((t) => !known.test(t)),
    httpErrors,
    consoleErrorEntries,
  };
}

async function phaseBrowser() {
  let cdp;
  try {
    cdp = await connectCdp({ port: BASE.cdpPort });
    log.info(`CDP 已连接：${cdp.target.url}`);
  } catch (error) {
    for (const id of ['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10', 'E11', 'E12', 'C5', 'CH6']) {
      record(id, '浏览器验收（CDP 不可用）', 'fail', `连接 Edge CDP 127.0.0.1:${BASE.cdpPort} 失败：${error.message}`, {}, 0);
    }
    return;
  }

  // 无头 Edge 连续导航时偶发 ERR_INSUFFICIENT_RESOURCES / 空白 #app；
  // 单页失败按「stopLoading → reload → 重新导航」重试，避免把瞬时故障记成页面缺陷。
  const open = async (route, minLength = 200) => {
    const url = BASE.ui + route;
    let last = { ok: false, length: 0, elapsedMs: 0 };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await cdp.send('Page.stopLoading').catch(() => {});
        await cdp.navigate(url);
        last = await cdp.waitForApp(minLength, 45000);
        if (last.ok) return { ...last, attempts: attempt };
        log.warn(`页面 ${route} 第 ${attempt} 次未就绪（len=${last.length}），重试`);
        await cdp.send('Page.reload', { ignoreCache: false }).catch(() => {});
        await sleep(1200);
      } catch (error) {
        log.warn(`页面 ${route} 第 ${attempt} 次导航异常：${error?.message ?? error}`);
      }
    }
    return { ...last, ok: false, attempts: 3 };
  };
  const shot = async (name) => {
    const file = path.join(OUT.screenshots, name);
    await cdp.shot(file);
    state.screenshots.push(path.relative(ROOT, file).replace(/\\/g, '/'));
    return file;
  };

  try {
    // ---------------- e1 概览
    await step('E1', 'dashboard 概览（服务健康/最近会话）', async () => {
      const ready = await open('/app/accounts/1/console/dashboard');
      await sleep(500);
      const text = await cdp.innerText('#app');
      await shot('e1-dashboard.png');
      const hasHealth = text.includes('服务健康');
      const hasRecent = text.includes('最近会话');
      return {
        status: ready.ok && hasHealth && hasRecent ? 'pass' : 'fail',
        evidence: `导航 ${BASE.ui}/app/accounts/1/console/dashboard → #app 文本 ${text.length} 字符（${ready.elapsedMs}ms）\n`
          + `含「服务健康」=${hasHealth} 含「最近会话」=${hasRecent}\n`
          + `截图 output/screenshots/e1-dashboard.png\n`
          + `节选：${JSON.stringify(truncate(text.replace(/\n+/g, ' '), 160))}`,
      };
    });

    // ---------------- e2 收件箱
    await step('E2', 'inbox 会话列表', async () => {
      const ready = await open('/app/accounts/1/inbox');
      await sleep(800);
      const text = await cdp.innerText('#app');
      await shot('e2-inbox.png');
      const { list } = await fetchConversations();
      const previews = list
        .map((c) => String(c.messages?.[0]?.content ?? '').trim())
        .filter(Boolean);
      const matched = previews.filter((p) => {
        const probe = p.slice(0, 8).trim();
        return probe.length >= 4 && text.includes(probe);
      });
      const ok = ready.ok && list.length >= 4 && matched.length >= 3;
      return {
        status: ok ? 'pass' : 'fail',
        evidence: `导航 /app/accounts/1/inbox → #app ${text.length} 字符（${ready.elapsedMs}ms）\n`
          + `API 会话数=${list.length}，页面文本命中预览=${matched.length} 条\n`
          + `命中示例=${JSON.stringify(matched.slice(0, 3).map((m) => truncate(m, 24)))}\n`
          + `截图 output/screenshots/e2-inbox.png`,
        extra: { conversations: list.length, matched: matched.length },
      };
    });

    // ---------------- e3 会话双向消息
    await step('E3', 'conversation 双向消息气泡', async () => {
      // `--only=E` 会跳过 C 阶段，state.conversations 为空：自己从 API 定位一个
      // 真实会话，避免导航到 /conversations/undefined 触发前端 SET_ALL_ATTACHMENTS 崩溃。
      let convId = state.c3ConversationId ?? state.conversations[0]?.id ?? null;
      if (!convId) {
        const { list } = await fetchConversations();
        const candidate = list.find((item) => (item.messages ?? []).length > 0) ?? list[0];
        convId = candidate?.id ?? null;
        if (!convId) return { status: 'skip', evidence: '没有可用会话（AllBot 收件箱为空），跳过会话页断言' };
        state.conversations = list;
      }
      const ready = await open(`/app/accounts/1/conversations/${convId}`);
      await sleep(800);
      const text = await cdp.innerText('#app');
      await shot('e3-conversation.png');
      const msgs = jsonOf(await fetchMessages(convId))?.payload ?? [];
      const inbound = msgs.filter((m) => m.message_type === 0);
      const outbound = msgs.filter((m) => m.message_type === 1);
      const sampleIn = String(inbound[inbound.length - 1]?.content ?? '').slice(0, 6);
      const sampleOut = String(outbound[outbound.length - 1]?.content ?? '').slice(0, 6);
      const showsIn = sampleIn ? text.includes(sampleIn) : true;
      const showsOut = sampleOut ? text.includes(sampleOut) : true;
      const ok = ready.ok && inbound.length > 0 && outbound.length > 0 && (showsIn || showsOut);
      return {
        status: ok ? 'pass' : 'fail',
        evidence: `导航 /app/accounts/1/conversations/${convId} → #app ${text.length} 字符（${ready.elapsedMs}ms）\n`
          + `API：inbound=${inbound.length} outbound=${outbound.length}\n`
          + `页面可见入站文本=${showsIn}、出站文本=${showsOut}（均做前 6 字匹配）\n`
          + `截图 output/screenshots/e3-conversation.png`,
        extra: { conversationId: convId, inbound: inbound.length, outbound: outbound.length },
      };
    });

    // ---------------- C5 UI 含 C4 会话
    await step('C5', 'UI 页面文本包含 C4 新会话', async () => {
      const convId = state.c4ConversationId;
      if (!convId) return { status: 'fail', evidence: 'C4 未生成会话，无法验证 UI' };
      const ready = await open(`/app/accounts/1/conversations/${convId}`);
      await sleep(800);
      const text = await cdp.innerText('#app');
      const needle = String(state.c4Content ?? '').slice(0, 12);
      const found = text.includes(needle);
      return {
        status: ready.ok && found ? 'pass' : 'fail',
        evidence: `导航 /app/accounts/1/conversations/${convId} → #app ${text.length} 字符\n`
          + `页面包含 C4 入站文本前缀 ${JSON.stringify(needle)}=${found}\n`
          + `节选：${JSON.stringify(truncate(text.replace(/\n+/g, ' '), 200))}`,
      };
    });

    // ---------------- CH6 + e4 渠道页 20 渠道
    let channelsText = '';
    await step('CH6', 'UI 渠道页含 20 渠道名与绑定账号', async () => {
      const ready = await open('/app/accounts/1/console/channels');
      await sleep(800);
      channelsText = await cdp.innerText('#app');
      await shot('e4-channels.png');
      const labels = state.channels.map((c) => c.label);
      const present = labels.filter((label) => channelsText.includes(label));
      const ids = state.channels.map((c) => c.id);
      const idPresent = ids.filter((id) => channelsText.includes(id));
      const allHidden = ['任意系统', 'OpenIM Server'].filter((l) => channelsText.includes(l));
      const ok = ready.ok && present.length >= 18 && channelsText.includes('绑定账号')
        && allHidden.length >= 1;
      return {
        status: ok ? 'pass' : 'fail',
        evidence: `导航 /app/accounts/1/console/channels → #app ${channelsText.length} 字符\n`
          + `渠道 label 命中 ${present.length}/${labels.length}；渠道 id 命中 ${idPresent.length}/${ids.length}\n`
          + `missing labels=${JSON.stringify(labels.filter((l) => !present.includes(l)))}\n`
          + `webVisible=false 渠道页面仍展示并标「仅 API」=${JSON.stringify(allHidden)}\n`
          + `含「绑定账号」=${channelsText.includes('绑定账号')}\n`
          + `截图 output/screenshots/e4-channels.png`,
        extra: { labelsPresent: present.length, idsPresent: idPresent.length },
      };
    });

    // ---------------- e5 渠道表单抽屉
    await step('E5', 'channel-form 抽屉含 AppID/AppSecret', async () => {
      // `--only=E` 不会跑 CH6（它负责打开渠道页），这里显式导航，
      // 否则点击会落在上一页，得到 label-not-found 假失败。
      const ready = await open('/app/accounts/1/console/channels');
      await sleep(800);
      if (!ready.ok) {
        return { status: 'fail', evidence: `渠道页未就绪（${ready.elapsedMs}ms），无法验证绑定抽屉` };
      }
      const click = await cdp.clickRowButton('QQ 官方机器人', '绑定账号');
      await sleep(1200);
      const text = await cdp.innerText('#app');
      await shot('e5-channel-form.png');
      const hasTitle = text.includes('绑定账号 · QQ 官方机器人');
      const hasAppId = text.includes('AppID');
      const hasSecret = text.includes('AppSecret');
      const hasSubmit = text.includes('提交绑定');
      return {
        status: click.clicked && hasTitle && hasAppId && hasSecret ? 'pass' : 'fail',
        evidence: `点击「QQ 官方机器人」行的「绑定账号」→ clicked=${click.clicked}`
          + `（depth=${click.depth}，reason=${click.reason ?? 'n/a'}）\n`
          + `抽屉标题含「绑定账号 · QQ 官方机器人」=${hasTitle}，AppID=${hasAppId}，AppSecret=${hasSecret}，`
          + `提交按钮=${hasSubmit}\n`
          + `抽屉文本：${JSON.stringify(truncate(text.slice(text.indexOf('绑定账号 ·')).replace(/\n+/g, ' '), 220))}\n`
          + `截图 output/screenshots/e5-channel-form.png`,
      };
    });

    const pageChecks = [
      ['E6', 'agents', '/app/accounts/1/console/agents', ['机器人', '处理器', 'Bots', 'Pipelines'], 'e6-agents.png'],
      // 上一轮 engines=0 时断言「知识库引擎不可用」；feat/fidelity 已装 LangRAG，
      // 该文案不再出现。改为与引擎状态无关的页面结构断言（2026-12-12 V1）。
      ['E7', 'knowledge', '/app/accounts/1/console/knowledge', ['知识库列表', '新建知识库'], 'e7-knowledge.png'],
      ['E8', 'schedules', '/app/accounts/1/console/schedules', ['新建任务'], 'e8-schedules.png'],
      ['E9', 'extensions', '/app/accounts/1/console/extensions', ['本地安装插件'], 'e9-extensions.png'],
      ['E10', 'ai', '/app/accounts/1/console/ai', ['规则', '调用审计'], 'e10-ai.png'],
      ['E11', 'settings', '/app/accounts/1/console/settings', ['模型设置'], 'e11-settings.png'],
    ];

    for (const [id, label, route, needles, shotName] of pageChecks) {
      await step(id, `${label} 页面断言`, async () => {
        const ready = await open(route);
        await sleep(700);
        const text = await cdp.innerText('#app');
        await shot(shotName);
        const checks = needles.map((n) => [n, text.includes(n)]);
        const ok = ready.ok && checks.every(([, v]) => v);
        return {
          status: ok ? 'pass' : 'fail',
          evidence: `导航 ${BASE.ui}${route} → #app ${text.length} 字符（${ready.elapsedMs}ms）\n`
            + checks.map(([n, v]) => `含「${n}」=${v}`).join('，') + '\n'
            + `截图 output/screenshots/${shotName}`,
        };
      });
    }

    // ---------------- e12 AI 回复会话
    await step('E12', 'ai-reply 会话（AI 回复可见）', async () => {
      const convId = state.a5ConversationId;
      const reply = state.a5Reply;
      if (!convId) {
        return {
          status: 'warn',
          evidence: 'A5 未产出真实模型回复会话，无 e12 专用会话；'
            + '改用 e10（AI 托管页）与 e3（会话页）作为替代证据，未伪造截图。',
        };
      }
      const ready = await open(`/app/accounts/1/conversations/${convId}`);
      await sleep(800);
      const text = await cdp.innerText('#app');
      await shot('e12-ai-reply.png');
      const needle = String(reply ?? '').slice(0, 8);
      const found = needle ? text.includes(needle) : false;
      return {
        status: ready.ok && found ? 'pass' : 'warn',
        evidence: `导航 /app/accounts/1/conversations/${convId} → #app ${text.length} 字符\n`
          + `页面含模型回复前缀 ${JSON.stringify(needle)}=${found}\n`
          + `截图 output/screenshots/e12-ai-reply.png`,
      };
    });

    // ---------------- 浏览器控制台异常汇总
    const errors = classifyErrors(cdp);
    if (errors.uncaught.length) {
      state.observations.push(`浏览器未捕获异常 ${errors.uncaught.length} 条：${errors.uncaught[0]}`);
    }
    if (errors.consoleErrors.length) {
      state.observations.push(`浏览器 console error ${errors.consoleErrors.length} 条：${errors.consoleErrors[0]}`);
    }
    if (errors.httpErrors.length) {
      state.observations.push(
        `浏览器请求 4xx/5xx ${errors.httpErrors.length} 条：`
        + errors.httpErrors.map((item) => `${item.status} ${item.url}`).slice(0, 5).join(' | '),
      );
    }
    fs.writeFileSync(
      path.join(OUT.logs, `e2e-${RUN_ID}-browser-errors.json`),
      JSON.stringify({
        uncaught: errors.uncaught,
        consoleErrors: errors.consoleErrors,
        consoleErrorEntries: errors.consoleErrorEntries,
        httpErrors: errors.httpErrors,
      }, null, 2),
      'utf8',
    );
    log.info(
      `浏览器异常：uncaught=${errors.uncaught.length} consoleErrors=${errors.consoleErrors.length} `
      + `httpErrors=${errors.httpErrors.length}`,
    );
  } finally {
    cdp.close();
  }
}

// --------------------------------------------------------------------- 附加观察（只读）
// 这些不属于验收清单编号，但会影响「浏览器无未捕获异常」这一门禁，必须如实记录。
// 2026-12-12 验收的三个缺陷（未知子路径 200、attachments 不是数组、sender
// `[object Object]`）已修；这里正向复核，回归时重新变成 observation。
async function collectObservations() {
  // 1) 未知 /api/v1 路径必须 404 {error:'Not found'}
  const bogusPath = '/api/v1/accounts/1/conversations/1/does-not-exist';
  const bogus = await get(BASE.adapter + bogusPath);
  if (bogus.status !== 404 || String(jsonOf(bogus)?.error ?? '') !== 'Not found') {
    state.observations.push(
      `Chatwoot 兼容层未知子路径未按契约 404：GET ${bogusPath} → ${bogus.status} `
      + `${truncate(bogus.text, 60)}（期望 404 {"error":"Not found"}）`,
    );
  } else {
    log.info(`观察 1/4 OK：GET ${bogusPath} → 404 {"error":"Not found"}`);
  }

  // 2) attachments 端点必须是 Chatwoot 形状 {meta:{total_count}, payload:[...]}
  //    （前端 fetchAllAttachments 取 data.payload 再展开，payload 必须是数组）
  const convId = state.c3ConversationId ?? state.conversations[0]?.id;
  if (convId) {
    const att = await get(`${convUrl()}/${convId}/attachments`);
    const body = String(att.text ?? '').trim();
    const payload = jsonOf(att)?.payload;
    if (att.status !== 200 || !Array.isArray(payload)) {
      state.observations.push(
        `会话附件端点形状不符：GET /api/v1/accounts/1/conversations/${convId}/attachments`
        + ` → ${att.status} ${truncate(body, 80)}（期望 200 {meta:{total_count},payload:[]}）`
        + '；前端 store SET_ALL_ATTACHMENTS 会抛 "data is not iterable"',
      );
    } else {
      log.info(
        `观察 2/4 OK：GET .../conversations/${convId}/attachments → 200 `
        + `{meta:{total_count:${jsonOf(att)?.meta?.total_count ?? 0}},payload:[${payload.length}]}`,
      );
    }
  }

  // 3) 入站消息 sender 映射
  if (convId) {
    const msgs = jsonOf(await fetchMessages(convId))?.payload ?? [];
    const inbound = msgs.find((m) => m.message_type === 0);
    const senderName = String(inbound?.sender?.name ?? '');
    const identifier = String(inbound?.sender?.identifier ?? '');
    if (!inbound || senderName.includes('[object Object]') || identifier.includes('[object Object]') || !senderName) {
      state.observations.push(
        `入站消息 sender 映射缺陷：conversation ${convId} 的 inbound message.sender.name=`
        + `"${senderName}"、identifier="${identifier}"（期望真实字符串）`,
      );
    } else {
      log.info(`观察 3/4 OK：inbound sender.name=${JSON.stringify(senderName)} identifier=${JSON.stringify(identifier)}`);
    }
  }

  // 4) 本栈 AI 规则的自动回复（不是外部 agent）
  const autoReplies = peerTexts().filter((e) => AI_AUTO_REPLY_ECHO.test(e.text.trim()));
  if (autoReplies.length) {
    state.observations.push(
      `环境：对端日志出现 ${autoReplies.length} 条本栈 AI 规则（mode=auto + 真实模型）自动回复`
      + `（如「${truncate(autoReplies[autoReplies.length - 1].text, 40)}」）；`
      + '断言已排除该流量，但它会覆盖会话 last message。',
    );
  }
}

// --------------------------------------------------------------------- 服务探测
async function probeServices() {
  const services = {};
  const probes = [
    ['allbot', `${BASE.allbot}/api/health`],
    ['skybot', `${BASE.kit}/healthz`],
    ['adapter', `${BASE.adapter}/api/console/status`],
    ['ui', `${BASE.ui}/app/accounts/1/dashboard`],
  ];
  for (const [name, url] of probes) {
    const res = await request('GET', url, { timeoutMs: 15000 });
    services[name] = {
      url,
      status: res.status,
      ok: res.ok,
      elapsedMs: res.elapsedMs,
      error: res.error ?? null,
    };
  }
  return services;
}

// --------------------------------------------------------------------- 报告
const GROUP_TITLES = {
  S: 'S 服务级',
  C: 'C Chatwoot 原生链路',
  CH: 'CH 渠道页（L-B）',
  L: 'L SkyBot 六功能',
  A: 'A AI 托管',
  E: 'E 浏览器与截图',
};

function summarize() {
  const summary = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const item of results) summary[item.status] = (summary[item.status] ?? 0) + 1;
  summary.total = results.length;
  return summary;
}

function buildLimitations() {
  const limitations = [
    `渠道分级：20 条平台渠道中，入站真实往返由本地测试通道 ${INBOUND_CHANNEL_ID}/${INBOUND_ACCOUNT_ID} 承担`
      + '（该通道不在 Web 渠道目录展示）；目录里的 http 因此记 L-A（仅 API）。其余 19 条为 L-B（目录正确、可发起登录流、可取消、错误码与文案可读）；'
      + '本次未做 L-C（真实平台凭据扫码/表单绑定后收发），因无各平台账号与公网回调。',
    'S6 未做破坏性停机（避免影响其他并行 agent 与用户已有 8788 实例），改为「注入上游 4xx → 复检 status 仍 reachable」的只读验证。',
    'L8 未测试「停 kit → 503 SKYBOT_UNREACHABLE」分支（停 kit 会波及其他 agent），改为验证未知路由 404 归一化。',
    '知识库引擎数=0（SkyBot 插件运行时已连接但未安装知识库引擎如 LangRAG），因此知识库新建被禁用、检索不可用，属外部依赖未满足，页面提示正确即记通过。',
    'box_script 定时任务依赖 Box 运行时；trigger 若失败按实际错误记录（可能为 box_unavailable），不伪造成功。',
    'A8/A5 真实模型依赖 runtime/console.json 中的 baseUrl/model/apiKey；apiKey 只写不读，全程未打印。',
    'C3 的「页面回复」通过 Chatwoot 兼容层 POST /messages 触发（等价页面发送），浏览器侧仅验证渲染与可见性，未做真实键入点击发送。',
    '对端日志里的「已收到入站编号 …」不是外部 agent，而是本栈 AI 规则（mode=auto + 真实模型）的自动回复。'
      + '对端断言已排除这类自动回复；会话归属改用事件里的 conversation_id 与逐条消息反查，不依赖 summary 的最后一条消息。',
  ];
  if (skipRealModel) limitations.push('本轮使用 --skip-real-model，A5 真实模型调用被跳过（规则已恢复为原 provider=openai，未验证真实回复）。');
  if (skipBrowser) limitations.push('本轮使用 --skip-browser，E1–E12/C5/CH6 浏览器断言与截图未执行。');
  return limitations;
}

function writeReports({ services, startedAt, finishedAt }) {
  const git = gitInfo();
  const summary = summarize();
  const date = isoDate();
  // 同一天多次跑 e2e 不能互相覆盖证据：每次额外落一份带 runId 的副本，
  // 同时更新不带 runId 的“最新”文件供报告引用。
  const jsonPath = path.join(OUT.reports, `unified-console-verification-${date}.json`);
  const mdPath = path.join(OUT.reports, `unified-console-verification-${date}.md`);
  const runJsonPath = path.join(OUT.reports, `unified-console-verification-${date}-${RUN_ID}.json`);
  const runMdPath = path.join(OUT.reports, `unified-console-verification-${date}-${RUN_ID}.md`);

  const payload = {
    date,
    generatedAt: new Date().toISOString(),
    runId: RUN_ID,
    branch: git.branch,
    commit: git.commit,
    baseUrls: {
      allbot: BASE.allbot,
      skybot: BASE.kit,
      adapter: BASE.adapter,
      ui: BASE.ui,
      inbound: BASE.inbound,
      peerLog: BASE.peerLog,
      cdpPort: BASE.cdpPort,
    },
    services,
    summary,
    results,
    limitations: buildLimitations(),
    observations: [...new Set(state.observations)],
    screenshots: state.screenshots,
    logs: [
      path.relative(ROOT, LOG_PATH).replace(/\\/g, '/'),
      `logs/e2e-${RUN_ID}-browser-errors.json`,
    ],
    durationMs: finishedAt - startedAt,
  };
  const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(runJsonPath, jsonText, 'utf8');
  fs.writeFileSync(jsonPath, jsonText, 'utf8');

  const icon = { pass: '✅', fail: '❌', warn: '⚠️', skip: '⏭️' };
  const lines = [];
  lines.push(`# 统一控制台验收报告（${date}）`);
  lines.push('');
  lines.push(`- 生成时间：${payload.generatedAt}（耗时 ${(payload.durationMs / 1000).toFixed(1)}s）`);
  lines.push(`- 分支 / 提交：\`${git.branch ?? '?'}\` / \`${(git.commit ?? '').slice(0, 12)}\``);
  lines.push(`- 执行命令：\`node tests/e2e/run.mjs${skipRealModel ? ' --skip-real-model' : ''}${skipBrowser ? ' --skip-browser' : ''}${only ? ` --only=${only.join(',')}` : ''}\``);
  lines.push('');
  lines.push('## 汇总');
  lines.push('');
  lines.push(`| 通过 | 失败 | 警告 | 跳过 | 合计 |`);
  lines.push(`|---|---|---|---|---|`);
  lines.push(`| ${summary.pass} | ${summary.fail} | ${summary.warn} | ${summary.skip ?? 0} | ${summary.total} |`);
  lines.push('');
  lines.push('## 服务基线');
  lines.push('');
  lines.push('| 服务 | 地址 | HTTP | 用时 |');
  lines.push('|---|---|---|---|');
  for (const [name, info] of Object.entries(services)) {
    lines.push(`| ${name} | ${info.url} | ${info.status || `ERR ${info.error ?? ''}`} | ${info.elapsedMs}ms |`);
  }
  lines.push('');

  // 渠道分级必须逐条明确：L-A 只有 http，L-B 覆盖其余 19 条，L-C 本次未做。
  lines.push('## 渠道分级覆盖（L-A / L-B / L-C）');
  lines.push('');
  lines.push('| 级别 | 含义 | 覆盖 | 本次证据 |');
  lines.push('|---|---|---|---|');
  lines.push('| **L-A 真实往返** | 入站 → 收件箱 → 页面回复 → 对端收到 | `http`（local） | C3（页面回复→8791）、C4（入站→events→会话）、E3 截图 |');
  lines.push('| **L-B 流程可执行** | 目录正确、可发起登录流、可轮询/取消、错误码与文案可读 | 其余 19 条 | CH1–CH7、e4/e5 截图 |');
  lines.push('| **L-C 真实平台** | 真实凭据扫码/表单绑定并收发 | 无 | ❌ 本次未做（无各平台账号与公网回调） |');
  lines.push('');
  if (state.channels.length) {
    lines.push('| # | 渠道 id | 名称 | 登录方式 | 级别 | 说明 |');
    lines.push('|---|---|---|---|---|---|');
    state.channels.forEach((channel, index) => {
      const isA = channel.id === 'http';
      const level = isA ? 'L-A' : 'L-B';
      const note = isA
        ? `入站/出站真实往返已验证（本地测试通道 ${INBOUND_CHANNEL_ID}）`
        : (channel.webVisible === false ? '仅 API，目录与错误归一已验证' : '目录/登录流/取消已验证，未接真实平台凭据');
      lines.push(`| ${index + 1} | \`${channel.id}\` | ${channel.label} | ${channel.loginKind} | ${level} | ${note} |`);
    });
    lines.push('');
  }

  for (const group of Object.keys(GROUP_TITLES)) {
    const items = results.filter((r) => groupOf(r.id) === group);
    if (!items.length) continue;
    lines.push(`## ${GROUP_TITLES[group]}`);
    lines.push('');
    lines.push('| 编号 | 结果 | 检查项 | 证据（命令 / 实际输出） |');
    lines.push('|---|---|---|---|');
    for (const item of items) {
      const evidence = String(item.evidence ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
      lines.push(`| ${item.id} | ${icon[item.status] ?? item.status} | ${item.title} | ${evidence} |`);
    }
    lines.push('');
  }

  const problems = results.filter((r) => r.status === 'fail' || r.status === 'warn');
  lines.push('## 失败 / 警告详情');
  lines.push('');
  if (!problems.length) {
    lines.push('无。');
  } else {
    for (const item of problems) {
      lines.push(`### ${item.id} ${icon[item.status]} ${item.title}`);
      lines.push('');
      lines.push('```text');
      lines.push(String(item.evidence ?? '').trim());
      lines.push('```');
      lines.push('');
    }
  }

  lines.push('## 截图');
  lines.push('');
  if (!state.screenshots.length) lines.push('本轮未产出截图（--skip-browser 或 CDP 不可用）。');
  for (const shotPath of state.screenshots) lines.push(`- \`${shotPath}\``);
  lines.push('');

  lines.push('## 局限与口径');
  lines.push('');
  for (const item of buildLimitations()) lines.push(`- ${item}`);
  lines.push('');

  if (payload.observations.length) {
    lines.push('## 观察项（不阻塞，但建议 lead 分派）');
    lines.push('');
    for (const item of payload.observations) lines.push(`- ${item}`);
    lines.push('');
  }

  lines.push('## 日志');
  lines.push('');
  for (const item of payload.logs) lines.push(`- \`${item}\``);
  lines.push('');

  const mdText = `${lines.join('\n')}\n`;
  fs.writeFileSync(runMdPath, mdText, 'utf8');
  fs.writeFileSync(mdPath, mdText, 'utf8');
  return { jsonPath, mdPath, runJsonPath, runMdPath, summary };
}

// --------------------------------------------------------------------- 主流程
const startedAt = Date.now();
log.info(`E2E 开始 runId=${RUN_ID}`);
log.info(`base: allbot=${BASE.allbot} kit=${BASE.kit} adapter=${BASE.adapter} ui=${BASE.ui} inbound=${BASE.inbound}`);
log.info(`flags: skip-real-model=${skipRealModel} skip-browser=${skipBrowser} only=${only?.join(',') ?? 'all'}`);

const services = await probeServices();
log.info(`服务探测：${JSON.stringify(services)}`);

try {
  await phaseS();
  await phaseC();
  await phaseCH();
  await phaseL();
  await phaseA();
  if (!skipBrowser) {
    await phaseBrowser();
  } else {
    log.warn('--skip-browser：跳过 E/C5/CH6');
  }
} catch (error) {
  log.error(`主流程异常：${error?.stack ?? error}`);
} finally {
  // 兜底恢复任务要求的状态（mode=auto + provider=openai），避免污染环境
  try {
    const restored = await putBinding(restorePatch());
    log.info(`兜底恢复规则：${restored.res.status} mode=${restored.rule?.mode} provider=${restored.rule?.provider}`);
  } catch (error) {
    log.error(`兜底恢复失败：${error?.message ?? error}`);
  }
  log.flush();
}

try {
  await collectObservations();
} catch (error) {
  log.warn(`附加观察采集失败：${error?.message ?? error}`);
}

const finishedAt = Date.now();
const { jsonPath, mdPath, runJsonPath, runMdPath, summary } = writeReports({ services, startedAt, finishedAt });

console.log('');
console.log('================ 汇总 ================');
console.log(`pass=${summary.pass} fail=${summary.fail} warn=${summary.warn} skip=${summary.skip ?? 0} total=${summary.total}`);
console.log(`JSON  ${jsonPath}`);
console.log(`MD    ${mdPath}`);
console.log(`本run JSON ${runJsonPath}`);
console.log(`本run MD   ${runMdPath}`);
console.log(`日志  ${LOG_PATH}`);
const failed = results.filter((r) => r.status === 'fail').map((r) => r.id);
if (failed.length) console.log(`失败项：${failed.join(', ')}`);

process.exitCode = summary.fail > 0 ? 1 : 0;
