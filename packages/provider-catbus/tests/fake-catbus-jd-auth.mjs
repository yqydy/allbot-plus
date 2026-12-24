// 假 catbus CLI：只覆盖 JD 的 auth status/login/logout 契约。
// 状态与日志通过环境变量传入，测试用 spawnImpl 注入 env，不碰真实 catbus。
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2); // [jd, auth, action, ...]
const action = argv[2];
const stateFile = process.env.FAKE_JD_STATE_FILE;
const logFile = process.env.FAKE_JD_LOG;
const qrPath = process.env.FAKE_JD_QR_PATH;
const loginMode = process.env.FAKE_JD_LOGIN ?? 'success';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';

function writeLine(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function log(line) {
  if (logFile) appendFileSync(logFile, `${line}\n`);
}

function readState() {
  try {
    return readFileSync(stateFile, 'utf8').trim();
  } catch {
    return 'expired';
  }
}

function writeState(value) {
  if (stateFile) writeFileSync(stateFile, `${value}\n`);
}

if (action === 'status') {
  const state = readState();
  if (state === 'delayed') {
    // 模拟登录进程退出后 catbus 还没写完登录态：前两次 status 仍为 false。
    const counterFile = `${stateFile}.count`;
    let count = 0;
    try { count = Number(readFileSync(counterFile, 'utf8').trim()) || 0; } catch { count = 0; }
    count += 1;
    writeFileSync(counterFile, `${count}\n`);
    if (count >= 3) writeState('online');
    if (count < 3) {
      writeLine({ ok: true, data: { logged_in: false } });
      process.exit(0);
    }
    // 第三次继续走 online 分支
  }
  const current = readState();
  if (current === 'hang') {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  } else if (current === 'network') {
    writeLine({ ok: false, error: { code: 'NETWORK', message: '网络错误' } });
    process.exit(6);
  } else if (current === 'online') {
    writeLine({
      ok: true,
      data: { logged_in: true, user: { id: 'jd-test', name: '京东测试', url: 'https://home.jd.com/' } },
    });
    process.exit(0);
  } else {
    writeLine({ ok: true, data: { logged_in: false } });
    process.exit(0);
  }
}

if (action === 'logout') {
  log('logout');
  writeState('expired');
  writeLine({ ok: true, data: { platform: 'jd', account: 'default' } });
  process.exit(0);
}

if (action === 'login') {
  log('login-start');
  process.on('SIGTERM', () => {
    log('killed');
    process.exit(0);
  });

  if (loginMode === 'noqr') {
    setInterval(() => {}, 1000);
  } else {
    if (qrPath) {
      writeFileSync(qrPath, Buffer.from(PNG, 'base64'));
      process.stdout.write(`[catbus] 二维码图片：${qrPath}\n`);
    }
    if (loginMode === 'fail') {
      setTimeout(() => {
        writeLine({ ok: false, error: { code: 'AUTH_REQUIRED', message: '扫码失败' } });
        process.exit(3);
      }, 80);
    } else if (loginMode === 'hang') {
      setInterval(() => {}, 1000);
    } else if (loginMode === 'success-delay') {
      // 登录进程先退出 0，登录态稍后才可读；由测试手动把 state 改成 online。
      writeLine({ ok: true, data: { platform: 'jd', account: 'default' } });
      process.exit(0);
    } else {
      setTimeout(() => {
        writeState('online');
        writeLine({ ok: true, data: { platform: 'jd', account: 'default' } });
        process.exit(0);
      }, 120);
    }
  }
} else {
  process.exit(2);
}
