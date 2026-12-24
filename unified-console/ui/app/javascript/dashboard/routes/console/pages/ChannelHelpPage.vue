<script setup>
// 帮助中心 → 渠道绑定指南：只读展示渠道目录中的绑定方式、步骤、字段和回调要求。
// 数据与「渠道账号」页同源（GET /api/console/channels），不复制或缓存真实凭据。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import ConsolePage from '../components/ConsolePage.vue';
import EmptyState from '../components/EmptyState.vue';
import { api, usePolling } from '../console-api';
import {
  GROUP_TABS,
  LOGIN_KIND_LABELS,
  riskLabelOf,
  riskLevelOf,
  tabKeyOfGroup,
} from '../components/channels/channel-helpers';
import {
  callbackDescription,
  externalLinkOf,
  filterGuideChannels,
  guideOf,
} from '../components/channels/channel-guide';

const REFRESH_INTERVAL_MS = 30000;
const route = useRoute();

const query = ref('');
const activeGroup = ref('all');
const activeGuide = ref(null);
const previewImage = ref(null);

const { data, loading, error, refresh } = usePolling(
  () => api.get('/api/console/channels'),
  REFRESH_INTERVAL_MS
);

const channels = computed(() =>
  Array.isArray(data.value?.channels) ? data.value.channels : []
);
const visibleChannels = computed(() =>
  filterGuideChannels(channels.value, { group: 'all' })
);
const filteredChannels = computed(() =>
  filterGuideChannels(channels.value, {
    query: query.value,
    group: activeGroup.value,
  })
);

const tabs = computed(() => {
  const counts = {
    all: visibleChannels.value.length,
    official: 0,
    protocol: 0,
    automation: 0,
    tools: 0,
  };
  visibleChannels.value.forEach(channel => {
    const key = tabKeyOfGroup(channel.group);
    counts[key] = (counts[key] || 0) + 1;
  });
  return GROUP_TABS.filter(
    tab => tab.key === 'all' || counts[tab.key] > 0
  ).map(tab => ({ ...tab, count: counts[tab.key] }));
});

const channelsRoute = computed(() => ({
  name: 'console_channels',
  params: { accountId: route.params.accountId || '1' },
}));

const groupLabelOf = group => {
  const key = tabKeyOfGroup(group);
  return GROUP_TABS.find(tab => tab.key === key)?.label || '工具';
};

const loginKindLabelOf = channel => {
  const label = LOGIN_KIND_LABELS[channel?.loginKind];
  return label ? `${label}绑定` : '绑定方式未标注';
};

const stepsOf = channel =>
  Array.isArray(channel?.steps)
    ? channel.steps.filter(step => typeof step === 'string' && step.trim())
    : [];

const fieldsOf = channel =>
  Array.isArray(channel?.fields)
    ? channel.fields.filter(field => field && (field.label || field.key))
    : [];

const guideFor = channel => guideOf(channel);

const openGuide = channel => {
  const guide = guideFor(channel);
  if (!guide) return;
  previewImage.value = null;
  activeGuide.value = { channel, guide };
};

const closeGuide = () => {
  previewImage.value = null;
  activeGuide.value = null;
};

const openImagePreview = image => {
  if (!image?.src) return;
  previewImage.value = {
    src: image.src,
    alt: image.alt || '指南截图',
    caption: image.caption || '',
  };
};

const closeImagePreview = () => {
  previewImage.value = null;
};

const onGuideKeydown = event => {
  if (event.key !== 'Escape') return;
  if (previewImage.value) {
    event.preventDefault();
    closeImagePreview();
    return;
  }
  if (activeGuide.value) {
    event.preventDefault();
    closeGuide();
  }
};

onMounted(() => window.addEventListener('keydown', onGuideKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onGuideKeydown));

// 绑定抽屉「读取图文绑定指南」跳转时带 ?channel=qqbot&read=1，数据就绪后直接
// 打开阅读弹窗；同一 query 只自动打开一次，避免 30s 轮询反复弹窗。
const autoOpenedGuideKey = ref('');
watch(
  [channels, () => route.query.channel, () => route.query.read],
  ([list, channelId, read]) => {
    if (read !== '1' && read !== 'true') return;
    if (!channelId) return;
    const key = `${channelId}:${read}`;
    if (autoOpenedGuideKey.value === key) return;
    const channel = list.find(item => item.id === channelId);
    if (!channel || !guideFor(channel)) return;
    autoOpenedGuideKey.value = key;
    openGuide(channel);
  },
  { immediate: true }
);

