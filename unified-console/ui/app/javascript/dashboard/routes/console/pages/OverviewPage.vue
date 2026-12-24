<script setup>
// 统一控制台概览：关键指标、三服务健康、最近会话与最近 AI 事件。
// 状态每 5 秒轮询；其余数据进入页面时加载一次，失败时显示可读错误并可重试。
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import ConsolePage from '../components/ConsolePage.vue';
import DataTable from '../components/DataTable.vue';
import EmptyState from '../components/EmptyState.vue';
import MetricCard from '../components/MetricCard.vue';
import SectionCard from '../components/SectionCard.vue';
import StatusPill from '../components/StatusPill.vue';
import {
  api,
  describeError,
  formatTime,
  truncate,
  usePolling,
} from '../console-api';

const route = useRoute();
const router = useRouter();

const accountId = computed(() => String(route.params.accountId || '1'));
const START_COMMAND = 'node scripts/start-all.mjs';
const EVENT_COLUMNS = [
  { key: 'at', label: '时间' },
  { key: 'conversationId', label: '会话' },
  { key: 'provider', label: '提供方' },
  { key: 'ok', label: '状态' },
  { key: 'output', label: '输出摘要' },
];

const status = ref(null);
const conversationSummary = ref(null);
const bindings = ref(null);
const aiEvents = ref(null);

const loading = reactive({ conversations: true, bindings: true, events: true });
const errors = reactive({ conversations: '', bindings: '', events: '' });

const { error: statusError, loading: statusLoading, refresh: refreshStatus } =
  usePolling(async () => {
    const data = await api.get('/api/console/status');
    status.value = data;
    return data;
  }, 5000);

const statusValue = computed(() => status.value || {});

const serviceCards = computed(() => {
  const current = statusValue.value;
  const allbot = current.allbot || {};
  const skybot = current.skybot || {};
  const ui = current.ui || {};
  const known = Boolean(status.value);
  const stateOf = reachable => {
    if (!known) return 'pending';
    return reachable ? 'online' : 'offline';
  };
  const latencyOf = value =>
    Number.isFinite(value) ? `${value} ms` : '—';

  return [
    {
      key: 'allbot',
      name: 'AllBot',
      role: '消息中继与渠道账号',
      address: allbot.baseUrl || '—',
      latency: latencyOf(allbot.latencyMs),
      state: stateOf(Boolean(allbot.reachable)),
      error: allbot.error || allbot.message || '',
    },
    {
      key: 'skybot',
      name: 'shukeyun',
      role: '模型、智能体与知识库',
      address: skybot.baseUrl || '—',
      latency: latencyOf(skybot.latencyMs),
      state: stateOf(Boolean(skybot.reachable)),
      error: skybot.error || skybot.message || '',
    },
    {
      key: 'ui',
      name: 'UI 适配层',
      role: '同源代理与 Chatwoot 兼容层',
      address: ui.devUrl || '—',
      latency: '—',
      state: stateOf(Boolean(ui.served)),
      error: '',
    },
  ];
});

