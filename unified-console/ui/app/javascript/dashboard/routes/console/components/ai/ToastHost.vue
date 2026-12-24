<script setup>
// 操作反馈提示（右上角）：成功/失败/说明，3 秒自动消失，可手动关闭。
defineProps({
  items: { type: Array, default: () => [] },
});

const emit = defineEmits(['dismiss']);

const TONE_MAP = {
  success: {
    border: 'border-n-teal-9/40',
    icon: 'i-lucide-circle-check text-n-teal-11',
  },
  error: {
    border: 'border-n-ruby-9/40',
    icon: 'i-lucide-circle-alert text-n-ruby-11',
  },
  info: {
    border: 'border-n-weak',
    icon: 'i-lucide-info text-n-slate-10',
  },
};

const toneOf = tone => TONE_MAP[tone] || TONE_MAP.info;
</script>

<template>
  <Teleport to="body">
    <div
      class="fixed z-50 flex flex-col items-end gap-2 pointer-events-none top-4 end-4"
      role="status"
      aria-live="polite"
    >
      <div
        v-for="item in items"
        :key="item.id"
        class="flex items-start w-72 gap-2 px-3 py-2 text-sm border rounded-lg shadow-lg pointer-events-auto bg-n-solid-1 dark:bg-n-solid-2"
        :class="toneOf(item.tone).border"
      >
        <span
          :class="toneOf(item.tone).icon"
          class="mt-0.5 size-4 shrink-0"
          aria-hidden="true"
        />
        <p class="flex-1 min-w-0 break-words text-n-slate-12">
          {{ item.message }}
        </p>
        <button
          type="button"
          class="shrink-0 opacity-70 hover:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          aria-label="关闭提示"
          @click="emit('dismiss', item.id)"
        >
          <span class="i-lucide-x size-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  </Teleport>
</template>