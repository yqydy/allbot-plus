import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireDbLock, assemble, main, parseArgs, releaseDbLock, renderPlatforms, renderDoctor } from '../index.js';
import { openStore } from '../../store-sqlite/index.js';

const EXAMPLE_CONFIG_PATH = new URL('../../../allbot.config.example.json', import.meta.url);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function readExampleConfig() {
  return JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
}

test('数据库锁：同一 allbot.db 只允许一个 serve', () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'db-lock-test-'));
  const dbPath = join(dir, 'allbot.db');
  try {
    const first = acquireDbLock(dbPath);
    assert.equal(first.ok, true);
    const second = acquireDbLock(dbPath);
    assert.equal(second.ok, false);
    assert.match(second.error, /占用/);
    releaseDbLock(first);
    const third = acquireDbLock(dbPath);
    assert.equal(third.ok, true);
    releaseDbLock(third);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assemble：样例配置注册 21 个渠道', () => {
  const { hub } = assemble(readExampleConfig());
  const ids = hub.channels().map((channel) => channel.id).sort();

  assert.deepEqual(ids, [
    'bilibili', 'dingtalk', 'douyin', 'feishu',
    'http', 'jd', 'kook',
    'onebot', 'openim', 'qqbot', 'taobao', 'taobao_merchant',
    'wechat_ipad', 'wechat_selkies', 'wecom', 'wecom_aibot', 'wecom_kf', 'weibo', 'weibo_web', 'xhs', 'xianyu',
  ]);
});

test('assemble：空配置仍注册 20 个可接入渠道与 planned 登记表', () => {
  const { hub } = assemble({});
  const channels = hub.channels();

  assert.equal(channels.length, 20);
  assert.equal(channels.filter((channel) => channel.status === 'implemented').length, 20);
  assert.equal(channels.filter((channel) => channel.status === 'planned').length, 0);
  assert.equal(channels.filter((channel) => channel.status === 'unavailable').length, 0);
  // 零配置也要出现在渠道目录：左侧「渠道」栏渲染的是 hub.channels()，不按账号过滤。
  const ipad = channels.find((channel) => channel.id === 'wechat_ipad');
  assert.ok(ipad, 'wechat_ipad 应在零配置渠道目录中');
  assert.equal(ipad.label, '微信ipad');
  const selkies = channels.find((channel) => channel.id === 'wechat_selkies');
  assert.ok(selkies, 'wechat_selkies 应在零配置渠道目录中');
  assert.equal(selkies.label, '微信桌面版（Selkies）');
});

test('assemble：外部 HTTP 渠道通过配置进入注册表且保留独立账号', () => {
  const config = readExampleConfig();
  config.http.channels = [{
    id: 'x-order-service',
    accounts: [{ id: 'shop', token: 'test-token' }],
    capabilities: { extensions: { send: ['x-order.id'] } },
  }];
  const { hub, providers } = assemble(config);
  const external = hub.channels().find((channel) => channel.id === 'x-order-service');
  assert.deepEqual(external.capabilities.extensions.send, ['x-order.id']);
  assert.deepEqual(providers.find((provider) => provider.id === external.id).accounts.listAccountIds(), ['shop']);
  assert.ok(hub.channels().some((channel) => channel.id === 'http'));
  assert.throws(() => assemble({ http: { channels: [{ id: 'x-untokened', accounts: [{ id: 'shop' }] }] } }), /token/);
});

test('platforms --json：输出 21 条完整自描述', () => {
  const { hub } = assemble(readExampleConfig());
  const payload = JSON.parse(renderPlatforms(hub.channels(), { json: true }));

  assert.equal(payload.length, 21);
  for (const channel of payload) {
    for (const key of ['id', 'label', 'platform', 'way', 'status', 'risk', 'login', 'capabilities', 'source']) {
      assert.ok(key in channel, `${channel.id} 缺少字段 ${key}`);
    }
  }
});

test('doctor：文本输出渠道数、按方式与风险清单', () => {
  const { hub } = assemble(readExampleConfig());
  const output = renderDoctor(hub.channels());

  assert.ok(output.includes('已装配渠道: 21（实现 21 / planned 0 / unavailable 0）'), output);
  assert.ok(output.includes('按方式: {"official":9,"protocol":4,"cli":5,"automation":2,"webhook":1}'), output);
  assert.ok(
    output.includes('已实现里的高风险渠道: xianyu, taobao, xhs, jd, douyin, onebot, bilibili, weibo_web, wechat_ipad, wechat_selkies'),
    output,
  );
  // 现在没有未实现渠道，这两行不应出现
  assert.equal(output.includes('尚未实现的高风险渠道'), false, output);
  assert.equal(output.includes('未实现:'), false, output);
});

