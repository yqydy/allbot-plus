<script setup>
// Page shell for every console screen: title, description, action slot, inline
// error bar with retry and a skeleton (never a full-page spinner).
//
// `loading` is meant for the *initial* load only, e.g. `:loading="loading && !data"`,
// so background polling does not flash the skeleton every few seconds.
import { computed } from 'vue';

const props = defineProps({
  title: { type: String, required: true },
  description: { type: String, default: '' },
  loading: { type: Boolean, default: false },
  error: { type: [String, Object], default: null },
});

const emit = defineEmits(['retry']);

const errorText = computed(() => {
  if (!props.error) return '';
  if (typeof props.error === 'string') return props.error;
  return props.error.message || String(props.error);
});
</script>

<template>
  <div class="flex flex-col w-full h-full min-w-0 overflow-y-auto">
    <div class="w-full max-w-6xl px-4 py-4 mx-auto sm:px-6 lg:px-8 lg:py-6">
      <header class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <h1 class="text-2xl font-semibold text-n-slate-12">
            {{ title }}
          </h1>
          <p v-if="description" class="mt-1 text-sm text-n-slate-11">
            {{ description }}
          </p>
        </div>
        <div v-if="$slots.actions" class="flex flex-wrap items-center gap-2">
          <slot name="actions" />
        </div>
      </header>

      <div
        v-if="errorText"
        role="alert"
        class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 mt-4 text-sm border rounded-xl border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11 dark:bg-n-ruby-9/20"
      >
        <div class="flex items-start min-w-0 gap-2">
          <span
            class="i-lucide-circle-alert mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <p class="min-w-0 break-words">{{ errorText }}</p>
        </div>
        <button
          type="button"
          class="px-2.5 py-1 text-xs font-medium border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          @click="emit('retry')"
        >
          重试
        </button>
      </div>

      <div v-if="loading" class="mt-6 space-y-4" aria-busy="true">
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div
            v-for="index in 4"
            :key="index"
            class="h-24 rounded-xl bg-n-alpha-2 animate-pulse"
          />
        </div>
        <div class="h-40 rounded-xl bg-n-alpha-2 animate-pulse" />
        <div class="h-52 rounded-xl bg-n-alpha-2 animate-pulse" />
        <span class="sr-only">正在加载…</span>
      </div>

      <div v-else class="mt-6">
        <slot />
      </div>
    </div>
  </div>
</template>