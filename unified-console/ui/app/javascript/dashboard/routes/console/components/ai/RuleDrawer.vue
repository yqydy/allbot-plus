<script setup>
// 绑定规则编辑抽屉（新建 / 编辑）。
//
// 渠道列表来自页面（GET /api/console/channels），SkyBot 的机器人（处理器）
// 也由页面统一加载后传入；不可达时相关选择禁用并给出提示。
// 知识库绑定在机器人自身上，这里不再配置渠道级知识库。
// AI 托管统一走绑定的机器人（SkyBot 处理器 / LocalAgent），不再提供直连 LLM。
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue';

import { api, describeError } from '../../console-api';

const props = defineProps({
  open: { type: Boolean, default: false },
  rule: { type: Object, default: null },
  channels: { type: Array, default: () => [] },
  channelsError: { type: String, default: '' },
  skybot: {
    type: Object,
    default: () => ({
      loading: false,
      reachable: null,
      pipelines: [],
      bots: [],
      bases: [],
      pipelineError: '',
      botError: '',
      baseError: '',
    }),
  },
});

const emit = defineEmits([
  'close',
  'saved',
  'refresh-channels',
  'refresh-skybot',
]);

const MODE_OPTIONS = [
  { value: 'off', label: '关闭', help: '只记录不回复' },
  { value: 'suggest', label: '建议', help: '生成草稿但不发送' },
  { value: 'auto', label: '自动', help: '自动发送回复' },
];

const DEFAULTS = {
  mode: 'off',
  provider: 'pipeline',
  minIntervalMs: 1500,
  skipIfHumanReplied: true,
};

const form = reactive({
  channelId: '',
  accountId: '',
  mode: DEFAULTS.mode,
  provider: 'pipeline',
  pipelineId: '',
  systemPrompt: '',
  minIntervalMs: DEFAULTS.minIntervalMs,
  skipIfHumanReplied: DEFAULTS.skipIfHumanReplied,
});

const saving = ref(false);
const saveError = ref('');
const fieldError = ref('');
const panelRef = ref(null);

const isEdit = computed(() => Boolean(props.rule?.id));
const title = computed(() => (isEdit.value ? '编辑规则' : '新建规则'));
const subtitle = computed(() =>
  isEdit.value
    ? `规则 ${props.rule?.id}`
    : '按渠道 + 账号配置 AI 接管方式'
);

const skybotReachable = computed(() => props.skybot?.reachable === true);
const skybotKnown = computed(
  () =>
    props.skybot?.reachable !== null && props.skybot?.reachable !== undefined
);
const skybotDisabled = computed(() => !skybotReachable.value);

const skybotHint = computed(() => {
  if (props.skybot?.loading) return '正在读取 shukeyun 资源…';
  if (!skybotKnown.value) return '尚未检测 shukeyun 状态，点击「刷新列表」重试。';
  if (!skybotReachable.value) {
    return 'shukeyun 未启动：机器人与知识库选择已禁用。';
  }
  return '';
});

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

const optionValue = item => item?.uuid ?? item?.id ?? '';

const listOptions = (list, labelOf) =>
  (Array.isArray(list) ? list : [])
    .map(item => ({ value: optionValue(item), label: labelOf(item) }))
    .filter(option => option.value !== '');

const pipelineOptions = computed(() =>
  listOptions(props.skybot?.pipelines, item => item?.name || optionValue(item))
);
// 已保存但当前列表里找不到的 id 也要可显示、可取消选择。
const withCurrent = (options, current, emptyLabel) => {
  const list = [{ value: '', label: emptyLabel }, ...options];
  if (current && !options.some(option => option.value === current)) {
    list.push({ value: current, label: `${current}（列表中未找到）` });
  }
  return list;
};

const pipelineSelectOptions = computed(() =>
  withCurrent(
    pipelineOptions.value,
    form.pipelineId,
    skybotReachable.value ? '请选择机器人' : 'shukeyun 未启动'
  )
);

const resetForm = () => {
  const rule = props.rule || {};
  // Reset the channel first so `eligibleChannels` does not prefer the
  // previously edited channel when creating a new rule.
  form.channelId = '';
  form.channelId = rule.channelId || eligibleChannels.value[0]?.id || '';
  form.accountId = rule.accountId || '';
  form.mode = rule.mode || DEFAULTS.mode;
  // 旧规则里的 provider（openai/mock 等）一律规整为 pipeline：
  // 回答只由绑定的机器人（SkyBot 处理器）生成。
  form.provider = 'pipeline';
  form.pipelineId = rule.pipelineId || '';
  form.systemPrompt = rule.systemPrompt || '';
  form.minIntervalMs =
    rule.minIntervalMs === null || rule.minIntervalMs === undefined
      ? DEFAULTS.minIntervalMs
      : rule.minIntervalMs;
  form.skipIfHumanReplied =
    rule.skipIfHumanReplied === null || rule.skipIfHumanReplied === undefined
      ? DEFAULTS.skipIfHumanReplied
      : Boolean(rule.skipIfHumanReplied);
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
    emit('refresh-skybot');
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

  if (form.mode !== 'off' && !form.pipelineId) {
    fieldError.value = '请选择机器人（处理器）';
    return false;
  }

  if (form.minIntervalMs !== '' && form.minIntervalMs !== null) {
    const interval = Number(form.minIntervalMs);
    if (!Number.isFinite(interval) || interval < 0) {
      fieldError.value = '最小间隔必须是大于等于 0 的数字（毫秒）';
      return false;
    }
  }

  return true;
};

