<script setup>
// 渠道对接页：用户可绑定渠道的目录、分组过滤、账号状态与登录流绑定抽屉。
// http / openim 仅用于 API，不在渠道账号页展示。
//
// 数据全部来自适配层 `/api/console/channels`（聚合 AllBot 的渠道、账号与内置
// 目录），前端不硬编码渠道清单，也不用 mock。列表每 5 秒自动刷新一次，
// 「刷新状态」会带 `refresh=1` 让 AllBot 重新探测账号；账号状态另走轻接口
// `/api/console/channels/accounts/status` 每 20 秒轮询（设计 §4.1）。
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useStore } from 'vuex';

import ConsolePage from '../components/ConsolePage.vue';
import EmptyState from '../components/EmptyState.vue';
import MetricCard from '../components/MetricCard.vue';
import SectionCard from '../components/SectionCard.vue';
import ChannelBindDrawer from '../components/channels/ChannelBindDrawer.vue';
import ChannelCardList from '../components/channels/ChannelCardList.vue';
import ChannelGroupTabs from '../components/channels/ChannelGroupTabs.vue';
import ChannelTable from '../components/channels/ChannelTable.vue';
import ChannelToast from '../components/channels/ChannelToast.vue';
import {
  abnormalCountOf,
  accountCountOf,
  errorText,
  isAllbotUnreachable,
  isImplemented,
  mergeChannelsWithStatus,
  onlineCountOf,
  tabKeyOfGroup,
  unknownCountOf,
} from '../components/channels/channel-helpers';
import { api, formatTime, getAccountStatus, usePolling } from '../console-api';

const START_COMMAND = 'node scripts/start-all.mjs';
// 联调数据清理只提供脚本入口：在线删除风险太高，页面只做说明与命令展示。
const CLEANUP_DRY_RUN = 'node scripts/reset-conversations.mjs';
const CLEANUP_REAL_RUN = 'node scripts/reset-conversations.mjs --yes';
const REFRESH_INTERVAL_MS = 5000;
// 设计 §4.1：账号状态用轻接口轮询，20 秒一次；接口自身有 15s 缓存。
const STATUS_POLL_INTERVAL_MS = 20000;

const route = useRoute();
const router = useRouter();
const store = useStore();
// 与 Chatwoot 会话页保持一致：账号 id 来自路由，缺失时回退到本地单账号 1。
const accountId = computed(() => String(route.params.accountId || '1'));

const activeTab = ref('all');
const drawerOpen = ref(false);
const bindChannel = ref(null);
const cleanupOpen = ref(false);
const toasts = ref([]);
const manualRefreshing = ref(false);
const toastTimers = new Map();

// 点击「刷新状态」时带 refresh=1，让 AllBot 重新探测账号；轮询用缓存。
const forceRefresh = ref(false);

const { data, loading, error, refresh } = usePolling(async () => {
  const query = forceRefresh.value ? { refresh: 1 } : undefined;
  forceRefresh.value = false;
  return api.get('/api/console/channels', { query });
}, REFRESH_INTERVAL_MS);

const channels = computed(() =>
  Array.isArray(data.value?.channels) ? data.value.channels : []
);

// 账号状态快照：只由轻接口写入，失败时保留上一份，不与渠道列表互相覆盖。
const accountStatus = ref(null);
const statusError = ref(null);
const statusUpdatedAt = ref(null);
const statusRefreshing = ref(false);
let statusTimer = null;

const statusChannels = computed(() =>
  Array.isArray(accountStatus.value?.channels) ? accountStatus.value.channels : []
);

// 轻接口的账号状态只覆盖主列表已有账号；主列表是账号集合的事实源，
// 解绑后的旧账号不会因上一轮状态快照而重新出现在页面上。
const mergedChannels = computed(() =>
  mergeChannelsWithStatus(channels.value, statusChannels.value)
);

const refreshedAt = computed(() => data.value?.refreshedAt || null);

const counts = computed(() => {
  const base = { all: channels.value.length, official: 0, protocol: 0, automation: 0, tools: 0 };
  channels.value.forEach(channel => {
    const key = tabKeyOfGroup(channel.group);
    base[key] = (base[key] || 0) + 1;
  });
  return base;
});

