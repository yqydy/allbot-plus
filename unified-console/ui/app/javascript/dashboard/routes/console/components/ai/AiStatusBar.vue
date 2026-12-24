<script setup>
// AI 引擎监听状态条：监听中/已停止、最近事件时间、已处理/失败/队列/游标。
// 数据由页面每 3 秒轮询 GET /api/console/ai/status 后传入。
import { computed } from 'vue';

import { formatTime } from '../../console-api';

const props = defineProps({
  status: { type: Object, default: null },
  error: { type: String, default: '' },
  loading: { type: Boolean, default: false },
});

const emit = defineEmits(['refresh']);

const watching = computed(() => Boolean(props.status?.watching));
const known = computed(() => Boolean(props.status));

const stateLabel = computed(() => {
  if (!known.value) return props.loading ? '检测中' : '未检测';
  return watching.value ? '监听中' : '已停止';
});

const stateBadge = computed(() => {
  if (!known.value) return 'bg-n-amber-9/10 text-n-amber-11 border-n-amber-9/30';
  return watching.value
    ? 'bg-n-teal-9/10 text-n-teal-11 border-n-teal-9/30'
    : 'bg-n-ruby-9/10 text-n-ruby-11 border-n-ruby-9/30';
});

const stateDot = computed(() => {
  if (!known.value) return 'bg-n-amber-9 animate-pulse';
  return watching.value ? 'bg-n-teal-9' : 'bg-n-ruby-9';
});

const engineHint = computed(() => {
  const code = props.status?.error;
  if (!code) return '';
  if (code === 'AI_ENGINE_NOT_READY') {
    return 'AI 引擎未就绪：适配层尚未建立 AllBot 事件订阅，请确认 AllBot 已启动后重启适配层。';
  }
  return String(code);
});

const failedCount = computed(() => Number(props.status?.failed) || 0);

const stats = computed(() => {
  const current = props.status || {};
  return [
    { key: 'lastEventAt', label: '最近事件', value: formatTime(current.lastEventAt) },
    { key: 'processed', label: '已处理', value: current.processed ?? '—' },
    { key: 'failed', label: '失败', value: current.failed ?? '—', ruby: failedCount.value > 0 },
    { key: 'queued', label: '队列', value: current.queued ?? '—' },
    { key: 'cursor', label: '游标', value: current.cursor ?? '—' },
  ];
});
</script>

<template>
  <section
    class="border rounded-xl border-n-weak bg-n-solid-1 shadow-sm dark:bg-n-solid-2"
    aria-label="AI 引擎监听状态"
  >
    <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
      <div class="flex flex-wrap items-center gap-2 min-w-0">
        <span
          class="inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium border rounded-full"
          :class="stateBadge"
        >
          <span class="rounded-full size-1.5" :class="stateDot" aria-hidden="true" />
          <span>{{ stateLabel }}</span>
        </span>
        <span class="text-xs text-n-slate-10">每 3 秒自动刷新</span>
      </div>

      <div class="flex flex-wrap items-end gap-x-5 gap-y-2">
        <div v-for="stat in stats" :key="stat.key" class="flex flex-col">
          <span class="text-xs text-n-slate-10">{{ stat.label }}</span>
          <span
            class="text-sm font-medium tabular-nums"
            :class="stat.ruby ? 'text-n-ruby-11' : 'text-n-slate-12'"
          >
            {{ stat.value }}
          </span>
        </div>

        <button
          type="button"
          class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          :disabled="loading"
          @click="emit('refresh')"
        >
          <span
            class="i-lucide-refresh-cw size-3.5"
            :class="loading ? 'animate-spin' : ''"
            aria-hidden="true"
          />
          刷新
        </button>
      </div>
    </div>

    <p v-if="engineHint" class="px-4 pb-3 text-xs break-words text-n-amber-11 sm:px-6">
      {{ engineHint }}
    </p>
    <p v-if="error" class="px-4 pb-3 text-xs break-words text-n-ruby-11 sm:px-6">
      {{ error }}
    </p>
    <p class="px-4 pb-3 text-xs text-n-slate-10 sm:px-6">
      引擎启停由适配层控制；需要停用自动回复时，可停用或删除对应规则，或停止适配层。
    </p>
  </section>
</template>
