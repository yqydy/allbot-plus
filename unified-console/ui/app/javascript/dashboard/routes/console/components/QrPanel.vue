<script setup>
// QR login panel: image (data URL or http URL), flow status and expiry.
import { computed } from 'vue';
import StatusPill from './StatusPill.vue';
import { formatTime } from '../console-api';

const props = defineProps({
  image: { type: String, default: '' },
  status: { type: String, default: 'pending' },
  expiresAt: { type: [Number, String], default: null },
  instructions: { type: String, default: '' },
  loading: { type: Boolean, default: false },
});

defineEmits(['refresh']);

const PILL_STATUS = {
  pending: 'pending',
  scanned: 'pending',
  success: 'online',
  failed: 'error',
  expired: 'offline',
  cancelled: 'offline',
};

const STATUS_TEXT = {
  pending: '等待扫码',
  scanned: '已扫码，等待确认',
  success: '登录成功',
  failed: '登录失败',
  expired: '二维码已过期',
  cancelled: '已取消',
};

const pillStatus = computed(() => PILL_STATUS[props.status] || 'pending');
const statusText = computed(
  () => STATUS_TEXT[props.status] || props.status || '未知状态'
);
const hasImage = computed(
  () => typeof props.image === 'string' && props.image.trim() !== ''
);
</script>

<template>
  <div class="flex flex-col items-center gap-3 text-center">
    <div class="flex items-center gap-2">
      <StatusPill :status="pillStatus" :label="statusText" />
      <span v-if="expiresAt" class="text-xs text-n-slate-10">
        有效期至 {{ formatTime(expiresAt) }}
      </span>
    </div>

    <div
      class="grid p-3 bg-white border rounded-xl size-52 place-content-center border-n-weak"
    >
      <img
        v-if="hasImage"
        :src="image"
        alt="登录二维码"
        class="object-contain size-44"
      />
      <div v-else class="flex flex-col items-center gap-2 text-n-slate-10">
        <span class="i-lucide-qr-code size-8" aria-hidden="true" />
        <p class="text-xs">二维码尚未生成</p>
      </div>
    </div>

    <p v-if="instructions" class="max-w-sm text-xs text-n-slate-11">
      {{ instructions }}
    </p>

    <button
      type="button"
      class="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
      :disabled="loading"
      @click="$emit('refresh')"
    >
      <span class="i-lucide-refresh-cw size-3.5" aria-hidden="true" />
      刷新二维码
    </button>
  </div>
</template>