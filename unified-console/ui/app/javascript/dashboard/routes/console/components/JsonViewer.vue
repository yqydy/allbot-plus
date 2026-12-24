<script setup>
// Collapsible JSON block for debugging payloads.
import { computed } from 'vue';

const props = defineProps({
  value: { type: [Object, Array, String, Number, Boolean], default: null },
  summary: { type: String, default: '查看原始 JSON' },
});

const text = computed(() => {
  const value = props.value;
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
});
</script>

<template>
  <details class="group border rounded-lg border-n-weak bg-n-alpha-1">
    <summary
      class="flex items-center gap-2 px-3 py-2 text-xs cursor-pointer select-none text-n-slate-11 hover:bg-n-alpha-2"
    >
      <span
        class="transition-transform i-lucide-chevron-right size-4 group-open:rotate-90"
        aria-hidden="true"
      />
      {{ summary }}
    </summary>
    <pre
      class="px-3 py-2 overflow-auto text-xs leading-relaxed border-t border-n-weak text-n-slate-11 max-h-64 whitespace-pre-wrap break-all"
    >{{ text }}</pre>
  </details>
</template>