// 从绑定抽屉「查看图文指南」跳转时带 ?channel=qqbot，自动展开对应渠道卡片。
const isRequestedChannel = channel =>
  Boolean(route.query.channel) && route.query.channel === channel?.id;

const riskClassOf = channel => {
  const level = riskLevelOf(channel);
  if (level === 'high') return 'bg-n-ruby-3 text-n-ruby-11';
  if (level === 'medium') return 'bg-n-amber-3 text-n-amber-11';
  if (level === 'low') return 'bg-n-blue-3 text-n-blue-11';
  return 'bg-n-alpha-2 text-n-slate-11';
};
</script>

<template>
  <ConsolePage
    title="渠道绑定指南"
    description="按渠道查看接入准备、需要填写的字段、回调要求与风险提示；内容来自当前渠道目录，API 专用渠道不在此列。"
    :loading="loading && !data"
    :error="error"
    @retry="refresh"
  >
    <div class="space-y-4">
      <div
        class="p-4 border rounded-xl border-n-weak bg-n-card dark:bg-n-solid-1"
      >
        <div class="flex flex-wrap items-center gap-2">
          <div class="relative flex-1 min-w-[240px] [&>input]:!mb-0">
            <span
              class="i-lucide-search absolute -translate-y-1/2 pointer-events-none size-4 text-n-slate-10 top-1/2 ltr:left-3 rtl:right-3"
              aria-hidden="true"
            />
            <input
              v-model.trim="query"
              type="search"
              class="w-full h-9 border rounded-lg outline-none bg-n-surface-1 border-n-weak text-sm text-n-slate-12 placeholder:text-n-slate-10 focus:border-n-brand ltr:pl-9 rtl:pr-9 ltr:pr-3 rtl:pl-3"
              placeholder="搜索渠道名称、扫码方式、字段或说明"
              aria-label="搜索渠道绑定指南"
            />
          </div>
          <span class="text-xs whitespace-nowrap text-n-slate-10">
            共 {{ visibleChannels.length }} 个渠道，当前显示
            {{ filteredChannels.length }} 个
          </span>
        </div>

        <div class="flex flex-wrap gap-1.5 mt-3" role="tablist" aria-label="渠道分组">
          <button
            v-for="tab in tabs"
            :key="tab.key"
            type="button"
            role="tab"
            :aria-selected="activeGroup === tab.key"
            class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium border rounded-full transition-colors"
            :class="
              activeGroup === tab.key
                ? 'border-n-blue-9 bg-n-blue-3 text-n-blue-11'
                : 'border-n-weak bg-n-alpha-1 text-n-slate-11 hover:bg-n-alpha-2'
            "
            @click="activeGroup = tab.key"
          >
            {{ tab.label }}
            <span class="text-[11px] opacity-75">{{ tab.count }}</span>
          </button>
        </div>
      </div>

      <EmptyState
        v-if="!filteredChannels.length"
        icon="i-lucide-book-open"
        title="没有匹配的渠道"
        :description="
          query
            ? '换个关键词，或切换到“全部”分组再试一次。'
            : '当前分组下暂无渠道。'
        "
      />

      <template v-else>
        <details
          v-for="channel in filteredChannels"
          :key="channel.id"
          :open="isRequestedChannel(channel) ? true : undefined"
          class="overflow-hidden border rounded-xl border-n-weak bg-n-card dark:bg-n-solid-1"
        >
          <summary
            class="flex flex-wrap items-start justify-between gap-3 px-4 py-3 cursor-pointer select-none list-none sm:px-6 [&::-webkit-details-marker]:hidden"
          >
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-sm font-medium text-n-slate-12">
                  {{ channel.label || channel.id }}
                </span>
                <span
                  class="px-2 py-0.5 text-[11px] rounded-full bg-n-alpha-2 text-n-slate-11"
                >
                  {{ groupLabelOf(channel.group) }}
                </span>
                <span
                  class="px-2 py-0.5 text-[11px] rounded-full bg-n-alpha-2 text-n-slate-11"
                >
                  {{ loginKindLabelOf(channel) }}
                </span>
              </div>
              <p
                v-if="channel.loginHint"
                class="mt-1 text-xs text-n-slate-11"
              >
                {{ channel.loginHint }}
              </p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span
                class="px-2 py-0.5 text-[11px] rounded-full"
                :class="riskClassOf(channel)"
              >
                风险 {{ riskLabelOf(channel) }}
              </span>
              <span
                class="i-lucide-chevron-down size-4 text-n-slate-10"
                aria-hidden="true"
              />
            </div>
          </summary>

          <div class="px-4 pb-4 border-t sm:px-6 border-n-weak">
            <div
              v-if="!guideFor(channel)"
              class="grid gap-5 pt-4 md:grid-cols-2"
            >
              <section>
                <h3 class="text-xs font-medium text-n-slate-12">准备步骤</h3>
                <ol
                  v-if="stepsOf(channel).length"
                  class="mt-2 space-y-1.5 text-xs leading-5 list-decimal text-n-slate-11 ps-4"
                >
                  <li v-for="(step, index) in stepsOf(channel)" :key="index">
                    {{ step }}
                  </li>
                </ol>
                <p v-else class="mt-2 text-xs text-n-slate-10">
                  该渠道暂无步骤说明，请参考渠道账号页的绑定表单。
                </p>
              </section>

              <section>
                <h3 class="text-xs font-medium text-n-slate-12">
                  需要填写的字段
                </h3>
                <ul
                  v-if="fieldsOf(channel).length"
                  class="mt-2 space-y-2 text-xs text-n-slate-11"
                >
                  <li
                    v-for="field in fieldsOf(channel)"
                    :key="field.key || field.label"
                  >
                    <div class="flex flex-wrap items-center gap-1.5">
                      <span class="text-n-slate-12">
                        {{ field.label || field.key }}
                      </span>
                      <span
                        class="px-1.5 py-0.5 text-[11px] rounded"
                        :class="
                          field.required
                            ? 'bg-n-ruby-3 text-n-ruby-11'
                            : 'bg-n-alpha-2 text-n-slate-10'
                        "
                      >
                        {{ field.required ? '必填' : '选填' }}
                      </span>
                      <span
                        v-if="field.secret"
                        class="text-[11px] text-n-slate-10"
                      >
                        密钥
                      </span>
                    </div>
                    <p v-if="field.help" class="mt-0.5 text-n-slate-10">
                      {{ field.help }}
                    </p>
                  </li>
                </ul>
                <p v-else class="mt-2 text-xs text-n-slate-10">
                  该渠道通过页面登录流程或外部程序完成绑定，无需在此填写字段。
                </p>
              </section>
            </div>

            <dl
              v-if="!guideFor(channel)"
              class="grid gap-2 mt-4 text-xs text-n-slate-11"
            >
              <div class="flex flex-wrap gap-1.5">
                <dt class="text-n-slate-10">回调要求</dt>
                <dd>{{ callbackDescription(channel) }}</dd>
              </div>
              <div v-if="channel.notes" class="flex flex-wrap gap-1.5">
                <dt class="text-n-slate-10">说明</dt>
                <dd>{{ channel.notes }}</dd>
              </div>
            </dl>

            <div
              v-if="channel.warning"
              class="px-3 py-2 mt-3 text-xs border rounded-lg border-n-amber-9/40 bg-n-amber-9/10 text-n-amber-11"
            >
              {{ channel.warning }}
            </div>

            <div class="flex flex-wrap items-center gap-3 mt-4">
              <button
                v-if="guideFor(channel)"
                type="button"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-lg border-n-blue-9 bg-n-blue-3 text-n-blue-11 hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
                @click="openGuide(channel)"
              >
                <span class="i-lucide-book-open size-3.5" aria-hidden="true" />
                读取图文绑定指南
              </button>
              <RouterLink
                :to="channelsRoute"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10"
              >
                去渠道账号页绑定
                <span class="i-lucide-arrow-right size-3.5" aria-hidden="true" />
              </RouterLink>
              <a
                v-if="externalLinkOf(channel)"
                :href="externalLinkOf(channel).url"
                target="_blank"
                rel="noopener noreferrer nofollow"
                class="inline-flex items-center gap-1 text-xs text-n-blue-11 hover:underline"
              >
                打开{{ externalLinkOf(channel).label }}
                <span
                  class="i-lucide-external-link size-3"
                  aria-hidden="true"
                />
              </a>
            </div>
          </div>
        </details>
      </template>
    </div>
  </ConsolePage>

  <Teleport to="body">
    <div
      v-if="activeGuide"
      class="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div
        class="absolute inset-0 bg-n-alpha-black1"
        role="presentation"
        @click="closeGuide"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="channel-guide-dialog-title"
        tabindex="-1"
        class="relative flex flex-col w-full max-w-5xl max-h-full overflow-hidden border shadow-lg rounded-xl border-n-weak bg-n-solid-1 dark:bg-n-solid-2 outline outline-1 outline-n-container"
      >
        <header
          class="flex items-start justify-between gap-3 px-5 py-4 border-b border-n-weak"
        >
          <div class="min-w-0">
            <h2
              id="channel-guide-dialog-title"
              class="text-base font-medium text-n-slate-12"
            >
              {{ activeGuide.guide.title }}
            </h2>
            <p class="mt-1 text-xs text-n-slate-11">
              {{ activeGuide.channel.label || activeGuide.channel.id }} ·
              截图为操作示意，敏感信息已脱敏
            </p>
          </div>
          <button
            type="button"
            class="p-1 rounded-lg text-n-slate-10 hover:bg-n-alpha-2 hover:text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            aria-label="关闭图文绑定指南"
            @click="closeGuide"
          >
            <span class="i-lucide-x size-4" aria-hidden="true" />
          </button>
        </header>

        <div class="flex-1 min-h-0 px-5 py-4 overflow-y-auto">
          <p
            v-if="activeGuide.guide.intro"
            class="text-xs leading-5 text-n-slate-11"
          >
            {{ activeGuide.guide.intro }}
          </p>
          <ol class="mt-3 space-y-3 list-none ps-0">
            <li
              v-for="(step, stepIndex) in activeGuide.guide.steps"
              :key="stepIndex"
              class="p-3 border rounded-lg border-n-weak bg-n-alpha-1"
            >
              <div class="flex items-start gap-2">
                <span
                  class="inline-flex items-center justify-center text-[11px] font-semibold rounded-full shrink-0 size-5 bg-n-blue-3 text-n-blue-11"
                >
                  {{ stepIndex + 1 }}
                </span>
                <div class="min-w-0">
                  <p
                    v-if="step.title"
                    class="text-xs font-medium text-n-slate-12"
                  >
                    {{ step.title }}
                  </p>
                  <p
                    v-if="step.text"
                    class="mt-0.5 text-xs leading-5 text-n-slate-11"
                  >
                    {{ step.text }}
                  </p>
                </div>
              </div>
              <div
                v-if="step.images.length"
                class="grid gap-3 mt-3"
                :class="step.images.length > 1 ? 'md:grid-cols-2' : ''"
              >
                <button
                  v-for="(image, imageIndex) in step.images"
                  :key="imageIndex"
                  type="button"
                  class="block self-start overflow-hidden text-left border rounded-lg border-n-weak bg-n-surface-1 cursor-zoom-in hover:border-n-blue-9 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
                  :title="`查看大图：${image.alt || '指南截图'}`"
                  :style="
                    image.maxWidth
                      ? { maxWidth: `${image.maxWidth}px` }
                      : undefined
                  "
                  @click="openImagePreview(image)"
                >
                  <img
                    :src="image.src"
                    :alt="image.alt"
                    loading="lazy"
                    class="block w-full h-auto"
                  />
                  <span
                    v-if="image.caption"
                    class="block px-2 py-1 text-[11px] text-n-slate-10"
                  >
                    {{ image.caption }}
                  </span>
                </button>
              </div>
            </li>
          </ol>
          <ul
            v-if="activeGuide.guide.tips.length"
            class="mt-3 space-y-1 text-xs list-disc text-n-slate-11 ps-4"
          >
            <li
              v-for="(tip, tipIndex) in activeGuide.guide.tips"
              :key="tipIndex"
            >
              {{ tip }}
            </li>
          </ul>
        </div>
      </div>
    </div>

    <div
      v-if="previewImage"
      class="fixed inset-0 z-[60] flex items-center justify-center p-4 sm:p-8"
      role="dialog"
      aria-modal="true"
      :aria-label="previewImage.alt || '图片预览'"
      @click="closeImagePreview"
    >
      <div
        class="absolute inset-0 bg-[rgba(0,0,0,0.78)]"
        aria-hidden="true"
      />
      <button
        type="button"
        class="absolute z-10 inline-flex items-center justify-center text-white rounded-full top-4 right-4 size-9 bg-[rgba(0,0,0,0.55)] hover:bg-[rgba(0,0,0,0.75)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        aria-label="关闭图片预览"
        @click.stop="closeImagePreview"
      >
        <span class="i-lucide-x size-5" aria-hidden="true" />
      </button>
      <div
        class="relative flex flex-col items-center max-w-full max-h-full min-h-0"
        @click.stop
      >
        <img
          :src="previewImage.src"
          :alt="previewImage.alt"
          class="block w-auto h-auto max-w-[92vw] max-h-[86vh] object-contain bg-white rounded-lg shadow-2xl"
        />
        <p
          v-if="previewImage.caption || previewImage.alt"
          class="max-w-3xl mt-3 text-xs leading-5 text-center text-white/85"
        >
          {{ previewImage.caption || previewImage.alt }}
        </p>
      </div>
    </div>
  </Teleport>
</template>
