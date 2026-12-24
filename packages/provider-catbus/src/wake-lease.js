// 出站时临时让出唤醒连接：pause → 等待服务端释放 → 发送 → 无论成败 resume。
function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function createWakeLease({
  pauseMs = 15000,
  settleMs = 1200,
  sleepImpl = defaultSleep,
} = {}) {
  return async function withWakePaused(runtime, task) {
    runtime?.pause?.(pauseMs);
    try {
      await sleepImpl(settleMs);
      return await task();
    } finally {
      runtime?.resume?.();
    }
  };
}
