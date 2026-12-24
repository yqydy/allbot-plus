<script setup>
// 智能体：在统一控制台里，一个“机器人”就是一个独立智能体 —— SkyBot 的
// 处理器（Pipeline），由 LocalAgent 插件执行。页面是统一的机器人列表：
//   - 新建机器人 → 后端以默认 shukeyun助手 配置为模板创建新的 pipeline；
//   - 每个机器人可绑定多个渠道；绑定到已有机器人的渠道会直接顶替原绑定；
//   - 未绑定的渠道保持未绑定，可手动绑定。
// 数据来自 SkyBot 代理（同源 /api/console/skybot/*）：
//   GET  /pipelines、/health；POST /agents、/pipelines/:uuid/run
//   GET/PUT /api/console/bindings（渠道绑定）
//   DELETE /pipelines/:uuid
// 失败一律展示 kit 的 code/msg；不可达时整页提示启动方式。
import { computed, ref } from 'vue';

import AgentCreateDrawer from '../components/skybot/AgentCreateDrawer.vue';
import AgentPromptDrawer from '../components/skybot/agents/AgentPromptDrawer.vue';
import BindChannelDrawer from '../components/skybot/BindChannelDrawer.vue';
import { pipelineBindingsFor, pipelineKnowledgeBaseIds } from '../components/binding-helpers';
import DemoSeedCard from '../components/skybot/agents/DemoSeedCard.vue';
import SkybotDrawer from '../components/skybot/SkybotDrawer.vue';
import SkybotNotice from '../components/skybot/SkybotNotice.vue';
import SkybotToast from '../components/skybot/SkybotToast.vue';
import PipelineRunPanel from '../components/skybot/PipelineRunPanel.vue';
import RunnerStatusCard from '../components/skybot/agents/RunnerStatusCard.vue';
import { useToast } from '../components/skybot/use-toast';
import {
  SKYBOT_START_HINT,
  errorText,
  formatSkybotTime,
  isSkybotUnreachable,
  listOf,
} from '../components/skybot/skybot-helpers';
import ConfirmButton from '../components/ConfirmButton.vue';
import ConsolePage from '../components/ConsolePage.vue';
import DataTable from '../components/DataTable.vue';
import EmptyState from '../components/EmptyState.vue';
import JsonViewer from '../components/JsonViewer.vue';
import SectionCard from '../components/SectionCard.vue';
import { api, describeError, truncate, usePolling } from '../console-api';

const PIPELINE_COLUMNS = [
  { key: 'name', label: '名称' },
  { key: 'knowledge', label: '知识库' },
  { key: 'stages', label: '阶段数' },
  { key: 'updated_at', label: '更新时间' },
  { key: 'bindings', label: '绑定渠道' },
];

const { items: toasts, push: pushToast, dismiss: dismissToast } = useToast();

// 一次轮询取齐三个数据源，并分别保留错误，避免一个失败拖垮整页。
const {
  data: lb,
  error: pollError,
  loading,
  refresh,
} = usePolling(async () => {
  const [pipelines, health, bindings, channels, basesList] = await Promise.allSettled([
    api.skybot('GET', '/pipelines'),
    api.skybot('GET', '/health'),
    api.get('/api/console/bindings'),
    api.get('/api/console/channels'),
    api.skybot('GET', '/knowledge/bases'),
  ]);

  return {
    pipelines: pipelines.status === 'fulfilled' ? listOf(pipelines.value) : [],
    pipelinesError: pipelines.status === 'rejected' ? pipelines.reason : null,
    health: health.status === 'fulfilled' ? health.value : null,
    healthError: health.status === 'rejected' ? health.reason : null,
    rules:
      bindings.status === 'fulfilled' && Array.isArray(bindings.value?.rules)
        ? bindings.value.rules
        : [],
    bindingsError: bindings.status === 'rejected' ? bindings.reason : null,
    channels:
      channels.status === 'fulfilled' && Array.isArray(channels.value?.channels)
        ? channels.value.channels
        : [],
    bases: basesList.status === 'fulfilled' ? listOf(basesList.value) : [],
  };
}, 5000);

const pipelines = computed(() => lb.value?.pipelines ?? []);
const health = computed(() => lb.value?.health ?? null);
const rules = computed(() => lb.value?.rules ?? []);
const channels = computed(() => lb.value?.channels ?? []);
const bases = computed(() => lb.value?.bases ?? []);

const pipelinesErrorText = computed(() => errorText(lb.value?.pipelinesError));
const bindingsErrorText = computed(() => errorText(lb.value?.bindingsError));

const reachable = computed(() => {
  if (health.value?.reachable === true) return true;
  if (health.value?.reachable === false) return false;
  return null;
});

