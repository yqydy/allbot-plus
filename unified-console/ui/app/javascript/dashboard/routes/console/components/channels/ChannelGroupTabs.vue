<script setup>
// 分组 Tab：全部 / 官方 / 协议 / 自动化 / 工具，带数量角标。
import { GROUP_TABS } from './channel-helpers';

defineProps({
  modelValue: { type: String, default: 'all' },
  counts: { type: Object, default: () => ({}) },
});

defineEmits(['update:modelValue']);
</script>

<template>
  <div
    class="flex flex-wrap items-center gap-1.5"
    role="tablist"
    aria-label="渠道分组"
  >
    <template v-for="tab in GROUP_TABS" :key="tab.key">
      <button
        v-if="tab.key === 'all' || (counts[tab.key] ?? 0) > 0"
        type="button"
        role="tab"
        :aria-selected="modelValue === tab.key"
        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        :class="
          modelValue === tab.key
            ? 'border-n-blue-9/40 bg-n-blue-9/10 text-n-blue-11'
            : 'border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2'
        "
        @click="$emit('update:modelValue', tab.key)"
      >
        {{ tab.label }}
        <span
          class="px-1 text-[10px] font-normal tabular-nums rounded-full"
          :class="
            modelValue === tab.key
              ? 'bg-n-blue-9/15 text-n-blue-11'
              : 'bg-n-alpha-2 text-n-slate-10'
          "
        >
          {{ counts[tab.key] ?? 0 }}
        </span>
      </button>
    </template>
  </div>
</template>
