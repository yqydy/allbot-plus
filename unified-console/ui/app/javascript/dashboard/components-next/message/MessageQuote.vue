<script setup>
// 统一控制台引用块：与正文分开渲染，带「引用」标记、发送者与原文。
// 引用原文长文本在 3 行内截断（line-clamp），title 保留完整文本供悬停查看；
// 不撑破气泡布局。纯文本插值，不使用 v-html。
import { computed } from 'vue';
import { normalizeConsoleQuote } from './helpers/consoleQuote.js';

const props = defineProps({
  quote: {
    type: Object,
    default: null,
  },
});

const normalizedQuote = computed(() => normalizeConsoleQuote(props.quote));
</script>

<template>
  <figure
    v-if="normalizedQuote"
    data-console-quote="true"
    class="min-w-0 max-w-full p-2 m-0 overflow-hidden border-l-2 rounded-r-lg border-n-weak bg-n-alpha-black1"
  >
    <figcaption class="flex items-center min-w-0 gap-1.5 text-xs">
      <span
        class="i-lucide-quote size-3 shrink-0 text-n-slate-10"
        aria-hidden="true"
      />
      <span class="font-medium shrink-0 text-n-slate-12">引用</span>
      <span class="truncate text-n-slate-11">{{ normalizedQuote.user }}</span>
    </figcaption>
    <blockquote
      class="p-0 mt-1 mb-0 text-xs leading-snug break-words whitespace-pre-wrap text-n-slate-11 line-clamp-3"
      :title="normalizedQuote.text"
    >
      {{ normalizedQuote.text }}
    </blockquote>
  </figure>
</template>
