<script setup>
// AI 接管模式徽章：off（关闭）/ suggest（只生成建议不发送）/ auto（自动发送）。
import { computed } from 'vue';

const props = defineProps({
  mode: { type: String, default: 'off' },
  label: { type: String, default: '' },
});

const MODE_MAP = {
  off: {
    text: '关闭',
    dot: 'bg-n-slate-8',
    badge: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
  },
  suggest: {
    text: '建议',
    dot: 'bg-n-amber-9',
    badge: 'bg-n-amber-9/10 text-n-amber-11 border-n-amber-9/30',
  },
  auto: {
    text: '自动',
    dot: 'bg-n-teal-9',
    badge: 'bg-n-teal-9/10 text-n-teal-11 border-n-teal-9/30',
  },
};

const FALLBACK = {
  text: '未知',
  dot: 'bg-n-slate-8',
  badge: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
};

const current = computed(() => MODE_MAP[props.mode] || FALLBACK);
const text = computed(() => props.label || current.value.text);
</script>

<template>
  <span
    class="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium border rounded-full"
    :class="current.badge"
  >
    <span
      class="rounded-full size-1.5"
      :class="current.dot"
      aria-hidden="true"
    />
    <span>{{ text }}</span>
  </span>
</template>