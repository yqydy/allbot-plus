<script setup>
// 系统提示词编辑：读写机器人（SkyBot pipeline）LocalAgent runner 的 system 消息。
// 接口：GET/PUT /api/console/skybot/pipelines/:uuid/prompt
import { computed, ref, watch } from 'vue';

import { api } from '../../../console-api';
import { errorText } from '../skybot-helpers';
import SkybotDrawer from '../SkybotDrawer.vue';
import SkybotNotice from '../SkybotNotice.vue';

const MAX_PROMPT_LENGTH = 20000;

const props = defineProps({
  open: { type: Boolean, default: false },
  pipeline: { type: Object, default: null },
});

const emit = defineEmits(['close', 'saved']);

const prompt = ref('');
const original = ref('');
const loading = ref(false);
const loadError = ref('');
const saving = ref(false);
const saveError = ref('');

const pipelineUuid = computed(() => String(props.pipeline?.uuid || ''));
const subtitle = computed(() =>
  [props.pipeline?.name, pipelineUuid.value].filter(Boolean).join(' · ')
);
const tooLong = computed(() => prompt.value.length > MAX_PROMPT_LENGTH);
const dirty = computed(() => prompt.value.trim() !== original.value.trim());
const canSave = computed(
  () =>
    Boolean(pipelineUuid.value) &&
    !loading.value &&
    !saving.value &&
    dirty.value &&
    Boolean(prompt.value.trim()) &&
    !tooLong.value
);

const reset = () => {
  prompt.value = '';
  original.value = '';
  loading.value = false;
  loadError.value = '';
  saving.value = false;
  saveError.value = '';
};

const load = async () => {
  reset();
  const uuid = pipelineUuid.value;
  if (!uuid) return;
  loading.value = true;
  try {
    const data = await api.skybot(
      'GET',
      `/pipelines/${encodeURIComponent(uuid)}/prompt`
    );
    const text = typeof data?.prompt === 'string' ? data.prompt : '';
    prompt.value = text;
    original.value = text;
  } catch (error) {
    loadError.value = errorText(error);
  } finally {
    loading.value = false;
  }
};

watch(
  () => [props.open, pipelineUuid.value],
  ([open]) => {
    if (open) load();
    else reset();
  },
  { immediate: true }
);

const save = async () => {
  if (!canSave.value) return;
  saving.value = true;
  saveError.value = '';
  try {
    const data = await api.skybot(
      'PUT',
      `/pipelines/${encodeURIComponent(pipelineUuid.value)}/prompt`,
      { body: { prompt: prompt.value.trim() }, timeoutMs: 60000 }
    );
    const text = typeof data?.prompt === 'string' ? data.prompt : prompt.value.trim();
    prompt.value = text;
    original.value = text;
    emit('saved', { pipeline: props.pipeline, prompt: text });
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
    title="系统提示词"
    :subtitle="subtitle"
    size="lg"
    @close="emit('close')"
  >
    <div v-if="loading" class="space-y-2" aria-busy="true">
      <div v-for="index in 4" :key="index" class="h-6 rounded bg-n-alpha-2 animate-pulse" />
      <span class="sr-only">正在加载系统提示词…</span>
    </div>

    <SkybotNotice
      v-else-if="loadError"
      tone="error"
      title="提示词读取失败"
      :message="loadError"
    />

    <div v-else class="space-y-3">
      <p class="text-xs leading-relaxed text-n-slate-11">
        系统提示词决定这个机器人的身份、回答范围与语气。保存后写入它的智能体配置，并在后续对话中生效。
      </p>

      <div class="min-w-0">
        <label
          for="agent-system-prompt"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          系统提示词
        </label>
        <textarea
          id="agent-system-prompt"
          v-model="prompt"
          rows="12"
          :maxlength="MAX_PROMPT_LENGTH"
          :disabled="saving"
          placeholder="例如：你是某某的客服助手。回答用户问题时优先依据知识库；知识库没有的信息请如实说明，不要编造。"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        />
        <p class="mt-1 flex items-center justify-between text-xs text-n-slate-10">
          <span>留空无法保存；最大 {{ MAX_PROMPT_LENGTH }} 字符。</span>
          <span class="tabular-nums" :class="{ 'text-n-ruby-11': tooLong }">
            {{ prompt.length }} / {{ MAX_PROMPT_LENGTH }}
          </span>
        </p>
      </div>

      <SkybotNotice
        v-if="saveError"
        tone="error"
        title="提示词保存失败"
        :message="saveError"
      />
    </div>

    <template #footer>
      <button
        type="button"
        class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="saving"
        @click="emit('close')"
      >
        取消
      </button>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="!canSave"
        @click="save"
      >
        {{ saving ? '保存中…' : '保存提示词' }}
      </button>
    </template>
  </SkybotDrawer>
</template>
