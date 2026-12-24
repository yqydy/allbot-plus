<script setup>
// AI 托管：关键词自动回复规则、引擎监听状态与调用审计。
//
// 数据全部来自本地适配层（同源 /api，经 Vite 代理）：
//   GET  /api/console/ai/status            监听状态（3s 轮询）
//   GET  /api/console/auto-replies         关键词自动回复规则（5s 轮询）
//   GET  /api/console/ai/events?limit=50   审计事件（3s 轮询）
//   GET  /api/console/channels             渠道目录（用于下拉与渠道名）
//   POST/PUT/DELETE /api/console/auto-replies       关键词自动回复规则
//   POST /api/console/ai/replay/:messageId 重放
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import AiStatusBar from '../components/ai/AiStatusBar.vue';
import AutoReplyDrawer from '../components/ai/AutoReplyDrawer.vue';
import AuditEventsTable from '../components/ai/AuditEventsTable.vue';
import ToastHost from '../components/ai/ToastHost.vue';
import { useToast } from '../components/ai/use-toast';
import ConfirmButton from '../components/ConfirmButton.vue';
import ConsolePage from '../components/ConsolePage.vue';
import DataTable from '../components/DataTable.vue';
import EmptyState from '../components/EmptyState.vue';
import SectionCard from '../components/SectionCard.vue';
import {
  api,
  describeError,
  formatTime,
  truncate,
  usePolling,
} from '../console-api';

const AUTO_REPLY_COLUMNS = [
  { key: 'channel', label: '渠道 / 账号' },
  { key: 'trigger', label: '触发条件' },
  { key: 'reply', label: '回复内容' },
  { key: 'enabled', label: '状态' },
  { key: 'updatedAt', label: '更新时间' },
];

const { items: toasts, push: pushToast, dismiss: dismissToast } = useToast();

// ---------------------------------------------------------------- 轮询数据
const {
  data: aiStatus,
  error: statusError,
  refresh: refreshStatus,
} = usePolling(() => api.get('/api/console/ai/status'), 3000);

const {
  data: autoReplyData,
  error: autoReplyError,
  loading: autoReplyLoading,
  refresh: refreshAutoReplies,
} = usePolling(() => api.get('/api/console/auto-replies'), 5000);

const AUDIT_PAGE_SIZES = [10, 20, 50, 100];
const auditData = ref(null);
const auditError = ref(null);
const auditLoading = ref(false);
const auditPage = ref(1);
const auditPerPage = ref(50);
const auditConversationId = ref('');
const auditConversations = ref([]);
const auditConversationsError = ref('');
const auditConversationsLoading = ref(false);
let auditRequestId = 0;
let auditPollTimer = null;

const autoReplyRules = computed(() =>
  Array.isArray(autoReplyData.value?.rules) ? autoReplyData.value.rules : []
);
const events = computed(() =>
  Array.isArray(auditData.value?.events) ? auditData.value.events : []
);
const auditTotal = computed(() =>
  Number.isFinite(Number(auditData.value?.total))
    ? Number(auditData.value.total)
    : events.value.length
);
const auditTotalPages = computed(() =>
  Math.max(
    1,
    Number(auditData.value?.totalPages) ||
      Math.ceil(auditTotal.value / (auditPerPage.value || 50))
  )
);

// ------------------------------------------------------------------ 渠道目录
const channels = ref([]);
const channelsError = ref('');
const channelsLoading = ref(false);

const loadChannels = async () => {
  channelsLoading.value = true;
  try {
    const payload = await api.get('/api/console/channels');
    channels.value = Array.isArray(payload?.channels) ? payload.channels : [];
    channelsError.value = '';
  } catch (error) {
    channelsError.value = describeError(error);
  } finally {
    channelsLoading.value = false;
  }
};

const channelIndex = computed(() => {
  const map = new Map();
  channels.value.forEach(channel => map.set(channel.id, channel));
  return map;
});

