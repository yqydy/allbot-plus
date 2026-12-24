<script setup>
// Centered empty state: icon + title + one-line description + optional action.
defineProps({
  icon: { type: String, default: 'i-lucide-inbox' },
  title: { type: String, default: '暂无数据' },
  description: { type: String, default: '' },
});
</script>

<template>
  <div class="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
    <span
      class="grid rounded-full size-12 place-content-center bg-n-alpha-2 text-n-slate-10"
    >
      <span :class="icon" class="size-5" aria-hidden="true" />
    </span>
    <p class="mt-2 text-sm font-medium text-n-slate-12">{{ title }}</p>
    <p v-if="description" class="max-w-md text-xs text-n-slate-11">
      {{ description }}
    </p>
    <div v-if="$slots.actions" class="mt-2">
      <slot name="actions" />
    </div>
  </div>
</template>