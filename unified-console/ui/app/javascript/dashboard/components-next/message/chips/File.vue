<script setup>
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { getFileInfo } from '@chatwoot/utils';

import FileIcon from 'next/icon/FileIcon.vue';
import Icon from 'next/icon/Icon.vue';

const { attachment } = defineProps({
  attachment: {
    type: Object,
    required: true,
  },
});

const { t } = useI18n();

// Adapter attachments use `dataUrl`; `fileUrl`/`externalUrl` are fallbacks for
// legacy or partially-mapped payloads.
const fileUrl = computed(() => {
  const source =
    attachment?.dataUrl || attachment?.fileUrl || attachment?.externalUrl;
  return typeof source === 'string' ? source.trim() : '';
});

// 媒体代理只对白名单 MIME 内联返回；其余会带 Content-Disposition: attachment。
// 这里对同样的类型显式加 download，避免 text/html / SVG 在新标签页里被当文档打开
// （即使适配层判断被绕过，也不会在本机 origin 执行脚本）。
const INLINE_MIME_PATTERN =
  /^(?:image\/(?!svg\+xml)|video\/|audio\/|application\/pdf$|text\/plain$|application\/octet-stream$)/i;

const downloadName = computed(() => {
  const contentType = String(attachment?.contentType || '').trim();
  if (!contentType || INLINE_MIME_PATTERN.test(contentType)) return undefined;
  return (
    String(attachment?.filename || '').trim() ||
    fileUrl.value.split('/').pop() ||
    'attachment'
  );
});

const fileDetails = computed(() => {
  // Media-proxy URLs may not carry the original filename, so prefer the
  // adapter-provided `filename` when it is available.
  const fromFilename = getFileInfo(attachment?.filename || '');
  if (fromFilename.name !== 'Unknown File') return fromFilename;
  return getFileInfo(fileUrl.value);
});

const displayFileName = computed(() => {
  const { base, type } = fileDetails.value;
  const truncatedName = (str, maxLength, hasExt) =>
    str.length > maxLength
      ? `${str.substring(0, maxLength).trimEnd()}${hasExt ? '..' : '...'}`
      : str;

  return type
    ? `${truncatedName(base, 12, true)}.${type}`
    : truncatedName(base, 14, false);
});

const textColorClass = computed(() => {
  const colorMap = {
    '7z': 'dark:text-[#EDEEF0] text-[#2F265F]',
    csv: 'text-n-amber-12',
    doc: 'dark:text-[#D6E1FF] text-[#1F2D5C]', // indigo-12
    docx: 'dark:text-[#D6E1FF] text-[#1F2D5C]', // indigo-12
    json: 'text-n-slate-12',
    odt: 'dark:text-[#D6E1FF] text-[#1F2D5C]', // indigo-12
    pdf: 'text-n-slate-12',
    ppt: 'dark:text-[#FFE0C2] text-[#582D1D]',
    pptx: 'dark:text-[#FFE0C2] text-[#582D1D]',
    rar: 'dark:text-[#EDEEF0] text-[#2F265F]',
    rtf: 'dark:text-[#D6E1FF] text-[#1F2D5C]', // indigo-12
    tar: 'dark:text-[#EDEEF0] text-[#2F265F]',
    txt: 'text-n-slate-12',
    xls: 'text-n-teal-12',
    xlsx: 'text-n-teal-12',
    zip: 'dark:text-[#EDEEF0] text-[#2F265F]',
  };

  return colorMap[fileDetails.value.type] || 'text-n-slate-12';
});
</script>

<template>
  <div
    class="h-9 bg-n-alpha-white gap-2 overflow-hidden items-center flex px-2 rounded-lg border border-n-container"
  >
    <FileIcon class="flex-shrink-0" :file-type="fileDetails.type" />
    <span
      class="flex-1 min-w-0 text-sm max-w-36"
      :title="fileDetails.name"
      :class="textColorClass"
    >
      {{ displayFileName }}
    </span>
    <a
      v-if="fileUrl"
      v-tooltip="t('CONVERSATION.DOWNLOAD')"
      class="flex-shrink-0 size-9 grid place-content-center cursor-pointer text-n-slate-11 hover:text-n-slate-12 transition-colors"
      :download="downloadName"
      :href="fileUrl"
      rel="noreferrer noopener nofollow"
      target="_blank"
    >
      <Icon icon="i-lucide-download" />
    </a>
    <span
      v-else
      class="flex-shrink-0 text-xs text-n-slate-10"
      title="文件不可用"
    >
      文件不可用
    </span>
  </div>
</template>
