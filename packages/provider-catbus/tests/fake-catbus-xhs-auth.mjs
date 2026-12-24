// 假 catbus xhs auth CLI：status / login / logout。
// 测试会把本文件复制到临时目录，并在同目录写 auth-state.json 控制结果。
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const stateFile = fileURLToPath(new URL('./auth-state.json', import.meta.url));
const qrFile = fileURLToPath(new URL('./qrcode.png', import.meta.url));
const argv = process.argv.slice(2);
const action = argv[2];

// 1x1 PNG，仅用于验证 data URL 包装，不参与扫码。
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2Z9sAAAAASUVORK5CYII=',
  'base64',
);

// 假 CLI 的等待必须保持事件循环；unref 会让进程在等待期间直接退出。
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  writeFileSync(stateFile, JSON.stringify(state));
}

function envelope(ok, data, error) {
  return {
    ok,
    platform: 'xhs',
    endpoint: 'web',
    resource: 'auth',
    action,
    account: 'default',
    data: ok ? data : null,
    page: null,
    error: ok ? null : error,
  };
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

if (action === 'status') {
  const state = readState();
  if (state.status_delay_ms) await wait(Number(state.status_delay_ms));
  const user = state.user ?? { id: 'u1', name: '测试号' };
  emit(envelope(true, {
    logged_in: state.logged_in === true,
    user: state.logged_in === true ? user : null,
    method: state.logged_in === true ? 'qrcode' : null,
    expires_at: state.logged_in === true ? (state.expires_at ?? '2099-01-01T00:00:00.000Z') : null,
  }));
  process.exit(0);
}

if (action === 'logout') {
  const state = readState();
  writeState({ ...state, logged_in: false, user: null });
  emit(envelope(true, { platform: 'xhs', endpoint: 'web', account: 'default', current: false, user: null }));
  process.exit(0);
}

if (action === 'login') {
  const initial = readState();
  if (initial.qr !== 'none') {
    writeFileSync(qrFile, PNG);
    process.stderr.write(`[catbus] 请用小红书 App 扫码并确认。二维码图片：${qrFile}\n`);
  }

  if (initial.exit_early === true) {
    // 登录进程先退出 0，登录态稍后才可读；用于验证不能立刻判 failed。
    emit(envelope(true, {
      platform: 'xhs',
      endpoint: 'web',
      account: 'default',
      current: true,
      user: { id: 'u1', name: '延迟状态' },
    }));
    process.exit(0);
  }

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const state = readState();
    if (state.login_result === 'failed' || state.login_result === 'expired') {
      // 给父进程一点时间读完二维码行，再退出。
      await wait(200);
      const message = state.login_error
        ?? (state.login_result === 'expired' ? '二维码已过期' : '登录失败');
      process.stderr.write(`[catbus] ${message}\n`);
      emit({
        ok: false,
        platform: 'xhs',
        endpoint: 'web',
        resource: 'auth',
        action: 'login',
        account: 'default',
        data: null,
        page: null,
        error: { code: 'AUTH_REQUIRED', message },
      });
      process.exit(3);
    }
    if (state.logged_in === true) {
      const user = state.user ?? { id: 'u1', name: '测试号' };
      process.stderr.write(`[catbus] 已登录 小红书：${user.name}（账号 default）\n`);
      emit(envelope(true, {
        platform: 'xhs',
        endpoint: 'web',
        account: 'default',
        current: true,
        user,
        method: 'qrcode',
        updated_at: new Date().toISOString(),
      }));
      process.exit(0);
    }
    await wait(80);
  }

  process.stderr.write('[catbus] 登录超时\n');
  emit({
    ok: false,
    platform: 'xhs',
    endpoint: 'web',
    resource: 'auth',
    action: 'login',
    account: 'default',
    data: null,
    page: null,
    error: { code: 'AUTH_REQUIRED', message: '登录超时' },
  });
  process.exit(3);
}

process.exit(2);
