<script setup>
// 扩展：插件运行时状态、已安装列表、本地上传 .lbpkg 安装、卸载、权限查看。
// 在线安装入口已禁用；仅保留本地 .lbpkg 安装、卸载与权限查看。
//
// 端点：
//   GET  /health（pluginRuntimeConnected）
//   GET  /extensions（数组，type=plugin|mcp|skill）
//   GET  /plugins（数组）
//   POST /plugins/install body {fileName, base64}（.lbpkg）
//   DELETE /plugins/:author/:name
//   GET  /plugins/:author/:name/permissions
// 插件运行时未连接时整页黄色提示，但已安装列表若可读仍会展示。
import { computed, ref } from 'vue';

import SkybotNotice from '../components/skybot/SkybotNotice.vue';
import SkybotToast from '../components/skybot/SkybotToast.vue';
import PermissionsDrawer from '../components/skybot/PermissionsDrawer.vue';
import {
  pluginKey,
  pluginSourceText,
} from '../components/skybot/plugin-helpers';
import { useToast } from '../components/skybot/use-toast';
import {
  SKYBOT_START_HINT,
  UPLOAD_LIMIT_BYTES,
  errorText,
  extensionDescription,
  extensionIdentity,
  extensionTitle,
  extensionTypeLabel,
  fileSizeText,
  isSkybotUnreachable,
  listOf,
  pluginAuthor,
  pluginComponentCount,
  pluginIdentity,
  pluginName,
  pluginVersion,
  readFileAsBase64,
} from '../components/skybot/skybot-helpers';
import ConfirmButton from '../components/ConfirmButton.vue';
import ConsolePage from '../components/ConsolePage.vue';
import DataTable from '../components/DataTable.vue';
import EmptyState from '../components/EmptyState.vue';
import SectionCard from '../components/SectionCard.vue';
import StatusPill from '../components/StatusPill.vue';
import { brandText, pluginDisplayName } from '../branding';
import { api, describeError, usePolling } from '../console-api';

const EXTENSION_COLUMNS = [
  { key: 'type', label: '类型' },
  { key: 'name', label: '名称' },
  { key: 'description', label: '说明' },
];

const PLUGIN_COLUMNS = [
  { key: 'name', label: '插件' },
  { key: 'version', label: '版本' },
  { key: 'status', label: '状态' },
  { key: 'components', label: '组件' },
  { key: 'source', label: '来源' },
];

const TYPE_FILTERS = [
  { value: 'all', label: '全部' },
  { value: 'plugin', label: '插件' },
  { value: 'mcp', label: 'MCP 服务' },
  { value: 'skill', label: '技能' },
];

const { items: toasts, push: pushToast, dismiss: dismissToast } = useToast();

const {
  data: ext,
  error: pollError,
  loading,
  refresh,
} = usePolling(async () => {
  const [health, extensions, plugins] = await Promise.allSettled([
    api.skybot('GET', '/health'),
    api.skybot('GET', '/extensions'),
    api.skybot('GET', '/plugins'),
  ]);

  return {
    health: health.status === 'fulfilled' ? health.value : null,
    extensions: extensions.status === 'fulfilled' ? listOf(extensions.value) : [],
    extensionsError: extensions.status === 'rejected' ? extensions.reason : null,
    plugins: plugins.status === 'fulfilled' ? listOf(plugins.value) : [],
    pluginsError: plugins.status === 'rejected' ? plugins.reason : null,
  };
}, 5000);

const extensions = computed(() => ext.value?.extensions ?? []);
const plugins = computed(() => ext.value?.plugins ?? []);

const extensionsErrorText = computed(() => errorText(ext.value?.extensionsError));
const pluginsErrorText = computed(() => errorText(ext.value?.pluginsError));

const sourceTextOf = plugin => pluginSourceText(plugin);

const reachable = computed(() => {
  if (ext.value?.health?.reachable === true) return true;
  if (ext.value?.health?.reachable === false) return false;
  return null;
});

const pluginRuntimeConnected = computed(() =>
  typeof ext.value?.health?.pluginRuntimeConnected === 'boolean'
    ? ext.value.health.pluginRuntimeConnected
    : null
);

const unreachable = computed(
  () =>
    reachable.value === false ||
    isSkybotUnreachable(ext.value?.extensionsError) ||
    isSkybotUnreachable(ext.value?.pluginsError)
);

const pageError = computed(() => {
  if (pollError.value && !ext.value) return describeError(pollError.value);
  return '';
});

