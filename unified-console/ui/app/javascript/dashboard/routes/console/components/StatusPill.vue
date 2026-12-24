<script setup>
// Colored dot + text for service/channel/account state.
import { computed } from 'vue';

const props = defineProps({
  status: {
    type: String,
    default: 'pending',
    validator: value =>
      ['online', 'offline', 'error', 'pending', 'unbound'].includes(value),
  },
  // Optional override for cases like 已连接/未连接 while keeping the color map.
  label: { type: String, default: '' },
});

const STATUS_MAP = {
  online: {
    text: '在线',
    dot: 'bg-n-teal-9',
    badge: 'bg-n-teal-9/10 text-n-teal-11 border-n-teal-9/30',
  },
  offline: {
    text: '离线',
    dot: 'bg-n-slate-8',
    badge: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
  },
  error: {
    text: '异常',
    dot: 'bg-n-ruby-9',
    badge: 'bg-n-ruby-9/10 text-n-ruby-11 border-n-ruby-9/30',
  },
  pending: {
    text: '等待中',
    dot: 'bg-n-amber-9',
    badge: 'bg-n-amber-9/10 text-n-amber-11 border-n-amber-9/30',
  },
  unbound: {
    text: '未绑定',
    dot: 'bg-n-slate-8',
    badge: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
  },
};

const FALLBACK = {
  text: '未知',
  dot: 'bg-n-slate-8',
  badge: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
};

const current = computed(() => STATUS_MAP[props.status] || FALLBACK);
const text = computed(() => props.label || current.value.text);
</script>

<template>
  <span
    class="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium border rounded-full whitespace-nowrap"
    :class="current.badge"
  >
    <span
      class="rounded-full size-1.5"
      :class="[current.dot, status === 'pending' ? 'animate-pulse' : '']"
      aria-hidden="true"
    />
    <span>{{ text }}</span>
  </span>
</template>
