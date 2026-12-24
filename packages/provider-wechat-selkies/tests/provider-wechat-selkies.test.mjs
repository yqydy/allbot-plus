// provider 装配测试：全部注入假 Docker runner / 假 HTTP 客户端，不碰真实 Docker 与网络。
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONTAINER, DEFAULT_IMAGE } from '../src/runtime-spec.js';
import { createWechatSelkiesProviders } from '../index.js';

// 1x1 透明 PNG：容器内 base64 读回的假截图。
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const LOGIN_WINDOW = { id: 3, title: '微信', rect: [820, 324, 280, 380] };

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

function runtimeConfig(overrides = {}) {
  return {
    image: DEFAULT_IMAGE,
    dataDir: 'C:\\allbot\\runtime\\wechat-selkies\\test',
    username: 'abc',
    password: 'test-password',
    ...overrides,
  };
}

function accountConfig(overrides = {}) {
  return { id: 'acc1', runtime: runtimeConfig(), ...overrides };
}

function okFetch() {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: async () => '',
    json: async () => ({}),
  });
}

// 可脚本化的假 docker runner：记录每个调用，模拟 CLI/daemon/镜像/容器状态。
function createScriptedRunner(overrides = {}) {
  const state = {
    cli: true,
    daemon: true,
    imageExists: true,
    container: null, // { running, image }
    ...overrides,
  };
  const calls = [];
  const streamCalls = [];

  function imageInspect() {
    return state.imageExists
      ? { code: 0, stdout: JSON.stringify([{ Id: 'sha256:img', Size: 1, RepoTags: [DEFAULT_IMAGE] }]), stderr: '' }
      : { code: 1, stdout: '', stderr: 'No such image' };
  }

  function containerInspect() {
    if (!state.container) return { code: 1, stdout: '', stderr: 'No such container' };
    return {
      code: 0,
      stdout: JSON.stringify([{
        Id: 'container-id',
        State: { Running: state.container.running, Status: state.container.running ? 'running' : 'exited' },
        Config: { Image: state.container.image ?? DEFAULT_IMAGE },
      }]),
      stderr: '',
    };
  }

  async function run(args) {
    calls.push({ type: 'run', args });
    const [first, second] = args;
    if (first === '--version') {
      return state.cli
        ? { code: 0, stdout: 'Docker version 29.9.2, build test', stderr: '' }
        : { code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) };
    }
    if (first === 'info') {
      return state.daemon ? { code: 0, stdout: '29.9.2\n', stderr: '' } : { code: 1, stdout: '', stderr: 'Cannot connect' };
    }
    if (first === 'image' && second === 'inspect') return imageInspect();
    if (first === 'container' && second === 'inspect') return containerInspect();
    if (first === 'exec') {
      // 容器内截图：ffmpeg 抓帧 + base64 读回；captureFails 模拟抓屏失败。
      const command = args[2];
      if (command === 'ffmpeg') {
        return state.captureFails
          ? { code: 1, stdout: '', stderr: 'Cannot open display :20' }
          : { code: 0, stdout: '', stderr: '' };
      }
      if (command === 'base64') {
        return state.captureFails
          ? { code: 1, stdout: '', stderr: 'No such file' }
          : { code: 0, stdout: `${state.base64 ?? TINY_PNG}\n`, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    }
    if (first === 'start') {
      if (state.container) state.container.running = true;
      return { code: 0, stdout: 'container-id\n', stderr: '' };
    }
    if (first === 'run') {
      state.container = { running: true, image: args[args.length - 1] };
      return { code: 0, stdout: 'new-container-id\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }

  async function stream(args, opts = {}) {
    streamCalls.push({ args });
    if (args[0] === 'pull') {
      state.imageExists = true;
      opts.onLine?.('pulled');
      return { ok: true, code: 0 };
    }
    return { ok: true, code: 0 };
  }

  return { calls, streamCalls, run, stream, state };
}

function fakeExport({ status = { key_state: { keys_ready: true } }, chats = { chats: [] }, statusError, chatsError, messages } = {}) {
  return {
    async status() {
      if (statusError) throw statusError;
      return status;
    },
    async chats() {
      if (chatsError) throw chatsError;
      return chats;
    },
    async messages(chatId, options) {
      if (typeof messages === 'function') return messages(chatId, options);
      return { messages: [] };
    },
  };
}

function fakePelorus({ windows = [{ id: 7, title: '微信' }], tree = null } = {}) {
  return {
    async listWindows() {
      return { windows };
    },
    async readTree() {
      return tree;
    },
    async invokeTool() {
      return {};
    },
    async look() {
      return {};
    },
    async click() {
      return {};
    },
    async type() {
      return {};
    },
    async key() {
      return {};
    },
  };
}

// 固定返回某个 runtime.status() 结果，避免真实 waitHealthy 的 1.5 秒等待。
function runtimeManagerWith(statusFixture, startResult = { ok: true, alreadyRunning: true }) {
  return () => ({
    async status() {
      return statusFixture;
    },
    async start() {
      return startResult;
    },
  });
}

const RUNTIME_RUNNING = {
  docker: { ok: true, daemonRunning: true },
  container: { exists: true, running: true },
  health: { ok: true },
};

function waitFor(predicate, { timeout = 2000, interval = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > timeout) {
        clearInterval(timer);
        reject(new Error('等待条件超时'));
      }
    }, interval);
    timer.unref?.();
  });
}

// ---------------------------------------------------------------------------
// 元数据 / 账号
// ---------------------------------------------------------------------------

test('metadata、能力声明与无 runtime 时零账号', () => {
  const [provider] = createWechatSelkiesProviders(
    { accounts: [] },
    { runner: createScriptedRunner(), fetchImpl: okFetch },
  );

  assert.equal(provider.id, 'wechat_selkies');
  assert.equal(provider.label, '微信桌面版（Selkies）');
  assert.equal(provider.platform, '微信');
  assert.equal(provider.way, 'automation');
  assert.equal(provider.status, 'implemented');
  assert.equal(provider.risk, 'high');
  assert.equal(provider.login.kind, 'external');
  assert.deepEqual(provider.capabilities.chatTypes, ['dm', 'group']);
  assert.deepEqual(provider.capabilities.media, { inbound: ['image'], outbound: ['image'] });
  assert.deepEqual(provider.capabilities.segments, {
    receive: ['text', 'unsupported'],
    send: ['text', 'custom', 'mention', 'image'],
  });
  assert.deepEqual(provider.capabilities.mentions, { users: true, all: false, requiresGroup: true });
  assert.deepEqual(provider.capabilities.custom, ['wechat-selkies.quote.v1']);
  assert.deepEqual(provider.capabilities.reply, { quote: true, thread: false, passive: false });

  assert.deepEqual(provider.accounts.listAccountIds(), []);
  assert.throws(() => provider.accounts.resolveAccount('missing'), /未知账号/);
  assert.deepEqual(provider.accounts.configPath(), ['wechatSelkies', 'accounts']);
});

