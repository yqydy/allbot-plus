import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBilibiliProviders } from '../index.js';

const FAKE = fileURLToPath(new URL('./fake-bili-cli.mjs', import.meta.url));

function makeAccount(overrides = {}) {
  return { id: 'bilibili-main', pollSeconds: 20, ...overrides };
}

function setup({ account, status, sequence, login, extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bili-accounts-'));
  const env = {
    BILI_CLI_HOME: dir,
    BILI_CLI_STATE_DIR: dir,
    ...extraEnv,
    ...(status ? { FAKE_BILI_AUTH_STATUS: JSON.stringify(status) } : {}),
    ...(login ? { FAKE_BILI_AUTH_LOGIN: JSON.stringify(login) } : {}),
  };
  if (Array.isArray(sequence)) {
    const path = join(dir, 'status-sequence.json');
    writeFileSync(path, JSON.stringify({ index: 0, sequence }));
    env.FAKE_BILI_AUTH_STATUS_SEQUENCE_FILE = path;
  }

  const [provider] = createBilibiliProviders({
    binPath: process.execPath,
    cliPath: FAKE,
    env,
    accounts: [makeAccount(account)],
  }, {
    logger: { warn() {}, info() {}, error() {} },
  });
  return { provider, dir };
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test('bilibili accounts：describe 只给 UID/昵称，configPath 指向 accounts', () => {
  const { provider, dir } = setup({
    account: { label: '旧标签', uid: '10000001', cookie: 'SESSDATA=secret', token: 'secret' },
  });
  try {
    const described = provider.accounts.describe('bilibili-main');
    assert.equal(described.label, '旧标签');
    assert.equal(described.detail, 'UID 10000001');
    assert.doesNotMatch(JSON.stringify(described), /SESSDATA|token|secret/);
    assert.deepEqual(provider.accounts.configPath('bilibili-main'), ['bilibili', 'accounts']);
    assert.equal(typeof provider.accounts.status, 'function');
    assert.equal(typeof provider.accounts.login.start, 'function');
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：status 映射 online/expired/offline/unknown', async () => {
  const cases = [
    {
      status: { ok: true, data: { logged_in: true, user: { mid: 10000001, name: '测试账号' } } },
      expected: 'online',
    },
    {
      status: { ok: false, error: { code: 'auth_expired', message: '凭证已失效' } },
      expected: 'expired',
    },
    {
      status: { ok: false, error: { code: 'not_logged_in', message: '未登录' } },
      expected: 'offline',
    },
    {
      status: { ok: false, error: { code: 'api_error', message: 'boom' } },
      expected: 'unknown',
    },
  ];

  for (const item of cases) {
    const { provider, dir } = setup({ status: item.status });
    try {
      const result = await provider.accounts.status('bilibili-main');
      assert.equal(result.state, item.expected);
    } finally {
      cleanup(dir);
    }
  }
});

test('bilibili accounts：登录 UID 与配置不一致时标记 expired', async () => {
  const { provider, dir } = setup({
    account: { uid: '111' },
    status: { ok: true, data: { logged_in: true, user: { mid: 222, name: '另一个人' } } },
  });
  try {
    const result = await provider.accounts.status('bilibili-main');
    assert.equal(result.state, 'expired');
    assert.match(result.detail, /不一致/);
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：扫码 pending → scanned → success，写回新账号', async () => {
  const { provider, dir } = setup({
    sequence: [
      {
        ok: false,
        error: { code: 'login_pending', message: '二维码尚未被扫描。', detail: { scanned: false } },
      },
      {
        ok: false,
        error: { code: 'login_pending', message: '已扫码，等待在手机上确认登录。', detail: { scanned: true } },
      },
      {
        ok: true,
        data: { logged_in: true, user: { mid: 10000001, name: '测试账号', level: 5 } },
      },
    ],
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    assert.equal(flow.kind, 'qr');
    assert.equal(flow.state, 'pending');
    assert.match(flow.qr.image, /^data:image\/png;base64,/);
    assert.ok(flow.qr.expiresAt);
    assert.equal(flow.pollMs, 2000);

    assert.equal((await provider.accounts.login.poll(flow.flowId)).state, 'pending');
    assert.equal((await provider.accounts.login.poll(flow.flowId)).state, 'scanned');

    const success = await provider.accounts.login.poll(flow.flowId);
    assert.equal(success.state, 'success');
    assert.deepEqual(success.result.config.path, ['bilibili', 'accounts']);
    assert.deepEqual(success.result.config.account, {
      id: 'bilibili-10000001',
      pollSeconds: 20,
      backlog: false,
      markRead: true,
      includeSelf: false,
      allowNew: false,
      uid: '10000001',
      name: '测试账号',
      label: '测试账号',
    });

    assert.equal((await provider.accounts.login.poll(flow.flowId)).state, 'failed');
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：登录状态延迟时先 pending 再 success', async () => {
  const { provider, dir } = setup({
    sequence: [
      { ok: true, data: { logged_in: false } },
      { ok: true, data: { logged_in: true, user: { mid: 10000001, name: '测试账号' } } },
    ],
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    const first = await provider.accounts.login.poll(flow.flowId);
    assert.equal(first.state, 'pending');
    const second = await provider.accounts.login.poll(flow.flowId);
    assert.equal(second.state, 'success');
    assert.equal(second.result.config.account.uid, '10000001');
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：重新登录保留已有账号字段并丢弃未知/密钥字段', async () => {
  const { provider, dir } = setup({
    account: {
      uid: '10000001',
      label: '旧名',
      pollSeconds: 30,
      includeSelf: true,
      cookie: 'SESSDATA=secret',
      token: 'secret',
    },
    sequence: [
      { ok: true, data: { logged_in: true, user: { mid: 10000001, name: '测试账号' } } },
    ],
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: 'bilibili-main' });
    const success = await provider.accounts.login.poll(flow.flowId);
    assert.equal(success.state, 'success');
    const account = success.result.config.account;
    assert.equal(account.id, 'bilibili-main');
    assert.equal(account.label, '测试账号');
    assert.equal(account.pollSeconds, 30);
    assert.equal(account.includeSelf, true);
    assert.equal('cookie' in account, false);
    assert.equal('token' in account, false);
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：auth login 失败返回 external/failed', async () => {
  const { provider, dir } = setup({
    login: { ok: false, error: { code: 'network_error', message: '网络错误' } },
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    assert.equal(flow.kind, 'external');
    assert.equal(flow.state, 'failed');
    assert.match(flow.message, /网络错误/);
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：取消登录清理二维码临时文件，后续 poll 失败', async () => {
  const { provider, dir } = setup({
    sequence: [
      {
        ok: false,
        error: { code: 'login_pending', message: '等待扫码', detail: { scanned: false } },
      },
    ],
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    assert.equal(flow.kind, 'qr');
    const qrPath = join(tmpdir(), `allbot-bili-qr-${flow.flowId}.png`);
    assert.equal(existsSync(qrPath), true);

    await provider.accounts.login.cancel(flow.flowId);
    assert.equal(existsSync(qrPath), false);
    assert.equal((await provider.accounts.login.poll(flow.flowId)).state, 'failed');
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：二维码过期映射 expired', async () => {
  const { provider, dir } = setup({
    sequence: [
      { ok: false, error: { code: 'login_expired', message: '二维码已过期' } },
    ],
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    const result = await provider.accounts.login.poll(flow.flowId);
    assert.equal(result.state, 'expired');
    assert.match(result.message, /过期/);
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：resolvePeerName 用 bili user info 取名', async () => {
  const { provider, dir } = setup({
    extraEnv: { FAKE_BILI_USER_INFO_NAME: '测试对端' },
  });
  try {
    assert.equal(
      await provider.accounts.resolvePeerName('bilibili-main', { kind: 'dm', nativeId: '350000001' }),
      '测试对端',
    );
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：resolvePeerName 查不到返回 null', async () => {
  const { provider, dir } = setup({
    extraEnv: {
      FAKE_BILI_USER_INFO: JSON.stringify({
        ok: false,
        error: { code: 'not_found', message: '用户不存在' },
      }),
    },
  });
  try {
    assert.equal(
      await provider.accounts.resolvePeerName('bilibili-main', { kind: 'dm', nativeId: '350000001' }),
      null,
    );
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：user info 命令不存在时 resolvePeerName 返回 null', async () => {
  const { provider, dir } = setup({
    extraEnv: { FAKE_BILI_USER_INFO_MISSING: '1' },
  });
  try {
    assert.equal(
      await provider.accounts.resolvePeerName('bilibili-main', { kind: 'dm', nativeId: '350000001' }),
      null,
    );
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：resolvePeerName 对群聊/非数字 UID/未知账号返回 null', async () => {
  const { provider, dir } = setup();
  try {
    assert.equal(
      await provider.accounts.resolvePeerName('bilibili-main', { kind: 'group', nativeId: '350000001' }),
      null,
    );
    assert.equal(
      await provider.accounts.resolvePeerName('bilibili-main', { kind: 'dm', nativeId: 'not-a-uid' }),
      null,
    );
    assert.equal(
      await provider.accounts.resolvePeerName('missing-account', { kind: 'dm', nativeId: '350000001' }),
      null,
    );
  } finally {
    cleanup(dir);
  }
});

test('bilibili accounts：拿不到二维码图片时回退 external + 登录链接', async () => {
  const { provider, dir } = setup({
    login: {
      ok: true,
      data: {
        logged_in: false,
        status: 'pending',
        qr_url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=fake',
        qr_image: join(tmpdir(), 'missing-bili-qr.png'),
        expires_in: 180,
      },
    },
  });
  try {
    const flow = await provider.accounts.login.start({ accountId: null });
    assert.equal(flow.kind, 'external');
    assert.equal(flow.state, 'pending');
    assert.equal(flow.url, 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=fake');
    assert.match(flow.instructions, /检测/);
    await provider.accounts.login.cancel(flow.flowId);
  } finally {
    cleanup(dir);
  }
});

test('bilibili 补名：官方系统通知账号返回明确标签', async (t) => {
  const { provider, dir } = setup();
  t.after(() => cleanup(dir));
  assert.equal(
    await provider.accounts.resolvePeerName('bilibili-main', { kind: 'dm', nativeId: '844424930131966' }),
    'B站官方通知',
  );
  assert.equal(
    await provider.accounts.resolvePeerName('bilibili-main', {
      kind: 'dm',
      nativeId: '844424930131966',
      lastMessageText: 'UP主荣誉周报',
    }),
    'UP主荣誉周报',
  );
  assert.equal(
    await provider.accounts.resolvePeerName('bilibili-main', { kind: 'dm', nativeId: 'not-a-uid' }),
    null,
  );
});