test('doctor：仍有未实现渠道时照常列出（合成数据）', () => {
  const channels = [
    { id: 'demo_planned', label: '示例计划', way: 'protocol', status: 'planned', risk: 'high' },
    { id: 'demo_unavailable', label: '示例不可用', way: 'official', status: 'unavailable', risk: 'none' },
  ];
  const output = renderDoctor(channels);

  assert.ok(output.includes('已装配渠道: 2（实现 0 / planned 1 / unavailable 1）'), output);
  assert.ok(output.includes('尚未实现的高风险渠道: demo_planned'), output);
  assert.ok(output.includes('未实现: demo_unavailable(unavailable), demo_planned(planned)'), output);
});

test('doctor --json：结构正确', () => {
  const { hub } = assemble(readExampleConfig());
  const payload = JSON.parse(renderDoctor(hub.channels(), { json: true }));

  assert.equal(payload.total, 21);
  assert.equal(payload.implemented, 21);
  assert.equal(payload.planned, 0);
  assert.equal(payload.unavailable, 0);
  assert.deepEqual(payload.byWay, { official: 9, protocol: 4, cli: 5, automation: 2, webhook: 1 });
});

test('doctor：没有配置文件时仍能看到可接入渠道与 planned 目录', () => {
  const { hub } = assemble({});
  const output = renderDoctor(hub.channels());

  assert.ok(output.includes('已装配渠道: 20（实现 20 / planned 0 / unavailable 0）'), output);
  assert.equal(output.includes('未实现:'), false, output);
  assert.equal(output.includes('dingtalk(planned)'), false);
});

test('parseArgs：--db 解析为数据库路径', () => {
  const options = parseArgs(['listen', '--jsonl', '--db', './temp/allbot-test.db']);

  assert.equal(options.db, './temp/allbot-test.db');
  assert.equal(options.jsonl, true);
  assert.deepEqual(options.rest, ['listen']);
});

test('assemble：传入 store 时 ingest 会持久化', () => {
  const store = openStore({ path: ':memory:' });
  try {
    const { hub, providers } = assemble(readExampleConfig(), { store });
    const http = providers.find((provider) => provider.id === 'http');
    assert.ok(http);

    const result = hub.ingest(http, 'local', {
      messageId: 'cli-store-1',
      messageType: 'dm',
      sessionId: 'c-1',
      sender: { id: 'u1', name: '张三' },
      messageStr: 'hello',
      segments: [],
      media: [],
      timestamp: '2026-11-13T00:00:00.000Z',
      raw: {},
    });

    assert.equal(result.ok, true);
    const messages = store.listMessages({ tenantId: 'default' });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].nativeId, 'cli-store-1');
  } finally {
    store.close();
  }
});

test('send：命令入队而不是直接发送', async () => {
  const dir = mkdtempSync(join(ROOT, 'temp', 'cli-send-'));
  const dbPath = join(dir, 'allbot.db');
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(readExampleConfig()));

  try {
    const io = { stdout: { write() {} }, stderr: { write() {} } };
    const code = await main([
      'send', 'http', 'local', 'dm', 'peer-1', 'hello', 'world',
      '--config', configPath,
      '--db', dbPath,
    ], io);

    assert.equal(code, 0);
    const store = openStore({ path: dbPath });
    try {
      const outbox = store.listOutbox({ tenantId: 'default' });
      assert.equal(outbox.length, 1);
      assert.equal(outbox[0].status, 'queued');
      const detail = store.getCommand({ tenantId: 'default', commandId: outbox[0].commandId });
      assert.equal(detail.command.payload.segments[0].text, 'hello world');

      const messages = store.listMessages({
        tenantId: 'default',
        conversationId: outbox[0].conversationId,
      });
      assert.equal(messages.length, 1);
      assert.equal(messages[0].direction, 'outbound');
      assert.equal(messages[0].nativeId, null);
      assert.equal(messages[0].commandId, outbox[0].commandId);
      assert.equal(messages[0].text, 'hello world');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assemble：各渠道的 reply 能力与实现一致', () => {
  const { hub } = assemble(readExampleConfig());
  const channel = (id) => hub.channels().find((item) => item.id === id);
  assert.deepEqual(channel('onebot').capabilities.reply, { quote: true, thread: false, passive: false });
  assert.deepEqual(channel('feishu').capabilities.reply, { quote: true, thread: true, passive: false });
  assert.deepEqual(channel('qqbot').capabilities.reply, { quote: false, thread: false, passive: true });
  assert.deepEqual(channel('http').capabilities.reply, { quote: true, thread: true, passive: true });
  assert.deepEqual(channel('dingtalk').capabilities.reply, { quote: false, thread: false, passive: false });
  assert.deepEqual(channel('wechat_ipad').capabilities.reply, { quote: true, thread: false, passive: false });
  assert.deepEqual(channel('dingtalk').capabilities.custom, ['dingtalk.quote.v1']);
  assert.deepEqual(channel('wechat_ipad').capabilities.custom, ['wechat-ipad.quote.v1']);
});
