<script setup>
import { computed, inject, ref } from 'vue';
import { useIntervalFn } from '@vueuse/core';
import { useI18n } from 'vue-i18n';
import { MESSAGE_STATUS } from './constants';
import { CONSOLE_DELIVERY_CHIP_KEY } from 'dashboard/store/modules/conversations/messageHelpers';

import Icon from 'next/icon/Icon.vue';

const { status } = defineProps({
  status: {
    type: String,
    required: true,
    validator: value => Object.values(MESSAGE_STATUS).includes(value),
  },
});

const { t } = useI18n();

// 投递 chip 由 Message.vue provide（content_attributes.console_delivery 已归一）。
// 没有 provider 的调用方（CampaignMessage 等）注入为 null，行为完全不变。
const injectedDeliveryChip = inject(CONSOLE_DELIVERY_CHIP_KEY, null);
const activeChip = computed(() => injectedDeliveryChip?.value ?? null);

// 有 console_delivery 时不再显示 Chatwoot 的 ✓/✓✓/progress 图标（投递 chip
// 由 Message.vue 渲染）；无芯片时保持旧行为。status=failed 是 Message.vue
// 失败行里的红色感叹号，必须保留。
const showStatusIcon = computed(() => {
  if (!activeChip.value) return true;
  return status === MESSAGE_STATUS.FAILED;
});

const progresIconSequence = [
  'i-lucide-clock-1',
  'i-lucide-clock-2',
  'i-lucide-clock-3',
  'i-lucide-clock-4',
  'i-lucide-clock-5',
  'i-lucide-clock-6',
  'i-lucide-clock-7',
  'i-lucide-clock-8',
  'i-lucide-clock-9',
  'i-lucide-clock-10',
  'i-lucide-clock-11',
  'i-lucide-clock-12',
];

const progessIcon = ref(progresIconSequence[0]);

const rotateIcon = () => {
  const currentIndex = progresIconSequence.indexOf(progessIcon.value);
  const nextIndex = (currentIndex + 1) % progresIconSequence.length;
  progessIcon.value = progresIconSequence[nextIndex];
};

useIntervalFn(rotateIcon, 500, {
  immediate: status === MESSAGE_STATUS.PROGRESS,
  immediateCallback: false,
});

const statusIcon = computed(() => {
  const statusIconMap = {
    [MESSAGE_STATUS.SENT]: 'i-lucide-check',
    [MESSAGE_STATUS.DELIVERED]: 'i-lucide-check-check',
    [MESSAGE_STATUS.READ]: 'i-lucide-check-check',
    // 发送失败：红色感叹号（tooltip 与原因/重发入口见 Message.vue）
    [MESSAGE_STATUS.FAILED]: 'i-lucide-circle-alert',
  };

  return statusIconMap[status];
});

const statusColor = computed(() => {
  const statusIconMap = {
    [MESSAGE_STATUS.SENT]: 'text-n-slate-10',
    [MESSAGE_STATUS.DELIVERED]: 'text-n-slate-10',
    [MESSAGE_STATUS.READ]: 'text-[#7EB6FF]',
    [MESSAGE_STATUS.FAILED]: 'text-n-ruby-11',
  };

  return statusIconMap[status];
});

const tooltipText = computed(() => {
  const statusTextMap = {
    [MESSAGE_STATUS.SENT]: t('CHAT_LIST.SENT'),
    [MESSAGE_STATUS.DELIVERED]: t('CHAT_LIST.DELIVERED'),
    [MESSAGE_STATUS.READ]: t('CHAT_LIST.MESSAGE_READ'),
    [MESSAGE_STATUS.PROGRESS]: t('CHAT_LIST.SENDING'),
    [MESSAGE_STATUS.FAILED]: t('CHAT_LIST.FAILED_TO_SEND'),
  };

  return statusTextMap[status];
});
</script>

<template>
  <Icon
    v-if="showStatusIcon && status === MESSAGE_STATUS.PROGRESS"
    v-tooltip.top-start="tooltipText"
    :icon="progessIcon"
    class="text-n-slate-10"
  />
  <Icon
    v-else-if="showStatusIcon"
    v-tooltip.top-start="tooltipText"
    :icon="statusIcon"
    :class="statusColor"
    class="size-[14px]"
  />
</template>

<style lang="scss">
.console-delivery-chip {
  @apply inline-flex items-center px-1.5 py-0.5 text-xs font-medium leading-none whitespace-nowrap rounded-md;
}

.console-delivery-chip--green {
  @apply bg-n-teal-2 text-n-teal-11;
}

.console-delivery-chip--neutral {
  @apply bg-n-alpha-2 text-n-slate-11;
}

.console-delivery-chip--amber {
  @apply bg-n-amber-3 text-n-amber-11;
}

.console-delivery-chip--red {
  @apply bg-n-ruby-3 text-n-ruby-11;
}
</style>