const typeFilter = ref('all');

const typeCounts = computed(() => {
  const counts = { all: extensions.value.length, plugin: 0, mcp: 0, skill: 0 };
  extensions.value.forEach(item => {
    const type = String(item?.type || '').toLowerCase();
    if (type in counts) counts[type] += 1;
  });
  return counts;
});

const filteredExtensions = computed(() => {
  if (typeFilter.value === 'all') return extensions.value;
  return extensions.value.filter(
    item => String(item?.type || '').toLowerCase() === typeFilter.value
  );
});

// /extensions 返回 `{type, plugin|mcp|skill}`，展示前先取内层载荷，
// 否则插件名/身份会落到「未命名扩展」。
const extensionPayload = item =>
  item?.plugin || item?.extension || item?.mcp || item?.skill || item;
const extensionTitleOf = item => extensionTitle(extensionPayload(item));
const extensionIdentityOf = item => extensionIdentity(extensionPayload(item));
const extensionDescriptionOf = item =>
  extensionDescription(extensionPayload(item));

const pluginStatus = plugin =>
  plugin?.enabled === true
    ? { status: 'online', label: '已启用' }
    : { status: 'offline', label: '未启用' };

const canUninstall = plugin => Boolean(pluginAuthor(plugin) && pluginName(plugin));

// ---------------------------------------------------------------- 本地上传安装
const installFile = ref(null);
const installing = ref(false);
const installError = ref('');
const installNotice = ref('');
const fileInputRef = ref(null);

const onInstallFileChange = event => {
  installFile.value = event?.target?.files?.[0] || null;
  installError.value = '';
  installNotice.value = '';
};

const installLocal = async () => {
  if (installing.value) return;
  installError.value = '';
  installNotice.value = '';

  if (!installFile.value) {
    installError.value = '请先选择 .lbpkg 插件包';
    return;
  }
  if (!/\.lbpkg$/i.test(installFile.value.name)) {
    installError.value = '只支持 .lbpkg 插件包。';
    return;
  }

  installing.value = true;
  try {
    const payload = await readFileAsBase64(installFile.value, UPLOAD_LIMIT_BYTES);
    const result = await api.skybot('POST', '/plugins/install', {
      body: { fileName: payload.fileName, base64: payload.base64 },
    });
    const taskId = result?.task_id ?? result?.taskId ?? null;
    installNotice.value = taskId
      ? `安装任务已提交（task_id=${taskId}），完成后刷新列表查看。`
      : '安装任务已提交，完成后刷新列表查看。';
    installFile.value = null;
    if (fileInputRef.value) fileInputRef.value.value = '';
    pushToast('已提交安装任务');
    refresh();
  } catch (error) {
    installError.value = errorText(error);
  } finally {
    installing.value = false;
  }
};

// ------------------------------------------------------------------ 卸载/权限
const deletingIdentity = ref('');
const permissionsOpen = ref(false);
const permissionsPlugin = ref(null);

const uninstall = async plugin => {
  const author = pluginAuthor(plugin);
  const name = pluginName(plugin);
  if (!author || !name) {
    pushToast('无法解析插件 author/name，无法卸载', 'error');
    return;
  }
  deletingIdentity.value = pluginIdentity(plugin);
  try {
    await api.skybot(
      'DELETE',
      `/plugins/${encodeURIComponent(author)}/${encodeURIComponent(name)}`
    );
    const pluginId = `${author}/${name}`;
    pushToast(`已卸载插件 ${pluginDisplayName(pluginId, pluginId)}`);
    refresh();
  } catch (error) {
    pushToast(errorText(error), 'error');
  } finally {
    deletingIdentity.value = '';
  }
};

const openPermissions = plugin => {
  permissionsPlugin.value = plugin;
  permissionsOpen.value = true;
};

</script>

