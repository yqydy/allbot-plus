// 简单串行队列：前一个任务（成功或失败）结束后再跑下一个，并保留固定间隔。
function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function createSerialQueue({ gapMs = 800, sleepImpl = defaultSleep } = {}) {
  let tail = Promise.resolve();
  return function run(task) {
    const execute = async () => {
      try {
        return await task();
      } finally {
        if (gapMs > 0) await sleepImpl(gapMs);
      }
    };
    const next = tail.then(execute, execute);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}
