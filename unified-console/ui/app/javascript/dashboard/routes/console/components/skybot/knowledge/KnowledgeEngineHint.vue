<script setup>
// 知识库引擎不可用时的提示（插件市场/在线安装入口已禁用）。
import { computed } from 'vue';

import SkybotNotice from '../SkybotNotice.vue';

const props = defineProps({
  enginesError: { type: String, default: '' },
  engineCount: { type: Number, default: 0 },
  pluginRuntimeConnected: { type: Boolean, default: null },
  reachable: { type: Boolean, default: null },
});

const message = computed(() => {
  if (props.enginesError) return props.enginesError;
  if (props.pluginRuntimeConnected === false) {
    return '插件运行时未连接：没有可用引擎。请先启动 shukeyun 插件运行时。';
  }
  return '没有可用引擎：需要已安装并启用的知识库引擎插件（shukeyun知识引擎）。';
});
</script>

<template>
  <div v-if="engineCount === 0" class="space-y-2">
    <SkybotNotice
      tone="warn"
      title="知识库引擎不可用"
      :message="message"
    />
  </div>
</template>