test('describe 只暴露 baseUrl 与容器名，绝不包含密码；默认容器名带账号后缀', () => {
  const account = accountConfig({ id: 'wx-demo', runtime: runtimeConfig({ password: 'super-secret-pw' }) });
  const [provider] = createWechatSelkiesProviders(
    { accounts: [account] },
    { runner: createScriptedRunner(), fetchImpl: okFetch },
  );

  const described = provider.accounts.describe('wx-demo');
  assert.equal(described.id, 'wx-demo');
  assert.equal(described.label, 'wx-demo');
  assert.equal(described.detail.includes('super-secret-pw'), false);
  assert.match(described.detail, /http:\/\/127\.0\.0\.1:39000/);
  assert.match(described.detail, new RegExp(`${DEFAULT_CONTAINER}-wx-demo`));
});

test('显式 runtime.containerName 原样使用', () => {
  const account = accountConfig({ runtime: runtimeConfig({ containerName: 'my-custom-box' }) });
  const [provider] = createWechatSelkiesProviders(
    { accounts: [account] },
    { runner: createScriptedRunner(), fetchImpl: okFetch },
  );
  assert.match(provider.accounts.describe('acc1').detail, /my-custom-box/);
});

// ---------------------------------------------------------------------------
// 自动绑定：prepare 写入 runtime 后无需在 AllBot 登录
// ---------------------------------------------------------------------------

test('空 accounts + runtime 有密码 → 自动出现 wechat-selkies-main，status/launch 使用该 runtime', async () => {
  const seenSpecs = [];
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig({ containerName: 'auto-box', password: 'auto-pw' }), accounts: [] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createRuntimeManager: (options) => {
        seenSpecs.push(options.spec);
        return {
          async status() {
            return RUNTIME_RUNNING;
          },
          async start() {
            return { ok: true, alreadyRunning: true };
          },
        };
      },
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: true } } }),
      createPelorusClient: () => fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
    },
  );

  assert.deepEqual(provider.accounts.listAccountIds(), ['wechat-selkies-main']);

  const described = provider.accounts.describe('wechat-selkies-main');
  assert.equal(described.id, 'wechat-selkies-main');
  assert.match(described.detail, /auto-box/);
  assert.match(described.detail, /http:\/\/127\.0\.0\.1:39000/);
  assert.equal(described.detail.includes('auto-pw'), false, 'describe 不应暴露密码');

  assert.deepEqual(await provider.accounts.status('wechat-selkies-main'), { state: 'online' });
  assert.equal(seenSpecs[0].containerName, 'auto-box');

  const launched = await provider.accounts.launch('wechat-selkies-main');
  assert.equal(launched.ok, true);
  assert.equal(seenSpecs.at(-1).containerName, 'auto-box');

  await assert.doesNotReject(() => provider.accounts.logout('wechat-selkies-main'));
});

test('自动账号可直接 inbound.start 轮询导出 API', async () => {
  const controller = new AbortController();
  let chatsCalls = 0;
  const exportClient = {
    async status() {
      return { key_state: { keys_ready: true } };
    },
    async chats() {
      chatsCalls += 1;
      return {
        chats: [{
          chat_id: 'wxid_friend',
          name: '张三',
          is_group: false,
          last_timestamp: Math.floor(Date.now() / 1000),
          unread: 0,
        }],
      };
    },
    async messages() {
      return { messages: [] };
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    { runner: createScriptedRunner(), fetchImpl: okFetch, createExportClient: () => exportClient },
  );

  const running = provider.inbound.start('wechat-selkies-main', () => {}, controller.signal);
  try {
    await waitFor(() => chatsCalls >= 1);
  } finally {
    controller.abort();
    await running;
  }
  assert.ok(chatsCalls >= 1);
});

test('空 accounts + runtime 无密码 → 不合成自动账号，保持零账号', () => {
  const runtimes = [
    runtimeConfig({ password: '' }),
    { image: DEFAULT_IMAGE, dataDir: 'C:\\allbot\\runtime\\wechat-selkies\\x' },
  ];
  for (const runtime of runtimes) {
    const [provider] = createWechatSelkiesProviders(
      { runtime, accounts: [] },
      { runner: createScriptedRunner(), fetchImpl: okFetch },
    );
    assert.deepEqual(provider.accounts.listAccountIds(), []);
  }
});

test('autoBind:false + runtime 有密码 → 不合成自动账号，保持零账号', () => {
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig({ password: 'auto-pw' }), accounts: [], autoBind: false },
    { runner: createScriptedRunner(), fetchImpl: okFetch },
  );
  assert.deepEqual(provider.accounts.listAccountIds(), []);
});

test('已有配置账号时优先使用配置，不重复合成自动账号', () => {
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig({ password: 'auto-pw' }), accounts: [accountConfig()] },
    { runner: createScriptedRunner(), fetchImpl: okFetch },
  );
  assert.deepEqual(provider.accounts.listAccountIds(), ['acc1']);
});

// ---------------------------------------------------------------------------
// status 映射
// ---------------------------------------------------------------------------

function providerForStatus(statusFixture, { exportClient = fakeExport(), pelorusClient = fakePelorus() } = {}) {
  return createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createRuntimeManager: runtimeManagerWith(statusFixture),
      createExportClient: () => exportClient,
      createPelorusClient: () => pelorusClient,
    },
  )[0];
}

test('status：docker 不可用 → offline', async () => {
  const provider = providerForStatus({ docker: { ok: false, daemonRunning: false }, container: {}, health: {} });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'offline', detail: '未找到 docker 命令' });
});

test('status：daemon 未运行 → offline', async () => {
  const provider = providerForStatus({ docker: { ok: true, daemonRunning: false }, container: {}, health: {} });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'offline', detail: 'Docker daemon 未运行' });
});

