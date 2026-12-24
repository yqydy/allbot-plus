<script setup>
// 知识库详情 · 检索测试：POST /knowledge/bases/:uuid/retrieve body {query, topK}。
//
// 展示：片段正文、score（内核给 score 时）或 distance（向量距离）、来源文件
// （用本次文件列表把 metadata.file_id 映射成用户上传时的原始文件名）。
// 失败一律展示内核原始 msg/code，不伪造命中。
import { computed, ref } from 'vue';

import { api } from '../../../console-api';
import {
  errorText,
  formatSkybotTime,
  listOf,
  retrievalScore,
  retrievalSource,
  retrievalText,
} from '../skybot-helpers';
import { fileDisplayName } from './file-names';
import JsonViewer from '../../JsonViewer.vue';
import SkybotNotice from '../SkybotNotice.vue';

const props = defineProps({
  base: { type: Object, required: true },
  files: { type: Array, default: () => [] },
});

const query = ref('');
const topK = ref(5);
const retrieving = ref(false);
const retrieveError = ref('');
const results = ref([]);
const retrievedAt = ref(null);
const elapsedMs = ref(null);

const fileById = computed(() => {
  const map = new Map();
  listOf(props.files).forEach(file => {
    const keys = [file?.uuid, file?.engine_document_id, file?.artifact_id]
      .map(value => (value === null || value === undefined ? '' : String(value)))
      .filter(Boolean);
    keys.forEach(key => map.set(key, file));
  });
  return map;
});

/** 来源：优先用 metadata.file_id 反查文件列表，显示原始文件名。 */
const sourceOf = result => {
  const id = String(result?.metadata?.file_id || result?.document_id || '');
  const file = id ? fileById.value.get(id) : null;
  if (file) return fileDisplayName(file);

  const direct = retrievalSource(result);
  if (direct && direct !== '—') {
    const matched = listOf(props.files).find(
      item => String(item?.file_name || '') === String(direct)
    );
    return matched ? fileDisplayName(matched) : direct;
  }

  if (id) {
    return `文档 ${id.slice(0, 8)}`;
  }
  return '—';
};

/** 相似度指标：score 优先，没有 score 时展示原始 distance。 */
const metricOf = result => {
  const score = retrievalScore(result);
  if (score !== null) return { label: 'score', value: score.toFixed(4) };
  const distance = Number(result?.distance);
  if (Number.isFinite(distance)) {
    return { label: 'distance', value: distance.toFixed(4) };
  }
  return null;
};

const retrieve = async () => {
  if (retrieving.value) return;
  retrieveError.value = '';
  results.value = [];
  retrievedAt.value = null;
  elapsedMs.value = null;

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
  const startedAt = Date.now();
  try {
    const data = await api.skybot(
      'POST',
      `/knowledge/bases/${encodeURIComponent(props.base.uuid)}/retrieve`,
      { body: { query: query.value.trim(), topK: k }, timeoutMs: 180000 }
    );
    results.value = listOf(data);
    retrievedAt.value = new Date().toISOString();
    elapsedMs.value = Date.now() - startedAt;
  } catch (error) {
    retrieveError.value = errorText(error);
  } finally {
    retrieving.value = false;
  }
};

const resultKey = (result, index) =>
  result?.id || result?.document_id || `${index}`;
</script>

<template>
  <section class="space-y-3">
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
          placeholder="例如：退款政策是什么？"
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

    <p v-if="retrievedAt && !results.length" class="text-xs text-n-slate-10">
      检索完成（{{ formatSkybotTime(retrievedAt) }}），没有命中任何片段；请确认文件已入库完成。
    </p>

    <div v-if="results.length" class="flex flex-wrap items-center gap-2 text-xs text-n-slate-10">
      <span>命中 {{ results.length }} 个片段</span>
      <span v-if="elapsedMs !== null">· 耗时 {{ (elapsedMs / 1000).toFixed(1) }} 秒</span>
      <span>· 检索时间 {{ formatSkybotTime(retrievedAt) }}</span>
    </div>

    <ol v-if="results.length" class="space-y-2">
      <li
        v-for="(result, index) in results"
        :key="resultKey(result, index)"
        class="p-3 space-y-2 border rounded-lg border-n-weak bg-n-solid-1 dark:bg-n-solid-2"
      >
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="font-mono text-n-slate-10">片段 #{{ index + 1 }}</span>
          <span class="flex flex-wrap items-center gap-3 text-n-slate-10">
            <span v-if="metricOf(result)" class="tabular-nums">
              {{ metricOf(result).label }} {{ metricOf(result).value }}
            </span>
            <span class="break-all">来源：{{ sourceOf(result) }}</span>
          </span>
        </div>
        <pre
          class="overflow-auto text-xs leading-relaxed whitespace-pre-wrap break-words text-n-slate-11 max-h-48"
        >{{ retrievalText(result) || '（该片段没有文本内容）' }}</pre>
        <JsonViewer :value="result" summary="查看片段 JSON" />
      </li>
    </ol>
  </section>
</template>
