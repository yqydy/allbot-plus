<script setup>
// 关键词自动回复规则编辑抽屉（新建 / 编辑）。
//
// 一条规则按「渠道 + 可选账号」生效：用户消息包含任意触发词（或与触发词完全一致）
// 时，自动发送配置好的固定回复内容。保存走 /api/console/auto-replies。
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';

import { api, describeError } from '../../console-api';

const props = defineProps({
  open: { type: Boolean, default: false },
  rule: { type: Object, default: null },
  channels: { type: Array, default: () => [] },
  channelsError: { type: String, default: '' },
});

const emit = defineEmits(['close', 'saved', 'refresh-channels']);

const MATCH_OPTIONS = [
  { value: 'contains', label: '包含触发词', help: '消息中出现任意一个触发词就自动回复' },
  { value: 'exact', label: '完全一致', help: '消息去掉首尾空白后与触发词完全相同才回复' },
];
const MAX_KEYWORDS = 50;
const MAX_KEYWORD_LENGTH = 200;
const MAX_REPLY_LENGTH = 4000;

const form = reactive({
  channelId: '',
  accountId: '',
  matchMode: 'contains',
  keywordsText: '',
  replyText: '',
  enabled: true,
});

const saving = ref(false);
const saveError = ref('');
const fieldError = ref('');
const panelRef = ref(null);

const isEdit = computed(() => Boolean(props.rule?.id));
const title = computed(() =>
  isEdit.value ? '编辑自动回复规则' : '新建自动回复规则'
);
const subtitle = computed(() =>
  isEdit.value
    ? `规则 ${props.rule?.id || ''}`
    : '用户发送特定内容或包含触发词时，自动发送对应回复'
);

// 只列出有账号的渠道或已实现的渠道；正在编辑的旧渠道即使不在列表中也保留。
const eligibleChannels = computed(() => {
  const list = props.channels.filter(
    channel =>
      (Array.isArray(channel.accounts) && channel.accounts.length > 0) ||
      channel.status === 'implemented'
  );
  if (form.channelId && !list.some(channel => channel.id === form.channelId)) {
    const current = props.channels.find(
      channel => channel.id === form.channelId
    );
    return [
      {
        id: form.channelId,
        label: current?.label || form.channelId,
        accounts: current?.accounts || [],
      },
      ...list,
    ];
  }
  return list;
});

const selectedChannel = computed(
  () => props.channels.find(channel => channel.id === form.channelId) || null
);

const accountOptions = computed(() =>
  (selectedChannel.value?.accounts || [])
    .filter(account => account?.id)
    .map(account => ({
      value: account.id,
      label: account.label || account.id,
    }))
);

const parsedKeywords = computed(() => {
  const seen = new Set();
  const list = [];
  for (const raw of String(form.keywordsText || '').split(/[\r\n,，、]+/)) {
    const keyword = raw.trim();
    if (!keyword) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(keyword);
  }
  return list;
});

const keywordCountText = computed(() =>
  parsedKeywords.value.length
    ? `${parsedKeywords.value.length} 个触发词`
    : '每行一个触发词'
);

const resetForm = () => {
  const rule = props.rule || {};
  form.channelId = '';
  form.channelId = rule.channelId || eligibleChannels.value[0]?.id || '';
  form.accountId = rule.accountId || '';
  form.matchMode = rule.matchMode === 'exact' ? 'exact' : 'contains';
  form.keywordsText = Array.isArray(rule.keywords)
    ? rule.keywords.join('\n')
    : '';
  form.replyText = rule.replyText || '';
  form.enabled = rule.enabled === false ? false : true;
  saveError.value = '';
  fieldError.value = '';
};

const onKeydown = event => {
  if (event.key === 'Escape') {
    event.stopPropagation();
    close();
  }
};

const close = () => {
  if (saving.value) return;
  window.removeEventListener('keydown', onKeydown);
  emit('close');
};

watch(
  () => props.open,
  async open => {
    if (!open) {
      window.removeEventListener('keydown', onKeydown);
      return;
    }
    resetForm();
    if (!props.channels.length) emit('refresh-channels');
    window.addEventListener('keydown', onKeydown);
    await nextTick();
    panelRef.value?.focus();
  }
);

watch(
  () => props.rule,
  () => {
    if (props.open) resetForm();
  }
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
});