const filteredChannels = computed(() =>
  activeTab.value === 'all'
    ? mergedChannels.value
    : mergedChannels.value.filter(
        channel => tabKeyOfGroup(channel.group) === activeTab.value
      )
);

const totalChannels = computed(() => channels.value.length);
const boundAccounts = computed(() =>
  mergedChannels.value.reduce((sum, channel) => sum + accountCountOf(channel), 0)
);
const onlineAccounts = computed(() =>
  mergedChannels.value.reduce((sum, channel) => sum + onlineCountOf(channel), 0)
);
const abnormalAccounts = computed(() =>
  mergedChannels.value.reduce((sum, channel) => sum + abnormalCountOf(channel), 0)
);
const unknownAccounts = computed(() =>
  mergedChannels.value.reduce((sum, channel) => sum + unknownCountOf(channel), 0)
);
const implementedChannels = computed(
  () => channels.value.filter(isImplemented).length
);

// 指标卡文案按真实状态分支，不能把 unknown（网关不可达）说成「全部账号正常」；
// 文案对齐 AllBot：异常=离线/登录失效，unknown 单列「未检测」。
const onlineHintOf = online =>
  online > 0 ? '状态正常，可以发送消息' : '暂无在线账号';

const abnormalHintOf = (abnormal, unknown) =>
  abnormal > 0
    ? '离线 / 登录失效需重新登录'
    : unknown > 0
      ? `${unknown} 个账号未检测`
      : '全部账号状态正常';

const metrics = computed(() => [
  {
    key: 'online',
    label: '在线账号',
    value: data.value ? onlineAccounts.value : null,
    hint: data.value ? onlineHintOf(onlineAccounts.value) : '等待加载',
    tone: 'teal',
    icon: 'i-lucide-wifi',
  },
  {
    key: 'abnormal',
    label: '异常账号',
    value: data.value ? abnormalAccounts.value : null,
    hint: data.value
      ? abnormalHintOf(abnormalAccounts.value, unknownAccounts.value)
      : '等待加载',
    tone:
      abnormalAccounts.value > 0
        ? 'ruby'
        : unknownAccounts.value > 0
          ? 'amber'
          : 'default',
    icon: 'i-lucide-triangle-alert',
  },
  {
    key: 'accounts',
    label: '已绑定账号',
    value: data.value ? boundAccounts.value : null,
    hint: data.value
      ? `已实现 ${implementedChannels.value} / ${totalChannels.value} 个渠道`
      : '等待加载',
    tone: 'blue',
    icon: 'i-lucide-plug',
  },
  {
    key: 'total',
    label: '渠道总数',
    value: data.value ? totalChannels.value : null,
    hint: '按接入类型分组',
    tone: 'default',
    icon: 'i-lucide-list',
  },
]);

const unreachable = computed(() => isAllbotUnreachable(error.value));

const bannerText = computed(() => {
  if (!error.value) return '';
  if (unreachable.value) {
    return `AllBot 未启动，渠道数据不可用。请运行 ${START_COMMAND}，然后点击「重试」。`;
  }
  return errorText(error.value);
});

const bannerHint = computed(() => {
  if (!unreachable.value) return '';
  const hint = error.value?.payload?.hint;
  return typeof hint === 'string' && hint ? `建议：${hint}` : '';
});

const emptyTitle = computed(() =>
  channels.value.length
    ? '该分组暂无渠道'
    : pluginsData.value && installedPluginCount.value === 0
      ? '尚未安装渠道插件'
      : '暂无渠道数据'
);

const emptyDescription = computed(() => {
  if (channels.value.length) {
    return '切换分组或点「刷新状态」重新加载。';
  }
  if (unreachable.value) {
    return `渠道目录由 AllBot 提供；启动 AllBot 后本页会自动加载。运行命令：${START_COMMAND}`;
  }
  if (pluginsData.value && installedPluginCount.value === 0) {
    return '请在上方「渠道插件」中安装需要的渠道；仅已安装的渠道会出现在渠道账号列表。';
  }
  return '渠道目录由本地适配层聚合 AllBot 数据，加载成功后会自动出现。';
});

const handleRefresh = async () => {
  if (manualRefreshing.value) return;
  manualRefreshing.value = true;
  forceRefresh.value = true;
  try {
    await refresh();
  } finally {
    manualRefreshing.value = false;
  }
  // 手动刷新同时补一次账号状态（带 refresh=1 透传重探测），不用等下一轮 20s。
  pollAccountStatus({ refresh: true });
};

