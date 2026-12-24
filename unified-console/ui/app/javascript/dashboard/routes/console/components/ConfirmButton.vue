<script setup>
// Destructive/important action button with a second confirmation dialog.
// Reuses Chatwoot's Dialog component so focus trap and backdrop match the app.
import { ref } from 'vue';
import Dialog from 'dashboard/components-next/dialog/Dialog.vue';

const props = defineProps({
  title: { type: String, default: '确认操作' },
  message: { type: String, default: '该操作不可撤销，确定继续吗？' },
  danger: { type: Boolean, default: false },
  confirmLabel: { type: String, default: '确认' },
  cancelLabel: { type: String, default: '取消' },
  disabled: { type: Boolean, default: false },
});

const emit = defineEmits(['confirm']);

const dialogRef = ref(null);

const open = () => {
  if (props.disabled) return;
  dialogRef.value?.open();
};

const handleConfirm = () => {
  dialogRef.value?.close();
  emit('confirm');
};
</script>

<template>
  <div class="inline-flex">
    <button
      type="button"
      class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
      :class="
        danger
          ? 'border-n-ruby-9/40 text-n-ruby-11 hover:bg-n-ruby-9/10'
          : 'border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2'
      "
      :disabled="disabled"
      @click="open"
    >
      <slot>删除</slot>
    </button>

    <Dialog
      ref="dialogRef"
      :type="danger ? 'alert' : 'edit'"
      :title="title"
      :description="message"
      :confirm-button-label="confirmLabel"
      :cancel-button-label="cancelLabel"
      @confirm="handleConfirm"
    />
  </div>
</template>