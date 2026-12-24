<script setup>
// 新建知识库抽屉：名称 + 引擎（来自 GET /knowledge/engines）。
// 引擎为空时说明原因（需插件运行时并提供 KnowledgeEngine 插件），不允许提交。
import { computed, reactive, ref, watch } from 'vue';

import { api } from '../../console-api';
import { engineId, engineLabel, errorText, labelOf } from './skybot-helpers';
import SkybotDrawer from './SkybotDrawer.vue';
import SkybotNotice from './SkybotNotice.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  engines: { type: Array, default: () => [] },
  enginesError: { type: String, default: '' },
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const emit = defineEmits(['close', 'created']);

const form = reactive({
  name: '',
  engine: '',
  description: '',
  settingsText: '{}',
  advanced: false,
});

const submitting = ref(false);
const submitError = ref('');
const fieldError = ref('');

const selectedEngine = computed(
  () =>
    props.engines.find(engine => engineId(engine) === form.engine) || null
);

const capabilityText = computed(() => {
  const capabilities = selectedEngine.value?.capabilities;
  if (!capabilities || typeof capabilities !== 'object') return '';
  const parts = [];
  if (capabilities.doc_ingestion) parts.push('文档入库');
  if (capabilities.retrieval) parts.push('检索');
  return parts.join(' / ');
});

const runtimeHint = computed(() => {
  if (props.enginesError) return props.enginesError;
  if (props.pluginRuntimeConnected === false) {
    return '插件运行时未连接：没有可用的知识库引擎，请启动 shukeyun 插件运行时后重试。';
  }
  if (!props.engines.length) {
    return '没有可用引擎：需要在插件运行时中安装 KnowledgeEngine 插件（例如 shukeyun知识引擎）。';
  }
  return '';
});

const reset = () => {
  form.name = '';
  form.engine = '';
  form.description = '';
  form.settingsText = '{}';
  form.advanced = false;
  submitError.value = '';
  fieldError.value = '';
  if (props.engines.length) form.engine = engineId(props.engines[0]);
};

watch(
  () => props.open,
  open => {
    if (open) reset();
  }
);

watch(
  () => props.engines,
  engines => {
    if (props.open && !form.engine && engines.length) {
      form.engine = engineId(engines[0]);
    }
  }
);

const close = () => {
  if (submitting.value) return;
  emit('close');
};

const parseSettings = () => {
  if (!form.advanced) return {};
  const text = String(form.settingsText || '').trim();
  if (!text || text === '{}') return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('创建参数必须是 JSON 对象');
  }
  return parsed;
};

const submit = async () => {
  if (submitting.value) return;
  fieldError.value = '';
  submitError.value = '';

  if (!form.name.trim()) {
    fieldError.value = '请填写知识库名称';
    return;
  }
  if (!form.engine) {
    fieldError.value = '请选择知识库引擎（无引擎时无法创建）';
    return;
  }

  let creationSettings = {};
  try {
    creationSettings = parseSettings();
  } catch (error) {
    fieldError.value = `创建参数 JSON 解析失败：${error.message}`;
    return;
  }

  submitting.value = true;
  try {
    const payload = await api.skybot('POST', '/knowledge/bases', {
      body: {
        name: form.name.trim(),
        description: form.description.trim(),
        knowledge_engine_plugin_id: form.engine,
        creation_settings: creationSettings,
      },
    });
    emit('created', payload);
  } catch (error) {
    submitError.value = errorText(error);
  } finally {
    submitting.value = false;
  }
};
</script>

<template>
  <SkybotDrawer
    :open="open"
    title="新建知识库"
    subtitle="创建后可在详情中上传文档并做检索测试"
    size="md"
    @close="close"
  >
    <form
      id="skybot-kb-form"
      class="space-y-4"
      novalidate
      @submit.prevent="submit"
    >
      <SkybotNotice
        v-if="runtimeHint"
        tone="warn"
        title="引擎不可用"
        :message="runtimeHint"
      />

      <div class="min-w-0">
        <label
          for="skybot-kb-name"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          名称 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <input
          id="skybot-kb-name"
          v-model="form.name"
          type="text"
          placeholder="例如：产品手册"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <div class="min-w-0">
        <label
          for="skybot-kb-engine"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          引擎 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <select
          id="skybot-kb-engine"
          v-model="form.engine"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting || !engines.length"
        >
          <option value="">
            {{ engines.length ? '请选择引擎' : '没有可用引擎' }}
          </option>
          <option
            v-for="engine in engines"
            :key="engineId(engine)"
            :value="engineId(engine)"
          >
            {{ engineLabel(engine) }}
          </option>
        </select>
        <p v-if="selectedEngine?.description" class="mt-1 text-xs text-n-slate-10">
          {{ labelOf(selectedEngine.description) }}
        </p>
        <p v-if="capabilityText" class="mt-1 text-xs text-n-slate-10">
          能力：{{ capabilityText }}
        </p>
      </div>

      <div class="min-w-0">
        <label
          for="skybot-kb-desc"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          说明
        </label>
        <input
          id="skybot-kb-desc"
          v-model="form.description"
          type="text"
          placeholder="可选"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <label class="flex items-start gap-2 text-sm cursor-pointer text-n-slate-11">
        <input
          v-model="form.advanced"
          type="checkbox"
          class="mt-0.5 border rounded border-n-weak"
          :disabled="submitting"
        />
        <span>
          手动填写创建参数（高级）
          <span class="block mt-0.5 text-xs text-n-slate-10">
            引擎可能需要额外参数（如 embedding 模型），未知字段会被引擎忽略或拒绝。
          </span>
        </span>
      </label>

      <div v-if="form.advanced" class="min-w-0">
        <label
          for="skybot-kb-settings"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          创建参数 JSON
        </label>
        <textarea
          id="skybot-kb-settings"
          v-model="form.settingsText"
          rows="6"
          spellcheck="false"
          class="w-full px-3 py-2 font-mono text-xs leading-relaxed border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <p v-if="fieldError" class="px-3 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11">
        {{ fieldError }}
      </p>
      <SkybotNotice
        v-if="submitError"
        tone="error"
        title="创建失败"
        :message="submitError"
      />
    </form>

    <template #footer>
      <button
        type="button"
        class="px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="submitting"
        @click="close"
      >
        取消
      </button>
      <button
        type="submit"
        form="skybot-kb-form"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="submitting || !engines.length"
      >
        <span
          v-if="submitting"
          class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
          aria-hidden="true"
        />
        {{ submitting ? '创建中…' : '创建' }}
      </button>
    </template>
  </SkybotDrawer>
</template>