<template>
  <ConsolePage
    title="扩展"
    description="已安装扩展：本地 .lbpkg 安装、卸载与权限查看。"
    :loading="!ext && loading"
    :error="pageError"
    @retry="refresh"
  >
    <template #actions>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="refresh"
      >
        <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
        刷新
      </button>
    </template>

    <div class="space-y-6">
      <SkybotNotice
        v-if="unreachable"
        tone="error"
        title="shukeyun 不可达"
        :message="SKYBOT_START_HINT"
      >
        <template #actions>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="refresh"
          >
            重试
          </button>
        </template>
      </SkybotNotice>

      <SkybotNotice
        v-if="pluginRuntimeConnected === false"
        tone="warn"
        title="插件运行时未连接，扩展不可用"
        message="安装、卸载与扩展列表由 shukeyun 插件运行时提供；连接后才能读取与操作。已安装列表若能读取仍会显示在下方。"
      />

      <SkybotNotice
        v-else-if="pluginRuntimeConnected === null && ext"
        tone="info"
        message="暂未读取到插件运行时状态（shukeyun /health 未返回）。"
      />

      <!-- 已安装插件 -->
      <SectionCard
        title="已安装插件"
        description="来自 GET /plugins；卸载走 DELETE /plugins/:author/:name（delete_data=true）。"
      >
        <SkybotNotice
          v-if="pluginsErrorText && !unreachable"
          tone="error"
          title="插件列表读取失败"
          :message="pluginsErrorText"
        >
          <template #actions>
            <button
              type="button"
              class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="refresh"
            >
              重试
            </button>
          </template>
        </SkybotNotice>

        <div v-if="!ext && loading" class="space-y-2" aria-busy="true">
          <div v-for="index in 3" :key="index" class="h-9 rounded-lg bg-n-alpha-2 animate-pulse" />
          <span class="sr-only">正在加载插件…</span>
        </div>

        <DataTable
          v-else-if="plugins.length"
          :columns="PLUGIN_COLUMNS"
          :rows="plugins"
          :row-key="row => pluginIdentity(row) || row.name"
          empty-text="还没有安装插件"
        >
          <template #cell-name="{ row }">
            <div class="min-w-0">
              <p
                class="text-sm font-medium break-words text-n-slate-12"
                :title="pluginIdentity(row) || ''"
              >
              {{ pluginDisplayName(pluginKey(row), pluginName(row)) }}
              </p>
            </div>
          </template>

          <template #cell-version="{ row }">
            <span class="text-xs whitespace-nowrap text-n-slate-11">
              {{ pluginVersion(row) }}
            </span>
          </template>

          <template #cell-status="{ row }">
            <StatusPill
              :status="pluginStatus(row).status"
              :label="pluginStatus(row).label"
            />
          </template>

          <template #cell-components="{ row }">
            <span class="text-xs tabular-nums text-n-slate-11">
              {{ pluginComponentCount(row) }}
            </span>
          </template>

          <template #cell-source="{ row }">
            <span class="text-xs whitespace-nowrap text-n-slate-11">
              {{ sourceTextOf(row) }}
            </span>
          </template>

          <template #actions="{ row }">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openPermissions(row)"
            >
              <span class="i-lucide-key-round size-3.5" aria-hidden="true" />
              查看权限
            </button>
            <ConfirmButton
              danger
              title="卸载插件"
              :message="`卸载「${pluginDisplayName(pluginKey(row), pluginName(row))}」会删除其安装数据（delete_data=true），确定继续吗？`"
              :disabled="!canUninstall(row) || deletingIdentity === pluginIdentity(row)"
              :confirm-label="deletingIdentity === pluginIdentity(row) ? '卸载中…' : '卸载'"
              @confirm="uninstall(row)"
            >
              卸载
            </ConfirmButton>
          </template>
        </DataTable>

        <EmptyState
          v-else-if="pluginsErrorText"
          icon="i-lucide-cloud-off"
          title="插件列表不可用"
          description="插件运行时未连接或 shukeyun 不可达；修复后可点「刷新」重试。"
        />

        <EmptyState
          v-else
          icon="i-lucide-puzzle"
          title="还没有安装插件"
          description="可通过下方「本地安装插件」上传 .lbpkg 插件包，或在启动时的种子库中内置插件。"
        />
      </SectionCard>

      <!-- 本地安装插件 -->
      <SectionCard
        title="本地安装插件"
        description="选择 .lbpkg 插件包上传（≤10MB）；安装是异步任务，提交后稍等再刷新列表。"
      >
        <div class="space-y-3">
          <div class="flex flex-wrap items-center gap-2">
            <input
              id="langbot-plugin-file"
              ref="fileInputRef"
              type="file"
              accept=".lbpkg"
              class="block w-full max-w-sm text-xs text-n-slate-11 file:me-2 file:px-2 file:py-1 file:text-xs file:border file:rounded-lg file:border-n-weak file:bg-n-solid-1 file:text-n-slate-11 hover:file:bg-n-alpha-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              :disabled="installing"
              @change="onInstallFileChange"
            />
            <button
              type="button"
              class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
              :disabled="installing"
              @click="installLocal"
            >
              <span
                v-if="installing"
                class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
                aria-hidden="true"
              />
              {{ installing ? '上传中…' : '安装' }}
            </button>
          </div>

          <p v-if="installFile" class="text-xs text-n-slate-10">
            已选择：{{ installFile.name }}（{{ fileSizeText(installFile.size) }}）
          </p>
          <p class="text-xs text-n-slate-10">
            插件包上限 {{ fileSizeText(UPLOAD_LIMIT_BYTES) }}；安装成功只代表内核任务已提交，
            是否启用还需在权限确认后由内核写入。
          </p>
          <SkybotNotice v-if="installNotice" tone="success" :message="installNotice" />
          <SkybotNotice
            v-if="installError"
            tone="error"
            title="安装失败"
            :message="installError"
          />
        </div>
      </SectionCard>

      <!-- 全部扩展 -->
      <SectionCard
        title="全部扩展"
        description="GET /extensions 聚合插件、MCP 服务与技能；类型筛选在本地完成。"
      >
        <template #actions>
          <div class="flex flex-wrap gap-1" role="group" aria-label="扩展类型筛选">
            <button
              v-for="filter in TYPE_FILTERS"
              :key="filter.value"
              type="button"
              class="px-2 py-1 text-xs border rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              :class="
                typeFilter === filter.value
                  ? 'border-n-blue-9 bg-n-blue-9/10 text-n-slate-12'
                  : 'border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2'
              "
              :aria-pressed="typeFilter === filter.value"
              @click="typeFilter = filter.value"
            >
              {{ filter.label }}
              <span class="ms-1 tabular-nums text-n-slate-10">
                {{ typeCounts[filter.value] ?? 0 }}
              </span>
            </button>
          </div>
        </template>

        <SkybotNotice
          v-if="extensionsErrorText && !unreachable"
          tone="error"
          title="扩展列表读取失败"
          :message="extensionsErrorText"
        >
          <template #actions>
            <button
              type="button"
              class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="refresh"
            >
              重试
            </button>
          </template>
        </SkybotNotice>

        <DataTable
          v-else-if="filteredExtensions.length"
          :columns="EXTENSION_COLUMNS"
          :rows="filteredExtensions"
          :row-key="row => extensionIdentityOf(row) || extensionTitleOf(row)"
          empty-text="还没有扩展"
        >
          <template #cell-type="{ row }">
            <span
              class="inline-flex px-2 py-0.5 text-xs font-medium border rounded-full border-n-weak bg-n-alpha-2 text-n-slate-11"
            >
              {{ extensionTypeLabel(row.type) }}
            </span>
          </template>

          <template #cell-name="{ row }">
            <div class="min-w-0">
              <p
                class="text-sm break-words text-n-slate-12"
                :title="extensionIdentityOf(row) || ''"
              >
                {{ brandText(extensionTitleOf(row)) }}
              </p>
            </div>
          </template>

          <template #cell-description="{ row }">
            <span class="text-xs break-words text-n-slate-11">
              {{ brandText(extensionDescriptionOf(row)) || '—' }}
            </span>
          </template>
        </DataTable>

        <EmptyState
          v-else-if="extensionsErrorText"
          icon="i-lucide-cloud-off"
          title="扩展列表不可用"
          description="插件运行时未连接时内核返回 503 plugin_runtime_not_connected。"
        />

        <EmptyState
          v-else
          icon="i-lucide-puzzle"
          title="没有匹配的扩展"
          :description="
            typeFilter === 'all'
              ? '当前没有已安装的插件、MCP 服务或技能。'
              : '当前筛选类型下没有扩展，可切换类型查看。'
          "
        />
      </SectionCard>

      <p class="text-xs text-n-slate-10">
        shukeyun：{{ reachable === null ? '未知' : reachable ? '可达' : '不可达' }} ·
        插件运行时：{{
          pluginRuntimeConnected === null
            ? '未知'
            : pluginRuntimeConnected
              ? '已连接'
              : '未连接'
        }}
        <span v-if="ext?.health?.baseUrl"> · {{ ext.health.baseUrl }}</span>
      </p>
    </div>

    <PermissionsDrawer
      :open="permissionsOpen"
      :plugin="permissionsPlugin"
      @close="permissionsOpen = false"
    />

    <SkybotToast :items="toasts" @dismiss="dismissToast" />
  </ConsolePage>
</template>