const todayStamp = () => {
  const now = new Date();
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

const isToday = value => {
  const formatted = formatTime(value);
  return formatted !== '—' && formatted.startsWith(todayStamp());
};

const metrics = computed(() => {
  const summary = conversationSummary.value;
  const rules = bindings.value?.rules;
  const events = aiEvents.value;

  const boundChannels = Array.isArray(rules)
    ? new Set(rules.map(rule => rule?.channelId).filter(Boolean)).size
    : null;
  const todayReplies = Array.isArray(events)
    ? events.filter(event => event?.ok !== false && isToday(event?.at)).length
    : null;

  return [
    {
      key: 'total',
      label: '会话总数',
      value: summary ? summary.total : null,
      hint: '来自 Chatwoot 会话接口',
      tone: 'blue',
      icon: 'i-lucide-messages-square',
    },
    {
      key: 'unread',
      label: '未读',
      value: summary ? summary.unread : null,
      hint: '全部会话的未读消息数',
      tone: 'amber',
      icon: 'i-lucide-bell-dot',
    },
    {
      key: 'channels',
      label: '已绑定渠道',
      value: boundChannels,
      hint: errors.bindings ? '绑定规则加载失败' : 'AI 托管规则覆盖的渠道',
      tone: 'teal',
      icon: 'i-lucide-plug',
    },
    {
      key: 'ai',
      label: 'AI 今日回复',
      value: todayReplies,
      hint: errors.events ? 'AI 事件加载失败' : '今日成功处理的 AI 事件',
      tone: 'default',
      icon: 'i-lucide-sparkles',
    },
  ];
});

const recentConversations = computed(
  () => conversationSummary.value?.recent || []
);
const recentEvents = computed(() => (aiEvents.value || []).slice(0, 5));

const pageError = computed(() =>
  statusError.value ? describeError(statusError.value) : ''
);

const refreshing = computed(
  () =>
    (statusLoading.value && !status.value) ||
    loading.conversations ||
    loading.bindings ||
    loading.events
);

const loadConversations = async () => {
  loading.conversations = true;
  try {
    const payload = await api.get(
      `/api/v1/accounts/${accountId.value}/conversations`
    );
    const body = payload?.data ?? payload ?? {};
    const list = Array.isArray(body.payload) ? body.payload : [];
    const meta = body.meta || {};
    const unreadSum = list.reduce(
      (total, conversation) => total + (Number(conversation?.unread_count) || 0),
      0
    );

    conversationSummary.value = {
      total: Number.isFinite(meta.all_count) ? meta.all_count : list.length,
      unread: Number.isFinite(meta.unread_count) ? meta.unread_count : unreadSum,
      recent: [...list]
        .sort(
          (left, right) =>
            (Number(right?.last_activity_at) || 0) -
            (Number(left?.last_activity_at) || 0)
        )
        .slice(0, 5),
    };
    errors.conversations = '';
  } catch (error) {
    conversationSummary.value = null;
    errors.conversations = describeError(error);
  } finally {
    loading.conversations = false;
  }
};

const loadBindings = async () => {
  loading.bindings = true;
  try {
    bindings.value = await api.get('/api/console/bindings');
    errors.bindings = '';
  } catch (error) {
    bindings.value = null;
    errors.bindings = describeError(error);
  } finally {
    loading.bindings = false;
  }
};

const loadEvents = async () => {
  loading.events = true;
  try {
    const payload = await api.get('/api/console/ai/events', {
      query: { limit: 50 },
    });
    aiEvents.value = Array.isArray(payload?.events) ? payload.events : [];
    errors.events = '';
  } catch (error) {
    aiEvents.value = null;
    errors.events = describeError(error);
  } finally {
    loading.events = false;
  }
};

const refreshAll = () => {
  refreshStatus();
  loadConversations();
  loadBindings();
  loadEvents();
};

const conversationTitle = conversation => {
  const sender = conversation?.meta?.sender || {};
  return sender.name || sender.identifier || '未知联系人';
};

const conversationPreview = conversation => {
  const lastMessage = Array.isArray(conversation?.messages)
    ? conversation.messages[0]
    : null;
  const content = lastMessage?.content;
  return content ? truncate(content, 60) : '（暂无消息内容）';
};

const openConversation = conversation => {
  const id = conversation?.id;
  if (!id) return;

  if (router.hasRoute('inbox_conversation')) {
    router
      .push({
        name: 'inbox_conversation',
        params: { accountId: accountId.value, conversation_id: id },
      })
      .catch(() => {
        router.push(`/app/accounts/${accountId.value}/conversations/${id}`);
      });
    return;
  }

  router.push(`/app/accounts/${accountId.value}/conversations/${id}`);
};

onMounted(() => {
  loadConversations();
  loadBindings();
  loadEvents();
});
</script>

<template>
  <ConsolePage
    title="概览"
    description="Sky智能客服运行状态与最近动态。全部数据来自本地适配层，不使用模拟数据。"
    :loading="
      !status && !conversationSummary && !bindings && !aiEvents && !pageError
    "
    :error="pageError"
    @retry="refreshAll"
  >
    <template #actions>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="refreshing"
        @click="refreshAll"
      >
        <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
        {{ refreshing ? '刷新中…' : '刷新' }}
      </button>
    </template>

    <div class="space-y-6">
      <section aria-label="关键指标" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          v-for="metric in metrics"
          :key="metric.key"
          :label="metric.label"
          :value="metric.value"
          :hint="metric.hint"
          :tone="metric.tone"
          :icon="metric.icon"
        />
      </section>

      <SectionCard
        title="服务健康"
        description="AllBot、shukeyun 与 UI 适配层的连通性；状态每 5 秒自动刷新。"
      >
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <article
            v-for="service in serviceCards"
            :key="service.key"
            class="p-4 border rounded-xl border-n-weak bg-n-alpha-1"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="text-sm font-medium text-n-slate-12">
                  {{ service.name }}
                </p>
                <p class="mt-0.5 text-xs text-n-slate-10">
                  {{ service.role }}
                </p>
              </div>
              <StatusPill :status="service.state" />
            </div>

            <dl class="mt-3 space-y-1 text-xs text-n-slate-11">
              <div class="flex items-start justify-between gap-3">
                <dt class="shrink-0 text-n-slate-10">地址</dt>
                <dd class="min-w-0 break-all text-end">
                  {{ service.address }}
                </dd>
              </div>
              <div class="flex items-center justify-between gap-3">
                <dt class="text-n-slate-10">延迟</dt>
                <dd>{{ service.latency }}</dd>
              </div>
            </dl>

            <p
              v-if="service.error"
              class="mt-2 text-xs break-words text-n-ruby-11"
            >
              {{ service.error }}
            </p>

            <details
              v-if="service.state !== 'online'"
              class="mt-2 text-xs text-n-slate-11"
            >
              <summary
                class="cursor-pointer text-n-blue-11 hover:underline"
              >
                如何启动
              </summary>
              <p class="mt-2 leading-relaxed">
                在项目根目录运行
                <code class="px-1 py-0.5 font-mono rounded bg-n-alpha-2">{{
                  START_COMMAND
                }}</code>
                ，启动后本卡会自动变为在线。
              </p>
            </details>
          </article>
        </div>
      </SectionCard>

      <div class="grid gap-6 lg:grid-cols-2">
        <SectionCard
          title="最近会话"
          description="按最近活动时间排序的前 5 个会话，点击可进入 Chatwoot 会话视图。"
        >
          <div v-if="loading.conversations" class="space-y-2">
            <div
              v-for="index in 3"
              :key="index"
              class="h-12 rounded-lg bg-n-alpha-2 animate-pulse"
            />
          </div>

          <div
            v-else-if="errors.conversations"
            class="flex flex-wrap items-center justify-between gap-2 text-xs text-n-ruby-11"
          >
            <span class="min-w-0 break-words">{{ errors.conversations }}</span>
            <button
              type="button"
              class="px-2 py-1 border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="loadConversations"
            >
              重试
            </button>
          </div>

          <ul v-else-if="recentConversations.length" class="divide-y divide-n-weak">
            <li v-for="conversation in recentConversations" :key="conversation.id">
              <button
                type="button"
                class="flex items-center w-full gap-3 px-2 py-2.5 text-start rounded-lg hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
                @click="openConversation(conversation)"
              >
                <span
                  class="grid rounded-full size-8 shrink-0 place-content-center bg-n-alpha-2 text-n-slate-11"
                >
                  <span class="i-lucide-user-round size-4" aria-hidden="true" />
                </span>
                <span class="flex-1 min-w-0">
                  <span class="flex items-center justify-between gap-2">
                    <span class="text-sm font-medium truncate text-n-slate-12">
                      {{ conversationTitle(conversation) }}
                    </span>
                    <span class="text-xs shrink-0 text-n-slate-10">
                      {{
                        formatTime(
                          conversation.last_activity_at || conversation.timestamp
                        )
                      }}
                    </span>
                  </span>
                  <span class="flex items-center justify-between gap-2 mt-0.5">
                    <span class="text-xs truncate text-n-slate-11">
                      {{ conversationPreview(conversation) }}
                    </span>
                    <StatusPill
                      v-if="conversation.unread_count"
                      status="pending"
                      :label="`${conversation.unread_count} 条未读`"
                    />
                  </span>
                </span>
              </button>
            </li>
          </ul>

          <EmptyState
            v-else
            icon="i-lucide-messages-square"
            title="暂无会话"
            description="AllBot 收到或发出消息后，会话会出现在这里。"
          />
        </SectionCard>

        <SectionCard
          title="最近 AI 事件"
          description="AI 托管最近处理的 5 条事件。"
        >
          <div v-if="loading.events" class="space-y-2">
            <div
              v-for="index in 3"
              :key="index"
              class="h-10 rounded-lg bg-n-alpha-2 animate-pulse"
            />
          </div>

          <div
            v-else-if="errors.events"
            class="flex flex-wrap items-center justify-between gap-2 text-xs text-n-ruby-11"
          >
            <span class="min-w-0 break-words">{{ errors.events }}</span>
            <button
              type="button"
              class="px-2 py-1 border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="loadEvents"
            >
              重试
            </button>
          </div>

          <DataTable
            v-else
            :columns="EVENT_COLUMNS"
            :rows="recentEvents"
            row-key="id"
            empty-text="暂无 AI 托管记录"
          >
            <template #cell-at="{ value }">
              <span class="text-xs whitespace-nowrap">{{ formatTime(value) }}</span>
            </template>
            <template #cell-conversationId="{ value }">
              <span
                class="font-mono text-xs break-all"
                :title="value || ''"
              >{{ truncate(value, 12) || '—' }}</span>
            </template>
            <template #cell-provider="{ value }">
              <span class="text-xs">{{ value || '—' }}</span>
            </template>
            <template #cell-ok="{ row }">
              <StatusPill
                :status="row.ok === false ? 'error' : 'online'"
                :label="row.ok === false ? '失败' : '成功'"
              />
            </template>
            <template #cell-output="{ row }">
              <span
                class="text-xs break-words"
                :class="row.ok === false ? 'text-n-ruby-11' : 'text-n-slate-11'"
                :title="row.output || row.error || ''"
              >
                {{ truncate(row.output || row.error || '', 60) || '—' }}
              </span>
            </template>
          </DataTable>
        </SectionCard>
      </div>
    </div>
  </ConsolePage>
</template>
