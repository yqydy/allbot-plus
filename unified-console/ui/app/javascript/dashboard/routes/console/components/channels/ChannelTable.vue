<script setup>
// 渠道表（≥1024px）：渠道 / 登录方式 / 状态 / 账号 / 回调 / 风险 / 操作。
// 列宽交给 DataTable 的横向滚动容器，窄屏（≤1280）整体可横向滚动。
import { computed } from 'vue';

import DataTable from '../DataTable.vue';
import StatusPill from '../StatusPill.vue';
import ChannelAccountsCell from './ChannelAccountsCell.vue';
import RiskBadge from './RiskBadge.vue';
import {
  LOGIN_KIND_HINTS,
  LOGIN_KIND_LABELS,
  callbackOf,
  channelStatusOf,
  isWebVisible,
  testStatusOf,
} from './channel-helpers';

const props = defineProps({
  channels: { type: Array, default: () => [] },
});

defineEmits(['bind', 'toast', 'refresh', 'openInbox']);

const COLUMNS = [
  { key: 'channel', label: '渠道' },
  { key: 'loginKind', label: '登录方式' },
  { key: 'state', label: '状态' },
  { key: 'accounts', label: '账号' },
  { key: 'callback', label: '回调' },
  { key: 'risk', label: '风险' },
];

const rows = computed(() => props.channels);

const loginLabel = channel =>
  LOGIN_KIND_LABELS[channel?.loginKind] || channel?.loginKind || '未知';

const loginHint = channel =>
  LOGIN_KIND_HINTS[channel?.loginKind] || channel?.loginHint || '';

const bindTitle = channel =>
  `为「${channel?.label || channel?.id}」发起登录流程`;

// 渠道 → 会话入口：有账号时才能跳到对应 inbox（inboxId 来自适配层）。
const inboxTitle = channel => {
  const accounts = Array.isArray(channel?.accounts) ? channel.accounts : [];
  const first = accounts[0];
  const accountLabel = first?.label || first?.id || '首个账号';
  const suffix = accounts.length > 1 ? `，共 ${accounts.length} 个账号` : '';
  return `查看「${channel?.label || channel?.id}」的会话（${accountLabel}${suffix}）`;
};
</script>

<template>
  <DataTable
    :columns="COLUMNS"
    :rows="rows"
    row-key="id"
    empty-text="没有匹配的渠道"
  >
    <template #cell-channel="{ row }">
      <div class="min-w-[9rem]">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-sm font-medium text-n-slate-12">
            {{ row.label || row.id }}
          </span>
          <span :title="testStatusOf(row).hint">
            <StatusPill
              :status="testStatusOf(row).pill"
              :label="testStatusOf(row).label"
            />
          </span>
          <span
            v-if="!isWebVisible(row)"
            class="px-1.5 py-0.5 text-[10px] font-medium border rounded-full border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11"
            title="不在 Web 渠道列表中展示，仅 CLI/API 可用"
          >
            仅 API
          </span>
        </div>
        <p class="mt-0.5 text-xs text-n-slate-10">
          {{ row.platform || '—' }}
          <span class="font-mono text-[11px] text-n-slate-10">· {{ row.id }}</span>
        </p>
      </div>
    </template>

    <template #cell-loginKind="{ row }">
      <span class="text-xs text-n-slate-11" :title="loginHint(row)">
        {{ loginLabel(row) }}
      </span>
    </template>

    <template #cell-state="{ row }">
      <div class="flex flex-col items-start gap-1">
        <StatusPill
          :status="channelStatusOf(row).pill"
          :label="channelStatusOf(row).label"
        />
        <span
          v-if="channelStatusOf(row).hint"
          class="max-w-[12rem] text-[11px] leading-snug text-n-slate-10"
        >
          {{ channelStatusOf(row).hint }}
        </span>
      </div>
    </template>

    <template #cell-accounts="{ row }">
      <ChannelAccountsCell
        :channel="row"
        @toast="$emit('toast', $event)"
        @refresh="$emit('refresh')"
      />
    </template>

    <template #cell-callback="{ row }">
      <div class="min-w-[8rem]">
        <p
          class="text-xs"
          :class="
            callbackOf(row).required ? 'text-n-amber-11' : 'text-n-slate-11'
          "
        >
          {{ callbackOf(row).label }}
        </p>
        <p
          v-if="callbackOf(row).required && callbackOf(row).target"
          class="mt-0.5 font-mono text-[11px] break-all text-n-slate-10"
        >
          {{ callbackOf(row).target }}
        </p>
      </div>
    </template>

    <template #cell-risk="{ row }">
      <RiskBadge :channel="row" />
    </template>

    <template #actions="{ row }">
      <div class="flex items-center justify-end gap-2">
        <button
          v-if="row.inboxId"
          type="button"
          class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium whitespace-nowrap border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          :title="inboxTitle(row)"
          :aria-label="inboxTitle(row)"
          @click="$emit('openInbox', row)"
        >
          <span class="i-lucide-messages-square size-3.5" aria-hidden="true" />
          查看会话
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium whitespace-nowrap rounded-lg bg-n-blue-9 text-white hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-50"
          :title="bindTitle(row)"
          :aria-label="bindTitle(row)"
          @click="$emit('bind', row)"
        >
          <span class="i-lucide-plug size-3.5" aria-hidden="true" />
          绑定账号
        </button>
      </div>
    </template>
  </DataTable>
</template>
