<script setup>
// 知识库：列表 / 新建（引擎 + 嵌入模型 + creation_schema 动态字段）/
// 详情（文件、上传、检索测试）/ 绑定到智能体 / 引擎缺失时一键安装 LangRAG。
//
// 数据源：
//   GET  /knowledge/bases、/knowledge/engines、/embedding/models、/health
//   POST /knowledge/bases
//   DELETE /knowledge/bases/:uuid
//   GET  /knowledge/bases/:uuid/files（详情组件内 3s 轮询）
//   POST /knowledge/bases/:uuid/files | /retrieve
//   POST /embedding/bootstrap（按 console.json 的 ai.embedding 创建/复用嵌入模型）
//   POST /marketplace/install（引擎为空时安装 LangRAG）
import { computed, ref } from 'vue';

import BindAgentsDrawer from '../components/skybot/BindAgentsDrawer.vue';
import { knowledgeBaseAgentBindingsFor } from '../components/binding-helpers';
import KnowledgeCreateDrawer from '../components/skybot/knowledge/KnowledgeCreateDrawer.vue';
import KnowledgeEngineHint from '../components/skybot/knowledge/KnowledgeEngineHint.vue';
import KnowledgeFilePanel from '../components/skybot/knowledge/KnowledgeFilePanel.vue';
import KnowledgeRetrievalPanel from '../components/skybot/knowledge/KnowledgeRetrievalPanel.vue';
import SkybotNotice from '../components/skybot/SkybotNotice.vue';
import SkybotToast from '../components/skybot/SkybotToast.vue';
import { useToast } from '../components/skybot/use-toast';
import { embeddingModelsOf } from '../components/skybot/plugin-helpers';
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
import { pluginDisplayName } from '../branding';
import EmptyState from '../components/EmptyState.vue';
import SectionCard from '../components/SectionCard.vue';
import { api, describeError, truncate, usePolling } from '../console-api';

const COLUMNS = [
  { key: 'name', label: '名称' },
  { key: 'engine', label: '引擎' },
  { key: 'files', label: '文件数' },
  { key: 'agents', label: '绑定智能体' },
  { key: 'created_at', label: '创建时间' },
];

const { items: toasts, push: pushToast, dismiss: dismissToast } = useToast();

const selectedUuid = ref('');
const createOpen = ref(false);
const detailFiles = ref([]);

// 文件数需要逐个 base 调 files 接口；base 数量通常很小，这里一次轮询内取齐。
const loadFileCounts = async bases => {
  const counts = {};
  const limited = bases.slice(0, 20);
  const settled = await Promise.allSettled(
    limited.map(base =>
      api.skybot(
        'GET',
        `/knowledge/bases/${encodeURIComponent(base.uuid || base.id)}/files`
      )
    )
  );
  settled.forEach((result, index) => {
    const base = limited[index];
    const id = base?.uuid || base?.id;
    if (!id) return;
    if (result.status === 'fulfilled') counts[id] = listOf(result.value).length;
  });
  return counts;
};

const {
  data: kb,
  error: pollError,
  loading,
  refresh,
} = usePolling(async () => {
  const [bases, engines, health, models, pipelines] = await Promise.allSettled([
    api.skybot('GET', '/knowledge/bases'),
    api.skybot('GET', '/knowledge/engines'),
    api.skybot('GET', '/health'),
    // 嵌入模型端点由适配层补充；未就绪时只影响建库抽屉里的提示。
    api.skybot('GET', '/embedding/models'),
    api.skybot('GET', '/pipelines'),
  ]);

  const baseList = bases.status === 'fulfilled' ? listOf(bases.value) : [];
  let fileCounts = {};
  if (baseList.length) {
    try {
      fileCounts = await loadFileCounts(baseList);
    } catch {
      fileCounts = {};
    }
  }

  return {
    bases: baseList,
    fileCounts,
    basesError: bases.status === 'rejected' ? bases.reason : null,
    engines: engines.status === 'fulfilled' ? listOf(engines.value) : [],
    enginesError: engines.status === 'rejected' ? engines.reason : null,
    embeddingModels:
      models.status === 'fulfilled' ? embeddingModelsOf(models.value) : [],
    embeddingError: models.status === 'rejected' ? models.reason : null,
    health: health.status === 'fulfilled' ? health.value : null,
    pipelines: pipelines.status === 'fulfilled' ? listOf(pipelines.value) : [],
    pipelinesError: pipelines.status === 'rejected' ? pipelines.reason : null,
  };
}, 5000);

const bases = computed(() => kb.value?.bases ?? []);
const engines = computed(() => kb.value?.engines ?? []);
const fileCounts = computed(() => kb.value?.fileCounts ?? {});
const pipelines = computed(() => kb.value?.pipelines ?? []);
const embeddingModels = computed(() => kb.value?.embeddingModels ?? []);
const embeddingErrorText = computed(() => errorText(kb.value?.embeddingError));
const basesErrorText = computed(() => errorText(kb.value?.basesError));
const enginesErrorText = computed(() => errorText(kb.value?.enginesError));
const pipelinesErrorText = computed(() => errorText(kb.value?.pipelinesError));

