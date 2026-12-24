<script setup>
// 轻量 toast 容器：右上角堆叠，自动消失由页面计时（3s），这里只负责渲染与关闭。
defineProps({
  items: { type: Array, default: () => [] },
});

defineEmits(['dismiss']);
</script>

<template>
  <div
    class="fixed z-[70] flex flex-col items-end gap-2 pointer-events-none top-4 end-4"
    aria-live="polite"
    aria-atomic="false"
  >
    <div
      v-for="item in items"
      :key="item.id"
      class="pointer-events-auto flex items-start gap-2 max-w-xs px-3 py-2 text-xs border rounded-lg shadow-lg bg-n-solid-0 dark:bg-n-solid-2"
      :class="
        item.type === 'error'
          ? 'border-n-ruby-9/40 text-n-ruby-11'
          : 'border-n-teal-9/40 text-n-teal-11'
      "
      role="status"
    >
      <span
        class="mt-0.5 shrink-0"
        :class="
          item.type === 'error'
            ? 'i-lucide-circle-alert size-3.5'
            : 'i-lucide-circle-check size-3.5'
        "
        aria-hidden="true"
      />
      <p class="min-w-0 leading-snug break-words">{{ item.text }}</p>
      <button
        type="button"
        class="shrink-0 text-n-slate-10 hover:text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        aria-label="关闭提示"
        @click="$emit('dismiss', item.id)"
      >
        <span class="i-lucide-x size-3.5" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>