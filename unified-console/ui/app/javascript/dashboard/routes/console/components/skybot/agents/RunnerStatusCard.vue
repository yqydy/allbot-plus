<script setup>
// Runner（LocalAgent）状态卡：是否安装 / 是否启用 / 组件与权限摘要。
//
// 数据源：GET /api/console/skybot/plugins（本身来自 kit /api/v1/plugins）。
// 未安装时仅展示提示；插件市场与在线安装入口已禁用。
import { computed } from 'vue';

import SkybotNotice from '../SkybotNotice.vue';
import SectionCard from '../../SectionCard.vue';
import StatusPill from '../../StatusPill.vue';
import {
  componentKinds,
  failureOf,
  installedListOf,
  pluginKey,
} from '../plugin-helpers';
import { api, usePolling } from '../../../console-api';
import { pluginName } from '../skybot-helpers';
import { BRAND, pluginDisplayName, pluginDisplayNameOf } from '../../../branding';

const props = defineProps({
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const { data, error, loading, refresh } = usePolling(
  () => api.skybot('GET', '/plugins'),
  15000
);

const plugins = computed(() => installedListOf(data.value));

const isRunner = item => {
  const key = pluginKey(item).toLowerCase();
  const name = String(pluginName(item) || '').toLowerCase();
  const kinds = componentKinds(item).map(kind => String(kind).toLowerCase());
  return (
    key === 'langbot-team/localagent' ||
    name === 'localagent' ||
    name === 'local agent' ||
    kinds.includes('runner')
  );
};

const runner = computed(() => plugins.value.find(isRunner) || null);

const state = computed(() => {
  if (props.pluginRuntimeConnected === false) {
    return {
      status: 'offline',
      label: '插件运行时未连接',
      hint: 'Runner 由 shukeyun 插件运行时提供；先启动运行时再安装。',
    };
  }
  if (loading.value && !data.value) {
    return { status: 'pending', label: '检测中…', hint: '' };
  }
  if (!runner.value) {
    return {
      status: 'unbound',
      label: '未安装',
      hint: `未检测到 ${BRAND.runner}：处理器运行会返回 no runner selected。`,
    };
  }
  if (runner.value.enabled === false) {
    return {
      status: 'pending',
      label: '已安装·未启用',
      hint: '插件需要确认权限后才会启用。',
    };
  }
  return {
    status: 'online',
    label: '已安装并启用',
    hint: '',
  };
});

const runnerKinds = computed(() =>
  runner.value ? componentKinds(runner.value) : []);
const runnerLabel = computed(() =>
  runner.value ? pluginDisplayNameOf(runner.value) : BRAND.runner);
const runnerFailure = computed(() => (error.value ? failureOf(error.value) : null));

</script>

<template>
  <SectionCard
    :title="`Runner 状态（${BRAND.runner}）`"
    description="处理器（Pipeline）执行依赖 Runner 插件；未安装时运行会失败。"
  >
    <template #actions>
      <button
        type="button"
        class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="loading"
        @click="refresh"
      >
        {{ loading ? '检测中…' : '重新检测' }}
      </button>
    </template>

    <div class="space-y-3">
      <div class="flex flex-wrap items-center gap-2">
        <StatusPill :status="state.status" :label="state.label" />
        <span class="font-mono text-xs break-all text-n-slate-10">
          {{ runner ? pluginDisplayName(pluginKey(runner)) : BRAND.runner }}
        </span>
      </div>

      <p v-if="state.hint" class="text-xs break-words text-n-slate-11">
        {{ state.hint }}
      </p>

      <p v-if="runner" class="text-xs break-words text-n-slate-10">
        插件：{{ runnerLabel }}
        <span v-if="runnerKinds.length"> · 组件：{{ runnerKinds.join(' / ') }}</span>
        <span v-if="runner.version"> · v{{ runner.version }}</span>
      </p>

      <SkybotNotice
        v-if="runnerFailure"
        tone="error"
        :title="`插件列表读取失败（${runnerFailure.code}）`"
        :message="runnerFailure.message"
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

    </div>
  </SectionCard>
</template>
