// 容器内 ffmpeg 抓屏的契约测试：全部注入假 runner，不碰真实 Docker / X11。
import test from 'node:test';
import assert from 'node:assert/strict';

import { captureWindow, SCREENSHOT_MAX_BASE64_CHARS } from '../src/screenshot.js';

// 1x1 透明 PNG，足够验证 base64 拼装与字节数。
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function createFakeRunner({ ffmpeg = { code: 0, stdout: '', stderr: '' }, base64 = TINY_PNG, throwOn } = {}) {
  const calls = [];
  async function run(args, opts = {}) {
    calls.push({ args, opts });
    const command = args[2];
    if (throwOn === command) throw new Error(`模拟 ${command} 异常`);
    if (command === 'ffmpeg') {
      if (typeof ffmpeg === 'function') return ffmpeg(args, opts);
      return ffmpeg;
    }
    if (command === 'base64') {
      if (typeof base64 === 'function') return base64(args, opts);
      if (base64 && typeof base64 === 'object') return base64;
      return { code: 0, stdout: `${base64}\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }
  return { calls, run };
}

test('captureWindow：带 rect 时只抓取窗口区域并返回 data URL', async () => {
  const runner = createFakeRunner();
  const result = await captureWindow({
    runner,
    containerName: 'allbot-wechat-selkies-probe2',
    rect: [820, 324, 280, 380],
  });

  assert.equal(result.ok, true);
  assert.equal(result.mime, 'image/png');
  assert.equal(result.dataUrl, `data:image/png;base64,${TINY_PNG}`);
  assert.equal(result.bytes, Buffer.from(TINY_PNG, 'base64').length);

  const ffmpegCalls = runner.calls.filter((call) => call.args[2] === 'ffmpeg');
  assert.equal(ffmpegCalls.length, 1, '区域截图成功时不应再抓整屏');
  const ffmpegCall = ffmpegCalls[0];
  assert.deepEqual(ffmpegCall.args.slice(0, 3), ['exec', 'allbot-wechat-selkies-probe2', 'ffmpeg']);
  assert.ok(ffmpegCall.args.includes('x11grab'));
  assert.ok(ffmpegCall.args.includes('-video_size'));
  // 区域截图：video_size 是窗口尺寸，输入是 display+x,y，不再用 -vf crop。
  assert.deepEqual(ffmpegCall.args.slice(ffmpegCall.args.indexOf('-video_size'), ffmpegCall.args.indexOf('-video_size') + 2), ['-video_size', '280x380']);
  assert.deepEqual(ffmpegCall.args.slice(ffmpegCall.args.indexOf('-i'), ffmpegCall.args.indexOf('-i') + 2), ['-i', ':20+820,324']);
  assert.equal(ffmpegCall.args.some((arg) => typeof arg === 'string' && arg.startsWith('crop=')), false);
  assert.equal(ffmpegCall.args.includes('-vf'), false);
  assert.ok(ffmpegCall.args.includes('/tmp/allbot-wechat-qr.png'));
  assert.equal(ffmpegCall.opts.timeout, 5000);

  const base64Call = runner.calls.find((call) => call.args[2] === 'base64');
  assert.deepEqual(base64Call.args, ['exec', 'allbot-wechat-selkies-probe2', 'base64', '/tmp/allbot-wechat-qr.png']);
});

test('captureWindow：rect 缺失时抓整屏，不带 crop', async () => {
  const runner = createFakeRunner();
  const result = await captureWindow({ runner, containerName: 'box' });

  assert.equal(result.ok, true);
  const ffmpegCall = runner.calls.find((call) => call.args[2] === 'ffmpeg');
  assert.equal(ffmpegCall.args.some((arg) => arg.startsWith('crop=')), false);
  assert.ok(ffmpegCall.args.includes('1920x1080'));
  assert.ok(ffmpegCall.args.includes(':20'));
});

test('captureWindow：自定义 format 与显示参数', async () => {
  const runner = createFakeRunner();
  const result = await captureWindow({
    runner,
    containerName: 'box',
    format: 'jpeg',
    display: ':21',
    screen: '1280x720',
    rect: [10, 20, 30, 40],
  });

  assert.equal(result.mime, 'image/jpeg');
  assert.match(result.dataUrl, /^data:image\/jpeg;base64,/);
  const ffmpegCall = runner.calls.find((call) => call.args[2] === 'ffmpeg');
  assert.ok(ffmpegCall.args.includes('30x40'));
  assert.ok(ffmpegCall.args.includes(':21+10,20'));
  assert.ok(ffmpegCall.args.includes('/tmp/allbot-wechat-qr.jpeg'));
});

test('captureWindow：区域截图 ffmpeg 失败时回退整屏 + crop', async () => {
  let ffmpegCalls = 0;
  const runner = createFakeRunner({
    ffmpeg: () => {
      ffmpegCalls += 1;
      return ffmpegCalls === 1
        ? { code: 1, stdout: '', stderr: 'region failed' }
        : { code: 0, stdout: '', stderr: '' };
    },
  });
  const result = await captureWindow({
    runner,
    containerName: 'box',
    rect: [820, 324, 280, 380],
    screen: '1920x1080',
  });

  assert.equal(result.ok, true);
  const calls = runner.calls.filter((call) => call.args[2] === 'ffmpeg').map((call) => call.args);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('280x380'));
  assert.ok(calls[0].includes(':20+820,324'));
  assert.ok(calls[1].includes('1920x1080'));
  assert.ok(calls[1].includes(':20'));
  assert.ok(calls[1].includes('crop=280:380:820:324'));
});

test('captureWindow：区域截图文件缺失时回退整屏 + crop', async () => {
  let base64Calls = 0;
  const runner = createFakeRunner({
    base64: () => {
      base64Calls += 1;
      return base64Calls === 1
        ? { code: 1, stdout: '', stderr: 'No such file' }
        : { code: 0, stdout: `${TINY_PNG}\n`, stderr: '' };
    },
  });
  const result = await captureWindow({ runner, containerName: 'box', rect: [10, 20, 30, 40] });

  assert.equal(result.ok, true);
  const calls = runner.calls.filter((call) => call.args[2] === 'ffmpeg').map((call) => call.args);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes('crop=30:40:10:20'));
});

test('captureWindow：ffmpeg 失败映射为 SCREENSHOT_FAILED', async () => {
  const runner = createFakeRunner({
    ffmpeg: { code: 1, stdout: '', stderr: 'Cannot open display :20' },
  });
  const result = await captureWindow({ runner, containerName: 'box', rect: [1, 2, 3, 4] });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCREENSHOT_FAILED');
  assert.match(result.error, /Cannot open display/);
});

test('captureWindow：base64 读取失败映射为 SCREENSHOT_FAILED', async () => {
  const runner = createFakeRunner({
    base64: { code: 1, stdout: '', stderr: 'No such file' },
  });
  const result = await captureWindow({ runner, containerName: 'box' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCREENSHOT_FAILED');
  assert.match(result.error, /No such file/);
});

test('captureWindow：base64 超过上限时显式拒绝，不截断', async () => {
  const huge = 'A'.repeat(SCREENSHOT_MAX_BASE64_CHARS + 1);
  const runner = createFakeRunner({ base64: huge });
  const result = await captureWindow({ runner, containerName: 'box' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCREENSHOT_FAILED');
  assert.match(result.error, /过大/);
  assert.match(result.error, new RegExp(String(SCREENSHOT_MAX_BASE64_CHARS)));
});

test('captureWindow：空截图视为失败', async () => {
  const runner = createFakeRunner({ base64: '' });
  const result = await captureWindow({ runner, containerName: 'box' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCREENSHOT_FAILED');
  assert.match(result.error, /为空/);
});

test('captureWindow：runner 抛错时收敛为 SCREENSHOT_FAILED', async () => {
  const runner = createFakeRunner({ throwOn: 'ffmpeg' });
  const result = await captureWindow({ runner, containerName: 'box' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'SCREENSHOT_FAILED');
  assert.match(result.error, /模拟 ffmpeg 异常/);
});

test('captureWindow：缺少 runner / containerName 直接失败', async () => {
  assert.equal((await captureWindow({ containerName: 'box' })).code, 'SCREENSHOT_FAILED');
  assert.equal((await captureWindow({ runner: createFakeRunner() })).code, 'SCREENSHOT_FAILED');
});
