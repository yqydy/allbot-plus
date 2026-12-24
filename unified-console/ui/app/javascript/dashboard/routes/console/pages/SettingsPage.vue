<script setup>
// 系统设置：模型与词向量模型设置（服务地址/本地 AllBot 账号卡片已隐藏）。
// API Key 只写不读。
import { computed, onMounted, reactive, ref } from 'vue';

import ConsolePage from '../components/ConsolePage.vue';
import FieldForm from '../components/FieldForm.vue';
import SectionCard from '../components/SectionCard.vue';
import { api, describeError } from '../console-api';

const settingsLoading = ref(true);
const settingsError = ref('');
const saving = ref(false);
const saveError = ref('');
const saveMessage = ref('');
const apiKeySet = ref(false);

const catalogLoading = ref(false);
const catalogError = ref('');
const catalogModels = ref([]);
const catalogInfo = ref(null);
const testing = ref(false);
const testResult = ref(null);
const testError = ref('');

const embeddingForm = reactive({ baseUrl: '', model: '', apiKey: '' });
const embeddingSaving = ref(false);
const embeddingMessage = ref('');
const embeddingError = ref('');
const embeddingApiKeySet = ref(false);

const modelForm = reactive({
  provider: 'mock',
  baseUrl: '',
  model: '',
  apiKey: '',
});

const updateModelForm = values => {
  Object.assign(modelForm, values);
};

const modelFields = computed(() => [
  {
    key: 'provider',
    label: '模型提供方',
    required: true,
    type: 'select',
    options: [
      { value: 'mock', label: 'mock — 本地模拟，不产生真实模型费用' },
      { value: 'openai', label: 'openai — OpenAI 兼容接口' },
      { value: 'pipeline', label: 'pipeline — 走 shukeyun 处理器' },
    ],
    help: 'mock 仅用于联调；pipeline 需要 shukeyun 已启动并配置处理器。',
  },
  {
    key: 'baseUrl',
    label: '接口地址 Base URL',
    placeholder: 'http://127.0.0.1:11434/v1',
    help: '到 /v1 为止，末尾不要带 /chat/completions 或 /models。',
  },
  {
    key: 'model',
    label: '模型名称',
    placeholder: 'gpt-4o-mini',
    help: '可手填，也可以点「获取模型列表」后从下拉里选。',
  },
  {
    key: 'apiKey',
    label: 'API Key',
    secret: true,
    placeholder: apiKeySet.value ? '已设置，留空表示不修改' : '未设置',
    help: '只写入，不回显；读取接口仅返回「已设置 / 未设置」。',
  },
]);

const embeddingFields = computed(() => [
  {
    key: 'baseUrl',
    label: '接口地址 Base URL',
    placeholder: 'http://127.0.0.1:3000/v1',
    help: '知识库向量化使用的 OpenAI 兼容地址；与上面的模型网关一致时可直接填同一个。',
  },
  {
    key: 'model',
    label: 'Embedding 模型名称',
    placeholder: 'text-embedding-v4',
    help: '例如 text-embedding-v4（1024 维）或 text-embedding-3-small。',
  },
  {
    key: 'apiKey',
    label: 'API Key',
    secret: true,
    placeholder: embeddingApiKeySet.value ? '已设置（或复用对话模型 Key），留空表示不修改' : '未设置',
    help: '留空时，若与对话模型同网关则自动复用它的 Key。',
  },
]);

const loadSettings = async () => {
  settingsLoading.value = true;
  try {
    const payload = await api.get('/api/console/bindings');
    const model = payload?.settings?.model || {};
    modelForm.provider = model.provider || 'mock';
    modelForm.baseUrl = model.baseUrl || '';
    modelForm.model = model.model || '';
    modelForm.apiKey = '';
    apiKeySet.value = Boolean(model.apiKeySet);
    const embedding = payload?.settings?.embedding || {};
    embeddingForm.baseUrl = embedding.baseUrl || '';
    embeddingForm.model = embedding.model || '';
    embeddingForm.apiKey = '';
    embeddingApiKeySet.value = Boolean(embedding.apiKeySet);
    settingsError.value = '';
  } catch (error) {
    settingsError.value = describeError(error);
  } finally {
    settingsLoading.value = false;
  }
};