const openBind = channel => {
  if (!channel) return;
  bindChannel.value = channel;
  drawerOpen.value = true;
};

const closeDrawer = () => {
  drawerOpen.value = false;
};

const openCleanup = () => {
  cleanupOpen.value = true;
};

const closeCleanup = () => {
  cleanupOpen.value = false;
};

// 渠道 → 会话：跳到 Chatwoot 的 inbox 路由，会话列表会带 inbox_id 过滤。
// inboxId 由适配层按 `inboxUuid(channelId, accountId)` 计算，与
// `/api/v1/accounts/1/inboxes` 的 id 同源；没有账号的渠道没有可跳转的 inbox。
const openInbox = channel => {
  const inboxId = Number(channel?.inboxId);
  if (!Number.isInteger(inboxId) || inboxId <= 0) return;
  router.push(`/app/accounts/${accountId.value}/inbox/${inboxId}`);
};

const listRefresh = () => {
  handleRefresh();
};

// 绑定/登录/解绑/启动/环境准备完成后，通知侧边栏同步拉一次 inbox 列表，
// 无需整页刷新即可出现新“频道”条目（与 Sidebar 挂载时同一个 inboxes/get）。
const refreshSidebarInboxes = () => store.dispatch('inboxes/get');

const refreshAfterChannelChange = () => {
  refreshSidebarInboxes();
  listRefresh();
};

const dismissToast = id => {
  const timer = toastTimers.get(id);
  if (timer) clearTimeout(timer);
  toastTimers.delete(id);
  toasts.value = toasts.value.filter(item => item.id !== id);
};

const pushToast = (type, text) => {
  if (!text) return;
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  toasts.value = [...toasts.value, { id, type, text }].slice(-4);
  const timer = setTimeout(() => dismissToast(id), 3000);
  toastTimers.set(id, timer);
};

const handleToast = payload => {
  if (!payload) return;
  pushToast(payload.type === 'error' ? 'error' : 'success', payload.text);
};

// ---- 渠道插件管理（每渠道一个插件；安装/卸载后刷新渠道列表，只有已安装渠道会出现在渠道目录） ----
const pluginsData = ref(null);
const pluginsLoading = ref(false);
const pluginsError = ref('');
const pluginBusy = ref('');
const pluginUninstallTarget = ref(null);
const PLUGINS_COLLAPSED_KEY = 'console.channel-plugins.collapsed';

const readPluginsCollapsed = () => {
  if (typeof window === 'undefined') return true;
  try {
    const saved = window.localStorage.getItem(PLUGINS_COLLAPSED_KEY);
    return saved === null ? true : saved === '1';
  } catch {
    return true;
  }
};

// 默认折叠插件区，避免一长列插件把下方「渠道目录」推得很远；用户展开/收起后记住选择。
const pluginsCollapsed = ref(readPluginsCollapsed());

const togglePluginsCollapsed = () => {
  pluginsCollapsed.value = !pluginsCollapsed.value;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(PLUGINS_COLLAPSED_KEY, pluginsCollapsed.value ? '1' : '0');
    }
  } catch {
    // localStorage 不可用时只保留本次会话状态。
  }
};

const channelPlugins = computed(() =>
  (Array.isArray(pluginsData.value?.plugins) ? pluginsData.value.plugins : [])
    .filter(plugin => plugin?.catalog?.webVisible !== false)
);

const installedPluginCount = computed(
  () => channelPlugins.value.filter(plugin => plugin.installed).length
);

const loadChannelPlugins = async () => {
  pluginsLoading.value = true;
  try {
    pluginsData.value = await api.get('/api/console/channel-plugins');
    pluginsError.value = '';
  } catch (error) {
    pluginsError.value = errorText(error);
  } finally {
    pluginsLoading.value = false;
  }
};

const pluginBusyText = plugin => {
  if (!plugin || pluginBusy.value !== `install:${plugin.id}` && pluginBusy.value !== `uninstall:${plugin.id}`) {
    return '';
  }
  return pluginBusy.value.startsWith('install:') ? '安装中…' : '卸载中…';
};