const save = async () => {
  if (saving.value) return;
  if (!validate()) return;

  const rawInterval = form.minIntervalMs;
  const minIntervalMs =
    rawInterval === '' || rawInterval === null || rawInterval === undefined
      ? DEFAULTS.minIntervalMs
      : Math.trunc(Number(rawInterval));

  const body = {
    channelId: form.channelId,
    accountId: form.accountId || null,
    mode: form.mode,
    provider: 'pipeline',
    pipelineId: form.pipelineId || null,
    botId: null,
    kbIds: [],
    systemPrompt: String(form.systemPrompt || '').trim() || null,
    minIntervalMs,
    skipIfHumanReplied: Boolean(form.skipIfHumanReplied),
  };
  if (props.rule?.id) body.id = props.rule.id;

  saving.value = true;
  saveError.value = '';
  try {
    const payload = await api.put('/api/console/bindings', { body });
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
          id="ai-rule-form"
          class="flex-1 px-4 py-4 space-y-4 overflow-y-auto sm:px-6"
          @submit.prevent="save"
        >
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div class="min-w-0">
              <label
                for="ai-rule-channel"
                class="block mb-1 text-xs font-medium text-n-slate-11"
              >
                渠道 <span class="text-n-ruby-11" aria-hidden="true">*</span>
              </label>
              <select
                id="ai-rule-channel"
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
              <p v-else-if="!eligibleChannels.length" class="mt-1 text-xs text-n-amber-11">
                没有可用渠道：请先在「渠道账号」页绑定至少一个渠道账号。
              </p>
            </div>

            <div class="min-w-0">
              <label
                for="ai-rule-account"
                class="block mb-1 text-xs font-medium text-n-slate-11"
              >
                账号
              </label>
              <select
                id="ai-rule-account"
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
            <legend class="mb-1 text-xs font-medium text-n-slate-11">模式</legend>
            <div class="grid grid-cols-3 gap-2">
              <button
                v-for="mode in MODE_OPTIONS"
                :key="mode.value"
                type="button"
                class="px-2 py-2 text-xs border rounded-lg text-start focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :class="
                  form.mode === mode.value
                    ? 'border-n-blue-9 bg-n-blue-9/10 text-n-slate-12'
                    : 'border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2'
                "
                :aria-pressed="form.mode === mode.value"
                :disabled="saving"
                @click="form.mode = mode.value"
              >
                <span class="block font-medium">{{ mode.label }}</span>
                <span class="block mt-0.5 text-n-slate-10">{{ mode.help }}</span>
              </button>
            </div>
          </fieldset>

          <div class="min-w-0">
            <p class="text-xs font-medium text-n-slate-11">回答方式</p>
            <p class="mt-1 text-xs text-n-slate-10">
              由所选机器人生成回复；模型与提示词在「智能体」中配置，不再直连 LLM。
            </p>
          </div>

          <div class="min-w-0">
            <label
              for="ai-rule-pipeline"
              class="block mb-1 text-xs font-medium text-n-slate-11"
            >
              机器人（处理器）<span class="text-n-ruby-11" aria-hidden="true">*</span>
            </label>
            <select
              id="ai-rule-pipeline"
              v-model="form.pipelineId"
              class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="saving || skybotDisabled"
            >
              <option
                v-for="option in pipelineSelectOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </option>
            </select>
            <p
              v-if="skybot.pipelineError"
              class="mt-1 text-xs break-words text-n-ruby-11"
            >
              {{ skybot.pipelineError }}
            </p>
          </div>

          <div class="min-w-0">
            <label
              for="ai-rule-prompt"
              class="block mb-1 text-xs font-medium text-n-slate-11"
            >
              系统提示（systemPrompt）
            </label>
            <textarea
              id="ai-rule-prompt"
              v-model="form.systemPrompt"
              rows="4"
              placeholder="例如：你是客服助手，用简洁中文回答，不确定时说明会转人工。"
              class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="saving"
            />
          </div>

          <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div class="min-w-0">
              <label
                for="ai-rule-interval"
                class="block mb-1 text-xs font-medium text-n-slate-11"
              >
                最小间隔（毫秒）
              </label>
              <input
                id="ai-rule-interval"
                v-model.number="form.minIntervalMs"
                type="number"
                min="0"
                step="100"
                class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
                :disabled="saving"
              />
              <p class="mt-1 text-xs text-n-slate-10">
                同一会话两次 AI 回复的最小间隔，默认 1500。
              </p>
            </div>

            <div class="min-w-0">
              <span class="block mb-1 text-xs font-medium text-n-slate-11">
                人工优先
              </span>
              <label
                class="flex items-start gap-2 p-2.5 text-sm border rounded-lg border-n-weak"
                :class="saving ? 'opacity-60' : 'cursor-pointer hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2'"
              >
                <input
                  v-model="form.skipIfHumanReplied"
                  type="checkbox"
                  class="mt-0.5 border rounded border-n-weak"
                  :disabled="saving"
                />
                <span class="min-w-0">
                  <span class="block text-n-slate-12">人工回复后跳过自动回复</span>
                  <span class="block mt-0.5 text-xs text-n-slate-10">
                    已有人工回复的会话不再由 AI 接管。
                  </span>
                </span>
              </label>
            </div>
          </div>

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
            form="ai-rule-form"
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