test('status：容器未运行 → offline', async () => {
  const provider = providerForStatus({
    docker: { ok: true, daemonRunning: true },
    container: { exists: true, running: false },
    health: { ok: false },
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'offline', detail: '容器未启动' });
});

test('status：桌面服务不健康 → offline', async () => {
  const provider = providerForStatus({
    docker: { ok: true, daemonRunning: true },
    container: { exists: true, running: true },
    health: { ok: false },
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'offline', detail: '桌面服务未就绪' });
});

test('status：登录窗口 → expired', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    pelorusClient: fakePelorus({ windows: [{ id: 9, title: '微信登录' }] }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), {
    state: 'expired',
    detail: '微信未登录，请扫码',
  });
});

test('status：无线标题但控件树含登录标记 → expired', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    pelorusClient: fakePelorus({
      windows: [{ id: 3, title: '桌面' }],
      tree: { nodes: [{ text: '进入微信' }, { text: '网络代理设置' }] },
    }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), {
    state: 'expired',
    detail: '微信未登录，请扫码',
  });
});

test('status：主窗口 + keys_ready → online', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    exportClient: fakeExport({ status: { key_state: { keys_ready: true } } }),
    pelorusClient: fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'online' });
});

test('status：主窗口 + keys_ready 为字符串 "1" 也判定 online', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    exportClient: fakeExport({ status: { key_state: { keys_ready: '1' } } }),
    pelorusClient: fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'online' });
});

test('status：主窗口残留登录窗口时仍判定 online（主窗口优先）', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    exportClient: fakeExport({ status: { key_state: { keys_ready: true } } }),
    pelorusClient: fakePelorus({
      windows: [{ id: 7, title: '微信' }, { id: 9, title: '微信登录' }],
    }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'online' });
});

test('status：主窗口 + keys 未就绪 → online（账号已登录，消息稍后同步）', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    exportClient: fakeExport({ status: { key_state: { keys_ready: false } } }),
    pelorusClient: fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'online' });
});

test('status：无主窗口但导出报告 wechat_running + keys_ready → online', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    exportClient: fakeExport({ status: { wechat_running: true, key_state: { keys_ready: true } } }),
    pelorusClient: fakePelorus({ windows: [] }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'online' });
});

test('status：导出 API 失败 → offline，不抛错', async () => {
  const provider = providerForStatus(RUNTIME_RUNNING, {
    exportClient: fakeExport({ statusError: new Error('boom') }),
    pelorusClient: fakePelorus({ windows: [] }),
  });
  assert.deepEqual(await provider.accounts.status('acc1'), { state: 'offline', detail: '导出 API 不可用' });
});

test('status：探测运行环境时传 skipImage，避开镜像 inspect 拖慢', async () => {
  let seen;
  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createRuntimeManager: () => ({
        async status(options) {
          seen = options;
          return RUNTIME_RUNNING;
        },
        async start() {
          return { ok: true, alreadyRunning: true };
        },
      }),
      createExportClient: () => fakeExport(),
      createPelorusClient: () => fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
    },
  );

  await provider.accounts.status('acc1');
  assert.deepEqual(seen, { skipImage: true });
});

// ---------------------------------------------------------------------------
// launch
// ---------------------------------------------------------------------------

test('launch：容器已停止 → docker start 并返回 ok', async () => {
  const runner = createScriptedRunner({
    imageExists: true,
    container: { running: false, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    { runner, fetchImpl: okFetch },
  );

  const result = await provider.accounts.launch('acc1');
  assert.equal(result.ok, true);
  assert.match(result.message, /已启动/);
  assert.ok(runner.calls.some((call) => call.args[0] === 'start' && call.args[1] === `${DEFAULT_CONTAINER}-acc1`));
  assert.equal(runner.streamCalls.some((call) => call.args[0] === 'pull'), false);
});

test('launch：镜像缺失 → IMAGE_MISSING，不 pull', async () => {
  const runner = createScriptedRunner({ imageExists: false, container: null });
  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    { runner, fetchImpl: okFetch },
  );

  const result = await provider.accounts.launch('acc1');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_MISSING');
  assert.equal(runner.streamCalls.some((call) => call.args[0] === 'pull'), false);
});

// ---------------------------------------------------------------------------
// login.start
// ---------------------------------------------------------------------------

test('login.start：没有 runtime → external，指引运行 setup，不碰 Docker', async () => {
  const runner = createScriptedRunner();
  const [provider] = createWechatSelkiesProviders(
    { accounts: [] },
    { runner, fetchImpl: okFetch },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'external');
  assert.match(flow.instructions, /wechat-selkies-setup/);
  assert.equal(flow.helpUrl, 'https://github.com/nickrunning/wechat-selkies');
  assert.equal(runner.calls.length, 0);
});

test('login.start：daemon 未运行 → external，且不 pull', async () => {
  const runner = createScriptedRunner({ daemon: false });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    { runner, fetchImpl: okFetch },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'external');
  assert.match(flow.instructions, /wechat-selkies-setup/);
  assert.equal(runner.streamCalls.some((call) => call.args[0] === 'pull'), false);
});

test('login.start：镜像缺失 → external，且不 pull', async () => {
  const runner = createScriptedRunner({ daemon: true, imageExists: false });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    { runner, fetchImpl: okFetch },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'external');
  assert.match(flow.instructions, /wechat-selkies-setup/);
  assert.equal(runner.streamCalls.some((call) => call.args[0] === 'pull'), false);
});

test('login.start：容器已停止 → 快速 start 后等待登录窗口（kind qr）', async () => {
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: false, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig({ httpsPort: 39001 }), accounts: [] },
    { runner, fetchImpl: okFetch },
  );

  const flow = await provider.accounts.login.start({});
  // 容器刚启动、微信还没出窗口：返回 pending qr，等 poll 刷新出图。
  assert.equal(flow.kind, 'qr');
  assert.equal(flow.state, 'pending');
  assert.match(flow.instructions, /等待微信登录窗口/);
  assert.equal(flow.qr, undefined);
  assert.equal(flow.pollMs, 2500);
  assert.ok(runner.calls.some((call) => call.args[0] === 'start' && call.args[1] === `${DEFAULT_CONTAINER}-wechat-selkies-main`));
  assert.equal(runner.streamCalls.some((call) => call.args[0] === 'pull'), false);
});

