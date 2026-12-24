<script setup>
// 处理器运行面板：输入文本 → POST /pipelines/:uuid/run → 展示 taskId / execution / status。
// 运行失败（status=failed）也照实展示：红色状态 + 原始 error/reply，不当作成功。
import { computed, ref, watch } from 'vue';

import { api, truncate } from '../../console-api';
import {
  errorText,
  formatSkybotTime,
  pipelineRunStatus,
  runStatus,
} from './skybot-helpers';
import JsonViewer from '../JsonViewer.vue';
import SkybotNotice from './SkybotNotice.vue';
import StatusPill from '../StatusPill.vue';

const props = defineProps({
  pipeline: { type: Object, default: null },
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const message = ref('');
const running = ref(false);
const runError = ref('');
const result = ref(null);
const taskId = ref(null);
const finishedAt = ref(null);

const canRun = computed(
  () => Boolean(props.pipeline?.uuid) && Boolean(message.value.trim()) && !running.value
);

const runtimeMissing = computed(() => props.pluginRuntimeConnected === false);

const statusInfo = computed(() => pipelineRunStatus(result.value));

const replyText = computed(() => {
  const execution = result.value;
  if (!execution) return '';
  if (execution.reply) return String(execution.reply);
  const replies = Array.isArray(execution.replies) ? execution.replies : [];
  const contents = replies
    .map(item => item?.content || '')
    .filter(Boolean);
  return contents.join('\n\n');
});

const replyList = computed(() => {
  const execution = result.value;
  if (!execution) return [];
  return (Array.isArray(execution.replies) ? execution.replies : []).filter(
    item => item && (item.content || item.error)
  );
});

watch(
  () => props.pipeline?.uuid,
  () => {
    result.value = null;
    taskId.value = null;
    runError.value = '';
    finishedAt.value = null;
  }
);

const run = async () => {
  if (!canRun.value) return;
  const pipeline = props.pipeline;
  running.value = true;
  runError.value = '';
  result.value = null;
  taskId.value = null;
  finishedAt.value = null;
  try {
    const payload = await api.skybot(
      'POST',
      `/pipelines/${encodeURIComponent(pipeline.uuid)}/run`,
      { body: { message: message.value }, timeoutMs: 120000 }
    );
    // 适配层把执行摘要放在 data，同时平铺 taskId / execution。
    const execution = payload?.execution ?? payload ?? null;
    result.value = execution;
    taskId.value = payload?.taskId ?? execution?.task_id ?? null;
    finishedAt.value = new Date().toISOString();
  } catch (error) {
    runError.value = errorText(error);
  } finally {
    running.value = false;
  }
};
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="min-w-0 text-sm font-medium break-words text-n-slate-12">
        运行处理器
        <span v-if="pipeline" class="font-normal text-n-slate-11">
          · {{ pipeline.name || truncate(pipeline.uuid, 8) }}
        </span>
      </p>
      <p v-if="pipeline" class="font-mono text-xs break-all text-n-slate-10">
        {{ pipeline.uuid }}
      </p>
    </div>

    <SkybotNotice
      v-if="runtimeMissing"
      tone="warn"
      title="插件运行时未连接"
      message="处理器运行与创建需要插件运行时提供 Runner；未连接时运行会失败并返回 no runner selected。请先启动 shukeyun 插件运行时。"
    />

    <SkybotNotice
      v-if="!pipeline"
      tone="info"
      message="在处理器列表点「运行」选择要调试的处理器。"
    />

    <template v-else>
      <div class="min-w-0">
        <label
          for="skybot-run-input"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          输入文本
        </label>
        <textarea
          id="skybot-run-input"
          v-model="message"
          rows="3"
          placeholder="例如：你好，介绍一下你自己"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="running"
          @keydown.ctrl.enter.prevent="run"
          @keydown.meta.enter.prevent="run"
        />
        <p class="mt-1 text-xs text-n-slate-10">
          Ctrl/⌘ + Enter 可直接运行；运行是同步请求，含知识库检索时可能需要数十秒。
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="!canRun"
          @click="run"
        >
          <span
            v-if="running"
            class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
            aria-hidden="true"
          />
          <span v-else class="i-lucide-play size-3.5" aria-hidden="true" />
          {{ running ? '运行中…' : '运行' }}
        </button>
        <button
          v-if="result || runError"
          type="button"
          class="px-2.5 py-1.5 text-xs border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          @click="result = null; runError = ''; taskId = null;"
        >
          清除结果
        </button>
      </div>

      <SkybotNotice
        v-if="runError"
        tone="error"
        title="运行请求失败"
        :message="runError"
      />

      <section
        v-if="result"
        class="p-3 space-y-3 border rounded-lg border-n-weak bg-n-alpha-1"
        aria-live="polite"
      >
        <div class="flex flex-wrap items-center gap-2">
          <StatusPill
            :status="statusInfo.status"
            :label="statusInfo.label"
          />
          <span class="text-xs text-n-slate-10">
            taskId：<span class="font-mono break-all">{{ taskId || '未返回' }}</span>
          </span>
          <span v-if="finishedAt" class="text-xs text-n-slate-10">
            · 完成于 {{ formatSkybotTime(finishedAt) }}
          </span>
        </div>

        <p
          v-if="result.status && runStatus(result.status).status === 'error'"
          class="px-2.5 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11"
        >
          <span class="block font-medium">运行失败</span>
          <span class="block mt-0.5 break-words">
            {{ result.error || '内核未返回错误描述，请查看执行详情。' }}
          </span>
        </p>

        <div v-if="replyText" class="min-w-0">
          <p class="mb-1 text-xs font-medium text-n-slate-11">回复内容</p>
          <pre class="px-2.5 py-2 overflow-auto text-xs leading-relaxed whitespace-pre-wrap break-words border rounded-lg border-n-weak bg-n-solid-1 text-n-slate-12 max-h-64">{{ replyText }}</pre>
        </div>

        <div v-if="replyList.length > 1" class="min-w-0">
          <p class="mb-1 text-xs font-medium text-n-slate-11">
            分条回复（{{ replyList.length }}）
          </p>
          <ul class="space-y-1">
            <li
              v-for="(item, index) in replyList"
              :key="item.id ?? index"
              class="px-2.5 py-2 text-xs break-words border rounded-lg border-n-weak bg-n-solid-1 text-n-slate-11"
            >
              <span class="font-mono text-n-slate-10">#{{ index + 1 }}</span>
              {{ item.content || item.error }}
            </li>
          </ul>
        </div>

        <dl class="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
          <div v-if="result.query_id" class="min-w-0">
            <dt class="inline text-n-slate-10">query_id：</dt>
            <dd class="inline font-mono break-all text-n-slate-11">
              {{ result.query_id }}
            </dd>
          </div>
          <div v-if="result.message_id" class="min-w-0">
            <dt class="inline text-n-slate-10">message_id：</dt>
            <dd class="inline font-mono break-all text-n-slate-11">
              {{ result.message_id }}
            </dd>
          </div>
          <div v-if="result.session_id" class="min-w-0">
            <dt class="inline text-n-slate-10">session_id：</dt>
            <dd class="inline font-mono break-all text-n-slate-11">
              {{ result.session_id }}
            </dd>
          </div>
        </dl>

        <JsonViewer :value="result" summary="查看执行原始 JSON" />
      </section>
    </template>
  </div>
</template>