const unreachable = computed(
  () =>
    reachable.value === false ||
    isSkybotUnreachable(lb.value?.pipelinesError),
);

const pluginRuntimeConnected = computed(() =>
  typeof health.value?.pluginRuntimeConnected === 'boolean'
    ? health.value.pluginRuntimeConnected
    : null,
);

const runtimeMissing = computed(() => pluginRuntimeConnected.value === false);

const pageError = computed(() => {
  if (pollError.value && !lb.value) return describeError(pollError.value);
  return '';
});

// One robot can be referenced by several channel rules; show every target
// (channel label · account label) instead of only a count.
const pipelineBindings = pipeline =>
  pipelineBindingsFor(rules.value, pipeline?.uuid, channels.value);

const baseNameMap = computed(() => {
  const map = new Map();
  bases.value.forEach(base => {
    const id = base?.uuid ?? base?.id;
    if (id) map.set(String(id), base?.name || String(id));
  });
  return map;
});

// Knowledge bases now belong to robots; channels only decide who answers.
const pipelineKnowledgeBases = pipeline =>
  pipelineKnowledgeBaseIds(pipeline).map(id => ({
    id,
    name: baseNameMap.value.get(String(id)) || String(id),
  }));

// ---------------------------------------------------------------- 机器人操作
const busyAgent = ref('');
const runPipeline = ref(null);
const detailOpen = ref(false);
const detail = ref(null);
const detailLoading = ref(false);
const detailError = ref('');

