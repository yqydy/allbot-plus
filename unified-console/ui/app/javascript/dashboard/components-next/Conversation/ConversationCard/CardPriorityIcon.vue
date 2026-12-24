<script setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { CONVERSATION_PRIORITY } from 'shared/constants/messages';

import Icon from 'dashboard/components-next/icon/Icon.vue';

const props = defineProps({
  priority: {
    type: String,
    default: '',
  },
  showEmpty: {
    type: Boolean,
    default: false,
  },
});
const { t } = useI18n();

const priorityLabels = {
  [CONVERSATION_PRIORITY.URGENT]: 'CONVERSATION.PRIORITY.OPTIONS.URGENT',
  [CONVERSATION_PRIORITY.HIGH]: 'CONVERSATION.PRIORITY.OPTIONS.HIGH',
  [CONVERSATION_PRIORITY.MEDIUM]: 'CONVERSATION.PRIORITY.OPTIONS.MEDIUM',
  [CONVERSATION_PRIORITY.LOW]: 'CONVERSATION.PRIORITY.OPTIONS.LOW',
};

// 会话卡片上的优先级颜色标记：紧急=红、高=橙、中=蓝、低=青。
const priorityStyles = {
  [CONVERSATION_PRIORITY.URGENT]: {
    badge: 'bg-n-ruby-3 text-n-ruby-11',
    dot: 'bg-n-ruby-9',
  },
  [CONVERSATION_PRIORITY.HIGH]: {
    badge: 'bg-n-amber-3 text-n-amber-11',
    dot: 'bg-n-amber-9',
  },
  [CONVERSATION_PRIORITY.MEDIUM]: {
    badge: 'bg-n-blue-3 text-n-blue-11',
    dot: 'bg-n-blue-9',
  },
  [CONVERSATION_PRIORITY.LOW]: {
    badge: 'bg-n-teal-3 text-n-teal-11',
    dot: 'bg-n-teal-9',
  },
};

const hasPriority = computed(() =>
  Boolean(props.priority && priorityLabels[props.priority])
);

const priorityLabel = computed(() =>
  hasPriority.value ? t(priorityLabels[props.priority]) : ''
);

const badgeClass = computed(
  () => priorityStyles[props.priority]?.badge || 'bg-n-slate-3 text-n-slate-11'
);

const dotClass = computed(
  () => priorityStyles[props.priority]?.dot || 'bg-n-slate-9'
);
</script>

<template>
  <span
    v-if="hasPriority"
    v-tooltip.top="priorityLabel"
    class="inline-flex items-center flex-shrink-0 gap-1 px-1.5 h-4 text-[10px] font-semibold leading-none whitespace-nowrap rounded-md"
    :class="badgeClass"
    data-test-id="conversation-priority"
    :data-priority="priority"
  >
    <span class="rounded-full size-1.5" :class="dotClass" aria-hidden="true" />
    {{ priorityLabel }}
  </span>
  <Icon
    v-else-if="showEmpty"
    v-tooltip.top="t('CONVERSATION.PRIORITY.OPTIONS.NONE')"
    icon="i-woot-priority-empty"
    class="size-4 text-n-slate-5"
    data-test-id="conversation-priority-empty"
  />
</template>
