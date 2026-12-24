<script setup>
// 知识库详情：文件列表（3s 轮询）、上传（base64 ≤10MB）、删除文件、检索测试。
//
// 端点：
//   GET    /knowledge/bases/:uuid/files
//   POST   /knowledge/bases/:uuid/files   body {fileName, base64}
//   DELETE /knowledge/bases/:uuid/files/:fileUuid
//   POST   /knowledge/bases/:uuid/retrieve body {query, topK}
// 失败一律展示 kit 的 code/msg，不隐藏。
import { computed, ref } from 'vue';

import { api, usePolling } from '../../console-api';
import { pluginDisplayName } from '../../branding';
import {
  UPLOAD_LIMIT_BYTES,
  errorText,
  fileSizeText,
  fileStatus,
  formatSkybotTime,
  isPluginRuntimeMissing,
  listOf,
  readFileAsBase64,
  retrievalScore,
  retrievalSource,
  retrievalText,
} from './skybot-helpers';
import ConfirmButton from '../ConfirmButton.vue';
import DataTable from '../DataTable.vue';
import JsonViewer from '../JsonViewer.vue';
import SkybotNotice from './SkybotNotice.vue';
import StatusPill from '../StatusPill.vue';

const props = defineProps({
  base: { type: Object, required: true },
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const emit = defineEmits(['close']);

const FILE_COLUMNS = [
  { key: 'file_name', label: '文件' },
  { key: 'status', label: '状态' },
  { key: 'created_at', label: '入库时间' },
];

const {
  data: filesData,
  error: filesError,
  loading: filesLoading,
  refresh: refreshFiles,
} = usePolling(
  () => api.skybot('GET', `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/files`),
  3000
);

const files = computed(() => listOf(filesData.value));
const filesErrorText = computed(() => (filesError.value ? errorText(filesError.value) : ''));

const selectedFile = ref(null);
const uploading = ref(false);
const uploadError = ref('');
const uploadNotice = ref('');
const deletingUuid = ref('');
const fileInputRef = ref(null);

const onFileChange = event => {
  const file = event?.target?.files?.[0] || null;
  selectedFile.value = file;
  uploadError.value = '';
  uploadNotice.value = '';
};

const upload = async () => {
  if (uploading.value) return;
  uploadError.value = '';
  uploadNotice.value = '';

  if (!selectedFile.value) {
    uploadError.value = '请先选择文件（pdf / md / txt / docx，≤10MB）';
    return;
  }

  uploading.value = true;
  try {
    const payload = await readFileAsBase64(selectedFile.value, UPLOAD_LIMIT_BYTES);
    await api.skybot(
      'POST',
      `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/files`,
      { body: { fileName: payload.fileName, base64: payload.base64 } }
    );
    uploadNotice.value = `已提交入库：${payload.fileName}（${fileSizeText(payload.size)}），状态见下方文件列表。`;
    selectedFile.value = null;
    if (fileInputRef.value) fileInputRef.value.value = '';
    refreshFiles();
  } catch (error) {
    uploadError.value = errorText(error);
  } finally {
    uploading.value = false;
  }
};

const removeFile = async row => {
  if (!row?.uuid) return;
  deletingUuid.value = row.uuid;
  try {
    await api.skybot(
      'DELETE',
      `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/files/${encodeURIComponent(row.uuid)}`
    );
    refreshFiles();
  } catch (error) {
    uploadError.value = errorText(error);
  } finally {
    deletingUuid.value = '';
  }
};

const canDelete = status =>
  !['pending', 'processing'].includes(String(status || '').toLowerCase());

const fileStatusInfo = row => fileStatus(row?.status);

// ------------------------------------------------------------------ 检索
const query = ref('');
const topK = ref(4);
const retrieving = ref(false);
const retrieveError = ref('');
const results = ref([]);
const retrievedAt = ref(null);

const retrieve = async () => {
  if (retrieving.value) return;
  retrieveError.value = '';
  results.value = [];
  retrievedAt.value = null;

  if (!query.value.trim()) {
    retrieveError.value = '请输入检索内容';
    return;
  }
  const k = Number(topK.value);
  if (!Number.isInteger(k) || k < 1 || k > 100) {
    retrieveError.value = 'topK 必须是 1-100 的整数';
    return;
  }

  retrieving.value = true;
  try {
    const data = await api.skybot(
      'POST',
      `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/retrieve`,
      { body: { query: query.value.trim(), topK: k } }
    );
    results.value = listOf(data);
    retrievedAt.value = new Date().toISOString();
  } catch (error) {
    retrieveError.value = errorText(error);
  } finally {
    retrieving.value = false;
  }
};

const runtimeMissing = computed(() => props.pluginRuntimeConnected === false);
const retrieveRuntimeHint = computed(() =>
  isPluginRuntimeMissing(retrieveError.value) ? '插件运行时未连接，检索与入库都不可用。' : ''
);
</script>

<template>
  <section class="space-y-4">
    <header class="flex flex-wrap items-start justify-between gap-3">
      <div class="min-w-0">
        <h3 class="text-base font-medium break-words text-n-slate-12">
          {{ base.name || base.uuid }}
        </h3>
        <p class="mt-0.5 font-mono text-xs break-all text-n-slate-10">
          {{ base.uuid }}
        </p>
      </div>
      <button
        type="button"
        class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="emit('close')"
      >
        收起详情
      </button>
    </header>

    <dl class="grid grid-cols-1 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
      <div class="min-w-0">
        <dt class="text-n-slate-10">引擎</dt>
        <dd class="font-mono break-all text-n-slate-11">
          {{ pluginDisplayName(base.knowledge_engine_plugin_id) }}
        </dd>
      </div>
      <div class="min-w-0">
        <dt class="text-n-slate-10">初始化</dt>
        <dd class="text-n-slate-11">
          {{ base.initialized === false ? '未初始化（草稿）' : '已初始化' }}
        </dd>
      </div>
      <div class="min-w-0">
        <dt class="text-n-slate-10">创建时间</dt>
        <dd class="text-n-slate-11">{{ formatSkybotTime(base.created_at) }}</dd>
      </div>
    </dl>

    <SkybotNotice
      v-if="runtimeMissing"
      tone="warn"
      title="插件运行时未连接"
      message="文件入库与检索都由知识库引擎执行；插件运行时未连接时会失败。"
    />

    <!-- 文件列表 -->
    <div class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h4 class="text-sm font-medium text-n-slate-12">
          文件（{{ files.length }}）
        </h4>
        <button
          type="button"
          class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          @click="refreshFiles"
        >
          {{ filesLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>

      <SkybotNotice
        v-if="filesErrorText"
        tone="error"
        title="文件列表读取失败"
        :message="filesErrorText"
      >
        <template #actions>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="refreshFiles"
          >
            重试
          </button>
        </template>
      </SkybotNotice>

      <DataTable
        :columns="FILE_COLUMNS"
        :rows="files"
        row-key="uuid"
        empty-text="还没有文件"
      >
        <template #cell-file_name="{ row }">
          <span class="block font-mono text-xs break-all text-n-slate-11">
            {{ row.file_name || row.uuid }}
          </span>
          <span v-if="row.extension" class="text-xs text-n-slate-10">
            .{{ row.extension }}
          </span>
        </template>

        <template #cell-status="{ row }">
          <StatusPill
            :status="fileStatusInfo(row).status"
            :label="fileStatusInfo(row).label"
          />
        </template>

        <template #cell-created_at="{ row }">
          <span class="text-xs whitespace-nowrap text-n-slate-11">
            {{ formatSkybotTime(row.created_at) }}
          </span>
        </template>

        <template #actions="{ row }">
          <ConfirmButton
            danger
            title="删除知识库文件"
            :message="`删除后该文件不再参与检索，确定删除「${row.file_name || row.uuid}」吗？`"
            :disabled="!canDelete(row.status) || deletingUuid === row.uuid"
            :confirm-label="deletingUuid === row.uuid ? '删除中…' : '删除'"
            @confirm="removeFile(row)"
          >
            删除
          </ConfirmButton>
        </template>
      </DataTable>

      <p v-if="files.some(row => !canDelete(row.status))" class="text-xs text-n-slate-10">
        处理中（pending/processing）的文件被内核锁定，完成或失败后才能删除。
      </p>

      <!-- 上传 -->
      <div class="p-3 space-y-2 border rounded-lg border-n-weak">
        <p class="text-xs font-medium text-n-slate-11">
          上传文档（pdf / md / txt / docx，≤{{ fileSizeText(UPLOAD_LIMIT_BYTES) }}）
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <input
            id="skybot-kb-file"
            ref="fileInputRef"
            type="file"
            accept=".pdf,.md,.markdown,.txt,.docx,.doc,.csv,.json"
            class="block w-full max-w-xs text-xs text-n-slate-11 file:me-2 file:px-2 file:py-1 file:text-xs file:border file:rounded-lg file:border-n-weak file:bg-n-solid-1 file:text-n-slate-11 hover:file:bg-n-alpha-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            :disabled="uploading"
            @change="onFileChange"
          />
          <button
            type="button"
            class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="uploading"
            @click="upload"
          >
            <span
              v-if="uploading"
              class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
              aria-hidden="true"
            />
            {{ uploading ? '上传中…' : '上传' }}
          </button>
        </div>
        <p v-if="selectedFile" class="text-xs text-n-slate-10">
          已选择：{{ selectedFile.name }}（{{ fileSizeText(selectedFile.size) }}）
        </p>
        <p class="text-xs text-n-slate-10">
          文件以 base64 发送到本地适配层，由 shukeyun 引擎解析入库；上传成功只代表已提交入库任务。
        </p>
        <SkybotNotice v-if="uploadNotice" tone="success" :message="uploadNotice" />
        <SkybotNotice v-if="uploadError" tone="error" title="上传失败" :message="uploadError" />
      </div>
    </div>

    <!-- 检索测试 -->
    <div class="space-y-3">
      <h4 class="text-sm font-medium text-n-slate-12">检索测试</h4>
      <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
        <div class="flex-1 min-w-0">
          <label
            for="skybot-kb-query"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            检索内容
          </label>
          <input
            id="skybot-kb-query"
            v-model="query"
            type="text"
            placeholder="例如：退货流程是什么？"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="retrieving"
            @keydown.enter.prevent="retrieve"
          />
        </div>
        <div class="w-24 shrink-0">
          <label
            for="skybot-kb-topk"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            topK
          </label>
          <input
            id="skybot-kb-topk"
            v-model.number="topK"
            type="number"
            min="1"
            max="100"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="retrieving"
          />
        </div>
        <button
          type="button"
          class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="retrieving"
          @click="retrieve"
        >
          <span
            v-if="retrieving"
            class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
            aria-hidden="true"
          />
          {{ retrieving ? '检索中…' : '检索' }}
        </button>
      </div>

      <SkybotNotice v-if="retrieveError" tone="error" title="检索失败" :message="retrieveError" />
      <p v-if="retrieveRuntimeHint" class="text-xs text-n-amber-11">
        {{ retrieveRuntimeHint }}
      </p>

      <div v-if="retrievedAt && !results.length" class="text-xs text-n-slate-10">
        检索完成（{{ formatSkybotTime(retrievedAt) }}），没有命中任何片段；请确认文件已入库完成。
      </div>

      <ol v-if="results.length" class="space-y-2">
        <li
          v-for="(result, index) in results"
          :key="result.id ?? result.document_id ?? index"
          class="p-3 space-y-2 border rounded-lg border-n-weak bg-n-solid-1 dark:bg-n-solid-2"
        >
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="font-mono text-n-slate-10">片段 #{{ index + 1 }}</span>
            <span class="flex flex-wrap items-center gap-3 text-n-slate-10">
              <span v-if="retrievalScore(result) !== null" class="tabular-nums">
                score {{ retrievalScore(result).toFixed(4) }}
              </span>
              <span v-else-if="result.distance !== undefined" class="tabular-nums">
                distance {{ Number(result.distance).toFixed(4) }}
              </span>
              <span class="break-all">来源：{{ retrievalSource(result) }}</span>
            </span>
          </div>
          <pre class="overflow-auto text-xs leading-relaxed whitespace-pre-wrap break-words text-n-slate-11 max-h-48">{{ retrievalText(result) || '（该片段没有文本内容）' }}</pre>
          <JsonViewer :value="result" summary="查看片段 JSON" />
        </li>
      </ol>
    </div>
  </section>
</template>