const selectRunPipeline = pipeline => {
  runPipeline.value = pipeline;
  if (typeof window !== 'undefined') {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
};

const openDetail = async pipeline => {
  detailOpen.value = true;
  detail.value = null;
  detailError.value = '';
  detailLoading.value = true;
  try {
    detail.value = await api.skybot(
      'GET',
      `/pipelines/${encodeURIComponent(pipeline.uuid)}`
    );
  } catch (error) {
    detailError.value = errorText(error);
  } finally {
    detailLoading.value = false;
  }
};

const deletePipeline = async pipeline => {
  busyAgent.value = pipeline.uuid;
  try {
    await api.skybot('DELETE', `/pipelines/${encodeURIComponent(pipeline.uuid)}`);
    if (runPipeline.value?.uuid === pipeline.uuid) runPipeline.value = null;
    pushToast(`机器人已删除「${pipeline.name || pipeline.uuid}」`);
    refresh();
  } catch (error) {
    pushToast(errorText(error), 'error');
  } finally {
    busyAgent.value = '';
  }
};

// 系统提示词编辑（按机器人分别保存到 pipeline runner config）。
const promptOpen = ref(false);
const promptTarget = ref(null);

const openPrompt = pipeline => {
  promptTarget.value = pipeline;
  promptOpen.value = true;
};

const onPromptSaved = ({ pipeline } = {}) => {
  promptOpen.value = false;
  pushToast(
    pipeline?.name ? `系统提示词已保存（${pipeline.name}）` : '系统提示词已保存'
  );
  refresh();
};

// -------------------------------------------------------------- 新建 / 绑定
const agentDrawerOpen = ref(false);
const bindOpen = ref(false);
const bindTarget = ref(null);

const onAgentCreated = payload => {
  agentDrawerOpen.value = false;
  const uuid = payload?.uuid || payload?.data?.uuid;
  pushToast(uuid ? `机器人已创建：${uuid}` : '机器人已创建');
  refresh();
};

const openBind = (kind, item) => {
  bindTarget.value = {
    kind,
    id: item.uuid,
    name: item.name || item.uuid,
  };
  bindOpen.value = true;
};

const onBound = () => {
  bindOpen.value = false;
  pushToast('绑定已保存');
  refresh();
};

// ------------------------------------------------- Runner 状态 / 示例智能体
const onRunnerInstalled = () => {
  pushToast('Runner 已安装并启用，正在刷新插件与处理器列表');
  refresh();
};

const onSeeded = payload => {
  const name = payload?.pipeline?.name || payload?.bot?.name || '';
  pushToast(name ? `示例智能体已生成：${name}` : '示例智能体已生成');
  refresh();
};

const onAgentToast = ({ message, tone } = {}) => {
  if (message) pushToast(message, tone || 'success');
};

const pipelineStages = pipeline =>
  Array.isArray(pipeline?.stages) ? pipeline.stages.length : '—';
</script>

<template>
  <ConsolePage
    title="智能体"
    description="每个机器人就是一个独立智能体；可绑定多个渠道，绑定到已占用渠道会直接顶替原来的机器人。"
    :loading="!lb && loading"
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
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="agentDrawerOpen = true"
      >
        <span class="i-lucide-plus size-4" aria-hidden="true" />
        新建机器人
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
        v-else-if="bindingsErrorText && !unreachable"
        tone="warn"
        title="绑定规则读取失败"
        :message="`${bindingsErrorText}；「绑定渠道」列会显示 0。`"
      />

      <!-- Runner 状态 + 示例智能体：保证空白实例也能一键跑通 -->
      <div class="grid gap-4 lg:grid-cols-2">
        <RunnerStatusCard
          :plugin-runtime-connected="pluginRuntimeConnected"
          @installed="onRunnerInstalled"
          @toast="onAgentToast"
        />
        <DemoSeedCard
          :plugin-runtime-connected="pluginRuntimeConnected"
          :disabled="unreachable"
          @seeded="onSeeded"
          @toast="onAgentToast"
        />
      </div>

      <SkybotNotice
        v-if="runtimeMissing"
        tone="warn"
        title="插件运行时未连接"
        message="新建机器人与运行/创建依赖插件运行时提供 Runner；未连接时创建或运行可能失败。"
      />

      <SectionCard
        v-if="runPipeline"
        title="运行面板"
        description="调试运行是同步请求，失败也会返回 status=failed 与 kernel 的原始错误。"
      >
        <template #actions>
          <button
            type="button"
            class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="runPipeline = null"
          >
            关闭面板
          </button>
        </template>
        <PipelineRunPanel
          :pipeline="runPipeline"
          :plugin-runtime-connected="pluginRuntimeConnected"
        />
      </SectionCard>

      <SectionCard
        title="机器人"
        description="每个机器人是一个独立智能体；一个机器人可以绑定多个渠道、携带多个知识库，知识库绑定在机器人上而不是渠道上。"
      >
        <template #actions>
          <button
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="agentDrawerOpen = true"
          >
            <span class="i-lucide-plus size-3.5" aria-hidden="true" />
            新建机器人
          </button>
        </template>

        <SkybotNotice
          v-if="pipelinesErrorText && !unreachable"
          tone="error"
          title="机器人列表读取失败"
          :message="pipelinesErrorText"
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

        <div v-if="!lb && loading" class="space-y-2" aria-busy="true">
          <div v-for="index in 3" :key="index" class="h-9 rounded-lg bg-n-alpha-2 animate-pulse" />
          <span class="sr-only">正在加载机器人…</span>
        </div>

        <DataTable
          v-else-if="pipelines.length"
          :columns="PIPELINE_COLUMNS"
          :rows="pipelines"
          row-key="uuid"
          empty-text="还没有机器人"
        >
          <template #cell-name="{ row }">
            <div class="min-w-0">
              <p class="text-sm font-medium break-words text-n-slate-12">
                {{ row.name || '未命名' }}
              </p>
              <p class="mt-0.5 font-mono text-xs break-all text-n-slate-10">
                {{ truncate(row.uuid, 18) }}
              </p>
            </div>
          </template>

          <template #cell-knowledge="{ row }">
            <div
              v-if="pipelineKnowledgeBases(row).length"
              class="flex flex-wrap gap-1 max-w-sm"
            >
              <span
                v-for="kb in pipelineKnowledgeBases(row)"
                :key="kb.id"
                class="inline-flex items-center px-2 py-0.5 text-xs border rounded-full border-n-weak bg-n-alpha-1 text-n-slate-11"
                :title="kb.id"
              >
                {{ kb.name }}
              </span>
            </div>
            <span v-else class="text-xs text-n-slate-10">未绑定</span>
          </template>

          <template #cell-stages="{ row }">
            <span class="text-xs tabular-nums text-n-slate-11">
              {{ pipelineStages(row) }}
            </span>
          </template>

          <template #cell-updated_at="{ row }">
            <span class="text-xs whitespace-nowrap text-n-slate-11">
              {{ formatSkybotTime(row.updated_at || row.created_at) }}
            </span>
          </template>

          <template #cell-bindings="{ row }">
            <div
              v-if="pipelineBindings(row).length"
              class="flex flex-wrap gap-1 max-w-sm"
            >
              <span
                v-for="binding in pipelineBindings(row)"
                :key="binding.key"
                class="inline-flex items-center px-2 py-0.5 text-xs border rounded-full border-n-weak bg-n-alpha-1 text-n-slate-11"
                :title="`${binding.text}${binding.mode ? ` · 模式 ${binding.mode}` : ''}`"
              >
                {{ binding.text }}
              </span>
            </div>
            <span v-else class="text-xs text-n-slate-10">未绑定</span>
          </template>

          <template #actions="{ row }">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="selectRunPipeline(row)"
            >
              <span class="i-lucide-play size-3.5" aria-hidden="true" />
              运行
            </button>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openDetail(row)"
            >
              <span class="i-lucide-eye size-3.5" aria-hidden="true" />
              详情
            </button>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openPrompt(row)"
            >
              <span class="i-lucide-pencil size-3.5" aria-hidden="true" />
              提示词
            </button>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openBind('pipeline', row)"
            >
              <span class="i-lucide-plug size-3.5" aria-hidden="true" />
              绑定到渠道
            </button>
            <ConfirmButton
              danger
              title="删除机器人"
              :message="`删除「${row.name || row.uuid}」后绑定到它的渠道将无法回复，确定删除吗？`"
              :disabled="busyAgent === row.uuid"
              @confirm="deletePipeline(row)"
            >
              删除
            </ConfirmButton>
          </template>
        </DataTable>

        <EmptyState
          v-else
          icon="i-lucide-workflow"
          title="还没有机器人"
          description="新建机器人会创建一个独立的智能体，默认沿用 shukeyun助手 的模型绑定与知识库配置，并使用内置的默认系统提示词（创建后可在「提示词」中修改）。"
        >
          <template #actions>
            <button
              type="button"
              class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="agentDrawerOpen = true"
            >
              <span class="i-lucide-plus size-4" aria-hidden="true" />
              新建机器人
            </button>
          </template>
        </EmptyState>
      </SectionCard>

      <p class="text-xs text-n-slate-10">
        shukeyun 状态：{{
          loading && !lb
            ? '检测中…'
            : reachable === null
              ? '未知'
              : reachable
                ? '可达'
                : '不可达'
        }}
        · 插件运行时：{{
          pluginRuntimeConnected === null
            ? '未知'
            : pluginRuntimeConnected
              ? '已连接'
              : '未连接'
        }}
        <span v-if="health?.baseUrl"> · {{ health.baseUrl }}</span>
      </p>
    </div>

    <AgentCreateDrawer
      :open="agentDrawerOpen"
      @close="agentDrawerOpen = false"
      @created="onAgentCreated"
    />
    <BindChannelDrawer
      :open="bindOpen"
      :target="bindTarget"
      @close="bindOpen = false"
      @saved="onBound"
    />
    <AgentPromptDrawer
      :open="promptOpen"
      :pipeline="promptTarget"
      @close="promptOpen = false"
      @saved="onPromptSaved"
    />

    <SkybotDrawer
      :open="detailOpen"
      title="机器人详情"
      :subtitle="detail?.uuid || ''"
      size="lg"
      @close="detailOpen = false"
    >
      <div v-if="detailLoading" class="space-y-2" aria-busy="true">
        <div v-for="index in 5" :key="index" class="h-6 rounded bg-n-alpha-2 animate-pulse" />
        <span class="sr-only">正在加载机器人详情…</span>
      </div>

      <SkybotNotice
        v-else-if="detailError"
        tone="error"
        title="详情读取失败"
        :message="detailError"
      />

      <div v-else-if="detail" class="space-y-3">
        <dl class="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
          <div class="min-w-0">
            <dt class="text-n-slate-10">名称</dt>
            <dd class="break-words text-n-slate-11">{{ detail.name || '—' }}</dd>
          </div>
          <div class="min-w-0">
            <dt class="text-n-slate-10">创建时间</dt>
            <dd class="text-n-slate-11">{{ formatSkybotTime(detail.created_at) }}</dd>
          </div>
          <div class="min-w-0">
            <dt class="text-n-slate-10">更新时间</dt>
            <dd class="text-n-slate-11">{{ formatSkybotTime(detail.updated_at) }}</dd>
          </div>
          <div class="min-w-0">
            <dt class="text-n-slate-10">版本</dt>
            <dd class="text-n-slate-11">{{ detail.for_version || '—' }}</dd>
          </div>
          <div class="min-w-0 sm:col-span-2">
            <dt class="text-n-slate-10">说明</dt>
            <dd class="break-words text-n-slate-11">{{ detail.description || '—' }}</dd>
          </div>
        </dl>

        <div v-if="Array.isArray(detail.stages) && detail.stages.length" class="min-w-0">
          <p class="mb-1 text-xs font-medium text-n-slate-11">
            执行阶段（{{ detail.stages.length }}）
          </p>
          <ol class="px-3 py-2 space-y-0.5 overflow-auto text-xs font-mono border rounded-lg border-n-weak bg-n-alpha-1 max-h-48 text-n-slate-11">
            <li v-for="(stage, index) in detail.stages" :key="stage">
              {{ index + 1 }}. {{ stage }}
            </li>
          </ol>
        </div>

        <JsonViewer :value="detail" summary="查看机器人原始 JSON" />
      </div>
    </SkybotDrawer>

    <SkybotToast :items="toasts" @dismiss="dismissToast" />
  </ConsolePage>
</template>