test('login.start：桌面已健康 → 跳过 runtimeManager.start', async () => {
  let startCalls = 0;
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      quickHealth: async () => ({ ok: true }),
      createRuntimeManager: () => ({
        async status() {
          return RUNTIME_RUNNING;
        },
        async start() {
          startCalls += 1;
          return { ok: true, alreadyRunning: true };
        },
      }),
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: false } } }),
      createPelorusClient: () => fakePelorus({ windows: [LOGIN_WINDOW] }),
    },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'qr');
  assert.equal(flow.qr.image, `data:image/png;base64,${TINY_PNG}`);
  assert.equal(startCalls, 0, '桌面已健康时不应再走 Docker start');
});

test('login.start：登录窗口 → 抓取二维码返回 kind qr', async () => {
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    {
      runner,
      fetchImpl: okFetch,
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: false } } }),
      createPelorusClient: () => fakePelorus({ windows: [LOGIN_WINDOW] }),
    },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'qr');
  assert.equal(flow.state, 'pending');
  assert.equal(flow.title, '扫码登录微信');
  assert.match(flow.instructions, /扫描二维码/);
  assert.equal(flow.qr.image, `data:image/png;base64,${TINY_PNG}`);
  assert.equal(flow.pollMs, 2500);

  const ffmpegCalls = runner.calls.filter((call) => call.args[0] === 'exec' && call.args[2] === 'ffmpeg');
  assert.equal(ffmpegCalls.length, 1);
  assert.ok(ffmpegCalls[0].args.includes('280x380'));
  assert.ok(ffmpegCalls[0].args.includes(':20+820,324'));
  assert.equal(ffmpegCalls[0].args.some((arg) => String(arg).startsWith('crop=')), false);
});

test('login.start：二维码抓取失败 → 回退浏览器桌面', async () => {
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
    captureFails: true,
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig({ httpsPort: 39001 }), accounts: [] },
    {
      runner,
      fetchImpl: okFetch,
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: false } } }),
      createPelorusClient: () => fakePelorus({ windows: [LOGIN_WINDOW] }),
    },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'browser');
  assert.equal(flow.url, 'https://127.0.0.1:39001');
  assert.match(flow.instructions, /二维码抓取失败/);
});

test('login.start：主窗口 + keys_ready → 直接 success，不再显示二维码', async () => {
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    {
      runner,
      fetchImpl: okFetch,
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: true } } }),
      createPelorusClient: () => fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
    },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.state, 'success');
  assert.equal(flow.result.config.account.id, 'wechat-selkies-main');
  assert.equal(runner.calls.some((call) => call.args[2] === 'ffmpeg'), false);
});

test('login.start：容器启动失败（非环境缺失）→ failed', async () => {
  const runner = {
    async run(args) {
      const [first, second] = args;
      if (first === '--version') return { code: 0, stdout: 'Docker version 29.9.2, build test', stderr: '' };
      if (first === 'info') return { code: 0, stdout: '29.9.2\n', stderr: '' };
      if (first === 'image' && second === 'inspect') {
        return { code: 0, stdout: JSON.stringify([{ Id: 'sha256:img', Size: 1, RepoTags: [DEFAULT_IMAGE] }]), stderr: '' };
      }
      if (first === 'container' && second === 'inspect') {
        return {
          code: 0,
          stdout: JSON.stringify([{ Id: 'cid', State: { Running: false, Status: 'exited' }, Config: { Image: DEFAULT_IMAGE } }]),
          stderr: '',
        };
      }
      if (first === 'start') return { code: 1, stdout: '', stderr: 'port already allocated' };
      return { code: 0, stdout: '', stderr: '' };
    },
    async stream() {
      return { ok: true, code: 0 };
    },
  };
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    { runner, fetchImpl: okFetch },
  );

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.state, 'failed');
  assert.match(flow.message, /port already allocated/);
});

// ---------------------------------------------------------------------------
// login.poll
// ---------------------------------------------------------------------------

async function startFlowWithRunningContainer({ exportClient, pelorusClient, accounts = [] } = {}) {
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts },
    {
      runner,
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => pelorusClient,
    },
  );
  const flow = await provider.accounts.login.start({});
  return { provider, flow, runner };
}

// 后台密钥抓取已移除：断言 runner 从未执行 wxexport capture。
function hasKeyCaptureRun(runner) {
  return runner.calls.some(
    (call) => call.args[0] === 'exec' && call.args.some((arg) => String(arg).includes('wxexport capture')),
  );
}

test('login.poll：主窗口 + keys_ready → success，写回完整账号配置', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: true } } }),
    pelorusClient: fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['wechatSelkies', 'accounts']);

  const account = result.result.config.account;
  assert.equal(account.id, 'wechat-selkies-main');
  assert.equal(account.runtime.image, DEFAULT_IMAGE);
  assert.equal(account.runtime.containerName, `${DEFAULT_CONTAINER}-wechat-selkies-main`);
  assert.equal(account.baseUrl, 'http://127.0.0.1:39000');
  assert.equal(account.exportUrl, 'http://127.0.0.1:39002');
  assert.equal(account.username, 'abc');
  assert.equal(typeof account.password, 'string');
  assert.equal(account.pollIntervalMs, 5000);
  assert.equal(account.includeSelf, false);
  assert.deepEqual(account.chatNameOverrides, {});
});

test('login.poll：主窗口 + keys_ready=false → 立即 success，不启动密钥抓取', async () => {
  let keysReady = true;
  const exportClient = {
    async status() {
      return { key_state: { keys_ready: keysReady } };
    },
    async chats() {
      return { chats: [] };
    },
    async messages() {
      return { messages: [] };
    },
  };
  const { provider, flow, runner } = await startFlowWithRunningContainer({
    exportClient,
    pelorusClient: fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
  });
  assert.equal(flow.state, 'success', '主窗口在时 start 即绑定');

  // 登录后密钥暂时未就绪：poll 仍应立即成功，且不再自动抓取数据库密钥。
  keysReady = false;
  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
  assert.deepEqual(result.result.config.path, ['wechatSelkies', 'accounts']);
  assert.equal(result.result.config.account.id, 'wechat-selkies-main');
  assert.equal(hasKeyCaptureRun(runner), false);

  // 流程已结束，重复 poll 返回 failed。
  const again = await provider.accounts.login.poll(flow.flowId);
  assert.equal(again.state, 'failed');
  assert.equal(hasKeyCaptureRun(runner), false);
});

