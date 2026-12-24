<script setup>
// 知识库 → 智能体（机器人）绑定抽屉。
//
// 一个知识库可以同时绑定多个机器人；真源是每个机器人 pipeline 的
// config.ai.runner_config[runnerId]['knowledge-bases']。取消勾选即从该机器人解绑。
import { computed, ref, watch } from 'vue';

import { api } from '../../console-api';
import { errorText } from './skybot-helpers';
import SkybotDrawer from './SkybotDrawer.vue';
import SkybotNotice from './SkybotNotice.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  target: { type: Object, default: null },
});

const emit = defineEmits(['close', 'saved']);

const agents = ref([]);
const selected = ref([]);
const loading = ref(false);
const saving = ref(false);
const loadError = ref('');
const saveError = ref('');

const targetLabel = computed(() => props.target?.name || props.target?.id || '');
const selectedCount = computed(() => selected.value.length);
const selectableAgents = computed(() => agents.value.filter(agent => agent.bindable !== false));

const load = async () => {
  if (!props.target?.id) return;
  loading.value = true;
  loadError.value = '';
  saveError.value = '';
  try {
    const data = await api.skybot(
      'GET',
      `/knowledge/bases/${encodeURIComponent(props.target.id)}/agents`
    );
    agents.value = Array.isArray(data?.agents) ? data.agents : [];
    selected.value = agents.value
      .filter(agent => agent.bound && agent.bindable !== false)
      .map(agent => String(agent.uuid));
  } catch (error) {
    agents.value = [];
    selected.value = [];
    loadError.value = errorText(error);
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

watch(
  () => props.target?.id,
  id => {
    if (props.open && id) load();
  }
);

const toggle = uuid => {
  if (saving.value) return;
  const index = selected.value.indexOf(uuid);
  if (index >= 0) selected.value.splice(index, 1);
  else selected.value.push(uuid);
};

const close = () => {
  if (saving.value) return;
  emit('close');
};

const save = async () => {
  if (saving.value) return;
  saveError.value = '';
  if (!props.target?.id) {
    saveError.value = '缺少知识库标识';
    return;
  }
  saving.value = true;
  try {
    await api.skybot(
      'PUT',
      `/knowledge/bases/${encodeURIComponent(props.target.id)}/agents`,
      { body: { agent_uuids: [...selected.value] } }
    );
    emit('saved');
  } catch (error) {
    saveError.value = errorText(error);
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <SkybotDrawer
    :open="open"
    title="绑定到智能体"
    :subtitle="`知识库「${targetLabel}」`"
    size="md"
    @close="close"
  >
    <div class="space-y-4">
      <p class="p-2.5 text-xs leading-relaxed border rounded-lg border-n-weak bg-n-alpha-1 text-n-slate-10">
        一个知识库可同时绑定多个机器人；绑定后由机器人在回答前自动检索本知识库。取消勾选即解绑，不影响机器人的其他知识库。
      </p>

      <SkybotNotice
        v-if="loadError"
        tone="error"
        title="读取绑定失败"
        :message="loadError"
      />

      <div v-else-if="loading" class="space-y-2" aria-busy="true">
        <div v-for="index in 3" :key="index" class="h-9 rounded-lg bg-n-alpha-2 animate-pulse" />
        <span class="sr-only">正在加载机器人…</span>
      </div>

      <p v-else-if="!agents.length" class="px-3 py-4 text-xs border rounded-lg border-n-weak text-n-slate-10">
        还没有机器人，请先在「智能体」页新建机器人。
      </p>

      <div v-else class="border rounded-lg border-n-weak">
        <p class="px-3 py-2 text-xs border-b border-n-weak text-n-slate-10">
          已选 {{ selectedCount }} 个机器人
        </p>
        <div class="overflow-y-auto divide-y max-h-72 divide-n-weak">
          <label
            v-for="agent in agents"
            :key="agent.uuid"
            class="flex items-start gap-2 px-3 py-2.5 cursor-pointer hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2"
            :class="agent.bindable === false ? 'cursor-not-allowed opacity-60' : ''"
          >
            <input
              type="checkbox"
              class="mt-0.5 border rounded border-n-weak"
              :checked="selected.includes(String(agent.uuid))"
              :disabled="saving || agent.bindable === false"
              @change="toggle(String(agent.uuid))"
            />
            <span class="min-w-0">
              <span class="block text-sm break-words text-n-slate-12">
                {{ agent.name || agent.uuid }}
              </span>
              <span
                v-if="agent.bindable === false"
                class="block mt-0.5 text-xs text-n-amber-11"
              >
                未配置 Runner，暂不可绑定
              </span>
              <span v-else class="block mt-0.5 font-mono text-xs break-all text-n-slate-10">
                {{ agent.uuid }}
              </span>
            </span>
          </label>
        </div>
      </div>

      <p v-if="selectableAgents.length === 0 && agents.length > 0" class="text-xs text-n-amber-11">
        当前没有可绑定的机器人（需要先安装/选择 Runner）。
      </p>

      <p v-if="saveError" class="px-3 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11">
        {{ saveError }}
      </p>
    </div>

    <template #footer>
      <button
        type="button"
        class="px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="saving"
        @click="close"
      >
        取消
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="saving || loading || Boolean(loadError)"
        @click="save"
      >
        <span
          v-if="saving"
          class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
          aria-hidden="true"
        />
        {{ saving ? '保存中…' : '保存绑定' }}
      </button>
    </template>
  </SkybotDrawer>
</template>
