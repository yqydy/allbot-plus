<script setup>
// AI 调用审计表：时间、会话、规则、Provider、耗时、输入/输出摘要、状态。
// 失败记录可点「重放」触发 POST /api/console/ai/replay/:messageId。
import { formatTime, truncate } from '../../console-api';
import EmptyState from '../EmptyState.vue';

const props = defineProps({
  events: { type: Array, default: () => [] },
  loading: { type: Boolean, default: false },
  error: { type: String, default: '' },
  replayingId: { type: [Number, String], default: null },
  total: { type: Number, default: null },
  filtered: { type: Boolean, default: false },
});

const emit = defineEmits(['replay', 'refresh']);

const providerLabel = provider => {
  if (!provider) return '—';
  if (provider === 'mock') return 'mock（模拟）';
  if (provider === 'openai') return 'openai';
  if (provider === 'pipeline') return 'pipeline';
  if (provider === 'keyword') return '关键词自动回复';
  return String(provider);
};

const statusOf = event => {
  if (event.suggested) {
    return {
      text: '建议（未发送）',
      classes: 'bg-n-amber-9/10 text-n-amber-11 border-n-amber-9/30',
    };
  }
  if (event.ok === false) {
    return {
      text: '失败',
      classes: 'bg-n-ruby-9/10 text-n-ruby-11 border-n-ruby-9/30',
    };
  }
  if (event.ok === true) {
    return {
      text: '已发送',
      classes: 'bg-n-teal-9/10 text-n-teal-11 border-n-teal-9/30',
    };
  }
  return {
    text: '未知',
    classes: 'bg-n-alpha-2 text-n-slate-11 border-n-weak',
  };
};

const shortId = value => {
  const text = value === null || value === undefined ? '' : String(value);
  if (!text) return '—';
  return text.length > 10 ? `${text.slice(0, 8)}…` : text;
};

const latencyText = value =>
  Number.isFinite(Number(value)) && value !== null && value !== ''
    ? `${Number(value)} ms`
    : '—';
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-xs text-n-slate-10">
        共 {{ total ?? events.length }} 条（每 3 秒自动刷新）
      </p>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="emit('refresh')"
      >
        <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
        刷新
      </button>
    </div>

    <div
      v-if="error"
      class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11"
    >
      <span class="min-w-0 break-words">{{ error }}</span>
      <button
        type="button"
        class="px-2 py-1 border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
        @click="emit('refresh')"
      >
        重试
      </button>
    </div>

    <div v-if="loading && !events.length" class="space-y-2" aria-busy="true">
      <div
        v-for="index in 4"
        :key="index"
        class="h-9 rounded-lg bg-n-alpha-2 animate-pulse"
      />
      <span class="sr-only">正在加载审计记录…</span>
    </div>

    <div v-else-if="!events.length" class="border rounded-xl border-n-weak">
      <EmptyState
        icon="i-lucide-scroll-text"
        :title="filtered ? '该对话暂无调用记录' : '暂无调用记录'"
        :description="
          filtered
            ? '当前筛选的对话还没有自动回复记录；可切换到「全部对话」或换一个对话再试。'
            : '规则命中并生成回复（或建议）后，这里会出现审计记录；失败记录附错误原因。'
        "
      />
    </div>

    <div v-else class="w-full overflow-x-auto">
      <table class="w-full text-sm border-collapse min-w-[64rem]">
        <thead>
          <tr class="text-xs tracking-wide uppercase text-n-slate-10">
            <th scope="col" class="px-3 py-2 font-medium text-start whitespace-nowrap">
              时间
            </th>
            <th scope="col" class="px-3 py-2 font-medium text-start whitespace-nowrap">
              会话
            </th>
            <th scope="col" class="px-3 py-2 font-medium text-start whitespace-nowrap">
              规则
            </th>
            <th scope="col" class="px-3 py-2 font-medium text-start whitespace-nowrap">
              Provider
            </th>
            <th scope="col" class="px-3 py-2 font-medium text-start whitespace-nowrap">
              耗时
            </th>
            <th scope="col" class="px-3 py-2 font-medium text-start">输入摘要</th>
            <th scope="col" class="px-3 py-2 font-medium text-start">输出摘要</th>
            <th scope="col" class="px-3 py-2 font-medium text-start whitespace-nowrap">
              状态
            </th>
            <th scope="col" class="px-3 py-2 font-medium text-end whitespace-nowrap">
              操作
            </th>
          </tr>
        </thead>
        <tbody>
          <template v-for="event in events" :key="event.id">
            <tr
              class="border-t border-n-weak hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2"
            >
              <td class="px-3 py-2.5 whitespace-nowrap text-n-slate-11">
                {{ formatTime(event.at) }}
              </td>
              <td
                class="px-3 py-2.5 font-mono text-xs text-n-slate-11"
                :title="event.conversationId || ''"
              >
                {{ shortId(event.conversationId) }}
              </td>
              <td
                class="px-3 py-2.5 font-mono text-xs text-n-slate-11"
                :title="event.ruleId || ''"
              >
                {{ shortId(event.ruleId) }}
              </td>
              <td class="px-3 py-2.5 whitespace-nowrap text-n-slate-11">
                {{ providerLabel(event.provider) }}
              </td>
              <td class="px-3 py-2.5 tabular-nums whitespace-nowrap text-n-slate-11">
                {{ latencyText(event.latencyMs) }}
              </td>
              <td class="px-3 py-2.5 text-n-slate-11" :title="event.input || ''">
                <span class="block max-w-[16rem] truncate">
                  {{ truncate(event.input, 48) || '—' }}
                </span>
              </td>
              <td class="px-3 py-2.5 text-n-slate-11" :title="event.output || ''">
                <span class="block max-w-[16rem] truncate">
                  {{ truncate(event.output, 48) || '—' }}
                </span>
              </td>
              <td class="px-3 py-2.5 whitespace-nowrap">
                <span
                  class="inline-flex px-2 py-0.5 text-xs font-medium border rounded-full"
                  :class="statusOf(event).classes"
                  :title="event.error || undefined"
                >
                  {{ statusOf(event).text }}
                </span>
              </td>
              <td class="px-3 py-2.5 text-end">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-50"
                  :disabled="
                    !event.messageId || String(replayingId) === String(event.id)
                  "
                  :title="
                    event.messageId
                      ? '重新处理这条消息（调试用）'
                      : '该记录缺少消息 ID，无法重放'
                  "
                  @click.stop="emit('replay', event)"
                >
                  <span class="i-lucide-rotate-ccw size-3.5" aria-hidden="true" />
                  {{
                    String(replayingId) === String(event.id) ? '重放中…' : '重放'
                  }}
                </button>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </div>
</template>
