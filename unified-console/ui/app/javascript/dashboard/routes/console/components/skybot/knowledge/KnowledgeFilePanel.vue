<script setup>
// 知识库详情 · 文件区：文件列表（3s 轮询）、上传（base64 ≤10MB）、删除、查看分块。
//
// 端点：
//   GET    /knowledge/bases/:uuid/files
//   POST   /knowledge/bases/:uuid/files   body {fileName, base64}
//   DELETE /knowledge/bases/:uuid/files/:fileUuid
//   GET    /knowledge/bases/:uuid/files/:fileUuid/chunks?limit=&offset=
// 文件状态、大小、错误都来自内核；上传成功只代表入库任务已提交。
import { computed, ref } from 'vue';

import { api, usePolling } from '../../../console-api';
import { pluginDisplayName } from '../../../branding';
import { fileDisplayName } from './file-names';
import {
  UPLOAD_LIMIT_BYTES,
  errorText,
  fileSizeText,
  fileStatus,
  formatSkybotTime,
  listOf,
  readFileAsBase64,
} from '../skybot-helpers';
import ConfirmButton from '../../ConfirmButton.vue';
import DataTable from '../../DataTable.vue';
import SkybotNotice from '../SkybotNotice.vue';
import StatusPill from '../../StatusPill.vue';

const props = defineProps({
  base: { type: Object, required: true },
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const emit = defineEmits(['files']);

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
} = usePolling(async () => {
  const value = await api.skybot(
    'GET',
    `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/files`
  );
  const list = listOf(value);
  emit('files', list);
  return list;
}, 3000);

const files = computed(() => listOf(filesData.value));
const filesErrorText = computed(() =>
  filesError.value ? errorText(filesError.value) : ''
);

/** 优先展示用户上传时的原始文件名；旧数据只有内部路径时回退短名。 */
const fileNameOf = row => fileDisplayName(row);

const fileStatusInfo = row => fileStatus(row?.status);
const canDelete = status =>
  !['pending', 'processing'].includes(String(status || '').toLowerCase());

const CHUNK_PAGE_SIZE = 100;
const chunkTarget = ref(null);
const chunkRows = ref([]);
const chunkTotal = ref(0);
const chunkLoading = ref(false);
const chunkError = ref('');

const chunkOpenFor = row =>
  Boolean(chunkTarget.value && row?.uuid && row.uuid === chunkTarget.value.uuid);

const resetChunks = () => {
  chunkTarget.value = null;
  chunkRows.value = [];
  chunkTotal.value = 0;
  chunkLoading.value = false;
  chunkError.value = '';
};

const fetchChunkPage = async (row, offset) => {
  const data = await api.skybot(
    'GET',
    `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/files/${encodeURIComponent(row.uuid)}/chunks`,
    { query: { limit: CHUNK_PAGE_SIZE, offset }, timeoutMs: 30000 }
  );
  const list = Array.isArray(data?.chunks) ? data.chunks : [];
  const total = Number(data?.total);
  return { list, total: Number.isFinite(total) ? total : list.length };
};

const toggleChunks = async row => {
  if (!row?.uuid) return;
  if (chunkOpenFor(row)) {
    resetChunks();
    return;
  }
  chunkTarget.value = row;
  chunkRows.value = [];
  chunkTotal.value = 0;
  chunkError.value = '';
  chunkLoading.value = true;
  try {
    const page = await fetchChunkPage(row, 0);
    if (chunkTarget.value?.uuid !== row.uuid) return;
    chunkRows.value = page.list;
    chunkTotal.value = page.total;
  } catch (error) {
    if (chunkTarget.value?.uuid !== row.uuid) return;
    chunkError.value = errorText(error);
  } finally {
    if (chunkTarget.value?.uuid === row.uuid) chunkLoading.value = false;
  }
};

const loadMoreChunks = async () => {
  const row = chunkTarget.value;
  if (!row || chunkLoading.value || chunkRows.value.length >= chunkTotal.value) return;
  chunkError.value = '';
  chunkLoading.value = true;
  try {
    const page = await fetchChunkPage(row, chunkRows.value.length);
    if (chunkTarget.value?.uuid !== row.uuid) return;
    chunkRows.value = [...chunkRows.value, ...page.list];
    chunkTotal.value = page.total;
  } catch (error) {
    if (chunkTarget.value?.uuid !== row.uuid) return;
    chunkError.value = errorText(error);
  } finally {
    if (chunkTarget.value?.uuid === row.uuid) chunkLoading.value = false;
  }
};

const chunkLabelOf = (chunk, index) => {
  const idx = Number.isInteger(chunk?.chunk_index) ? chunk.chunk_index : null;
  return `第 ${idx === null ? index + 1 : idx + 1} 块`;
};

const selectedFile = ref(null);
const uploading = ref(false);
const uploadError = ref('');
const uploadNotice = ref('');
const deletingUuid = ref('');
const fileInputRef = ref(null);

const onFileChange = event => {
  selectedFile.value = event?.target?.files?.[0] || null;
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
      { body: { fileName: payload.fileName, base64: payload.base64 }, timeoutMs: 120000 }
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
    if (chunkTarget.value?.uuid === row.uuid) resetChunks();
    refreshFiles();
  } catch (error) {
    uploadError.value = errorText(error);
  } finally {
    deletingUuid.value = '';
  }
};

