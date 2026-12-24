<script setup>
// 新建知识库抽屉（按引擎 creation_schema 动态渲染字段）。
//
// 端点：
//   GET  /knowledge/engines          （由页面轮询后传入）
//   GET  /embedding/models           （打开抽屉时读取）
//   POST /knowledge/bases            body {name,description,knowledge_engine_plugin_id,creation_settings}
//
// 关键点：LangRAG 的 `embedding_model_uuid` 必填，嵌入模型需先在
// 「系统设置 → 词向量模型」配置（OpenAI 兼容 Base URL + 模型名）；
// 字段的默认值来自引擎 schema，`show_if` 控制联动显隐；失败一律展示 kit 原始 msg。
import { computed, reactive, ref, watch } from 'vue';

import { api } from '../../../console-api';
import { engineId, engineLabel, labelOf } from '../skybot-helpers';
import SkybotDrawer from '../SkybotDrawer.vue';
import SkybotNotice from '../SkybotNotice.vue';
import { embeddingModelsOf, failureOf } from '../plugin-helpers';

const props = defineProps({
  open: { type: Boolean, default: false },
  engines: { type: Array, default: () => [] },
  enginesError: { type: String, default: '' },
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const emit = defineEmits(['close', 'created', 'toast']);

const form = reactive({
  name: '',
  engine: '',
  description: '',
});

// 动态字段值，key = schema field.name
const values = reactive({});

const models = ref([]);
const modelsLoading = ref(false);
const modelsFailure = ref(null);

const submitting = ref(false);
const submitFailure = ref(null);
const fieldError = ref('');

const selectedEngine = computed(
  () => props.engines.find(engine => engineId(engine) === form.engine) || null
);

/** creation_schema 既可能是 `{schema:[...]}`，也可能是数组。 */
function schemaFieldsOf(engine) {
  const creationSchema = engine?.creation_schema;
  if (Array.isArray(creationSchema)) return creationSchema;
  if (Array.isArray(creationSchema?.schema)) return creationSchema.schema;
  return [];
}

const schemaFields = computed(() => schemaFieldsOf(selectedEngine.value));

const fieldValue = name => values[name];

/** show_if 支持 {field, operator: 'eq'|'neq', value}。 */
function isFieldVisible(field) {
  const condition = field?.show_if;
  if (!condition || typeof condition !== 'object') return true;
  const current = values[condition.field];
  const operator = String(condition.operator || 'eq').toLowerCase();
  const expected = condition.value;
  if (operator === 'eq') return String(current ?? '') === String(expected ?? '');
  if (operator === 'neq') return String(current ?? '') !== String(expected ?? '');
  return true;
}

const visibleFields = computed(() => schemaFields.value.filter(isFieldVisible));

const runtimeHint = computed(() => {
  if (props.enginesError) return props.enginesError;
  if (props.pluginRuntimeConnected === false) {
    return '插件运行时未连接：没有可用的知识库引擎，请启动 shukeyun 插件运行时后重试。';
  }
  if (!props.engines.length) {
    return '没有可用引擎：需要先安装知识库引擎插件（如 shukeyun知识引擎）。';
  }
  return '';
});

const fieldLabel = field =>
  labelOf(field?.label) || String(field?.name || '未命名字段');
const fieldDescription = field => labelOf(field?.description) || '';
const fieldOptions = field =>
  Array.isArray(field?.options)
    ? field.options.map(option => ({
        name: String(option?.name ?? ''),
        label: labelOf(option?.label) || String(option?.name ?? ''),
      }))
    : [];

// ---------------------------------------------------------------- 初始化/模型
function applyDefaults() {
  Object.keys(values).forEach(key => delete values[key]);
  schemaFields.value.forEach(field => {
    const name = String(field?.name || '');
    if (!name) return;
    const type = String(field?.type || '');
    if (type === 'boolean') {
      values[name] = Boolean(field?.default);
    } else if (field?.default !== undefined && field?.default !== null) {
      values[name] = field.default;
    } else {
      values[name] = '';
    }
  });
}

const reset = () => {
  form.name = '';
  form.description = '';
  form.engine = props.engines.length ? engineId(props.engines[0]) : '';
  fieldError.value = '';
  submitFailure.value = null;
  applyDefaults();
};

const loadModels = async () => {
  modelsLoading.value = true;
  modelsFailure.value = null;
  try {
    models.value = embeddingModelsOf(
      await api.skybot('GET', '/embedding/models')
    );
  } catch (error) {
    models.value = [];
    modelsFailure.value = failureOf(error);
  } finally {
    modelsLoading.value = false;
  }
};

watch(
  () => props.open,
  open => {
    if (!open) return;
    reset();
    loadModels();
  }
);

watch(
  () => props.engines,
  engines => {
    if (!props.open) return;
    if (!form.engine && engines.length) {
      form.engine = engineId(engines[0]);
      applyDefaults();
    }
  }
);

watch(
  () => form.engine,
  () => {
    applyDefaults();
    fieldError.value = '';
  }
);

// ------------------------------------------------------------------ 提交
const normalizeValue = (field, raw) => {
  const type = String(field?.type || '');
  if (type === 'integer') {
    if (raw === '' || raw === null || raw === undefined) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (type === 'float' || type === 'number') {
    if (raw === '' || raw === null || raw === undefined) return undefined;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (type === 'boolean') return Boolean(raw);
  if (raw === '' || raw === null || raw === undefined) return undefined;
  return raw;
};

const buildCreationSettings = () => {
  const settings = {};
  visibleFields.value.forEach(field => {
    const name = String(field?.name || '');
    if (!name) return;
    const normalized = normalizeValue(field, values[name]);
    if (normalized === undefined) return;
    settings[name] = normalized;
  });
  return settings;
};

const validate = () => {
  if (!form.name.trim()) return '请填写知识库名称';
  if (!form.engine) return '请选择知识库引擎（无引擎时无法创建）';

  for (const field of visibleFields.value) {
    if (!field?.required) continue;
    const raw = values[field?.name];
    const empty =
      raw === '' ||
      raw === null ||
      raw === undefined ||
      (typeof raw === 'number' && !Number.isFinite(raw));
    if (empty) {
      return `请填写「${fieldLabel(field)}」（引擎必填）`;
    }
  }
  return '';
};

const submit = async () => {
  if (submitting.value) return;
  fieldError.value = '';
  submitFailure.value = null;

  const invalid = validate();
  if (invalid) {
    fieldError.value = invalid;
    return;
  }

  submitting.value = true;
  try {
    const payload = await api.skybot('POST', '/knowledge/bases', {
      body: {
        name: form.name.trim(),
        description: form.description.trim(),
        knowledge_engine_plugin_id: form.engine,
        creation_settings: buildCreationSettings(),
      },
      timeoutMs: 60000,
    });
    emit('created', payload);
  } catch (error) {
    submitFailure.value = failureOf(error);
    emit('toast', { message: '创建知识库失败', tone: 'error' });
  } finally {
    submitting.value = false;
  }
};

const close = () => {
  if (submitting.value) return;
  emit('close');
};

const copySubmitFailure = async () => {
  const text = submitFailure.value
    ? `[${submitFailure.value.code}] ${submitFailure.value.message}`
    : '';
  try {
    await navigator.clipboard.writeText(text);
    emit('toast', { message: '已复制失败详情', tone: 'success' });
  } catch {
    emit('toast', { message: '复制失败，请手动选中文本', tone: 'error' });
  }
};
</script>

<template>
  <SkybotDrawer
    :open="open"
    title="新建知识库"
    subtitle="字段由所选引擎的 creation_schema 动态生成"
    size="md"
    @close="close"
  >
    <form
      id="skybot-kb-create-form"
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
          for="skybot-kb-create-name"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          名称 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <input
          id="skybot-kb-create-name"
          v-model="form.name"
          type="text"
          placeholder="例如：产品手册"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <div class="min-w-0">
        <label
          for="skybot-kb-create-engine"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          引擎 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <select
          id="skybot-kb-create-engine"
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
        <p
          v-if="selectedEngine && labelOf(selectedEngine.description)"
          class="mt-1 text-xs break-words text-n-slate-10"
        >
          {{ labelOf(selectedEngine.description) }}
        </p>
        <p class="mt-1 text-xs text-n-slate-10">
          创建字段来自引擎声明的 creation_schema（{{ schemaFields.length }} 个字段）。
        </p>
      </div>

      <div class="min-w-0">
        <label
          for="skybot-kb-create-desc"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          说明
        </label>
        <input
          id="skybot-kb-create-desc"
          v-model="form.description"
          type="text"
          placeholder="可选"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <!-- 动态字段 -->
      <div
        v-if="visibleFields.length"
        class="pt-1 space-y-3 border-t border-n-weak"
      >
        <p class="pt-3 text-xs font-medium text-n-slate-11">引擎创建参数</p>

        <div
          v-for="field in visibleFields"
          :key="field.name"
          class="min-w-0"
        >
          <label
            :for="`skybot-kb-field-${field.name}`"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            {{ fieldLabel(field) }}
            <span v-if="field.required" class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>

          <!-- 嵌入模型选择器：无模型时给一键创建 -->
          <template v-if="field.type === 'embedding-model-selector'">
            <select
              :id="`skybot-kb-field-${field.name}`"
              :value="values[field.name]"
              class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="submitting || modelsLoading || !models.length"
              @change="values[field.name] = $event.target.value"
            >
              <option value="">
                {{
                  modelsLoading
                    ? '正在读取嵌入模型…'
                    : models.length
                      ? '请选择嵌入模型'
                      : '没有可用嵌入模型'
                }}
              </option>
              <option
                v-for="model in models"
                :key="model.uuid"
                :value="model.uuid"
              >
                {{ model.name || model.uuid
                }}{{ model.provider_name ? `（${model.provider_name}）` : '' }}
              </option>
            </select>

            <p
              v-if="modelsFailure"
              class="mt-1 text-xs break-words text-n-amber-11"
            >
              嵌入模型读取失败：{{ modelsFailure.message }}（{{ modelsFailure.code }}）
            </p>

            <div
              v-if="!models.length && !modelsLoading"
              class="p-2 mt-2 space-y-2 border rounded-lg border-n-weak bg-n-alpha-1"
            >
              <p class="text-xs break-words text-n-slate-11">
                还没有嵌入模型：shukeyun知识引擎建库必须提供 embedding_model_uuid。
                请先在「系统设置 → 词向量模型（Embedding）」配置 Base URL 与模型名（例如 text-embedding-v4），然后重新读取。
              </p>
              <div class="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                  :disabled="modelsLoading || submitting"
                  @click="loadModels"
                >
                  重新读取
                </button>
              </div>
            </div>
          </template>

          <!-- 下拉选择 -->
          <select
            v-else-if="field.type === 'select'"
            :id="`skybot-kb-field-${field.name}`"
            :value="values[field.name]"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="submitting"
            @change="values[field.name] = $event.target.value"
          >
            <option value="">请选择</option>
            <option
              v-for="option in fieldOptions(field)"
              :key="option.name"
              :value="option.name"
            >
              {{ option.label }}
            </option>
          </select>

          <!-- 布尔 -->
          <label
            v-else-if="field.type === 'boolean'"
            class="inline-flex items-center gap-2 text-sm text-n-slate-11"
          >
            <input
              :id="`skybot-kb-field-${field.name}`"
              v-model="values[field.name]"
              type="checkbox"
              class="border rounded border-n-weak"
              :disabled="submitting"
            />
            <span>启用</span>
          </label>

          <!-- 数字 -->
          <input
            v-else-if="field.type === 'integer' || field.type === 'float'"
            :id="`skybot-kb-field-${field.name}`"
            v-model="values[field.name]"
            type="number"
            :step="field.type === 'integer' ? 1 : 0.01"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="submitting"
          />

          <!-- LLM / Rerank 选择器：适配层暂未暴露模型列表，允许直接填 UUID -->
          <input
            v-else-if="
              field.type === 'llm-model-selector' ||
              field.type === 'rerank-model-selector'
            "
            :id="`skybot-kb-field-${field.name}`"
            v-model="values[field.name]"
            type="text"
            placeholder="填写模型 UUID（留空表示不启用）"
            class="w-full px-3 py-2 font-mono text-xs border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="submitting"
          />

          <!-- 其余按文本 -->
          <input
            v-else
            :id="`skybot-kb-field-${field.name}`"
            v-model="values[field.name]"
            type="text"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="submitting"
          />

          <p
            v-if="fieldDescription(field)"
            class="mt-1 text-xs break-words text-n-slate-10"
          >
            {{ fieldDescription(field) }}
          </p>
        </div>
      </div>

      <p
        v-if="fieldError"
        class="px-3 py-2 text-xs break-words border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11"
      >
        {{ fieldError }}
      </p>

      <SkybotNotice
        v-if="submitFailure"
        tone="error"
        :title="`创建失败（${submitFailure.code}）`"
        :message="submitFailure.message"
      >
        <details v-if="submitFailure.detail" class="mt-1">
          <summary class="text-xs cursor-pointer select-none">查看适配层详情</summary>
          <pre
            class="px-2 py-1 mt-1 overflow-auto text-xs whitespace-pre-wrap break-all border rounded border-n-ruby-9/30 max-h-32"
          >{{ submitFailure.detail }}</pre>
        </details>
        <template #actions>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="copySubmitFailure"
          >
            复制错误
          </button>
        </template>
      </SkybotNotice>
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
        form="skybot-kb-create-form"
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