const saveEmbedding = async values => {
  embeddingSaving.value = true;
  embeddingMessage.value = '';
  embeddingError.value = '';

  const embedding = {
    provider: 'openai',
    baseUrl: String(values.baseUrl || '').trim(),
    model: String(values.model || '').trim(),
  };
  const apiKey = String(values.apiKey || '').trim();
  if (apiKey) embedding.apiKey = apiKey;

  try {
    const payload = await api.put('/api/console/bindings/settings', {
      body: { embedding },
    });
    const saved = payload?.settings?.embedding;
    if (saved) embeddingApiKeySet.value = Boolean(saved.apiKeySet);
    embeddingForm.apiKey = '';
    embeddingMessage.value = '词向量模型已保存，正在同步到 shukeyun…';

    // The kit needs its own provider/model record; bootstrap is idempotent.
    try {
      const synced = await api.post('/api/console/skybot/embedding/bootstrap');
      const data = synced?.data ?? synced;
      embeddingMessage.value = data?.name
        ? `词向量模型已保存并同步：${data.name}（${data.model_uuid}）`
        : '词向量模型已保存并同步。';
    } catch (syncError) {
      embeddingMessage.value = '';
      embeddingError.value = `已保存到 runtime/console.json，但同步到 shukeyun 失败：${describeError(syncError)}`;
    }
  } catch (error) {
    embeddingError.value = describeError(error);
  } finally {
    embeddingSaving.value = false;
  }
};

const saveModel = async values => {
  saving.value = true;
  saveError.value = '';
  saveMessage.value = '';

  const model = {
    provider: values.provider || 'mock',
    baseUrl: String(values.baseUrl || '').trim(),
    model: String(values.model || '').trim(),
  };
  const apiKey = String(values.apiKey || '').trim();
  if (apiKey) model.apiKey = apiKey;

  try {
    const payload = await api.put('/api/console/bindings/settings', {
      body: { model },
    });
    const saved = payload?.settings?.model;
    if (saved) {
      apiKeySet.value = Boolean(saved.apiKeySet);
    } else if (apiKey) {
      apiKeySet.value = true;
    }
    modelForm.apiKey = '';
    saveMessage.value = '模型设置已保存。';
  } catch (error) {
    saveError.value = describeError(error);
  } finally {
    saving.value = false;
  }
};

// The form's current values are what the user wants to probe, so they travel
// with each request. A blank apiKey means "use the saved one" (write-only).
const currentModelPayload = () => {
  const payload = {
    provider: modelForm.provider || 'mock',
    baseUrl: String(modelForm.baseUrl || '').trim(),
    model: String(modelForm.model || '').trim(),
  };
  const apiKey = String(modelForm.apiKey || '').trim();
  if (apiKey) payload.apiKey = apiKey;
  return payload;
};

const fetchModelCatalog = async () => {
  catalogLoading.value = true;
  catalogError.value = '';
  testResult.value = null;
  testError.value = '';
  try {
    const payload = await api.post('/api/console/ai/models', {
      body: currentModelPayload(),
    });
    const models = Array.isArray(payload?.models) ? payload.models : [];
    catalogModels.value = models;
    catalogInfo.value = {
      endpoint: payload?.endpoint || '',
      latencyMs: payload?.latencyMs ?? null,
      count: payload?.count ?? models.length,
      truncated: Boolean(payload?.truncated),
    };
    if (models.length === 0) {
      catalogError.value = '上游连接成功，但没有返回任何模型。';
    }
  } catch (error) {
    catalogModels.value = [];
    catalogInfo.value = null;
    catalogError.value = describeError(error);
  } finally {
    catalogLoading.value = false;
  }
};

const applyCatalogModel = event => {
  const value = event?.target?.value ?? '';
  if (value) modelForm.model = value;
};

const testConnection = async () => {
  testing.value = true;
  testError.value = '';
  testResult.value = null;
  try {
    testResult.value = await api.post('/api/console/ai/test', {
      body: currentModelPayload(),
    });
  } catch (error) {
    testError.value = describeError(error);
  } finally {
    testing.value = false;
  }
};

onMounted(() => {
  loadSettings();
});
</script>

