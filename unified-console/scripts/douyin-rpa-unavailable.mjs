#!/usr/bin/env node
// AllBot 的一次性网页版兜底不支持原生引用；daemon 不可用时明确失败，避免静默发降级文本。
const line = `${JSON.stringify({
  ok: false,
  code: 'RPA_UNAVAILABLE',
  error: '抖音 Edge/Chrome 网页版 RPA 暂不可用，引用消息未发送',
  outcomeKnown: true,
})}\n`;
const timer = setTimeout(() => process.exit(1), 500);
timer.unref?.();
process.stdout.write(line, () => {
  clearTimeout(timer);
  process.exit(1);
});