const reachable = computed(() => {
  if (kb.value?.health?.reachable === true) return true;
  if (kb.value?.health?.reachable === false) return false;
  return null;
});

const unreachable = computed(
  () => reachable.value === false || isSkybotUnreachable(kb.value?.basesError)
);

const pluginRuntimeConnected = computed(() =>
  typeof kb.value?.health?.pluginRuntimeConnected === 'boolean'
    ? kb.value.health.pluginRuntimeConnected
    : null
);

const pageError = computed(() => {
  if (pollError.value && !kb.value) return describeError(pollError.value);
  return '';
});

const selectedBase = computed(
  () => bases.value.find(base => (base.uuid || base.id) === selectedUuid.value) || null
);

const canCreate = computed(() => engines.value.length > 0);

const embeddingCountText = computed(() => {
  if (kb.value?.embeddingError) return '读取失败';
  return `${embeddingModels.value.length} 个`;
});

const fileCountOf = base => {
  const value = fileCounts.value[base.uuid || base.id];
  return value === undefined ? '—' : value;
};

// Every robot whose LocalAgent runner config lists this knowledge base.
const baseAgents = base =>
  knowledgeBaseAgentBindingsFor(pipelines.value, base.uuid || base.id);

const engineText = base =>
  pluginDisplayName(base.knowledge_engine_plugin_id || base.knowledge_engine?.plugin_id);

const selectBase = base => {
  selectedUuid.value = base.uuid || base.id;
};

// ------------------------------------------------------------------ 新建/绑定
const onCreated = payload => {
  createOpen.value = false;
  const uuid = payload?.uuid || payload?.data?.uuid;
  pushToast(uuid ? `知识库已创建：${uuid}` : '知识库已创建');
  if (uuid) selectedUuid.value = uuid;
  refresh();
};

const onEngineInstalled = () => {
  pushToast('shukeyun知识引擎 已安装，正在刷新引擎列表');
  refresh();
};

const onToast = ({ message, tone } = {}) => {
  if (message) pushToast(message, tone || 'success');
};

const bindOpen = ref(false);
const bindTarget = ref(null);

const openBind = base => {
  bindTarget.value = {
    kind: 'kb',
    id: base.uuid || base.id,
    name: base.name || base.uuid,
  };
  bindOpen.value = true;
};

const onBound = () => {
  bindOpen.value = false;
  pushToast('知识库绑定已保存');
  refresh();
};

const deletingUuid = ref('');

const deleteBase = async base => {
  const id = base.uuid || base.id;
  deletingUuid.value = id;
  try {
    await api.skybot('DELETE', `/knowledge/bases/${encodeURIComponent(id)}`);
    if (selectedUuid.value === id) selectedUuid.value = '';
    pushToast(`已删除知识库「${base.name || id}」`);
    refresh();
  } catch (error) {
    pushToast(errorText(error), 'error');
  } finally {
    deletingUuid.value = '';
  }
};
</script>

