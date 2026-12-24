<script setup>
// SkyBot 四页共用右侧抽屉：固定宽、Esc 关闭、点击遮罩关闭、焦点进入面板。
// 表单提交按钮放 footer 插槽（用 form="..." 关联表单），内容放默认插槽。
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  subtitle: { type: String, default: '' },
  size: { type: String, default: 'md' },
});

const emit = defineEmits(['close']);

const SIZES = {
  sm: 'max-w-[420px]',
  md: 'max-w-[560px]',
  lg: 'max-w-[760px]',
};

const panelRef = ref(null);

const onKeydown = event => {
  if (event.key === 'Escape') {
    event.stopPropagation();
    emit('close');
  }
};

watch(
  () => props.open,
  async open => {
    if (!open) {
      window.removeEventListener('keydown', onKeydown);
      return;
    }
    window.addEventListener('keydown', onKeydown);
    await nextTick();
    panelRef.value?.focus();
  }
);

onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-40 flex justify-end"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
    >
      <div
        class="absolute inset-0 bg-black/40"
        aria-hidden="true"
        @click="emit('close')"
      />

      <div
        ref="panelRef"
        tabindex="-1"
        class="relative flex flex-col w-full h-full bg-n-solid-1 border-s border-n-weak shadow-lg dark:bg-n-solid-2 focus:outline-none"
        :class="SIZES[size] || SIZES.md"
      >
        <header
          class="flex items-start justify-between gap-3 px-4 py-3 border-b border-n-weak sm:px-6"
        >
          <div class="min-w-0">
            <h2 class="text-base font-medium break-words text-n-slate-12">
              {{ title }}
            </h2>
            <p v-if="subtitle" class="mt-0.5 text-xs break-all text-n-slate-10">
              {{ subtitle }}
            </p>
          </div>
          <button
            type="button"
            class="grid rounded place-content-center size-7 shrink-0 text-n-slate-10 hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            aria-label="关闭抽屉"
            @click="emit('close')"
          >
            <span class="i-lucide-x size-4" aria-hidden="true" />
          </button>
        </header>

        <div class="flex-1 min-h-0 px-4 py-4 overflow-y-auto sm:px-6">
          <slot />
        </div>

        <footer
          v-if="$slots.footer"
          class="flex items-center justify-end gap-2 px-4 py-3 border-t border-n-weak sm:px-6"
        >
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>