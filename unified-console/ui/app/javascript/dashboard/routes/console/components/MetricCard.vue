<script setup>
// Overview metric tile: label, big value, hint and a tone accent.
import { computed } from 'vue';

const props = defineProps({
  label: { type: String, required: true },
  value: { type: [String, Number], default: null },
  hint: { type: String, default: '' },
  tone: {
    type: String,
    default: 'default',
    validator: value =>
      ['default', 'blue', 'teal', 'amber', 'ruby'].includes(value),
  },
  icon: { type: String, default: '' },
});

const TONES = {
  default: {
    icon: 'bg-n-alpha-2 text-n-slate-11',
    accent: 'bg-n-slate-4',
  },
  blue: { icon: 'bg-n-blue-9/10 text-n-blue-11', accent: 'bg-n-blue-9' },
  teal: { icon: 'bg-n-teal-9/10 text-n-teal-11', accent: 'bg-n-teal-9' },
  amber: { icon: 'bg-n-amber-9/10 text-n-amber-11', accent: 'bg-n-amber-9' },
  ruby: { icon: 'bg-n-ruby-9/10 text-n-ruby-11', accent: 'bg-n-ruby-9' },
};

const toneClasses = computed(() => TONES[props.tone] || TONES.default);
const displayValue = computed(() => {
  if (
    props.value === null ||
    props.value === undefined ||
    props.value === ''
  ) {
    return '—';
  }
  return props.value;
});
</script>

<template>
  <div
    class="relative p-4 overflow-hidden border rounded-xl border-n-weak bg-n-card shadow-sm dark:bg-n-solid-1"
  >
    <span
      class="absolute inset-y-0 start-0 w-0.5"
      :class="toneClasses.accent"
      aria-hidden="true"
    />
    <div class="flex items-start justify-between gap-2">
      <p class="text-xs font-medium text-n-slate-11">{{ label }}</p>
      <span
        v-if="icon"
        class="grid rounded-lg size-7 place-content-center"
        :class="toneClasses.icon"
      >
        <span :class="icon" class="size-4" aria-hidden="true" />
      </span>
    </div>
    <p class="mt-2 text-2xl font-semibold tabular-nums text-n-slate-12">
      {{ displayValue }}
    </p>
    <p v-if="hint" class="mt-1 text-xs text-n-slate-10">{{ hint }}</p>
  </div>
</template>