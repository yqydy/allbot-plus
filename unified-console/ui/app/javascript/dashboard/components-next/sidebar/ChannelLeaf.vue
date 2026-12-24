<script setup>
import { computed } from 'vue';
import Icon from 'next/icon/Icon.vue';
import ChannelIcon from 'next/icon/ChannelIcon.vue';
import { getInboxIdentifier } from 'dashboard/helper/inbox';
// 共享账号状态（T11 追加 #2）：所有 leaf 读同一份快照，轮询由 Sidebar 统一启动。
// 状态标识：online 在线 / offline 离线 / expired 登录失效 / unknown 未检测；
// 非 online 可见文案：需重新登录 / 离线 / 未检测，tooltip = 标签 + detail。
import {
  sidebarStatusHintOf,
  statusOf,
  statusTitleOf,
  statusToneOf,
} from 'dashboard/composables/useAccountStatus';
import SidebarUnreadBadge from './SidebarUnreadBadge.vue';

const props = defineProps({
  label: {
    type: String,
    required: true,
  },
  // eslint-disable-next-line vue/no-unused-properties
  active: {
    type: Boolean,
    default: false,
  },
  inbox: {
    type: Object,
    required: true,
  },
  badgeCount: {
    type: [Number, String],
    default: 0,
  },
});

const IDENTIFIER_SEPARATOR = '·';

const reauthorizationRequired = computed(() => {
  return props.inbox.reauthorization_required;
});

const channelIdentifier = computed(() => getInboxIdentifier(props.inbox));

const rowTitle = computed(() =>
  channelIdentifier.value
    ? `${props.label} ${IDENTIFIER_SEPARATOR} ${channelIdentifier.value}`
    : props.label
);

const accountStatus = computed(() => statusOf(props.inbox));
// statusSupported=false 的渠道（不提供在线状态检测）保持原样，不显示标识。
const showAccountStatus = computed(
  () =>
    Boolean(accountStatus.value) &&
    accountStatus.value.statusSupported !== false
);
const accountStatusHint = computed(() =>
  sidebarStatusHintOf(accountStatus.value)
);
const accountStatusTitle = computed(() => statusTitleOf(accountStatus.value));
const accountStatusTone = computed(() => statusToneOf(accountStatus.value));

// 圆点/文字颜色（类名必须留在 .vue 里，Tailwind 才扫得到）：
// 在线绿、离线灰、登录失效红、未检测琥珀。
const STATUS_DOT = {
  green: 'bg-n-green-9',
  gray: 'bg-n-slate-8',
  red: 'bg-n-ruby-9',
  amber: 'bg-n-amber-9',
};
const STATUS_TEXT = {
  green: 'text-n-green-11',
  gray: 'text-n-slate-10',
  red: 'text-n-ruby-11',
  amber: 'text-n-amber-11',
};
const accountStatusDotClass = computed(
  () => STATUS_DOT[accountStatusTone.value] || STATUS_DOT.amber
);
const accountStatusTextClass = computed(
  () => STATUS_TEXT[accountStatusTone.value] || STATUS_TEXT.amber
);
</script>

<template>
  <span class="size-4 grid place-content-center rounded-full">
    <ChannelIcon :inbox="inbox" class="size-4" />
  </span>
  <div
    :title="rowTitle"
    class="flex-1 truncate min-w-0"
    data-test-id="channel-leaf-label"
  >
    {{ label }}
    <template v-if="channelIdentifier">
      <span aria-hidden="true" class="text-n-slate-9 mx-0.5">
        {{ IDENTIFIER_SEPARATOR }}
      </span>
      <bdi dir="auto" class="text-n-slate-9" data-test-id="channel-identifier">
        {{ channelIdentifier }}
      </bdi>
    </template>
  </div>
  <span
    v-if="showAccountStatus"
    :title="accountStatusTitle"
    :aria-label="accountStatusTitle"
    class="inline-flex items-center gap-1 shrink-0"
    data-test-id="channel-account-status"
    :data-status-state="accountStatus.state"
  >
    <span
      class="rounded-full size-1.5 shrink-0"
      :class="accountStatusDotClass"
      aria-hidden="true"
    />
    <span
      v-if="accountStatusHint"
      class="text-[10px] font-medium leading-none whitespace-nowrap"
      :class="accountStatusTextClass"
    >
      {{ accountStatusHint }}
    </span>
  </span>
  <SidebarUnreadBadge :count="badgeCount" />
  <div
    v-if="reauthorizationRequired"
    v-tooltip.top-end="$t('SIDEBAR.REAUTHORIZE')"
    class="grid place-content-center size-5 bg-n-ruby-5/60 rounded-full"
  >
    <Icon icon="i-woot-alert" class="size-3 text-n-ruby-9" />
  </div>
</template>
