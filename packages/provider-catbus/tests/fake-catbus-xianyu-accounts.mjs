// 假 catbus CLI（闲鱼账号接入）：按 -a 账号名模拟在线/失效/风控/网络失败/扫码。
const argv = process.argv.slice(2);
const platform = argv[0];
const resource = argv[1];
const action = argv[2];
const rest = argv.slice(3);
const accountIndex = rest.indexOf('-a');
const account = accountIndex >= 0 ? rest[accountIndex + 1] : 'default';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=';

function write(value, code = 0) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(code);
}

if (platform !== 'xianyu') {
  write({ ok: false, error: { code: 'USAGE', message: `unexpected platform ${platform}` } }, 2);
}

if (resource === 'auth' && action === 'status') {
  if (account === 'slow') {
    setTimeout(() => write({ ok: false, error: { code: 'NETWORK', message: 'slow' } }, 6), 10_000);
    await new Promise(() => {});
  } else if (account === 'expired') {
    write({ ok: true, data: { logged_in: false, user: null, method: null } });
  } else if (account === 'risk') {
    write({ ok: false, error: { code: 'RISK_CONTROL', message: 'FAIL_SYS_USER_VALIDATE 滑块验证' } }, 5);
  } else if (account === 'offline') {
    write({ ok: false, error: { code: 'NETWORK', message: '网络错误' } }, 6);
  } else {
    write({
      ok: true,
      platform,
      endpoint: 'web',
      resource: 'auth',
      action: 'status',
      account,
      data: {
        logged_in: true,
        user: { id: '1000000002', name: '闲鱼测试号' },
        method: 'qrcode',
        expires_at: '2027-11-14T21:53:07+08:00',
      },
      page: null,
      error: null,
    });
  }
}

if (resource === 'user' && action === 'get' && argv[3] === 'me') {
  if (account === 'expired') {
    write({ ok: false, error: { code: 'AUTH_EXPIRED', message: '登录态失效' } }, 3);
  }
  if (account === 'risk') {
    write({ ok: false, error: { code: 'RISK_CONTROL', message: 'FAIL_SYS_USER_VALIDATE 滑块验证' } }, 5);
  }
  if (account === 'offline') {
    write({ ok: false, error: { code: 'NETWORK', message: '网络错误' } }, 6);
  }
  write({
    ok: true,
    data: { id: '1000000002', name: '闲鱼测试号' },
    error: null,
  });
}

if (resource === 'auth' && action === 'login') {
  if (account === 'noqr') {
    process.stderr.write('登录失败：无法生成二维码\n');
    process.exit(1);
  }
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const path = join(tmpdir(), `fake-xianyu-qr-${account}.png`);
  writeFileSync(path, Buffer.from(PNG, 'base64'));
  process.stderr.write(`[catbus] 请用闲鱼 App 扫码并确认。二维码图片：${path}\n`);
  process.exit(0);
}

if (resource === 'msg' && action === 'history') {
  if (account === 'risk') {
    process.stderr.write(`${JSON.stringify({ ok: false, error: { code: 'RISK_CONTROL', message: 'FAIL_SYS_USER_VALIDATE 滑块验证' } })}\n`);
    process.exit(5);
  }
  process.stdout.write(`${JSON.stringify({
    id: 'm1',
    conversation_id: '68900000001',
    from: { id: '1000000004', name: '买家' },
    type: 'text',
    text: '探测',
    media: [],
    created_at: '2026-11-14T14:00:00+08:00',
  })}\n`);
  process.exit(0);
}

if (resource === 'auth' && action === 'logout') {
  write({ ok: true, data: null, error: null });
}

write({ ok: false, error: { code: 'USAGE', message: `unexpected ${resource} ${action}` } }, 2);