test('login.poll：无主窗口但导出 wechat_running=true + keys_ready=true → success', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { wechat_running: true, key_state: { keys_ready: true } } }),
    pelorusClient: fakePelorus({ windows: [] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
  assert.equal(result.result.config.account.id, 'wechat-selkies-main');
});

test('登录流程消息不出现「密钥」步骤，且不自动抓取密钥', async () => {
  // 主窗口 + keys 未就绪：start 与 poll 都应直接成功绑定，不暴露密钥、不启动抓取。
  const mainCase = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false } } }),
    pelorusClient: fakePelorus({ windows: [{ id: 7, title: '微信' }] }),
  });
  const mainPoll = await mainCase.provider.accounts.login.poll(mainCase.flow.flowId);

  // 登录窗口：仍走二维码流程，消息同样不含密钥。
  const qrCase = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false } } }),
    pelorusClient: fakePelorus({ windows: [LOGIN_WINDOW] }),
  });
  const qrPoll = await qrCase.provider.accounts.login.poll(qrCase.flow.flowId);

  const payloads = [
    JSON.stringify(mainCase.flow),
    JSON.stringify(mainPoll),
    JSON.stringify(qrCase.flow),
    JSON.stringify(qrPoll),
  ];
  for (const payload of payloads) {
    assert.equal(payload.includes('密钥'), false, `流程消息不应包含「密钥」：${payload}`);
  }
  assert.equal(hasKeyCaptureRun(mainCase.runner), false, '主窗口场景不抓取密钥');
  assert.equal(hasKeyCaptureRun(qrCase.runner), false, '二维码场景不抓取密钥');
});

test('login.poll：无窗口 + passphrase_missing → 保持 pending，只提示正在同步消息', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false, state: 'passphrase_missing' } } }),
    pelorusClient: fakePelorus({ windows: [] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'pending');
  assert.match(result.message, /正在同步消息/);
});

test('login.poll：无窗口 + key_derivation_failed → failed 并提示查看容器日志', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false, state: 'key_derivation_failed' } } }),
    pelorusClient: fakePelorus({ windows: [] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'failed');
  assert.match(result.message, /容器日志/);
});

test('login.poll：无窗口 + key_state.error 字符串含 passphrase_missing → 保持 pending', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false, error: 'PASSPHRASE_MISSING' } } }),
    pelorusClient: fakePelorus({ windows: [] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'pending');
  assert.match(result.message, /正在同步消息/);
});

test('login.poll：无窗口 + key_state.error 字符串含 key_derivation_failed → failed', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false, error: 'key_derivation_failed: bad key' } } }),
    pelorusClient: fakePelorus({ windows: [] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'failed');
  assert.match(result.message, /容器日志/);
});

test('login.poll：主窗口与残留登录窗口并存时仍判定 success', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: true } } }),
    pelorusClient: fakePelorus({
      windows: [{ id: 7, title: '微信' }, { id: 9, title: '微信登录' }],
    }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'success');
});

test('login.poll：登录窗口仍在 → pending 并返回刷新后的二维码', async () => {
  const { provider, flow } = await startFlowWithRunningContainer({
    exportClient: fakeExport({ status: { key_state: { keys_ready: false } } }),
    pelorusClient: fakePelorus({ windows: [LOGIN_WINDOW] }),
  });

  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'pending');
  assert.equal(result.kind, 'qr');
  assert.match(result.message, /扫码/);
  assert.equal(result.qr.image, `data:image/png;base64,${TINY_PNG}`);
  assert.equal(result.pollMs, 2500);
});

test('login.poll：qrRefreshMs 内复用缓存二维码，不重复执行 ffmpeg', async () => {
  let clock = 1_000_000;
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    {
      runner,
      fetchImpl: okFetch,
      now: () => clock,
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: false } } }),
      createPelorusClient: () => fakePelorus({ windows: [LOGIN_WINDOW] }),
    },
  );
  const ffmpegCount = () => runner.calls.filter((call) => call.args[0] === 'exec' && call.args[2] === 'ffmpeg').length;

  const flow = await provider.accounts.login.start({});
  assert.equal(flow.kind, 'qr');
  assert.equal(ffmpegCount(), 1, 'start 抓取一次');

  // 1 秒后轮询：缓存仍新鲜，直接复用，不跑 ffmpeg。
  clock += 1000;
  const cached = await provider.accounts.login.poll(flow.flowId);
  assert.equal(cached.state, 'pending');
  assert.equal(ffmpegCount(), 1);
  assert.equal(cached.qr.image, `data:image/png;base64,${TINY_PNG}`);

  // 超过 qrRefreshMs（默认 4000ms）：重新抓取。
  clock += 4000;
  const refreshed = await provider.accounts.login.poll(flow.flowId);
  assert.equal(refreshed.state, 'pending');
  assert.equal(ffmpegCount(), 2);
});

test('login.poll：账号 qrRefreshMs 覆盖默认缓存间隔', async () => {
  let clock = 1_000_000;
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [accountConfig({ qrRefreshMs: 10_000 })] },
    {
      runner,
      fetchImpl: okFetch,
      now: () => clock,
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: false } } }),
      createPelorusClient: () => fakePelorus({ windows: [LOGIN_WINDOW] }),
    },
  );
  const ffmpegCount = () => runner.calls.filter((call) => call.args[0] === 'exec' && call.args[2] === 'ffmpeg').length;

  const flow = await provider.accounts.login.start({ accountId: 'acc1' });
  assert.equal(ffmpegCount(), 1);

  clock += 5000;
  await provider.accounts.login.poll(flow.flowId);
  assert.equal(ffmpegCount(), 1, '账号设 10 秒，5 秒仍命中缓存');

  clock += 5000;
  await provider.accounts.login.poll(flow.flowId);
  assert.equal(ffmpegCount(), 2);
});

test('login.poll：二维码抓取失败 → 保持 pending，不立即失败', async () => {
  const runner = createScriptedRunner({
    daemon: true,
    imageExists: true,
    container: { running: true, image: DEFAULT_IMAGE },
    captureFails: true,
  });
  const [provider] = createWechatSelkiesProviders(
    { runtime: runtimeConfig(), accounts: [] },
    {
      runner,
      fetchImpl: okFetch,
      createExportClient: () => fakeExport({ status: { key_state: { keys_ready: false } } }),
      createPelorusClient: () => fakePelorus({ windows: [LOGIN_WINDOW] }),
    },
  );

  const flow = await provider.accounts.login.start({});
  const result = await provider.accounts.login.poll(flow.flowId);
  assert.equal(result.state, 'pending');
  assert.match(result.message, /抓取失败/);
  assert.match(result.message, /扫码/);
});