const channelLabel = row => {
  const channel = channelIndex.value.get(row?.channelId);
  return channel?.label || row?.channelId || '—';
};

const accountLabel = row => row?.accountId || '全部账号';

const autoReplyModeLabel = row =>
  row?.matchMode === 'exact' ? '完全一致' : '包含触发词';

const autoReplyKeywordsText = row =>
  Array.isArray(row?.keywords) ? row.keywords.join('、') : '';

// -------------------------------------------------------------- 调用审计分页
const auditConversationOptions = computed(() => {
  const options = [...auditConversations.value];
  const seen = new Set(options.map(option => option.value));
  for (const event of events.value) {
    const id = event?.conversationId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    options.push({ value: id, label: `对话 ${String(id).slice(0, 8)}` });
  }
  if (auditConversationId.value && !seen.has(auditConversationId.value)) {
    options.push({
      value: auditConversationId.value,
      label: `对话 ${String(auditConversationId.value).slice(0, 8)}`,
    });
  }
  return options;
});

const loadAuditConversations = async () => {
  auditConversationsLoading.value = true;
  try {
    const payload = await api.get('/api/v1/accounts/1/conversations', {
      query: { page: 1, limit: 50 },
    });
    const list = payload?.data?.payload;
    const options = [];
    const seen = new Set();
    for (const item of Array.isArray(list) ? list : []) {
      const uuid = item?.uuid || (item?.id !== undefined ? String(item.id) : '');
      if (!uuid || seen.has(uuid)) continue;
      seen.add(uuid);
      const senderName = item?.meta?.sender?.name || item?.meta?.sender?.identifier;
      const lastMessage = item?.messages?.[0]?.content;
      const suffix = uuid.slice(0, 8);
      const label = senderName
        ? `${senderName} · ${suffix}`
        : `${lastMessage ? `${String(lastMessage).slice(0, 24)} · ` : ''}${suffix}`;
      options.push({ value: uuid, label });
    }
    auditConversations.value = options;
    auditConversationsError.value = '';
  } catch (error) {
    auditConversationsError.value = describeError(error);
  } finally {
    auditConversationsLoading.value = false;
  }
};

const fetchAudit = async ({ silent = false } = {}) => {
  const requestId = ++auditRequestId;
  if (!silent) auditLoading.value = true;
  try {
    const query = { page: auditPage.value, limit: auditPerPage.value };
    if (auditConversationId.value) query.conversationId = auditConversationId.value;
    const payload = await api.get('/api/console/ai/events', { query });
    if (requestId !== auditRequestId) return;
    const totalPages = Math.max(1, Number(payload?.totalPages) || 1);
    if (auditPage.value > totalPages) {
      auditPage.value = totalPages;
      const clamped = await api.get('/api/console/ai/events', {
        query: { ...query, page: totalPages },
      });
      if (requestId !== auditRequestId) return;
      auditData.value = clamped;
    } else {
      auditData.value = payload;
    }
    auditError.value = null;
  } catch (error) {
    if (requestId === auditRequestId) auditError.value = error;
  } finally {
    if (requestId === auditRequestId) auditLoading.value = false;
  }
};

const refreshAudit = () => fetchAudit();

const applyAuditFilter = () => {
  auditPage.value = 1;
  fetchAudit();
};

const onAuditPageSizeChange = event => {
  const next = Number(event?.target?.value);
  auditPerPage.value = AUDIT_PAGE_SIZES.includes(next) ? next : 50;
  auditPage.value = 1;
  fetchAudit();
};

const goAuditPage = target => {
  const next = Math.min(Math.max(1, Number(target) || 1), auditTotalPages.value);
  if (next === auditPage.value) return;
  auditPage.value = next;
  fetchAudit();
};

// -------------------------------------------------------------- 错误 / 重试
const pageError = computed(() => {
  if (autoReplyError.value && !autoReplyData.value) {
    return describeError(autoReplyError.value);
  }
  return '';
});

