// 页面级 toast 队列：右上角展示，默认 3 秒后自动消失，最多保留 4 条。
// 由页面持有状态、ToastHost 负责渲染，避免每个操作按钮各自实现提示。
import { onBeforeUnmount, ref } from 'vue';

const DEFAULT_TIMEOUT_MS = 3000;
const MAX_ITEMS = 4;

export function useToast() {
  const items = ref([]);
  const timers = new Map();
  let seq = 0;

  function dismiss(id) {
    const timer = timers.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.delete(id);
    }
    items.value = items.value.filter(item => item.id !== id);
  }

  function push(message, tone = 'success', timeoutMs = DEFAULT_TIMEOUT_MS) {
    const text = String(message ?? '').trim();
    if (!text) return null;

    seq += 1;
    const id = `toast-${Date.now()}-${seq}`;
    items.value = [...items.value, { id, message: text, tone }].slice(-MAX_ITEMS);
    timers.set(
      id,
      setTimeout(() => dismiss(id), Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
    );
    return id;
  }

  function clear() {
    timers.forEach(timer => clearTimeout(timer));
    timers.clear();
    items.value = [];
  }

  onBeforeUnmount(clear);

  return { items, push, dismiss, clear };
}