import test from 'node:test';
import assert from 'node:assert/strict';

import { createHub } from '../../core/index.js';
import { checkChannels } from '../../shared/conformance.js';
import { createTaobaoMerchantProviders, orderToDraft } from '../index.js';
import {
  createTaobaoMerchantClient,
  formatTopTime,
  parseTopTime,
  signTopParams,
} from '../src/client.js';
import { createFakeTaobaoMerchantFetch, sampleTrade } from './fake-taobao-merchant.mjs';

const ACCOUNT_ID = 'taobao-merchant-main';
const FIXED_NOW = Date.parse('2026-12-16T02:05:00.000Z');

function makeAccount(overrides = {}) {
  return {
    id: ACCOUNT_ID,
    appKey: 'app-key-1',
    appSecret: 'app-secret-1',
    sessionKey: 'session-key-1',
    sellerNick: '测试店铺',
    gateway: 'https://eco.taobao.com/router/rest',
    ...overrides,
  };
}

function setup({ account = {}, state = {}, providerDeps = {}, fetchImpl = null } = {}) {
  const fakeFetch = fetchImpl ?? createFakeTaobaoMerchantFetch(state);
  const provider = createTaobaoMerchantProviders(
    { accounts: [makeAccount(account)] },
    {
      fetchImpl: fakeFetch,
      now: () => FIXED_NOW,
      pollIntervalMs: 10,
      retryDelayMs: 10,
      lookbackMinutes: 1,
      overlapMs: 1000,
      windowMinutes: 30,
      ...providerDeps,
    },
  )[0];
  const hub = createHub();
  hub.register(provider);
  const messages = [];
  hub.onMessage((item) => messages.push(item));
  return { provider, hub, messages, fetchImpl: fakeFetch };
}

