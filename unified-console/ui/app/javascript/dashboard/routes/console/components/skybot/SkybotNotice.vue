<script setup>
// 页内提示条：info / warn / error / success，可带右侧操作插槽。
// 用于「SkyBot 未启动」「插件运行时未连接」「已有规则将被更新」等真实状态说明。
defineProps({
  tone: { type: String, default: 'info' },
  title: { type: String, default: '' },
  message: { type: String, default: '' },
});

const TONES = {
  info: {
    box: 'border-n-weak bg-n-alpha-1 text-n-slate-11',
    icon: 'i-lucide-info text-n-slate-10',
  },
  warn: {
    box: 'border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11',
    icon: 'i-lucide-triangle-alert text-n-amber-11',
  },
  error: {
    box: 'border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11',
    icon: 'i-lucide-circle-alert text-n-ruby-11',
  },
  success: {
    box: 'border-n-teal-9/40 bg-n-teal-9/10 text-n-teal-11',
    icon: 'i-lucide-circle-check text-n-teal-11',
  },
};

const toneOf = tone => TONES[tone] || TONES.info;
</script>

<template>
  <div
    class="flex flex-wrap items-start justify-between gap-3 px-3 py-2.5 text-xs border rounded-lg"
    :class="toneOf(tone).box"
    :role="tone === 'error' ? 'alert' : 'status'"
  >
    <div class="flex items-start min-w-0 gap-2">
      <span
        :class="toneOf(tone).icon"
        class="mt-0.5 size-4 shrink-0"
        aria-hidden="true"
      />
      <div class="min-w-0">
        <p v-if="title" class="font-medium break-words">{{ title }}</p>
        <p v-if="message" class="min-w-0 break-words" :class="title ? 'mt-0.5' : ''">
          {{ message }}
        </p>
        <slot />
      </div>
    </div>
    <div v-if="$slots.actions" class="flex flex-wrap items-center gap-2">
      <slot name="actions" />
    </div>
  </div>
</template>