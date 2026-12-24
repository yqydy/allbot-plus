<script setup>
import { ref, computed, onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAlert } from 'dashboard/composables';
import BaseBubble from './Base.vue';
import Button from 'next/button/Button.vue';
import Icon from 'next/icon/Icon.vue';
import { useSnakeCase } from 'dashboard/composables/useTransformKeys';
import { useMessageContext } from '../provider.js';
import { downloadFile } from '@chatwoot/utils';
import {
  imageSourceOf,
  loadImageWithRetry,
  unsupportedImageKindOf,
} from '../helpers/imagePreview.js';

import GalleryView from 'dashboard/components/widgets/conversation/components/GalleryView.vue';

const { t } = useI18n();

const { filteredCurrentChatAttachments, attachments } = useMessageContext();

const attachment = computed(() => {
  return attachments.value[0];
});

const imageSrc = computed(() => imageSourceOf(attachment.value));
const unsupportedImageKind = computed(() =>
  unsupportedImageKindOf(attachment.value)
);
const isHeicImage = computed(() => unsupportedImageKind.value === 'heic');

const isLoaded = ref(false);
const hasError = ref(false);
const showGallery = ref(false);
const isDownloading = ref(false);

const canOpenGallery = computed(
  () => Boolean(imageSrc.value) && !isHeicImage.value && !hasError.value
);

const loadWithRetry = async url => {
  try {
    await loadImageWithRetry(url);
    isLoaded.value = true;
    hasError.value = false;
  } catch {
    isLoaded.value = false;
    hasError.value = true;
  }
};

onMounted(() => {
  // Chromium 无法解码 HEIC；直接进入降级提示，避免白等重试/误报“图片不可用”。
  if (isHeicImage.value) return;
  if (imageSrc.value) loadWithRetry(imageSrc.value);
});

const openGallery = () => {
  if (canOpenGallery.value) showGallery.value = true;
};

const downloadAttachment = async () => {
  const { fileType, extension } = attachment.value;
  if (!imageSrc.value) return;
  try {
    isDownloading.value = true;
    await downloadFile({ url: imageSrc.value, type: fileType, extension });
  } catch (error) {
    useAlert(t('GALLERY_VIEW.ERROR_DOWNLOADING'));
  } finally {
    isDownloading.value = false;
  }
};

const handleImageError = () => {
  isLoaded.value = false;
  hasError.value = true;
};
</script>

<template>
  <BaseBubble
    class="overflow-hidden p-3"
    data-bubble-name="image"
    @click="openGallery"
  >
    <div
      v-if="isHeicImage"
      data-image-fallback="heic"
      class="flex flex-col items-center gap-2 text-center rounded-lg"
      @click.stop
    >
      <div class="flex items-center gap-1 text-n-slate-11">
        <Icon icon="i-lucide-image-off" />
        <p class="mb-0 text-sm">HEIC 图片暂不支持预览</p>
      </div>
      <p class="mb-0 text-xs text-n-slate-10">
        可下载原文件后用系统相册查看。
      </p>
      <div
        v-if="imageSrc"
        class="flex flex-wrap items-center justify-center gap-2"
      >
        <Button
          xs
          solid
          slate
          icon="i-lucide-download"
          label="下载原文件"
          :is-loading="isDownloading"
          :disabled="isDownloading"
          @click.stop="downloadAttachment"
        />
        <a
          :href="imageSrc"
          target="_blank"
          rel="noopener noreferrer nofollow"
          referrerpolicy="no-referrer"
          class="text-xs underline text-n-slate-11 underline-offset-2 hover:text-n-slate-12"
        >
          打开原文件
        </a>
      </div>
    </div>
    <div
      v-else-if="hasError"
      data-image-fallback="error"
      class="flex flex-col items-center gap-2 px-2 py-3 text-center rounded-lg"
      @click.stop
    >
      <div class="flex items-center gap-1">
        <Icon icon="i-lucide-circle-off" class="text-n-slate-11" />
        <p class="mb-0 text-n-slate-11">
          {{ $t('COMPONENTS.MEDIA.IMAGE_UNAVAILABLE') }}
        </p>
      </div>
      <div
        v-if="imageSrc"
        class="flex flex-wrap items-center justify-center gap-2"
      >
        <Button
          xs
          solid
          slate
          icon="i-lucide-download"
          label="下载原文件"
          :is-loading="isDownloading"
          :disabled="isDownloading"
          @click.stop="downloadAttachment"
        />
        <a
          :href="imageSrc"
          target="_blank"
          rel="noopener noreferrer nofollow"
          referrerpolicy="no-referrer"
          class="text-xs underline text-n-slate-11 underline-offset-2 hover:text-n-slate-12"
        >
          打开原文件
        </a>
      </div>
    </div>
    <div v-else-if="isLoaded" class="relative group rounded-lg overflow-hidden">
      <img
        class="skip-context-menu max-h-[min(24rem,40vh)] w-auto"
        :src="imageSrc"
        :width="attachment.width"
        :height="attachment.height"
        referrerpolicy="no-referrer"
      />
      <div
        class="inset-0 p-2 pointer-events-none absolute bg-gradient-to-tl from-n-slate-12/30 dark:from-n-slate-1/50 via-transparent to-transparent hidden group-hover:flex"
      />
      <div class="absolute right-2 bottom-2 hidden group-hover:flex gap-2">
        <Button xs solid slate icon="i-lucide-expand" class="opacity-60" />
        <Button
          xs
          solid
          slate
          icon="i-lucide-download"
          class="opacity-60"
          :is-loading="isDownloading"
          :disabled="isDownloading"
          @click.stop="downloadAttachment"
        />
      </div>
    </div>
  </BaseBubble>
  <GalleryView
    v-if="showGallery"
    v-model:show="showGallery"
    :attachment="useSnakeCase(attachment)"
    :all-attachments="filteredCurrentChatAttachments"
    @error="handleImageError"
    @close="() => (showGallery = false)"
  />
</template>
