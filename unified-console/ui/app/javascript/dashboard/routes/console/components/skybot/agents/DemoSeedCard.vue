<script setup>
// 「生成示例智能体」：调用 POST /api/console/skybot/demo/seed。
//
// 适配层会幂等创建一条示例 Pipeline（默认助手）与一个 Web 页面 Bot，
// 这里只展示返回的真实 uuid/名称，并通知页面刷新 bots/pipelines 列表。
import { computed, onBeforeUnmount, ref } from 'vue';

import SkybotNotice from '../SkybotNotice.vue';
import SectionCard from '../../SectionCard.vue';
import { api } from '../../../console-api';
import {
  copyText,
  failureClipboardText,
  failureOf,
} from '../plugin-helpers';

const props = defineProps({
  disabled: { type: Boolean, default: false },
  pluginRuntimeConnected: { type: Boolean, default: null },
});

const emit = defineEmits(['seeded', 'toast']);

const running = ref(false);
const elapsed = ref(0);
const failure = ref(null);
const result = ref(null);

let timer = null;

const stopTimer = () => {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
};

const run = async () => {
  if (running.value) return;
  running.value = true;
  elapsed.value = 0;
  failure.value = null;
  result.value = null;
  stopTimer();
  timer = setInterval(() => {
    elapsed.value += 1;
  }, 1000);

  try {
    const data = await api.skybot('POST', '/demo/seed', {
      body: {},
      timeoutMs: 120000,
    });
    result.value = {
      pipeline: data?.pipeline || null,
      bot: data?.bot || null,
    };
    emit('toast', { message: '示例智能体已生成，正在刷新列表', tone: 'success' });
    emit('seeded', data);
  } catch (error) {
    failure.value = failureOf(error);
    emit('toast', { message: '生成示例智能体失败', tone: 'error' });
  } finally {
    stopTimer();
    running.value = false;
  }
};

const copyFailure = async () => {
  const ok = await copyText(failureClipboardText(failure.value));
  emit('toast', {
    message: ok ? '已复制失败详情' : '复制失败，请手动选中文本',
    tone: ok ? 'success' : 'error',
  });
};

const runtimeHint = computed(() =>
  props.pluginRuntimeConnected === false
    ? '插件运行时未连接时，示例 Pipeline 可以创建，但运行会失败（no runner selected）。'
    : ''
);

onBeforeUnmount(stopTimer);
</script>

<template>
  <SectionCard
    title="初始化智能体"
    description="幂等准备一个「shukeyun助手」处理器与 Web 页面 Bot；已有内置处理器时直接复用，不重复创建。"
  >
    <div class="space-y-3">
      <SkybotNotice v-if="runtimeHint" tone="warn" :message="runtimeHint" />

      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
          :disabled="running || disabled"
          @click="run"
        >
          <span
            v-if="running"
            class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
            aria-hidden="true"
          />
          <span v-else class="i-lucide-bot size-4" aria-hidden="true" />
          {{ running ? `生成中… 已用 ${elapsed} 秒` : '生成示例智能体' }}
        </button>
        <span class="text-xs text-n-slate-10">
          已存在同名示例时会跳过，不会重复创建。
        </span>
      </div>

      <SkybotNotice
        v-if="failure"
        tone="error"
        :title="`生成失败（${failure.code}）`"
        :message="failure.message"
      >
        <details v-if="failure.detail" class="mt-1">
          <summary class="text-xs cursor-pointer select-none">查看适配层详情</summary>
          <pre
            class="px-2 py-1 mt-1 overflow-auto text-xs whitespace-pre-wrap break-all border rounded border-n-ruby-9/30 max-h-32"
          >{{ failure.detail }}</pre>
        </details>
        <template #actions>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="copyFailure"
          >
            复制错误
          </button>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="run"
          >
            重试
          </button>
        </template>
      </SkybotNotice>

      <div v-if="result" class="space-y-1 text-xs text-n-slate-11">
        <p v-if="result.pipeline" class="break-all">
          处理器：{{ result.pipeline.name || 'shukeyun助手' }}
          <span class="font-mono text-n-slate-10">（{{ result.pipeline.uuid }}）</span>
        </p>
        <p v-if="result.bot" class="break-all">
          机器人：{{ result.bot.name || 'Web 页面 Bot' }}
          <span class="font-mono text-n-slate-10">（{{ result.bot.uuid }}）</span>
          <span class="text-n-slate-10">
            · {{ result.bot.enabled === false ? '未启用' : '已启用' }}
          </span>
        </p>
        <p v-if="!result.pipeline && !result.bot" class="text-n-slate-10">
          适配层已返回成功，但未包含 pipeline/bot 详情；请查看下方列表确认。
        </p>
      </div>
    </div>
  </SectionCard>
</template>