<template>
  <ConsolePage
    title="系统设置"
    description="模型与词向量模型设置。设置保存在适配层 runtime 目录中。"
  >
    <div class="space-y-6">
      <SectionCard
        title="模型设置"
        description="AI 托管的全局模型配置。API Key 只写不读，保存后立即生效。"
      >
        <div
          v-if="settingsLoading"
          class="space-y-3"
        >
          <div class="h-10 rounded-lg bg-n-alpha-2 animate-pulse" />
          <div class="h-10 rounded-lg bg-n-alpha-2 animate-pulse" />
        </div>

        <div
          v-else-if="settingsError"
          class="flex flex-wrap items-center justify-between gap-2 text-xs text-n-ruby-11"
        >
          <span class="min-w-0 break-words">{{ settingsError }}</span>
          <button
            type="button"
            class="px-2 py-1 border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="loadSettings"
          >
            重试
          </button>
        </div>

        <template v-else>
          <FieldForm
            :model-value="modelForm"
            :fields="modelFields"
            submit-label="保存模型设置"
            :loading="saving"
            @update:model-value="updateModelForm"
            @submit="saveModel"
          >
            <template #actions>
              <button
                type="button"
                class="inline-flex items-center gap-2 px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :disabled="catalogLoading || saving"
                @click="fetchModelCatalog"
              >
                <span
                  v-if="catalogLoading"
                  class="rounded-full size-3 animate-spin border-2 border-n-slate-7 border-t-n-slate-11"
                  aria-hidden="true"
                />
                <span v-else class="i-lucide-list size-4" aria-hidden="true" />
                {{ catalogLoading ? '拉取中…' : '获取模型列表' }}
              </button>
              <button
                type="button"
                class="inline-flex items-center gap-2 px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :disabled="testing || saving"
                @click="testConnection"
              >
                <span
                  v-if="testing"
                  class="rounded-full size-3 animate-spin border-2 border-n-slate-7 border-t-n-slate-11"
                  aria-hidden="true"
                />
                <span v-else class="i-lucide-plug-zap size-4" aria-hidden="true" />
                {{ testing ? '测试中…' : '测试连接' }}
              </button>
            </template>
          </FieldForm>

          <div
            v-if="catalogModels.length > 0"
            class="p-3 mt-4 border rounded-lg border-n-weak bg-n-alpha-1"
          >
            <label
              for="model-catalog-select"
              class="block mb-1 text-xs font-medium text-n-slate-11"
            >
              已拉取的模型（{{ catalogModels.length }} 个）— 选择后填入「模型名称」
            </label>
            <select
              id="model-catalog-select"
              :value="modelForm.model"
              class="w-full px-3 py-2 text-sm bg-n-alpha-black2 border rounded-lg border-n-weak text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @change="applyCatalogModel"
            >
              <option value="">— 还没选 —</option>
              <option
                v-for="item in catalogModels"
                :key="item.id"
                :value="item.id"
              >
                {{ item.name && item.name !== item.id ? `${item.name}（${item.id}）` : item.id }}
              </option>
            </select>
            <p v-if="catalogInfo" class="mt-1 font-mono text-xs break-all text-n-slate-10">
              {{ catalogInfo.endpoint }}
              <span v-if="catalogInfo.latencyMs !== null"> · {{ catalogInfo.latencyMs }} ms</span>
              <span v-if="catalogInfo.truncated"> · 仅显示前 {{ catalogModels.length }} 个</span>
            </p>
          </div>

          <p v-if="saveMessage" class="mt-3 text-xs text-n-teal-11">
            {{ saveMessage }}
          </p>
          <p v-if="saveError" class="mt-3 text-xs break-words text-n-ruby-11">
            {{ saveError }}
          </p>
          <p v-if="catalogError" class="mt-2 text-xs break-words text-n-ruby-11">
            {{ catalogError }}
          </p>
          <p v-if="testResult" class="mt-2 text-xs break-words text-n-teal-11">
            {{ testResult.message }}
            <span v-if="testResult.latencyMs !== null && testResult.latencyMs !== undefined">
              （{{ testResult.latencyMs }} ms）
            </span>
          </p>
          <p v-if="testError" class="mt-2 text-xs break-words text-n-ruby-11">
            {{ testError }}
          </p>
        </template>
      </SectionCard>

      <SectionCard
        title="词向量模型（Embedding）"
        description="知识库把文档与查询转成向量时使用。保存后会同步到 shukeyun 的嵌入模型登记表。"
      >
        <div v-if="settingsLoading" class="space-y-3">
          <div class="h-10 rounded-lg bg-n-alpha-2 animate-pulse" />
          <div class="h-10 rounded-lg bg-n-alpha-2 animate-pulse" />
        </div>

        <template v-else>
          <FieldForm
            :model-value="embeddingForm"
            :fields="embeddingFields"
            id-prefix="embedding"
            submit-label="保存词向量模型"
            :loading="embeddingSaving"
            @update:model-value="values => Object.assign(embeddingForm, values)"
            @submit="saveEmbedding"
          />

          <p v-if="embeddingMessage" class="mt-3 text-xs break-words text-n-teal-11">
            {{ embeddingMessage }}
          </p>
          <p v-if="embeddingError" class="mt-3 text-xs break-words text-n-ruby-11">
            {{ embeddingError }}
          </p>
          <p class="mt-3 text-xs leading-relaxed text-n-slate-10">
            留空整个卡片表示当前未配置词向量模型（控制台不再内置本地 ONNX 模型）；知识库建库/检索前需填写 Base URL 与模型名。
            切换模型不会自动重建已有知识库的向量，需要重新灌库。
          </p>
        </template>
      </SectionCard>

    </div>
  </ConsolePage>
</template>