const runtimeMissing = computed(() => props.pluginRuntimeConnected === false);
</script>

<template>
  <section class="space-y-4">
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
      message="文件入库与删除都由知识库引擎执行；插件运行时未连接时会失败。"
    />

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
          <span
            class="block text-xs break-all text-n-slate-11"
            :title="row.display_name || row.file_name"
          >
            {{ fileNameOf(row) }}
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
          <div class="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              class="px-2 py-1 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @click="toggleChunks(row)"
            >
              {{ chunkOpenFor(row) ? '收起分块' : '查看分块' }}
            </button>
            <ConfirmButton
              danger
              title="删除知识库文件"
              :message="`删除后该文件不再参与检索，确定删除「${fileNameOf(row)}」吗？`"
              :disabled="!canDelete(row.status) || deletingUuid === row.uuid"
              :confirm-label="deletingUuid === row.uuid ? '删除中…' : '删除'"
              @confirm="removeFile(row)"
            >
              删除
            </ConfirmButton>
          </div>
        </template>
      </DataTable>

      <div
        v-if="chunkTarget"
        class="p-3 space-y-3 border rounded-lg border-n-weak"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <div class="min-w-0">
            <h5 class="text-sm font-medium break-all text-n-slate-12">
              分块内容 · {{ fileNameOf(chunkTarget) }}
            </h5>
            <p class="mt-0.5 text-xs text-n-slate-10">
              共 {{ chunkTotal }} 块<template v-if="chunkRows.length < chunkTotal">，已显示 {{ chunkRows.length }} 块</template>
            </p>
          </div>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="resetChunks"
          >
            关闭
          </button>
        </div>

        <SkybotNotice v-if="chunkError" tone="error" title="分块读取失败" :message="chunkError" />
        <p v-else-if="chunkLoading && !chunkRows.length" class="text-xs text-n-slate-10">
          读取分块中…
        </p>
        <p v-else-if="!chunkRows.length" class="text-xs text-n-slate-10">
          该文件暂无分块；请确认上传已入库完成（状态为已就绪）。
        </p>
        <div v-else class="space-y-2">
          <article
            v-for="(chunk, index) in chunkRows"
            :key="chunk.id || `${index}`"
            class="p-2.5 border rounded-lg border-n-weak"
          >
            <div class="flex items-center justify-between gap-2 mb-1">
              <span class="text-xs font-medium text-n-slate-12">
                {{ chunkLabelOf(chunk, index) }}
              </span>
              <span class="text-[11px] tabular-nums text-n-slate-10">
                {{ chunk.length }} 字
              </span>
            </div>
            <pre class="text-xs leading-relaxed whitespace-pre-wrap break-words text-n-slate-11">{{ chunk.text }}</pre>
          </article>
          <button
            v-if="chunkRows.length < chunkTotal"
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="chunkLoading"
            @click="loadMoreChunks"
          >
            {{ chunkLoading ? '加载中…' : `加载更多（已显示 ${chunkRows.length} / 共 ${chunkTotal} 块）` }}
          </button>
        </div>
      </div>

      <p v-if="files.some(row => !canDelete(row.status))" class="text-xs text-n-slate-10">
        处理中（pending/processing）的文件被内核锁定，完成或失败后才能删除。
      </p>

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
  </section>
</template>
