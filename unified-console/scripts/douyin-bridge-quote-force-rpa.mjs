#!/usr/bin/env node
// 抖音引用消息不让 AllBot 桌面 HTTP bridge 直接发送降级文本，
// 返回可被 provider.isPlatformRisk() 识别的 10509，使其转入网页版 RPA daemon。
const line = `${JSON.stringify({
  ok: false,
  code: 'UPSTREAM',
  statusCode: 3,
  checkCode: 10509,
  error: '抖音引用发送改由 Edge/Chrome 网页版 RPA 执行',
})}\n`;
const timer = setTimeout(() => process.exit(1), 500);
timer.unref?.();
process.stdout.write(line, () => {
  clearTimeout(timer);
  process.exit(1);
});