// ---------------------------------------------------------------------------
// inbound
// ---------------------------------------------------------------------------

test('inbound.start：注入假导出客户端，轮询 emit 草稿，abort 后退出', async () => {
  const controller = new AbortController();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const chats = [{ chat_id: 'wxid_friend', name: '张三', is_group: false, last_timestamp: nowSeconds, unread: 0 }];
  const messageList = [{
    local_id: '1',
    server_id: 'srv-1',
    timestamp: String(nowSeconds),
    type: 'text',
    sender: '张三',
    sender_id: 'wxid_friend',
    is_self: false,
    text: '历史消息',
  }];
  let messagesCalls = 0;

  const exportClient = {
    async status() {
      return { key_state: { keys_ready: true } };
    },
    async chats() {
      return { chats };
    },
    async messages(chatId, options = {}) {
      messagesCalls += 1;
      const limit = options.limit ?? 100;
      return { messages: messageList.slice(-limit) };
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ pollIntervalMs: 5 })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
    },
  );

  const drafts = [];
  const running = provider.inbound.start('acc1', (draft) => drafts.push(draft), controller.signal);
  try {
    await waitFor(() => messagesCalls >= 1);
    assert.equal(drafts.length, 0, '首次轮询只建基线，不回补历史');

    messageList.push({
      local_id: '2',
      server_id: 'srv-2',
      timestamp: String(nowSeconds + 1),
      type: 'text',
      sender: '张三',
      sender_id: 'wxid_friend',
      is_self: false,
      text: '新消息',
    });

    await waitFor(() => drafts.length >= 1);
    assert.equal(drafts[0].nativeMessageId, 'srv-2');
    assert.equal(drafts[0].direction, 'inbound');
  } finally {
    controller.abort();
    await running;
  }
});

test('inbound.start：includeSelf=true 时自发消息以 outbound emit', async () => {
  const controller = new AbortController();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const chats = [{ chat_id: 'wxid_friend', name: '张三', is_group: false, last_timestamp: nowSeconds, unread: 0 }];
  const messageList = [{
    local_id: '1',
    server_id: 'srv-1',
    timestamp: String(nowSeconds),
    type: 'text',
    sender: '张三',
    sender_id: 'wxid_friend',
    is_self: false,
    text: '历史消息',
  }];
  let messagesCalls = 0;

  const exportClient = {
    async status() {
      return { key_state: { keys_ready: true } };
    },
    async chats() {
      return { chats };
    },
    async messages(chatId, options = {}) {
      messagesCalls += 1;
      const limit = options.limit ?? 100;
      return { messages: messageList.slice(-limit) };
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ pollIntervalMs: 5, includeSelf: true })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
    },
  );

  const drafts = [];
  const running = provider.inbound.start('acc1', (draft) => drafts.push(draft), controller.signal);
  try {
    await waitFor(() => messagesCalls >= 1);
    assert.equal(drafts.length, 0, '首次轮询只建基线');

    messageList.push({
      local_id: '2',
      server_id: 'srv-2',
      timestamp: String(nowSeconds + 1),
      type: 'text',
      sender: '我',
      sender_id: 'wxid_self',
      is_self: true,
      text: '我发出的消息',
    });

    await waitFor(() => drafts.length >= 1);
    assert.equal(drafts[0].nativeMessageId, 'srv-2');
    assert.equal(drafts[0].direction, 'outbound');
  } finally {
    controller.abort();
    await running;
  }
});

test('inbound.start：账号 initialLookbackMs 透传给轮询器，首次只回看窗口内消息', async () => {
  const controller = new AbortController();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const chats = [{ chat_id: 'wxid_friend', name: '张三', is_group: false, last_timestamp: nowSeconds, unread: 0 }];
  const messageList = [
    {
      local_id: '1',
      server_id: 'srv-old',
      timestamp: String(nowSeconds - 3600),
      type: 'text',
      sender: '张三',
      sender_id: 'wxid_friend',
      is_self: false,
      text: '一小时前的历史消息',
    },
    {
      local_id: '2',
      server_id: 'srv-recent',
      timestamp: String(nowSeconds - 30),
      type: 'text',
      sender: '张三',
      sender_id: 'wxid_friend',
      is_self: false,
      text: '启动前不久的消息',
    },
  ];
  let messagesCalls = 0;

  const exportClient = {
    async status() {
      return { key_state: { keys_ready: true } };
    },
    async chats() {
      return { chats };
    },
    async messages(chatId, options = {}) {
      messagesCalls += 1;
      const limit = options.limit ?? 100;
      return { messages: messageList.slice(-limit) };
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ pollIntervalMs: 5, initialLookbackMs: 60_000 })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
    },
  );

  const drafts = [];
  const running = provider.inbound.start('acc1', (draft) => drafts.push(draft), controller.signal);
  try {
    await waitFor(() => messagesCalls >= 1);
    await waitFor(() => drafts.length >= 1);
    assert.deepEqual(drafts.map((draft) => draft.nativeMessageId), ['srv-recent']);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(drafts.length, 1, '回看消息不能重复 emit');
  } finally {
    controller.abort();
    await running;
  }
});

// ---------------------------------------------------------------------------
// inbound：纯 UI 模式
// ---------------------------------------------------------------------------

function fakeUiPelorus() {
  const calls = { listWindows: 0 };
  return {
    calls,
    async listWindows() {
      calls.listWindows += 1;
      return { windows: [{ id: 7, title: '微信', rect: [100, 100, 1200, 800] }] };
    },
    async outline() {
      return ['window 7 "微信"', 'list "会话"', 'list "消息"'].join('\n');
    },
    async invokeTool() {
      return { ok: true, text: 'ok', failed: [] };
    },
  };
}

test('inbound.start：inboundMode=ui → 轮询 Pelorus 大纲，不创建导出客户端', async () => {
  const controller = new AbortController();
  const pelorus = fakeUiPelorus();
  let exportClients = 0;

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ inboundMode: 'ui' })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => {
        exportClients += 1;
        return fakeExport();
      },
      createPelorusClient: () => pelorus,
    },
  );

  const running = provider.inbound.start('acc1', () => {}, controller.signal);
  try {
    await waitFor(() => pelorus.calls.listWindows >= 1);
  } finally {
    controller.abort();
    await running;
  }
  assert.ok(pelorus.calls.listWindows >= 1, '应轮询 Pelorus 主窗口');
  assert.equal(exportClients, 0, 'UI 模式不应创建导出客户端');
});

