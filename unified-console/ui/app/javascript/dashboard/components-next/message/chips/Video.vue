<script setup>
import { computed, ref } from 'vue';
import Icon from 'next/icon/Icon.vue';
import { useSnakeCase } from 'dashboard/composables/useTransformKeys';
import { useMessageContext } from '../provider.js';
import GalleryView from 'dashboard/components/widgets/conversation/components/GalleryView.vue';

const { attachment } = defineProps({
  attachment: {
    type: Object,
    required: true,
  },
});

// Adapter attachments use `dataUrl`; keep `fileUrl`/`externalUrl` as fallbacks.
const videoSrc = computed(() => {
  const source =
    attachment?.dataUrl || attachment?.fileUrl || attachment?.externalUrl;
  return typeof source === 'string' ? source.trim() : '';
});
const videoPoster = computed(() => {
  const source = attachment?.thumbUrl;
  return typeof source === 'string' ? source.trim() : '';
});

const showGallery = ref(false);
const hasError = ref(false);
const canOpenGallery = computed(
  () => Boolean(videoSrc.value) && !hasError.value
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
    class="size-[72px] overflow-hidden contain-content rounded-xl relative group"
    :class="canOpenGallery ? 'cursor-pointer' : 'cursor-default'"
    @click="openGallery"
  >
    <div
      v-if="!videoSrc || hasError"
      class="flex flex-col items-center justify-center gap-1 text-xs text-center rounded-lg size-full bg-n-alpha-1 text-n-slate-11"
    >
      <Icon icon="i-lucide-video-off" class="text-n-slate-11" />
      视频不可用
    </div>
    <video
      v-else
      :src="videoSrc"
      :poster="videoPoster || undefined"
      class="w-full h-full object-cover"
      muted
      playsInline
      @error="handleError"
    />
    <div
      v-if="canOpenGallery"
      class="absolute w-full h-full inset-0 p-1 flex items-center justify-center"
    >
      <div
        class="size-7 bg-n-slate-1/60 backdrop-blur-sm rounded-full overflow-hidden shadow-[0_5px_15px_rgba(0,0,0,0.4)]"
      >
        <Icon
          icon="i-teenyicons-play-small-solid"
          class="size-7 text-n-slate-12/80 backdrop-blur"
        />
      </div>
    </div>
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
