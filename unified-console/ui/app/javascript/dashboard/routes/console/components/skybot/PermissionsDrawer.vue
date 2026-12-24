<script setup>
// 插件权限查看抽屉：GET /plugins/:author/:name/permissions。
// 只读展示内核声明的权限（capabilities / workspace_operations）与兼容模式；
// 授予（PUT）不在本页范围，避免误把高危权限一次性确认。
import { computed, ref, watch } from 'vue';

import { api } from '../../console-api';
import { brandText, pluginDisplayName } from '../../branding';
import {
  errorText,
  pluginAuthor,
  pluginIdentity,
  pluginLabel,
  pluginName,
} from './skybot-helpers';
import JsonViewer from '../JsonViewer.vue';
import SkybotDrawer from './SkybotDrawer.vue';
import SkybotNotice from './SkybotNotice.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  plugin: { type: Object, default: null },
});

const emit = defineEmits(['close']);

const loading = ref(false);
const error = ref('');
const data = ref(null);

const author = computed(() => pluginAuthor(props.plugin));
const name = computed(() => pluginName(props.plugin));
const identity = computed(() => pluginIdentity(props.plugin));
const title = computed(() =>
  pluginDisplayName(identity.value, brandText(pluginLabel(props.plugin)))
);

const permissions = computed(() => {
  const list = data.value?.permissions;
  return Array.isArray(list) ? list : [];
});

const capabilities = computed(() =>
  permissions.value.filter(item => (item?.category ?? 'capabilities') === 'capabilities')
);
const workspaceOperations = computed(() =>
  permissions.value.filter(item => item?.category === 'workspace_operations')
);

const load = async () => {
  if (!author.value || !name.value) {
    error.value = `无法解析插件信息（${title.value || '未知'}）`;
    data.value = null;
    return;
  }
  loading.value = true;
  error.value = '';
  data.value = null;
  try {
    data.value = await api.skybot(
      'GET',
      `/plugins/${encodeURIComponent(author.value)}/${encodeURIComponent(name.value)}/permissions`
    );
  } catch (caught) {
    error.value = errorText(caught);
  } finally {
    loading.value = false;
  }
};

watch(
  () => props.open,
  open => {
    if (open) load();
  }
);

const permissionText = item =>
  item?.description || item?.summary || item?.label || item?.id || '未命名权限';

const riskLabel = item => {
  const risk = String(item?.risk || item?.risk_level || '').toLowerCase();
  if (risk === 'high') return '高危';
  if (risk === 'write') return '写入';
  if (risk === 'read') return '只读';
  return '';
};

const close = () => emit('close');
</script>

<template>
  <SkybotDrawer
    :open="open"
    title="插件权限"
    :subtitle="title"
    size="lg"
    @close="close"
  >
    <div class="space-y-3">
      <div v-if="loading" class="space-y-2" aria-busy="true">
        <div v-for="index in 4" :key="index" class="h-8 rounded-lg bg-n-alpha-2 animate-pulse" />
        <span class="sr-only">正在读取权限…</span>
      </div>

      <SkybotNotice
        v-if="error"
        tone="error"
        title="权限读取失败"
        :message="error"
      >
        <template #actions>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="load"
          >
            重试
          </button>
        </template>
      </SkybotNotice>

      <template v-else-if="data">
        <p class="text-xs text-n-slate-10">
          内核声明的权限（
          {{ permissions.length }}
          项）<span v-if="data.compatibility_mode"> · 兼容模式</span>
        </p>

        <SkybotNotice
          v-if="data.compatibility_mode"
          tone="warn"
          title="兼容模式"
          message="该插件使用旧版权限声明，工作区操作权限不会被单独列出。"
        />

        <div v-if="permissions.length" class="border rounded-lg border-n-weak">
          <div class="px-3 py-2 text-xs font-medium border-b border-n-weak text-n-slate-11">
            能力（{{ capabilities.length }}）
          </div>
          <ul class="divide-y divide-n-weak">
            <li
              v-for="item in capabilities"
              :key="item.id || item.name"
              class="flex flex-wrap items-start justify-between gap-2 px-3 py-2"
            >
              <div class="min-w-0">
                <p class="font-mono text-xs break-all text-n-slate-12">
                  {{ item.id || item.name }}
                </p>
                <p class="text-xs break-words text-n-slate-10">
                  {{ permissionText(item) }}
                </p>
              </div>
              <span
                v-if="riskLabel(item)"
                class="px-2 py-0.5 text-xs border rounded-full border-n-weak text-n-slate-10"
              >
                {{ riskLabel(item) }}
              </span>
            </li>
          </ul>
          <p v-if="!capabilities.length" class="px-3 py-2 text-xs text-n-slate-10">
            没有能力权限声明。
          </p>
        </div>

        <div v-if="workspaceOperations.length" class="border rounded-lg border-n-weak">
          <div class="px-3 py-2 text-xs font-medium border-b border-n-weak text-n-slate-11">
            工作区操作（{{ workspaceOperations.length }}）
          </div>
          <ul class="divide-y divide-n-weak">
            <li
              v-for="item in workspaceOperations"
              :key="item.id || item.name"
              class="flex flex-wrap items-start justify-between gap-2 px-3 py-2"
            >
              <div class="min-w-0">
                <p class="font-mono text-xs break-all text-n-slate-12">
                  {{ item.id || item.name }}
                </p>
                <p class="text-xs break-words text-n-slate-10">
                  {{ permissionText(item) }}
                </p>
              </div>
              <span
                v-if="riskLabel(item)"
                class="px-2 py-0.5 text-xs border rounded-full border-n-weak text-n-slate-10"
              >
                {{ riskLabel(item) }}
              </span>
            </li>
          </ul>
        </div>

        <p v-if="!permissions.length" class="text-xs text-n-slate-10">
          没有声明任何权限。
        </p>

        <JsonViewer :value="data" summary="查看权限原始 JSON" />

        <p class="text-xs leading-relaxed text-n-slate-10">
          本页只读。授予权限会启用插件（shukeyun 目前只能通过确认权限把插件置为启用），
          请在 shukeyun 原生 WebUI 或插件运行时完成。
        </p>
      </template>
    </div>
  </SkybotDrawer>
</template>