<template>
  <ConsolePage
    title="知识库"
    description="管理 shukeyun 知识库：选择引擎与嵌入模型建库、上传文档、检索测试，并绑定到机器人（智能体）。一个知识库可同时绑定多个机器人，列表显示当前绑定的机器人。"
    :loading="!kb && loading"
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
        class="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="!canCreate"
        :title="canCreate ? '' : '需要已安装并启用的知识库引擎（如 shukeyun知识引擎）'"
        @click="createOpen = true"
      >
        <span class="i-lucide-plus size-4" aria-hidden="true" />
        新建知识库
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

      <KnowledgeEngineHint
        :engine-count="engines.length"
        :engines-error="enginesErrorText"
        :plugin-runtime-connected="pluginRuntimeConnected"
        :reachable="reachable"
        @installed="onEngineInstalled"
        @toast="onToast"
      />

      <SectionCard
        title="知识库列表"
        description="文件数与入库状态都来自 shukeyun 内核；「绑定智能体」显示当前由哪些机器人自动检索本知识库。"
      >
        <template #actions>
          <button
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="!canCreate"
            @click="createOpen = true"
          >
            <span class="i-lucide-plus size-3.5" aria-hidden="true" />
            新建知识库
          </button>
        </template>

        <SkybotNotice
          v-if="basesErrorText && !unreachable"
          tone="error"
          title="知识库列表读取失败"
          :message="basesErrorText"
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
          v-if="pipelinesErrorText && !unreachable"
          tone="warn"
          title="机器人列表读取失败"
          :message="`${pipelinesErrorText}；「绑定智能体」列可能显示未绑定。`"
        />

        <div v-if="!kb && loading" class="space-y-2" aria-busy="true">
          <div v-for="index in 3" :key="index" class="h-9 rounded-lg bg-n-alpha-2 animate-pulse" />
          <span class="sr-only">正在加载知识库…</span>
        </div>

        <DataTable
          v-else-if="bases.length"
          :columns="COLUMNS"
          :rows="bases"
          :row-key="row => row.uuid || row.id"
          empty-text="还没有知识库"
        >
          <template #cell-name="{ row }">
            <div class="min-w-0">
              <p class="text-sm font-medium break-words text-n-slate-12">
                {{ row.name || '未命名' }}
              </p>
              <p class="mt-0.5 font-mono text-xs break-all text-n-slate-10">
                {{ truncate(row.uuid || row.id, 18) }}
              </p>
            </div>
          </template>

          <template #cell-engine="{ row }">
            <span class="font-mono text-xs break-all text-n-slate-11">
              {{ engineText(row) }}
            </span>
            <span
              v-if="row.initialized === false"
              class="block mt-0.5 text-xs text-n-amber-11"
            >
              未初始化（草稿）
            </span>
          </template>

          <template #cell-files="{ row }">
            <span class="text-xs tabular-nums text-n-slate-11">
              {{ fileCountOf(row) }}
            </span>
          </template>

          <template #cell-agents="{ row }">
            <div
              v-if="baseAgents(row).length"
              class="flex flex-wrap gap-1 max-w-sm"
            >
              <span
                v-for="agent in baseAgents(row)"
                :key="agent.uuid"
                class="inline-flex items-center px-2 py-0.5 text-xs border rounded-full border-n-weak bg-n-alpha-1 text-n-slate-11"
                :title="agent.uuid"
              >
                {{ agent.name }}
              </span>
            </div>
            <span v-else class="text-xs text-n-slate-10">未绑定</span>
          </template>

          <template #cell-created_at="{ row }">
            <span class="text-xs whitespace-nowrap text-n-slate-11">
              {{ formatSkybotTime(row.created_at) }}
            </span>
          </template>

          <template #actions="{ row }">
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="selectBase(row)"
            >
              <span class="i-lucide-folder-open size-3.5" aria-hidden="true" />
              进入
            </button>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="openBind(row)"
            >
              <span class="i-lucide-plug size-3.5" aria-hidden="true" />
              绑定到智能体
            </button>
            <ConfirmButton
              danger
              title="删除知识库"
              :message="`删除「${row.name || row.uuid}」会移除其文件与检索数据，确定删除吗？`"
              :disabled="deletingUuid === (row.uuid || row.id)"
              :confirm-label="deletingUuid === (row.uuid || row.id) ? '删除中…' : '删除'"
              @confirm="deleteBase(row)"
            >
              删除
            </ConfirmButton>
          </template>
        </DataTable>

        <EmptyState
          v-else
          icon="i-lucide-book-open"
          title="还没有知识库"
          :description="
            canCreate
              ? '新建知识库后上传 pdf/md/txt/docx，绑定到机器人（智能体）后即可参与检索。'
              : '需要插件运行时 + 知识库引擎插件（shukeyun知识引擎）才能创建知识库。'
          "
        >
          <template #actions>
            <button
              type="button"
              class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
              :disabled="!canCreate"
              @click="createOpen = true"
            >
              <span class="i-lucide-plus size-4" aria-hidden="true" />
              新建知识库
            </button>
          </template>
        </EmptyState>
      </SectionCard>

      <SectionCard
        v-if="selectedBase"
        :title="`知识库详情 · ${selectedBase.name || selectedBase.uuid}`"
        description="文件列表 3 秒刷新；上传只代表提交入库任务，状态以文件状态为准；检索结果展示片段、score/distance 与来源。"
      >
        <template #actions>
          <button
            type="button"
            class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="selectedUuid = ''"
          >
            收起详情
          </button>
        </template>

        <div class="space-y-6">
          <KnowledgeFilePanel
            :key="`files-${selectedBase.uuid || selectedBase.id}`"
            :base="selectedBase"
            :plugin-runtime-connected="pluginRuntimeConnected"
            @files="detailFiles = $event"
          />
          <KnowledgeRetrievalPanel
            :key="`retrieval-${selectedBase.uuid || selectedBase.id}`"
            :base="selectedBase"
            :files="detailFiles"
          />
        </div>
      </SectionCard>

      <SkybotNotice
        v-else-if="bases.length"
        tone="info"
        message="点列表中的「进入」查看文件、上传文档并做检索测试。"
      />

      <p class="text-xs text-n-slate-10">
        引擎：{{ engines.length }} 个 · 嵌入模型：{{ embeddingCountText }} ·
        shukeyun：{{ reachable === null ? '未知' : reachable ? '可达' : '不可达' }}
        · 插件运行时：{{
          pluginRuntimeConnected === null
            ? '未知'
            : pluginRuntimeConnected
              ? '已连接'
              : '未连接'
        }}
        <span v-if="embeddingErrorText" class="text-n-amber-11">
          · 嵌入模型列表读取失败（{{ embeddingErrorText }}）
        </span>
      </p>
    </div>

    <KnowledgeCreateDrawer
      :open="createOpen"
      :engines="engines"
      :engines-error="enginesErrorText"
      :plugin-runtime-connected="pluginRuntimeConnected"
      @close="createOpen = false"
      @created="onCreated"
      @toast="onToast"
    />

    <BindAgentsDrawer
      :open="bindOpen"
      :target="bindTarget"
      @close="bindOpen = false"
      @saved="onBound"
    />

    <SkybotToast :items="toasts" @dismiss="dismissToast" />
  </ConsolePage>
</template>