const onChannelChange = () => {
  if (
    form.accountId &&
    !accountOptions.value.some(option => option.value === form.accountId)
  ) {
    form.accountId = '';
  }
};

const validate = () => {
  fieldError.value = '';
  if (!form.channelId) {
    fieldError.value = '请选择渠道';
    return false;
  }
  const keywords = parsedKeywords.value;
  if (!keywords.length) {
    fieldError.value = '请至少填写一个触发词';
    return false;
  }
  if (keywords.length > MAX_KEYWORDS) {
    fieldError.value = `触发词最多 ${MAX_KEYWORDS} 个`;
    return false;
  }
  if (keywords.some(keyword => keyword.length > MAX_KEYWORD_LENGTH)) {
    fieldError.value = `单个触发词不能超过 ${MAX_KEYWORD_LENGTH} 个字符`;
    return false;
  }
  const replyText = form.replyText.trim();
  if (!replyText) {
    fieldError.value = '请填写回复内容';
    return false;
  }
  if (replyText.length > MAX_REPLY_LENGTH) {
    fieldError.value = `回复内容不能超过 ${MAX_REPLY_LENGTH} 个字符`;
    return false;
  }
  return true;
};

const save = async () => {
  if (saving.value) return;
  if (!validate()) return;

  const body = {
    channelId: form.channelId,
    accountId: form.accountId || null,
    matchMode: form.matchMode === 'exact' ? 'exact' : 'contains',
    keywords: parsedKeywords.value,
    replyText: form.replyText.trim(),
    enabled: Boolean(form.enabled),
  };

  saving.value = true;
  saveError.value = '';
  try {
    const payload = props.rule?.id
      ? await api.put(
          `/api/console/auto-replies/${encodeURIComponent(props.rule.id)}`,
          { body }
        )
      : await api.post('/api/console/auto-replies', { body });
    window.removeEventListener('keydown', onKeydown);
    emit('saved', payload?.rule ?? body);
  } catch (error) {
    saveError.value = describeError(error);
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-40 flex justify-end"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
    >
      <div class="absolute inset-0 bg-black/40" aria-hidden="true" @click="close" />

      <div
        ref="panelRef"
        tabindex="-1"
        class="relative flex flex-col w-full h-full max-w-[520px] bg-n-solid-1 border-s border-n-weak shadow-lg dark:bg-n-solid-2 focus:outline-none"
      >
        <header
          class="flex items-start justify-between gap-3 px-4 py-3 border-b border-n-weak sm:px-6"
        >
          <div class="min-w-0">
            <h2 class="text-base font-medium text-n-slate-12">{{ title }}</h2>
            <p class="mt-0.5 text-xs break-all text-n-slate-10">{{ subtitle }}</p>
          </div>
          <button
            type="button"
            class="grid rounded place-content-center size-7 shrink-0 text-n-slate-10 hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            aria-label="关闭抽屉"
            @click="close"
          >
            <span class="i-lucide-x size-4" aria-hidden="true" />
          </button>
        </header>

        <form
          id="auto-reply-form"
          class="flex-1 px-4 py-4 space-y-4 overflow-y-auto sm:px-6"
          @submit.prevent="save"
        >
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div class="min-w-0">
              <label
                for="auto-reply-channel"
                class="block mb-1 text-xs font-medium text-n-slate-11"
              >
                渠道 <span class="text-n-ruby-11" aria-hidden="true">*</span>
              </label>
              <select
                id="auto-reply-channel"
                v-model="form.channelId"
                class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :disabled="saving"
                @change="onChannelChange"
              >
                <option value="">请选择渠道</option>
                <option
                  v-for="channel in eligibleChannels"
                  :key="channel.id"
                  :value="channel.id"
                >
                  {{ channel.label || channel.id }}
                </option>
              </select>
              <p
                v-if="channelsError"
                class="mt-1 text-xs break-words text-n-ruby-11"
              >
                {{ channelsError }}
              </p>
              <p
                v-else-if="!eligibleChannels.length"
                class="mt-1 text-xs text-n-amber-11"
              >
                没有可用渠道：请先在「渠道账号」页完成渠道接入。
              </p>
            </div>

            <div class="min-w-0">
              <label
                for="auto-reply-account"
                class="block mb-1 text-xs font-medium text-n-slate-11"
              >
                账号
              </label>
              <select
                id="auto-reply-account"
                v-model="form.accountId"
                class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :disabled="saving || !accountOptions.length"
              >
                <option value="">全部账号</option>
                <option
                  v-for="account in accountOptions"
                  :key="account.value"
                  :value="account.value"
                >
                  {{ account.label }}
                </option>
              </select>
              <p class="mt-1 text-xs text-n-slate-10">
                「全部账号」对该渠道的所有账号生效。
              </p>
            </div>
          </div>

          <fieldset class="min-w-0">
            <legend class="mb-1 text-xs font-medium text-n-slate-11">匹配方式</legend>
            <div class="grid grid-cols-2 gap-2">
              <button
                v-for="mode in MATCH_OPTIONS"
                :key="mode.value"
                type="button"
                class="px-2 py-2 text-xs border rounded-lg text-start focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :class="
                  form.matchMode === mode.value
                    ? 'border-n-blue-9 bg-n-blue-9/10 text-n-slate-12'
                    : 'border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2'
                "
                :aria-pressed="form.matchMode === mode.value"
                :disabled="saving"
                @click="form.matchMode = mode.value"
              >
                <span class="block font-medium">{{ mode.label }}</span>
                <span class="block mt-0.5 text-n-slate-10">{{ mode.help }}</span>
              </button>
            </div>
          </fieldset>

          <div class="min-w-0">
            <div class="flex items-center justify-between gap-2 mb-1">
              <label
                for="auto-reply-keywords"
                class="text-xs font-medium text-n-slate-11"
              >
                触发词 <span class="text-n-ruby-11" aria-hidden="true">*</span>
              </label>
              <span class="text-[11px] text-n-slate-10">{{ keywordCountText }}</span>
            </div>
            <textarea
              id="auto-reply-keywords"
              v-model="form.keywordsText"
              rows="5"
              placeholder="每行一个触发词，例如：&#10;价格&#10;怎么购买&#10;发货时间"
              class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="saving"
            />
            <p class="mt-1 text-xs text-n-slate-10">
              每行一个（也可用逗号或顿号分隔）；任意一个命中即触发，最多 {{ MAX_KEYWORDS }} 个，单个不超过 {{ MAX_KEYWORD_LENGTH }} 个字符；不区分大小写。
            </p>
          </div>

          <div class="min-w-0">
            <div class="flex items-center justify-between gap-2 mb-1">
              <label
                for="auto-reply-text"
                class="text-xs font-medium text-n-slate-11"
              >
                回复内容 <span class="text-n-ruby-11" aria-hidden="true">*</span>
              </label>
              <span class="text-[11px] text-n-slate-10">
                {{ form.replyText.length }} / {{ MAX_REPLY_LENGTH }}
              </span>
            </div>
            <textarea
              id="auto-reply-text"
              v-model="form.replyText"
              rows="5"
              :maxlength="MAX_REPLY_LENGTH"
              placeholder="命中触发词后自动发送的固定内容，例如：我们的价格为 99 元，支持线上购买。"
              class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="saving"
            />
          </div>

          <label class="flex items-start gap-2 text-sm text-n-slate-12">
            <input
              v-model="form.enabled"
              type="checkbox"
              class="mt-0.5 border rounded border-n-weak"
              :disabled="saving"
            />
            <span class="min-w-0">
              <span class="block">启用这条规则</span>
              <span class="block mt-0.5 text-xs text-n-slate-10">
                停用后保留配置，但不再自动发送回复。
              </span>
            </span>
          </label>

          <p
            v-if="fieldError"
            class="px-3 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11"
          >
            {{ fieldError }}
          </p>
          <p
            v-if="saveError"
            class="px-3 py-2 text-xs break-words border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11"
          >
            {{ saveError }}
          </p>
        </form>

        <footer
          class="flex items-center justify-end gap-2 px-4 py-3 border-t border-n-weak sm:px-6"
        >
          <button
            type="button"
            class="px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="saving"
            @click="close"
          >
            取消
          </button>
          <button
            type="submit"
            form="auto-reply-form"
            class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
            :disabled="saving"
          >
            <span
              v-if="saving"
              class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
              aria-hidden="true"
            />
            {{ saving ? '保存中…' : '保存' }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>