// Manual refresh of the status strip (the poll runs every 3s; this only adds
// the spinner for the explicit button).
const statusRefreshing = ref(false);
const reloadStatus = async () => {
  statusRefreshing.value = true;
  try {
    await refreshStatus();
  } finally {
    statusRefreshing.value = false;
  }
};

const autoReplyErrorText = computed(() =>
  autoReplyError.value ? describeError(autoReplyError.value) : ''
);
const auditErrorText = computed(() =>
  auditError.value ? describeError(auditError.value) : ''
);
const statusErrorText = computed(() =>
  statusError.value ? describeError(statusError.value) : ''
);

const refreshAll = () => {
  refreshStatus();
  refreshAutoReplies();
  refreshAudit();
  loadChannels();
  loadAuditConversations();
};

// ------------------------------------------------------ 关键词自动回复规则
const autoDrawerOpen = ref(false);
const editingAutoRule = ref(null);
const deletingAutoId = ref('');

const openAutoCreate = () => {
  editingAutoRule.value = null;
  autoDrawerOpen.value = true;
};

const openAutoEdit = rule => {
  editingAutoRule.value = rule;
  autoDrawerOpen.value = true;
};

const closeAutoDrawer = () => {
  autoDrawerOpen.value = false;
};

const onAutoReplySaved = () => {
  autoDrawerOpen.value = false;
  pushToast('自动回复规则已保存');
  refreshAutoReplies();
};

const deleteAutoRule = async rule => {
  if (!rule?.id) return;
  deletingAutoId.value = rule.id;
  try {
    await api.del(`/api/console/auto-replies/${encodeURIComponent(rule.id)}`);
    pushToast('自动回复规则已删除');
    refreshAutoReplies();
  } catch (error) {
    pushToast(describeError(error), 'error');
  } finally {
    deletingAutoId.value = '';
  }
};

// ---------------------------------------------------------------- 审计重放
const replayingId = ref(null);

const replayEvent = async event => {
  if (!event?.messageId) {
    pushToast('该审计记录缺少消息 ID，无法重放', 'error');
    return;
  }
  replayingId.value = event.id;
  try {
    const payload = await api.post(
      `/api/console/ai/replay/${encodeURIComponent(event.messageId)}`
    );
    if (payload?.alreadyHandled) {
      pushToast('该消息已处理过，无需重放', 'info');
    } else {
      pushToast('已提交重放，稍后查看审计记录');
    }
    refreshAudit();
    refreshStatus();
  } catch (error) {
    pushToast(describeError(error), 'error');
  } finally {
    replayingId.value = null;
  }
};

onMounted(() => {
  loadChannels();
  loadAuditConversations();
  fetchAudit();
  if (!auditPollTimer) {
    auditPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      fetchAudit({ silent: true });
    }, 3000);
  }
});

onBeforeUnmount(() => {
  if (auditPollTimer) {
    clearInterval(auditPollTimer);
    auditPollTimer = null;
  }
});
</script>