test('inbound.start：enableExport=false 且未显式配置 → 默认纯 UI 模式', async () => {
  const controller = new AbortController();
  const pelorus = fakeUiPelorus();
  let exportClients = 0;

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ runtime: runtimeConfig({ enableExport: false }) })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => {
        exportClients += 1;
        return fakeExport();
      },
      createPelorusClient: () => pelorus,
    },
  );

  const running = provider.inbound.start('acc1', () => {}, controller.signal);
  try {
    await waitFor(() => pelorus.calls.listWindows >= 1);
  } finally {
    controller.abort();
    await running;
  }
  assert.ok(pelorus.calls.listWindows >= 1);
  assert.equal(exportClients, 0, '导出禁用时应自动走 UI 入站');
});

test('inbound.start：默认 enableExport=true → 仍走导出模式，不碰 Pelorus', async () => {
  const controller = new AbortController();
  let chatsCalls = 0;
  let pelorusCalls = 0;
  const exportClient = {
    async status() {
      return { key_state: { keys_ready: true } };
    },
    async chats() {
      chatsCalls += 1;
      return { chats: [] };
    },
    async messages() {
      return { messages: [] };
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ pollIntervalMs: 5 })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => {
        pelorusCalls += 1;
        return fakeUiPelorus();
      },
    },
  );

  const running = provider.inbound.start('acc1', () => {}, controller.signal);
  try {
    await waitFor(() => chatsCalls >= 1);
  } finally {
    controller.abort();
    await running;
  }
  assert.ok(chatsCalls >= 1);
  assert.equal(pelorusCalls, 0, '导出模式不应创建 Pelorus 客户端');
});

// ---------------------------------------------------------------------------
// outbound
// ---------------------------------------------------------------------------

function makeTree({ header, input = '', messages = [] } = {}) {
  // 真实 outline 是纯文本：一行一个控件，坐标 @x,y；发送流程按坐标点击。
  const lines = [
    'window 7 "微信"',
    'button "发送" [disabled] @1835,886',
    `text "${input}" [focused] @1592,825`,
    'text "搜索" [focused] @1173,335',
    `label "${header}"`,
    'list "会话"',
    'list "消息"',
  ];
  for (const [index, text] of messages.entries()) {
    lines.push(`  list item "${text}" @1590,${593 + index * 60}`);
  }
  return lines.join('\n');
}

function fakePelorusWithSnapshots(snapshots, calls = []) {
  let outlineIndex = 0;
  return {
    calls,
    async listWindows() {
      calls.push({ name: 'listWindows', args: [] });
      return { windows: [{ id: 7, title: '微信' }] };
    },
    async readTree() {
      return null;
    },
    async outline(id) {
      calls.push({ name: 'outline', args: [id] });
      const snapshot = snapshots[Math.min(outlineIndex, snapshots.length - 1)] ?? '';
      outlineIndex += 1;
      return snapshot;
    },
    async invokeTool(name, args) {
      calls.push({ name: 'invokeTool', args: [name, args] });
      return { ok: true, text: 'ok', failed: [] };
    },
    async type(text) {
      calls.push({ name: 'type', args: [text] });
      return {};
    },
    async key(keys) {
      calls.push({ name: 'key', args: [keys] });
      return {};
    },
  };
}

test('outbound.sendText：文本经 export /chats + Pelorus UI 发送', async () => {
  const chatsCalls = [];
  const exportClient = fakeExport({
    chats: { chats: [{ chat_id: 'wxid_b', name: '张三' }] },
  });
  const originalChats = exportClient.chats;
  exportClient.chats = async (...args) => {
    chatsCalls.push(args);
    return originalChats(...args);
  };

  const snapshots = [
    makeTree({ header: '张三' }),
    makeTree({ header: '张三' }),
    makeTree({ header: '张三', input: '收到' }),
    makeTree({ header: '张三', messages: ['收到'] }),
  ];
  const pelorusCalls = [];
  const pelorus = fakePelorusWithSnapshots(snapshots, pelorusCalls);

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => pelorus,
    },
  );

  const result = await provider.outbound.sendText('acc1', { id: 'wxid_b' }, { text: '收到' });
  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.equal(chatsCalls.length, 1);
  assert.ok(pelorusCalls.some((call) => call.name === 'type' && call.args[0] === '收到'));
  assert.ok(pelorusCalls.some((call) => call.name === 'key' && call.args[0] === 'Return'));
});

test('outbound：UI 模式按 peer.name 发送，不查导出 chats', async () => {
  let chatsCalls = 0;
  const exportClient = fakeExport({ chats: { chats: [{ chat_id: 'wxid_b', name: '张三' }] } });
  const originalChats = exportClient.chats;
  exportClient.chats = async (...args) => {
    chatsCalls += 1;
    return originalChats(...args);
  };

  const snapshots = [
    makeTree({ header: '张三' }),
    makeTree({ header: '张三' }),
    makeTree({ header: '张三', input: '收到' }),
    makeTree({ header: '张三', messages: ['收到'] }),
  ];
  const pelorusCalls = [];
  const pelorus = fakePelorusWithSnapshots(snapshots, pelorusCalls);

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ inboundMode: 'ui' })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => pelorus,
    },
  );

  const result = await provider.outbound.sendText('acc1', { id: 'wxid_b', name: '张三' }, { text: '收到' });
  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.equal(chatsCalls, 0, 'UI 模式不应查询导出 /chats');
  assert.ok(pelorusCalls.some((call) => call.name === 'type' && call.args[0] === '收到'));
});

test('outbound：enableExport=false 时默认按显示名发送，不查导出 chats', async () => {
  let chatsCalls = 0;
  const exportClient = fakeExport({ chats: { chats: [{ chat_id: 'wxid_b', name: '张三' }] } });
  const originalChats = exportClient.chats;
  exportClient.chats = async (...args) => {
    chatsCalls += 1;
    return originalChats(...args);
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig({ runtime: runtimeConfig({ enableExport: false }) })] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => fakePelorusWithSnapshots([
        makeTree({ header: '张三' }),
        makeTree({ header: '张三' }),
        makeTree({ header: '张三', input: '收到' }),
        makeTree({ header: '张三', messages: ['收到'] }),
      ]),
    },
  );

  const result = await provider.outbound.sendText('acc1', { name: '张三' }, { text: '收到' });
  assert.deepEqual(result, { ok: true, confirmed: true });
  assert.equal(chatsCalls, 0);
});