const installChannelPlugin = async plugin => {
  if (!plugin || pluginBusy.value) return;
  pluginBusy.value = `install:${plugin.id}`;
  try {
    await api.post(`/api/console/channel-plugins/${encodeURIComponent(plugin.id)}/install`, {});
    pushToast('success', `已安装「${plugin.name || plugin.id}」渠道插件`);
    await loadChannelPlugins();
    refreshAfterChannelChange();
  } catch (error) {
    pushToast('error', `安装失败：${errorText(error)}`);
  } finally {
    pluginBusy.value = '';
  }
};

const openUninstallPlugin = plugin => {
  if (!plugin || pluginBusy.value) return;
  pluginUninstallTarget.value = plugin;
};

const closeUninstallPlugin = () => {
  if (pluginBusy.value) return;
  pluginUninstallTarget.value = null;
};

const confirmUninstallPlugin = async () => {
  const plugin = pluginUninstallTarget.value;
  if (!plugin || pluginBusy.value) return;
  pluginBusy.value = `uninstall:${plugin.id}`;
  try {
    await api.post(`/api/console/channel-plugins/${encodeURIComponent(plugin.id)}/uninstall`, {});
    pluginUninstallTarget.value = null;
    pushToast('success', `已卸载「${plugin.name || plugin.id}」渠道插件`);
    await loadChannelPlugins();
    refreshAfterChannelChange();
  } catch (error) {
    pushToast('error', `卸载失败：${errorText(error)}`);
  } finally {
    pluginBusy.value = '';
  }
};

// 轮询失败（503 / 网络）时只记错误，不覆盖 accountStatus 里的上一份快照，
// 顶部降级提示会带上最后成功时间。
// 首次就失败也要显性提示（此时没有旧状态可保留）。
const statusDegraded = computed(() => Boolean(statusError.value));

const statusFailureText = computed(() => {
  if (!statusError.value) return '';
  const last = statusUpdatedAt.value
    ? `最后成功时间 ${formatTime(statusUpdatedAt.value)}`
    : '还没有成功获取过状态';
  const reason = errorText(statusError.value);
  const retained = accountStatus.value
    ? '已保留上一次状态。'
    : '界面暂无可用的账号状态。';
  return `状态刷新失败，${last}。${reason ? `原因：${reason}。` : ''}${retained}`;
});

const pollAccountStatus = async ({ refresh = false } = {}) => {
  if (statusRefreshing.value) return;
  statusRefreshing.value = true;
  try {
    const payload = await getAccountStatus({ refresh });
    if (payload && typeof payload === 'object') {
      accountStatus.value = payload;
      statusUpdatedAt.value =
        typeof payload.checkedAt === 'string' && payload.checkedAt
          ? payload.checkedAt
          : new Date().toISOString();
      statusError.value = null;
    }
  } catch (error) {
    // 保留 accountStatus.value：降级展示旧状态，而不是清空成「未知」。
    statusError.value = error;
  } finally {
    statusRefreshing.value = false;
  }
};

const clearStatusTimer = () => {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
};

const startStatusPolling = () => {
  clearStatusTimer();
  // 标签页隐藏时暂停轮询，恢复可见由 visibilitychange 立即补一次。
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return;
  }
  statusTimer = setInterval(() => pollAccountStatus(), STATUS_POLL_INTERVAL_MS);
};

const handleStatusVisibility = () => {
  if (typeof document === 'undefined') return;
  if (document.visibilityState === 'hidden') {
    clearStatusTimer();
    return;
  }
  pollAccountStatus();
  startStatusPolling();
};

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleStatusVisibility);
  }
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
    pollAccountStatus();
  }
  startStatusPolling();
  loadChannelPlugins();
});

onUnmounted(() => {
  clearStatusTimer();
  if (typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', handleStatusVisibility);
  }
  toastTimers.forEach(timer => clearTimeout(timer));
  toastTimers.clear();
});
</script>

