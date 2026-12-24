// 事件保留调度：只清理非保留类型，默认 30 天，0 表示关闭。
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function createEventRetention({
  store,
  retentionDays = 30,
  intervalMs = DEFAULT_INTERVAL_MS,
  now = Date.now,
  logger = { error() {} },
  onPrune = null,
} = {}) {
  const days = Number(retentionDays);
  const enabled = Number.isFinite(days) && days > 0 && typeof store?.pruneEvents === 'function';
  let timer = null;
  let kick = null;
  let stopped = false;

  function run() {
    if (stopped || !enabled) return { ok: false, skipped: true };
    try {
      const before = now() - days * 24 * 60 * 60 * 1000;
      const result = store.pruneEvents({ before });
      const summary = { ...result, before, retentionDays: days };
      onPrune?.(summary);
      return { ok: true, ...summary };
    } catch (error) {
      logger.error('事件清理失败', error);
      return { ok: false, error };
    }
  }

  function start() {
    if (!enabled || timer) return;
    kick = setTimeout(run, 0);
    kick.unref?.();
    timer = setInterval(run, intervalMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (kick) clearTimeout(kick);
    if (timer) clearInterval(timer);
    kick = null;
    timer = null;
  }

  return { enabled, run, start, stop };
}