test('outbound.send：非文本段被拒绝；引用回复走导出解析后原生引用', async () => {
  let chatsCalls = 0;
  const exportClient = fakeExport({ chats: { chats: [{ chat_id: 'wxid_b', name: '张三' }] } });
  const originalChats = exportClient.chats;
  exportClient.chats = async (...args) => {
    chatsCalls += 1;
    return originalChats(...args);
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => fakePelorusWithSnapshots([makeTree({ header: '张三' })]),
    },
  );

  const unsupported = await provider.outbound.send('acc1', { id: 'wxid_b' }, {
    segments: [{ type: 'file', media: {} }],
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'UNSUPPORTED_SEGMENT');
  assert.equal(chatsCalls, 0, '非文本段在导出解析前就被拒绝');

  const reply = await provider.outbound.send('acc1', { id: 'wxid_b' }, {
    replyTo: { nativeMessageId: '1', quotedText: '不存在于当前界面的消息' },
    segments: [{ type: 'text', text: 'hi' }],
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'QUOTE_TARGET_NOT_FOUND');
  assert.equal(chatsCalls, 1, '引用需要先解析目标会话');
});

test('outbound.send：同名会话 → AMBIGUOUS_TARGET，不发送', async () => {
  let pelorusCalls = 0;
  const exportClient = fakeExport({
    chats: {
      chats: [
        { chat_id: 'wxid_a', name: '张三' },
        { chat_id: 'wxid_b', name: '张三' },
      ],
    },
  });
  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient: () => {
        pelorusCalls += 1;
        return fakePelorusWithSnapshots([]);
      },
    },
  );

  const result = await provider.outbound.sendText('acc1', { id: 'wxid_a' }, { text: '在吗' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AMBIGUOUS_TARGET');
  assert.equal(pelorusCalls, 0);
});

test('outbound 串行：同一账号两条并发发送按顺序执行，失败不阻断后续', async () => {
  const events = [];
  let clientSeq = 0;
  const exportClient = fakeExport({ chats: { chats: [{ chat_id: 'wxid_b', name: '张三' }] } });

  const createPelorusClient = () => {
    const id = ++clientSeq;
    return {
      async listWindows() {
        events.push(`start-${id}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`end-${id}`);
        return { windows: [] };
      },
      async readTree() {
        return null;
      },
      async invokeTool() {
        return {};
      },
      async look() {
        return {};
      },
      async click() {
        return {};
      },
      async type() {
        return {};
      },
      async key() {
        return {};
      },
    };
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
      createPelorusClient,
    },
  );

  const [first, second] = await Promise.all([
    provider.outbound.sendText('acc1', { id: 'wxid_b' }, { text: '第一条' }),
    provider.outbound.sendText('acc1', { id: 'wxid_b' }, { text: '第二条' }),
  ]);

  // 串行执行：第二条必须等第一条结束，不能交错。
  assert.deepEqual(events, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'UI_WINDOW_NOT_FOUND');
  assert.equal(second.ok, false);
  assert.equal(second.code, 'UI_WINDOW_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// resolvePeerName / logout
// ---------------------------------------------------------------------------

test('resolvePeerName：从 /chats 缓存取名，未知返回 null，且从不抛错', async () => {
  let fail = false;
  let name = '张三';
  const exportClient = {
    async status() {
      return { key_state: { keys_ready: true } };
    },
    async chats() {
      if (fail) throw new Error('chats 不可用');
      return { chats: [{ chat_id: 'wxid_friend', name }] };
    },
    async messages() {
      return { messages: [] };
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => exportClient,
    },
  );

  assert.equal(await provider.accounts.resolvePeerName('acc1', { nativeId: 'wxid_friend' }), '张三');
  assert.equal(await provider.accounts.resolvePeerName('acc1', { nativeId: 'wxid_unknown' }), null);

  // 缓存未命中 + 导出失败 → null，不抛错
  fail = true;
  assert.equal(await provider.accounts.resolvePeerName('acc1', { nativeId: 'wxid_other' }), null);
  fail = false;

  // logout 清缓存后重新拉取
  name = '李四';
  await provider.accounts.logout('acc1');
  assert.equal(await provider.accounts.resolvePeerName('acc1', { nativeId: 'wxid_friend' }), '李四');
});

test('directory.list：读取群聊信息面板的聊天成员', async () => {
  let panelOpen = false;
  const outline = () => {
    const lines = [
      'window 7 "微信"',
      'label "测试群(3)"',
      '  label "测试群"',
      '  label "(3)"',
      'text "搜索" @1173,335',
      'list "消息"',
    ];
    if (panelOpen) {
      lines.push(
        'list "聊天成员"',
        '  list item "张三"',
        '  list item "李四"',
        '  list item "添加"',
      );
    }
    return lines.join('\n');
  };
  const pelorus = {
    async listWindows() {
      return { windows: [{ id: 7, title: '微信', rect: [1000, 100, 900, 800] }] };
    },
    async outline() {
      return outline();
    },
    async invokeTool(name, args) {
      if (name === 'click' && args.at?.[0] === 1867 && args.at?.[1] === 159) {
        panelOpen = !panelOpen;
      }
      return { ok: true, text: 'ok', failed: [] };
    },
    async look() {
      return { failed: false, text: '' };
    },
    async type() {
      return {};
    },
    async key() {
      return {};
    },
  };

  const [provider] = createWechatSelkiesProviders(
    { accounts: [accountConfig()] },
    {
      runner: createScriptedRunner(),
      fetchImpl: okFetch,
      createExportClient: () => fakeExport({ chats: { chats: [] } }),
      createPelorusClient: () => pelorus,
    },
  );

  const directory = await provider.directory.list('acc1', {
    id: '测试群',
    name: '测试群',
    messageType: 'group',
  });
  assert.deepEqual(directory.users.map((user) => user.name), ['张三', '李四']);
  assert.deepEqual(directory.special, []);
  assert.equal(panelOpen, false, '读取后应关闭群信息面板');
});