async function waitFor(predicate, timeout = 1500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('taobao_merchant：零账号也注册，声明官方只读渠道元数据', () => {
  const [provider] = createTaobaoMerchantProviders({ accounts: [] });
  assert.equal(provider.id, 'taobao_merchant');
  assert.equal(provider.label, '淘宝商家');
  assert.equal(provider.platform, '淘宝');
  assert.equal(provider.way, 'official');
  assert.equal(provider.status, 'implemented');
  assert.equal(provider.risk, 'none');
  assert.equal(provider.login.kind, 'credentials');
  assert.deepEqual(provider.accounts.listAccountIds(), []);
  assert.deepEqual(provider.capabilities.segments, { receive: ['card', 'unsupported'], send: [] });
  assert.deepEqual(checkChannels([provider]), []);
});

test('taobao_merchant：TOP 签名与 GMT+8 时间格式化符合官方规则', () => {
  const params = {
    method: 'taobao.shop.get',
    app_key: 'app-key-1',
    session: 'session-key-1',
    timestamp: '2026-12-16 10:05:00',
    format: 'json',
    v: '2.0',
    sign_method: 'md5',
    fields: 'sid,nick,title',
    empty: '',
  };
  const md5 = signTopParams(params, 'app-secret-1', 'md5');
  assert.match(md5, /^[0-9A-F]{32}$/);
  const hmac = signTopParams(params, 'app-secret-1', 'hmac');
  assert.match(hmac, /^[0-9A-F]{32}$/);
  assert.notEqual(md5, hmac);
  assert.throws(() => signTopParams(params, 'x', 'unknown'), /不支持的签名方式/);

  assert.equal(formatTopTime(Date.parse('2026-12-16T02:05:00.000Z')), '2026-12-16 10:05:00');
  assert.equal(parseTopTime('2026-12-16 10:00:00'), '2026-12-16T02:00:00.000Z');
  assert.equal(parseTopTime('2026-12-16T02:00:00.000Z'), '2026-12-16T02:00:00.000Z');
  assert.equal(parseTopTime('bad'), undefined);
});

test('taobao_merchant：客户端签名请求店铺信息并解析响应', async () => {
  const fakeFetch = createFakeTaobaoMerchantFetch();
  const client = createTaobaoMerchantClient({
    account: makeAccount(),
    fetchImpl: fakeFetch,
    now: () => FIXED_NOW,
  });
  const shop = await client.shopGet();
  assert.equal(shop.title, '测试店铺');
  const call = fakeFetch.callsTo('taobao.shop.get')[0];
  assert.equal(call.url.href, 'https://eco.taobao.com/router/rest');
  assert.equal(call.params.app_key, 'app-key-1');
  assert.equal(call.params.session, 'session-key-1');
  assert.equal(call.params.format, 'json');
  assert.equal(call.params.v, '2.0');
  assert.equal(call.params.sign_method, 'md5');
  assert.equal(call.params.timestamp, '2026-12-16 10:05:00');
  assert.equal(call.params.nick, '测试店铺');
  assert.match(call.params.sign, /^[0-9A-F]{32}$/);
});

test('taobao_merchant：无效会话错误标记 authFailed', async () => {
  const fakeFetch = createFakeTaobaoMerchantFetch();
  fakeFetch.state.shopError = { code: '25', msg: 'Invalid session', sub_code: 'isv.invalid-session' };
  const client = createTaobaoMerchantClient({
    account: makeAccount(),
    fetchImpl: fakeFetch,
    now: () => FIXED_NOW,
  });
  await assert.rejects(
    () => client.shopGet(),
    (error) => error.name === 'TaobaoApiError' && error.authFailed === true && String(error.code) === '25',
  );
});

test('taobao_merchant：账号表单绑定探测店铺并返回配置补丁', async () => {
  const { provider, fetchImpl } = setup();
  assert.deepEqual(provider.accounts.configPath(), ['taobaoMerchant', 'accounts']);

  const flow = provider.accounts.login.start();
  assert.equal(flow.kind, 'form');
  for (const name of ['appKey', 'appSecret', 'sessionKey', 'sellerNick', 'gateway']) {
    assert.ok(flow.fields.some((field) => field.name === name), `缺少字段 ${name}`);
  }
  const submitted = await provider.accounts.login.submit(flow.flowId, {
    appKey: 'app-key-1',
    appSecret: 'app-secret-1',
    sessionKey: 'session-key-1',
    sellerNick: '测试店铺',
  });
  assert.equal(submitted.state, 'success', submitted.message);
  assert.deepEqual(submitted.result.config.path, ['taobaoMerchant', 'accounts']);
  assert.equal(submitted.result.config.account.id, 'taobao-merchant-appkey1');
  assert.equal(submitted.result.config.account.appSecret, 'app-secret-1');
  assert.equal(submitted.result.config.account.sessionKey, 'session-key-1');
  assert.equal(submitted.result.config.account.label, '测试店铺');
  assert.ok(fetchImpl.callsTo('taobao.shop.get').length >= 1);

  const relogin = provider.accounts.login.start({ accountId: ACCOUNT_ID });
  const reloginResult = await provider.accounts.login.submit(relogin.flowId, {});
  assert.equal(reloginResult.state, 'success', reloginResult.message);
  assert.equal(reloginResult.result.config.account.id, ACCOUNT_ID);
  assert.equal(reloginResult.result.config.account.appSecret, 'app-secret-1');
});

test('taobao_merchant：账号状态探测 online / expired / 缺凭据', async () => {
  const { provider } = setup();
  const online = await provider.accounts.status(ACCOUNT_ID);
  assert.equal(online.state, 'online');
  assert.match(online.detail, /测试店铺/);
  assert.doesNotMatch(online.detail, /app-secret-1|session-key-1/);

  const wrongSession = setup({ account: { sessionKey: 'wrong-session' } });
  const expired = await wrongSession.provider.accounts.status(ACCOUNT_ID);
  assert.equal(expired.state, 'expired');
  assert.match(expired.detail, /Invalid session/);

  const missing = setup({ account: { appKey: '', appSecret: '', sessionKey: '' } });
  const missingStatus = await missing.provider.accounts.status(ACCOUNT_ID);
  assert.equal(missingStatus.state, 'expired');
  assert.match(missingStatus.detail, /appKey/);
});

test('taobao_merchant：订单增量轮询映射为 AMS system card 消息', async () => {
  const trade = sampleTrade();
  const { hub, messages, fetchImpl } = setup({ state: { trades: [trade] } });
  const result = hub.startChannel('taobao_merchant', ACCOUNT_ID);
  await waitFor(() => messages.length === 1);

  const message = messages[0];
  assert.equal(message.channel, 'taobao_merchant');
  assert.equal(message.messageId, '1234567890:2026-12-16 10:00:00');
  assert.equal(message.messageType, 'dm');
  assert.equal(message.sessionId, 'open-uid-9');
  assert.equal(message.direction, 'system');
  assert.equal(message.isSelf, false);
  assert.equal(message.sender.id, 'open-uid-9');
  assert.equal(message.sender.name, '买家甲');
  assert.equal(message.timestamp, '2026-12-16T02:00:00.000Z');
  assert.equal(message.segments[0].type, 'card');
  assert.match(message.segments[0].fallbackText, /淘宝订单 1234567890/);
  assert.match(message.messageStr, /等待卖家发货/);
  assert.match(message.messageStr, /¥199\.00/);
  const fieldsBlock = message.segments[0].blocks.find((block) => block.type === 'fields');
  const fieldMap = Object.fromEntries(fieldsBlock.fields.map((field) => [field.label, field.value]));
  assert.equal(fieldMap['订单号'], '1234567890');
  assert.equal(fieldMap['状态'], '等待卖家发货');
  assert.equal(fieldMap['商品'], '测试商品 x1 ¥199.00');
  assert.equal(fieldMap['运单号'], '顺丰速运 SF123456');

  const call = fetchImpl.callsTo('taobao.trades.sold.increment.get')[0];
  assert.equal(call.params.start_modified, '2026-12-16 10:03:59');
  assert.equal(call.params.end_modified, '2026-12-16 10:05:00');
  assert.equal(call.params.page_no, '1');
  assert.equal(call.params.page_size, '50');

  hub.stopChannel('taobao_merchant', ACCOUNT_ID);
  await result.promise;
});

test('taobao_merchant：重复轮询由 messageId 去重，modified 变化产生新消息', async () => {
  const { hub, messages, fetchImpl } = setup({ state: { trades: [sampleTrade()] } });
  const result = hub.startChannel('taobao_merchant', ACCOUNT_ID);
  await waitFor(() => messages.length === 1);
  await waitFor(() => fetchImpl.callsTo('taobao.trades.sold.increment.get').length >= 3);
  assert.equal(messages.length, 1, '同一订单快照重复轮询不应重复入库');

  fetchImpl.state.trades = [sampleTrade({
    status: 'TRADE_FINISHED',
    modified: '2026-12-16 10:01:00',
  })];
  await waitFor(() => messages.length === 2);
  assert.equal(messages[1].messageId, '1234567890:2026-12-16 10:01:00');
  assert.match(messages[1].messageStr, /交易成功/);

  hub.stopChannel('taobao_merchant', ACCOUNT_ID);
  await result.promise;
});

test('taobao_merchant：多个 30 分钟窗口分页拉取并遍历下一页', async () => {
  const page1 = [sampleTrade({ tid: '111', modified: '2026-12-16 09:10:00' })];
  const page2 = [sampleTrade({ tid: '222', modified: '2026-12-16 09:20:00' })];
  const { hub, messages, fetchImpl } = setup({
    state: { incrementPages: [page1, page2] },
    providerDeps: { lookbackMinutes: 60, windowMinutes: 30 },
  });
  const result = hub.startChannel('taobao_merchant', ACCOUNT_ID);
  await waitFor(() => messages.length === 2);
  const calls = fetchImpl.callsTo('taobao.trades.sold.increment.get');
  assert.ok(calls.length >= 2);
  assert.ok(calls.every((call) => call.params.start_modified && call.params.end_modified));
  assert.deepEqual(messages.map((item) => item.messageId).sort(), [
    '111:2026-12-16 09:10:00',
    '222:2026-12-16 09:20:00',
  ]);
  hub.stopChannel('taobao_merchant', ACCOUNT_ID);
  await result.promise;
});

test('taobao_merchant：启动前 abort 不发起请求；缺凭据启动明确报错', async () => {
  const { provider, fetchImpl } = setup();
  const controller = new AbortController();
  controller.abort();
  await provider.inbound.start(ACCOUNT_ID, () => {}, controller.signal);
  assert.equal(fetchImpl.calls.length, 0);

  const missing = setup({ account: { appKey: '', appSecret: '', sessionKey: '' } });
  await assert.rejects(
    () => missing.provider.inbound.start(ACCOUNT_ID, () => {}, new AbortController().signal),
    /缺少 appKey/,
  );
});

test('taobao_merchant：出站明确拒绝，不伪造买家私信发送', async () => {
  const { provider, fetchImpl } = setup();
  const sent = await provider.outbound.send(ACCOUNT_ID, { id: 'open-uid-9', messageType: 'dm' }, {
    segments: [{ type: 'text', text: '你好' }],
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(sent.retryable, false);
  assert.match(sent.error, /未开放买家私信/);
  const text = await provider.outbound.sendText(ACCOUNT_ID, { id: 'open-uid-9' }, { text: '你好' });
  assert.equal(text.ok, false);
  assert.equal(text.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(fetchImpl.calls.length, 0);
});

test('taobao_merchant：orderToDraft 对缺 tid 拒收，无 modified 时退回 tid', () => {
  assert.equal(orderToDraft({ status: 'WAIT_BUYER_PAY' }), null);
  const draft = orderToDraft({
    tid: '999',
    status: 'WAIT_BUYER_PAY',
    created: '2026-12-16 08:00:00',
    orders: { order: [] },
  });
  assert.equal(draft.messageId, '999');
  assert.equal(draft.sessionId, 'order:999');
  assert.equal(draft.sender.id, 'taobao-order');
  assert.equal(draft.timestamp, '2026-12-16T00:00:00.000Z');
  assert.equal(draft.segments[0].title, '淘宝订单');
});
