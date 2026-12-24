#!/usr/bin/env node
// 假 bili-cli：实现 provider 用到的 `dm watch` / `dm send` / `auth login|status|logout`。
// 通过环境变量控制事件、输出和登录状态；不碰网络、不需要真实 B站账号。
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(code, message, hint, exitCode = 1) {
  emit({ ok: false, error: { code, message, ...(hint ? { hint } : {}) } });
  process.exit(exitCode);
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function valueAfter(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function allAfter(name) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1] !== undefined) {
      values.push(args[index + 1]);
      index += 1;
    }
  }
  return values;
}

if (args[0] === 'dm' && args[1] === 'watch') {
  const raw = process.env.FAKE_BILI_EVENTS;
  const events = raw
    ? JSON.parse(raw)
    : [
      { event: 'ready', me: 100, push: false, poll_every: 20 },
      {
        event: 'message',
        uid: 456,
        name: '测试用户',
        from: 'them',
        type: 'text',
        text: '你好',
        time: '2026-11-14T10:00:00.000Z',
        seqno: 1,
      },
    ];

  for (const event of events) emit(event);
  const exitCode = Number(process.env.FAKE_BILI_WATCH_EXIT ?? 0);
  if (exitCode !== 0 || process.env.FAKE_BILI_WATCH_ONCE === '1') {
    process.exit(exitCode);
  }

  const timer = setInterval(() => {}, 60_000);
  const stop = () => {
    clearInterval(timer);
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} else if (args[0] === 'dm' && args[1] === 'send') {
  const uid = args[2];
  const images = allAfter('--image');
  const file = valueAfter('--file');
  const stdin = file === '-' ? readStdin() : '';
  const record = {
    argv: args,
    uid,
    text: stdin || null,
    images: images.map((path) => ({
      path,
      exists: (() => {
        try {
          return statSync(path).isFile();
        } catch {
          return false;
        }
      })(),
      size: (() => {
        try {
          return statSync(path).size;
        } catch {
          return 0;
        }
      })(),
    })),
    allowNew: args.includes('--allow-new'),
  };
  const recordPath = process.env.FAKE_BILI_ARGS_FILE;
  if (recordPath) writeFileSync(recordPath, JSON.stringify(record));

  const raw = process.env.FAKE_BILI_SEND_RESULT;
  if (raw) {
    const envelope = JSON.parse(raw);
    emit(envelope);
    process.exit(envelope.ok === true ? 0 : Number(process.env.FAKE_BILI_SEND_EXIT ?? 1));
  }

  emit({
    ok: true,
    data: {
      uid: Number(uid),
      text: stdin || null,
      images: images.length > 0 ? images : null,
      sent: true,
      msg_keys: ['7001'],
    },
  });
} else if (args[0] === 'user' && args[1] === 'info') {
  if (process.env.FAKE_BILI_USER_INFO_MISSING === '1') {
    fail('invalid_argument', 'unknown command: user info', null, 2);
  }
  const raw = process.env.FAKE_BILI_USER_INFO;
  if (raw) {
    const envelope = JSON.parse(raw);
    emit(envelope);
    process.exit(envelope.ok === true ? 0 : Number(process.env.FAKE_BILI_USER_INFO_EXIT ?? 1));
  }
  emit({
    ok: true,
    data: {
      mid: Number(args[2]),
      name: process.env.FAKE_BILI_USER_INFO_NAME ?? '测试对端',
      level: 6,
    },
  });
} else if (args[0] === 'auth' && args[1] === 'login') {
  const qrOut = valueAfter('--qr-out');
  if (qrOut) writeFileSync(qrOut, Buffer.from('fake-qr-png'));
  const raw = process.env.FAKE_BILI_AUTH_LOGIN;
  if (raw) {
    const envelope = JSON.parse(raw);
    emit(envelope);
    process.exit(envelope.ok === true ? 0 : Number(process.env.FAKE_BILI_AUTH_LOGIN_EXIT ?? 1));
  }
  emit({
    ok: true,
    data: {
      logged_in: false,
      status: 'pending',
      qr_url: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=fake',
      qr_image: qrOut,
      expires_in: 180,
    },
  });
} else if (args[0] === 'auth' && args[1] === 'status') {
  let envelope = null;
  const sequenceFile = process.env.FAKE_BILI_AUTH_STATUS_SEQUENCE_FILE;
  if (sequenceFile && existsSync(sequenceFile)) {
    const state = JSON.parse(readFileSync(sequenceFile, 'utf8'));
    const sequence = Array.isArray(state.sequence) ? state.sequence : [];
    if (sequence.length > 0) {
      const index = Math.min(Number(state.index ?? 0), sequence.length - 1);
      envelope = sequence[index];
      state.index = Number(state.index ?? 0) + 1;
      writeFileSync(sequenceFile, JSON.stringify(state));
    }
  }
  if (!envelope && process.env.FAKE_BILI_AUTH_STATUS) {
    envelope = JSON.parse(process.env.FAKE_BILI_AUTH_STATUS);
  }
  if (!envelope) {
    envelope = {
      ok: true,
      data: { logged_in: true, user: { mid: 10000001, name: '测试账号', level: 5 } },
    };
  }
  emit(envelope);
  process.exit(envelope.ok === true ? 0 : Number(process.env.FAKE_BILI_AUTH_STATUS_EXIT ?? 1));
} else if (args[0] === 'auth' && args[1] === 'logout') {
  emit({ ok: true, data: { logged_in: false, removed: true } });
} else {
  fail('invalid_argument', `unknown fake bili command: ${args.join(' ')}`, null, 2);
}
