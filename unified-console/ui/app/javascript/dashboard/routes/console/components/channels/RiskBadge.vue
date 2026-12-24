<script setup>
// 风险徽章：高风险红、中/低黄、无风险灰；悬浮显示目录里的 warning/notes。
import { computed } from 'vue';
import { riskLabelOf, riskLevelOf, riskNoteOf } from './channel-helpers';

const props = defineProps({
  channel: { type: Object, required: true },
});

const level = computed(() => riskLevelOf(props.channel));
const label = computed(() => riskLabelOf(props.channel));
const note = computed(() => riskNoteOf(props.channel));

const LEVEL_STYLE = {
  high: 'bg-n-ruby-9/10 text-n-ruby-11 border-n-ruby-9/40',
  medium: 'bg-n-amber-9/10 text-n-amber-11 border-n-amber-9/40',
  low: 'bg-n-amber-9/10 text-n-amber-11 border-n-amber-9/40',
  none: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
};
</script>

<template>
  <span
    class="inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium border rounded-full cursor-help"
    :class="LEVEL_STYLE[level]"
    :title="note"
    :aria-label="`风险 ${label}：${note}`"
  >
    <span
      v-if="level === 'high' || level === 'medium'"
      class="i-lucide-triangle-alert size-3"
      aria-hidden="true"
    />
    {{ label }}
  </span>
</template>