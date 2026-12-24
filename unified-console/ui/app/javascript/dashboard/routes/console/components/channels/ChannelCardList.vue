<script setup>
// 渠道卡片列表（≤1024px）：表格在窄屏隐藏，改为单列卡片，信息与表格列一致。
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

defineProps({
  channels: { type: Array, default: () => [] },
});

defineEmits(['bind', 'toast', 'refresh', 'openInbox']);

const loginLabel = channel =>
  LOGIN_KIND_LABELS[channel?.loginKind] || channel?.loginKind || '未知';

const loginHint = channel =>
  LOGIN_KIND_HINTS[channel?.loginKind] || channel?.loginHint || '';

const bindTitle = channel =>
  `为「${channel?.label || channel?.id}」发起登录流程`;

// 渠道 → 会话入口：inboxId 由适配层按 channelId/accountId 计算，没有账号则不显示。
const inboxTitle = channel => {
  const accounts = Array.isArray(channel?.accounts) ? channel.accounts : [];
  const first = accounts[0];
  const accountLabel = first?.label || first?.id || '首个账号';
  const suffix = accounts.length > 1 ? `，共 ${accounts.length} 个账号` : '';
  return `查看「${channel?.label || channel?.id}」的会话（${accountLabel}${suffix}）`;
};
</script>

<template>
  <ul class="grid grid-cols-1 gap-3">
    <li
      v-for="channel in channels"
      :key="channel.id"
      class="p-4 border rounded-xl border-n-weak bg-n-solid-1 dark:bg-n-solid-2"
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-1.5">
            <h3 class="text-sm font-medium text-n-slate-12">
              {{ channel.label || channel.id }}
            </h3>
            <span
              v-if="!isWebVisible(channel)"
              class="px-1.5 py-0.5 text-[10px] font-medium border rounded-full border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11"
              title="不在 Web 渠道列表中展示，仅 CLI/API 可用"
            >
              仅 API
            </span>
          </div>
          <p class="mt-0.5 text-xs text-n-slate-10">
            {{ channel.platform || '—' }}
            <span class="font-mono text-[11px]">· {{ channel.id }}</span>
          </p>
        </div>
        <StatusPill
          :status="channelStatusOf(channel).pill"
          :label="channelStatusOf(channel).label"
        />
      </div>

      <dl class="mt-3 space-y-1.5 text-xs">
        <div class="flex items-start justify-between gap-3">
          <dt class="shrink-0 text-n-slate-10">测试状态</dt>
          <dd class="text-end" :title="testStatusOf(channel).hint">
            <StatusPill
              :status="testStatusOf(channel).pill"
              :label="testStatusOf(channel).label"
            />
          </dd>
        </div>
        <div class="flex items-start justify-between gap-3">
          <dt class="shrink-0 text-n-slate-10">登录方式</dt>
          <dd class="text-end text-n-slate-11" :title="loginHint(channel)">
            {{ loginLabel(channel) }}
          </dd>
        </div>
        <div class="flex items-start justify-between gap-3">
          <dt class="shrink-0 text-n-slate-10">回调</dt>
          <dd class="text-end text-n-slate-11">
            <span
              :class="
                callbackOf(channel).required ? 'text-n-amber-11' : ''
              "
            >
              {{ callbackOf(channel).label }}
            </span>
            <span
              v-if="callbackOf(channel).required && callbackOf(channel).target"
              class="block font-mono text-[11px] break-all text-n-slate-10"
            >
              {{ callbackOf(channel).target }}
            </span>
          </dd>
        </div>
        <div class="flex items-start justify-between gap-3">
          <dt class="shrink-0 text-n-slate-10">风险</dt>
          <dd class="text-end"><RiskBadge :channel="channel" /></dd>
        </div>
      </dl>

      <div class="pt-3 mt-3 border-t border-n-weak">
        <ChannelAccountsCell
          :channel="channel"
          @toast="$emit('toast', $event)"
          @refresh="$emit('refresh')"
        />
      </div>

      <div class="flex items-center gap-2 mt-3">
        <button
          v-if="channel.inboxId"
          type="button"
          class="inline-flex items-center justify-center flex-1 gap-1.5 px-3 py-2 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          :title="inboxTitle(channel)"
          :aria-label="inboxTitle(channel)"
          @click="$emit('openInbox', channel)"
        >
          <span class="i-lucide-messages-square size-3.5" aria-hidden="true" />
          查看会话
        </button>
        <button
          type="button"
          class="inline-flex items-center justify-center flex-1 gap-1.5 px-3 py-2 text-xs font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-50"
          :title="bindTitle(channel)"
          @click="$emit('bind', channel)"
        >
          <span class="i-lucide-plug size-3.5" aria-hidden="true" />
          绑定账号
        </button>
      </div>
    </li>
  </ul>
</template>