<template>
  <ConsolePage
    title="AI 托管"
    description="按渠道配置关键词自动回复规则：用户发送特定内容或包含触发词时，自动发送对应固定回复；并可查看调用审计。"
    :loading="!autoReplyData && autoReplyLoading"
    :error="pageError"
    @retry="refreshAll"
  >
    <template #actions>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="refreshAll"
      >
        <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
        刷新
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="openAutoCreate"
      >
        <span class="i-lucide-plus size-4" aria-hidden="true" />
        新建规则
      </button>
    </template>

    <div class="space-y-6">
      <AiStatusBar
        :status="aiStatus"
        :error="statusErrorText"
        :loading="statusRefreshing"
        @refresh="reloadStatus"
      />

      <SectionCard
        title="自动回复规则"
        description="按渠道 + 账号生效：用户消息包含任意触发词，或与触发词完全一致时，自动发送对应回复内容（不调用模型）。"
      >
        <template #actions>
          <button
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="openAutoCreate"
          >
            <span class="i-lucide-plus size-3.5" aria-hidden="true" />
            新建规则
          </button>
        </template>

        <p
          v-if="autoReplyErrorText && autoReplyData"
          class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 mb-3 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11"
        >
          <span class="min-w-0 break-words">{{ autoReplyErrorText }}</span>
          <button
            type="button"
            class="px-2 py-1 border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="refreshAutoReplies"
          >
            重试
          </button>
        </p>

        <p
          v-if="channelsError"
          class="mb-3 text-xs break-words text-n-amber-11"
        >
          渠道目录读取失败（{{ channelsError }}），表格中显示渠道原始 ID；抽屉内无法选择账号。
        </p>

        <div
          v-if="!autoReplyData && !autoReplyErrorText"
          class="space-y-2"
          aria-busy="true"
        >
          <div
            v-for="index in 3"
            :key="index"
            class="h-9 rounded-lg bg-n-alpha-2 animate-pulse"
          />
          <span class="sr-only">正在加载自动回复规则…</span>
        </div>

        <EmptyState
          v-else-if="!autoReplyData"
          icon="i-lucide-cloud-off"
          title="自动回复规则读取失败"
          description="适配层不可用，修复后点击页面顶部的「重试」。"
        />

        <DataTable
          v-else-if="autoReplyRules.length"
          :columns="AUTO_REPLY_COLUMNS"
          :rows="autoReplyRules"
          row-key="id"
        >
          <template #cell-channel="{ row }">
            <div class="min-w-0">
              <p class="text-sm font-medium break-words text-n-slate-12">
                {{ channelLabel(row) }}
              </p>
              <p class="mt-0.5 font-mono text-xs break-all text-n-slate-10">
                {{ accountLabel(row) }}
              </p>
            </div>
          </template>

          <template #cell-trigger="{ row }">
            <div class="space-y-1">
              <span
                class="inline-flex items-center px-1.5 py-0.5 text-[11px] border rounded border-n-weak bg-n-alpha-1 text-n-slate-11"
              >
                {{ autoReplyModeLabel(row) }}
              </span>
              <div
                v-if="row.keywords?.length"
                class="flex flex-wrap gap-1"
                :title="autoReplyKeywordsText(row)"
              >
                <span
                  v-for="keyword in row.keywords"
                  :key="keyword"
                  class="inline-flex items-center px-1.5 py-0.5 text-[11px] rounded bg-n-blue-3 text-n-blue-11"
                >
                  {{ keyword }}
                </span>
              </div>
            </div>
          </template>

          <template #cell-reply="{ row }">
            <p class="text-xs leading-5 break-words text-n-slate-11">
              {{ truncate(row.replyText, 120) }}
            </p>
          </template>

          <template #cell-enabled="{ row }">
            <span
              class="inline-flex items-center gap-1 text-xs"
              :class="row.enabled === false ? 'text-n-slate-10' : 'text-n-teal-11'"
            >
              <span class="rounded-full size-1.5 bg-current" aria-hidden="true" />
              {{ row.enabled === false ? '已停用' : '已启用' }}
            </span>
          </template>

          <template #cell-updatedAt="{ row }">
            <span class="text-xs whitespace-nowrap text-n-slate-11">
              {{ formatTime(row.updatedAt) }}
            </span>
          </template>

          <template #actions="{ row }">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openAutoEdit(row)"
            >
              <span class="i-lucide-pencil size-3.5" aria-hidden="true" />
              编辑
            </button>
            <ConfirmButton
              danger
              title="删除自动回复规则"
              :message="`删除后用户消息命中「${autoReplyKeywordsText(row)}」时不再自动回复，确定删除吗？`"
              :disabled="deletingAutoId === row.id"
              :confirm-label="deletingAutoId === row.id ? '删除中…' : '删除'"
              @confirm="deleteAutoRule(row)"
            >
              删除
            </ConfirmButton>
          </template>
        </DataTable>

        <EmptyState
          v-else
          icon="i-lucide-message-square-text"
          title="还没有自动回复规则"
          description="新建规则并填写触发词与回复内容；用户消息命中后会立即自动发送。"
        >
          <template #actions>
            <button
              type="button"
              class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openAutoCreate"
            >
              <span class="i-lucide-plus size-4" aria-hidden="true" />
              新建规则
            </button>
          </template>
        </EmptyState>
      </SectionCard>

      <SectionCard
        title="调用审计"
        description="查看每次自动回复的发送记录（成功或失败），可按对话筛选、分页查看；失败记录可重放。"
      >
        <div class="pb-3 mb-3 border-b border-n-weak">
          <div class="w-full max-w-md min-w-[240px]">
            <label
              for="audit-conversation-filter"
              class="block mb-1 text-xs font-medium text-n-slate-11"
            >
              对话筛选
            </label>
            <select
              id="audit-conversation-filter"
              v-model="auditConversationId"
              class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="auditConversationsLoading && !auditConversationOptions.length"
              @change="applyAuditFilter"
            >
              <option value="">全部对话</option>
              <option
                v-for="option in auditConversationOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
            <p
              v-if="auditConversationsError"
              class="mt-1 text-xs break-words text-n-amber-11"
            >
              最近对话加载失败：{{ auditConversationsError }}
              <button
                type="button"
                class="underline hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
                @click="loadAuditConversations"
              >
                重试
              </button>
            </p>
            <p v-else class="mt-1 text-xs text-n-slate-10">
              对话选项来自最近 50 个会话，当前页出现的其他对话也会补充到选项中。
            </p>
          </div>
        </div>

        <AuditEventsTable
          :events="events"
          :loading="auditLoading && !auditData"
          :error="auditErrorText"
          :replaying-id="replayingId"
          :total="auditTotal"
          :filtered="Boolean(auditConversationId)"
          @replay="replayEvent"
          @refresh="refreshAudit"
        />

        <div class="flex flex-wrap items-center justify-between gap-3 mt-3">
          <p class="text-xs text-n-slate-10">
            第 {{ auditPage }} / {{ auditTotalPages }} 页
            <span v-if="auditConversationId">· 已按对话筛选</span>
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <label for="audit-page-size" class="text-xs text-n-slate-10">
              每页
            </label>
            <select
              id="audit-page-size"
              :value="auditPerPage"
              class="px-2 py-1 text-xs border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-11 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @change="onAuditPageSizeChange"
            >
              <option v-for="size in AUDIT_PAGE_SIZES" :key="size" :value="size">
                {{ size }} 条
              </option>
            </select>
            <button
              type="button"
              class="px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
              :disabled="auditPage <= 1 || auditLoading"
              @click="goAuditPage(auditPage - 1)"
            >
              上一页
            </button>
            <button
              type="button"
              class="px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
              :disabled="auditPage >= auditTotalPages || auditLoading"
              @click="goAuditPage(auditPage + 1)"
            >
              下一页
            </button>
          </div>
        </div>

        <p class="pt-3 mt-3 text-xs leading-relaxed border-t border-n-weak text-n-slate-10">
          关键词规则（provider=keyword）命中后直接发送固定回复，不调用模型；
          若后台仍有旧的渠道 → 智能体规则，它的处理记录也会显示在这里。
        </p>
      </SectionCard>
    </div>

    <AutoReplyDrawer
      :open="autoDrawerOpen"
      :rule="editingAutoRule"
      :channels="channels"
      :channels-error="channelsError"
      @close="closeAutoDrawer"
      @saved="onAutoReplySaved"
      @refresh-channels="loadChannels"
    />

    <ToastHost :items="toasts" @dismiss="dismissToast" />
  </ConsolePage>
</template>