<template>
  <ConsolePage
    title="渠道账号"
    description="渠道目录、登录与账号状态。数据来自 AllBot 运行时接口，不使用模拟数据。"
    :loading="loading && !data"
    @retry="refreshAfterChannelChange"
  >
    <template #actions>
      <span
        v-if="statusRefreshing"
        class="inline-flex items-center gap-1.5 text-xs text-n-slate-10"
        aria-live="polite"
      >
        <span
          class="rounded-full border-2 size-3 animate-spin border-n-slate-6 border-t-n-slate-11"
          aria-hidden="true"
        />
        状态检测中…
      </span>
      <span v-if="refreshedAt" class="text-xs text-n-slate-10">
        最近刷新：{{ formatTime(refreshedAt) }}
      </span>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="openCleanup"
      >
        <span class="i-lucide-trash-2 size-3.5" aria-hidden="true" />
        清理联调会话
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="manualRefreshing"
        @click="refreshAfterChannelChange"
      >
        <span
          v-if="manualRefreshing"
          class="rounded-full border-2 size-3 animate-spin border-n-slate-6 border-t-n-slate-11"
          aria-hidden="true"
        />
        <span v-else class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
        {{ manualRefreshing ? '刷新中…' : '刷新状态' }}
      </button>
    </template>

    <div class="space-y-6">
      <div
        v-if="error"
        role="alert"
        class="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm border rounded-xl"
        :class="
          unreachable
            ? 'border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11'
            : 'border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11'
        "
      >
        <div class="flex items-start min-w-0 gap-2">
          <span
            :class="
              unreachable
                ? 'i-lucide-triangle-alert'
                : 'i-lucide-circle-alert'
            "
            class="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <div class="min-w-0 space-y-1">
            <p class="break-words">{{ bannerText }}</p>
            <p v-if="bannerHint" class="text-xs break-words text-n-slate-11">
              {{ bannerHint }}
            </p>
          </div>
        </div>
        <button
          type="button"
          class="px-2.5 py-1 text-xs font-medium border rounded-lg border-n-weak hover:bg-n-alpha-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          @click="refreshAfterChannelChange"
        >
          重试
        </button>
      </div>

      <div
        v-if="statusDegraded"
        role="status"
        class="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm border rounded-xl border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11"
      >
        <div class="flex items-start min-w-0 gap-2">
          <span
            class="i-lucide-refresh-cw mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <p class="break-words">{{ statusFailureText }}</p>
        </div>
        <button
          type="button"
          class="px-2.5 py-1 text-xs font-medium border rounded-lg border-n-weak hover:bg-n-alpha-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="statusRefreshing"
          @click="pollAccountStatus({ refresh: true })"
        >
          重新检测
        </button>
      </div>

      <section aria-label="渠道统计" class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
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
        title="渠道插件"
        description="每个渠道一个插件；按需安装，安装后渠道才会出现在下方「渠道目录」。卸载会停止该渠道并删除插件目录及其自带依赖（账号配置与历史消息保留）。"
        :body-visible="!pluginsCollapsed"
      >
        <template #actions>
          <span
            v-if="!pluginsLoading && pluginsData"
            class="text-xs text-n-slate-10"
          >
            {{ installedPluginCount }} / {{ channelPlugins.length }} 已安装
          </span>
          <button
            type="button"
            class="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            :aria-expanded="!pluginsCollapsed"
            @click="togglePluginsCollapsed"
          >
            <span>{{ pluginsCollapsed ? '展开' : '收起' }}</span>
            <span
              class="i-lucide-chevron-down size-3.5 transition-transform"
              :class="pluginsCollapsed ? '' : 'rotate-180'"
              aria-hidden="true"
            />
          </button>
        </template>
        <div v-if="pluginsError" class="mb-3 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-n-amber-9/40 bg-n-amber-9/10 px-3 py-2 text-xs text-n-amber-11">
          <span class="break-words">渠道插件列表加载失败：{{ pluginsError }}</span>
          <button
            type="button"
            class="px-2 py-1 font-medium border rounded-md border-n-weak hover:bg-n-alpha-1"
            @click="loadChannelPlugins"
          >
            重试
          </button>
        </div>

        <div v-if="pluginsLoading && !pluginsData" class="py-4 text-xs text-n-slate-10">
          正在加载渠道插件…
        </div>

        <ul v-else-if="channelPlugins.length" class="grid gap-3 md:grid-cols-2">
          <li
            v-for="plugin in channelPlugins"
            :key="plugin.id"
            class="flex items-start justify-between gap-3 rounded-xl border border-n-weak p-3"
          >
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-medium text-n-slate-12">
                  {{ plugin.catalog?.label || plugin.name || plugin.id }}
                </span>
                <span
                  class="rounded-full px-2 py-0.5 text-[11px] font-medium"
                  :class="plugin.installed ? 'bg-n-teal-3/60 text-n-teal-11' : 'bg-n-alpha-2 text-n-slate-11'"
                >
                  {{ plugin.installed ? '已安装' : '可安装' }}
                </span>
                <span v-if="plugin.installedVersion" class="text-[11px] text-n-slate-10">
                  v{{ plugin.installedVersion }}
                </span>
              </div>
              <p class="text-xs leading-relaxed text-n-slate-11 line-clamp-2">
                {{ plugin.description || plugin.catalog?.notes || '渠道插件' }}
              </p>
              <p
                v-if="plugin.catalog?.group"
                class="text-[11px] text-n-slate-10"
              >
                分组：{{ plugin.catalog.group }}
                <template v-if="plugin.environments?.length">
                  · 运行环境：{{ plugin.environments.length }} 项
                </template>
              </p>
            </div>
            <div class="flex shrink-0 flex-col gap-1.5">
              <button
                v-if="!plugin.installed"
                type="button"
                class="inline-flex items-center justify-center gap-1.5 rounded-lg bg-n-blue-9 px-3 py-1.5 text-xs font-medium text-white hover:bg-n-blue-10 disabled:cursor-not-allowed disabled:opacity-60"
                :disabled="Boolean(pluginBusy)"
                @click="installChannelPlugin(plugin)"
              >
                {{ pluginBusyText(plugin) || '安装' }}
              </button>
              <button
                v-else
                type="button"
                class="inline-flex items-center justify-center gap-1.5 rounded-lg border border-n-weak px-3 py-1.5 text-xs font-medium text-n-slate-11 hover:bg-n-alpha-1 disabled:cursor-not-allowed disabled:opacity-60"
                :disabled="Boolean(pluginBusy)"
                @click="openUninstallPlugin(plugin)"
              >
                {{ pluginBusyText(plugin) || '卸载' }}
              </button>
              <span v-if="!plugin.available" class="text-[11px] text-n-slate-10">本地无安装包</span>
            </div>
          </li>
        </ul>

        <div v-else class="py-4 text-xs text-n-slate-10">
          未找到可用的渠道插件包（请确认插件仓库目录存在并已构建）。
        </div>
      </SectionCard>

      <SectionCard
        title="渠道目录"
        description="按分组筛选；表格在最窄 1024px 下切换为单列卡片。账号状态每 20 秒自动刷新，标签页隐藏时暂停。"
      >
        <ChannelGroupTabs v-model="activeTab" :counts="counts" />

        <div class="mt-4 lg:hidden">
          <ChannelCardList
            v-if="filteredChannels.length"
            :channels="filteredChannels"
            @bind="openBind"
            @open-inbox="openInbox"
            @toast="handleToast"
            @refresh="refreshAfterChannelChange"
          />
        </div>

        <div class="hidden mt-4 lg:block">
          <ChannelTable
            v-if="filteredChannels.length"
            :channels="filteredChannels"
            @bind="openBind"
            @open-inbox="openInbox"
            @toast="handleToast"
            @refresh="refreshAfterChannelChange"
          />
        </div>

        <EmptyState
          v-if="!filteredChannels.length"
          icon="i-lucide-plug"
          :title="emptyTitle"
          :description="emptyDescription"
        >
          <template #actions>
            <button
              type="button"
              class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="refreshAfterChannelChange"
            >
              <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
              重新加载
            </button>
          </template>
        </EmptyState>
      </SectionCard>

      <p class="text-xs leading-relaxed text-n-slate-10">
        账号控制类渠道（风险「高」）存在封号风险，建议使用小号并遵守平台协议。
      </p>
      <p class="text-xs leading-relaxed text-n-slate-10">
        测试状态：「已测试」表示当前统一控制台运行库已有该渠道的真实登录/收发记录；「未测试」表示尚未登录或没有真实收发记录。
      </p>
    </div>

    <ChannelBindDrawer
      :open="drawerOpen"
      :channel="bindChannel"
      @close="closeDrawer"
      @toast="handleToast"
      @refresh="refreshAfterChannelChange"
    />

    <ChannelToast :items="toasts" @dismiss="dismissToast" />

    <div v-if="pluginUninstallTarget" class="fixed inset-0 z-50">
      <div
        class="absolute inset-0 bg-n-alpha-black1"
        role="presentation"
        @click="closeUninstallPlugin"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-uninstall-title"
        tabindex="-1"
        class="absolute inset-x-0 top-[20%] mx-auto w-[480px] max-w-[calc(100%-2rem)] rounded-xl bg-n-solid-1 p-5 shadow-lg outline outline-1 outline-n-container dark:bg-n-solid-2"
      >
        <h2 id="plugin-uninstall-title" class="text-base font-medium text-n-slate-12">
          卸载渠道插件「{{ pluginUninstallTarget.name || pluginUninstallTarget.id }}」？
        </h2>
        <p class="mt-3 text-sm leading-relaxed text-n-slate-11">
          将停止该渠道监听并删除插件目录（含其自带脚本、依赖与 exe）。已绑定账号配置和历史消息保留，重新安装后可继续使用。
        </p>
        <div class="flex justify-end gap-2 mt-4">
          <button
            type="button"
            class="px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 disabled:opacity-60"
            :disabled="Boolean(pluginBusy)"
            @click="closeUninstallPlugin"
          >
            取消
          </button>
          <button
            type="button"
            class="px-3 py-1.5 text-xs font-medium text-white rounded-lg bg-n-ruby-9 hover:bg-n-ruby-10 disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="Boolean(pluginBusy)"
            @click="confirmUninstallPlugin"
          >
            {{ pluginBusy ? '卸载中…' : '确认卸载' }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="cleanupOpen" class="fixed inset-0 z-50">
      <div
        class="absolute inset-0 bg-n-alpha-black1"
        role="presentation"
        @click="closeCleanup"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="cleanup-title"
        tabindex="-1"
        class="absolute inset-x-0 top-[8%] mx-auto w-[560px] max-w-[calc(100%-2rem)] rounded-xl bg-n-solid-1 p-5 shadow-lg outline outline-1 outline-n-container dark:bg-n-solid-2"
      >
        <div class="flex items-start justify-between gap-3">
          <h2 id="cleanup-title" class="text-base font-medium text-n-slate-12">
            清理联调会话数据
          </h2>
          <button
            type="button"
            class="p-1 rounded-lg text-n-slate-10 hover:bg-n-alpha-2 hover:text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            aria-label="关闭清理说明"
            @click="closeCleanup"
          >
            <span class="i-lucide-x size-4" aria-hidden="true" />
          </button>
        </div>

        <div class="mt-3 space-y-3 text-sm text-n-slate-11">
          <p>
            控制台不提供在线删除，避免误删真实聊天。请在仓库根目录运行脚本：先干跑确认范围，再真删。
          </p>
          <div
            class="p-3 space-y-3 font-mono text-xs border rounded-lg border-n-weak bg-n-alpha-1 dark:bg-n-alpha-2"
          >
            <div>
              <p class="font-sans text-n-slate-10">
                1. 干跑：只读打开数据库，列出将清理的表与行数
              </p>
              <code class="block mt-1 break-all text-n-slate-12">{{ CLEANUP_DRY_RUN }}</code>
            </div>
            <div>
              <p class="font-sans text-n-slate-10">
                2. 真删：停服 → 备份 → 删数据 → VACUUM → 重启
              </p>
              <code class="block mt-1 break-all text-n-slate-12">{{ CLEANUP_REAL_RUN }}</code>
            </div>
          </div>
          <ul class="pl-5 space-y-1 text-xs list-disc text-n-slate-11">
            <li>--yes 不可逆：只清空会话、消息、事件与出站记录，保留表结构与渠道/账号配置。</li>
            <li>删除前自动备份到 &lt;runtime&gt;/backups/allbot-&lt;时间戳&gt;.db。</li>
            <li>使用自定义 runtime 目录时，先设置 CONSOLE_RUNTIME_DIR（与 start-all 一致）。</li>
            <li>脚本位于仓库 scripts/reset-conversations.mjs，可随时用 --help 查看用法。</li>
          </ul>
        </div>

        <div class="flex justify-end mt-4">
          <button
            type="button"
            class="px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="closeCleanup"
          >
            我知道了
          </button>
        </div>
      </div>
    </div>
  </ConsolePage>
</template>
