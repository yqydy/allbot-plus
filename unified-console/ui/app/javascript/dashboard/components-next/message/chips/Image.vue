<script setup>
import { computed, ref } from 'vue';
import Icon from 'next/icon/Icon.vue';
import { useSnakeCase } from 'dashboard/composables/useTransformKeys';
import { useMessageContext } from '../provider.js';
import {
  imageDownloadNameOf,
  imageSourceOf,
  unsupportedImageKindOf,
} from '../helpers/imagePreview.js';

import GalleryView from 'dashboard/components/widgets/conversation/components/GalleryView.vue';

const { attachment } = defineProps({
  attachment: {
    type: Object,
    required: true,
  },
});

// Adapter attachments use `dataUrl`; the other fields are cheap fallbacks for
// legacy/partially-mapped payloads so the bubble never renders a broken image.
const imageSrc = computed(() => imageSourceOf(attachment));
const unsupportedImageKind = computed(() =>
  unsupportedImageKindOf(attachment)
);
const isHeicImage = computed(() => unsupportedImageKind.value === 'heic');
const downloadName = computed(() => imageDownloadNameOf(attachment));

const hasError = ref(false);
const showGallery = ref(false);
const canOpenGallery = computed(
  () =>
    Boolean(imageSrc.value) && !hasError.value && !unsupportedImageKind.value
);

const { filteredCurrentChatAttachments } = useMessageContext();

const handleError = () => {
  hasError.value = true;
};

const openGallery = () => {
  if (canOpenGallery.value) showGallery.value = true;
};
</script>

<template>
  <div
    class="size-[72px] overflow-hidden contain-content rounded-xl"
    :class="canOpenGallery ? 'cursor-pointer' : 'cursor-default'"
    @click="openGallery"
  >
    <a
      v-if="isHeicImage"
      class="flex flex-col items-center justify-center w-full h-full gap-0.5 px-1 text-center rounded-lg bg-n-alpha-1 text-n-slate-11 hover:bg-n-alpha-2"
      :href="imageSrc || undefined"
      :download="downloadName || undefined"
      target="_blank"
      rel="noopener noreferrer nofollow"
      referrerpolicy="no-referrer"
      title="HEIC 图片暂不支持预览，点击下载原文件"
      @click.stop
    >
      <Icon icon="i-lucide-image-off" class="size-4 text-n-slate-11" />
      <span class="text-[10px] leading-tight">HEIC 暂不支持预览</span>
      <span v-if="imageSrc" class="text-[10px] underline leading-tight">
        下载原图
      </span>
    </a>
    <div
      v-else-if="hasError"
      class="flex flex-col items-center justify-center gap-1 text-xs text-center rounded-lg size-full bg-n-alpha-1 text-n-slate-11"
    >
      <Icon icon="i-lucide-circle-off" class="text-n-slate-11" />
      {{ $t('COMPONENTS.MEDIA.LOADING_FAILED') }}
    </div>
    <div
      v-else-if="!imageSrc"
      class="flex flex-col items-center justify-center gap-1 text-xs text-center rounded-lg size-full bg-n-alpha-1 text-n-slate-11"
      :title="$t('COMPONENTS.MEDIA.LOADING_FAILED')"
    >
      <Icon icon="i-lucide-image-off" class="text-n-slate-11" />
      图片不可用
    </div>
    <img
      v-else
      class="object-cover w-full h-full skip-context-menu"
      :src="imageSrc"
      referrerpolicy="no-referrer"
      @error="handleError"
    />
  </div>
  <GalleryView
    v-if="showGallery"
    v-model:show="showGallery"
    :attachment="useSnakeCase(attachment)"
    :all-attachments="filteredCurrentChatAttachments"
    @error="handleError"
    @close="() => (showGallery = false)"
  />
</template>
