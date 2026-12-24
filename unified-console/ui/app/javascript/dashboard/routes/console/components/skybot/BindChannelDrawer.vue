<script setup>
// 把处理器 / 机器人 / 知识库绑定到渠道账号的简版弹窗。
//
// 数据源：GET /api/console/channels（渠道+账号）、GET /api/console/bindings（现有规则
// 用于预填与「将被更新」提示）、GET /api/console/skybot/knowledge/bases（KB 多选）。
// 保存：PUT /api/console/bindings，按 channelId+accountId upsert。
//   - kind=pipeline → {pipelineId, botId:null}
//   - kind=bot      → {botId, pipelineId:null}
//   - kind=kb       → {kbIds}（保留其他字段，未选任何 KB 等于解绑知识库）
import { computed, reactive, ref, watch } from 'vue';

import { api, truncate } from '../../console-api';
import { errorText, listOf } from './skybot-helpers';
import SkybotDrawer from './SkybotDrawer.vue';
import SkybotNotice from './SkybotNotice.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  // { kind: 'pipeline'|'bot'|'kb', id, name }
  target: { type: Object, default: null },
});

const emit = defineEmits(['close', 'saved']);

const MODE_OPTIONS = [
  { value: 'auto', label: '自动', help: '命中规则时自动回复' },
  { value: 'suggest', label: '建议', help: '只生成草稿，不发送' },
  { value: 'off', label: '关闭', help: '保留绑定但不回复' },
];

const form = reactive({
  channelId: '',
  accountId: '',
  mode: 'auto',
  kbIds: [],
});

const channels = ref([]);
const channelsError = ref('');
const channelsLoading = ref(false);
const rules = ref([]);
const rulesError = ref('');
const bases = ref([]);
const basesError = ref('');
const basesLoading = ref(false);

const saving = ref(false);
const saveError = ref('');
const fieldError = ref('');

const kind = computed(() => props.target?.kind || 'pipeline');
const isKb = computed(() => kind.value === 'kb');

const targetLabel = computed(() => {
  if (!props.target) return '';
  const label = props.target.name || truncate(props.target.id, 8);
  if (kind.value === 'kb') return `知识库「${label}」`;
  if (kind.value === 'bot') return `机器人「${label}」`;
  return `处理器「${label}」`;
});

const selectedChannel = computed(
  () => channels.value.find(channel => channel.id === form.channelId) || null
);

const accountOptions = computed(() =>
  (selectedChannel.value?.accounts || [])
    .filter(account => account?.id)
    .map(account => ({
      value: account.id,
      label: account.label || account.id,
    }))
);

const existingRule = computed(() => {
  if (!form.channelId) return null;
  const accountId = form.accountId || '';
  return (
    rules.value.find(
      rule =>
        rule.channelId === form.channelId &&
        String(rule.accountId ?? '') === String(accountId)
    ) || null
  );
});

const replacesExistingAgent = computed(() => {
  if (isKb.value) return false;
  const current = existingRule.value?.pipelineId || existingRule.value?.botId || '';
  return Boolean(current) && current !== props.target?.id;
});

const kbOptions = computed(() =>
  bases.value
    .map(base => ({
      value: base.uuid || base.id,
      label: base.name || base.uuid || base.id,
    }))
    .filter(option => option.value)
);

const loadChannels = async () => {
  channelsLoading.value = true;
  channelsError.value = '';
  try {
    const payload = await api.get('/api/console/channels');
    channels.value = Array.isArray(payload?.channels) ? payload.channels : [];
  } catch (error) {
    channelsError.value = errorText(error);
    channels.value = [];
  } finally {
    channelsLoading.value = false;
  }
};

const loadRules = async () => {
  rulesError.value = '';
  try {
    const payload = await api.get('/api/console/bindings');
    rules.value = Array.isArray(payload?.rules) ? payload.rules : [];
  } catch (error) {
    rulesError.value = errorText(error);
    rules.value = [];
  }
};

const loadBases = async () => {
  basesLoading.value = true;
  basesError.value = '';
  try {
    const data = await api.skybot('GET', '/knowledge/bases');
    bases.value = listOf(data);
  } catch (error) {
    basesError.value = errorText(error);
    bases.value = [];
  } finally {
    basesLoading.value = false;
  }
};

const applyExistingRule = () => {
  const rule = existingRule.value;
  if (!rule) return;
  if (rule.mode) form.mode = rule.mode;
  if (isKb.value) {
    const ids = Array.isArray(rule.kbIds) ? rule.kbIds : [];
    // 把当前知识库并入已有选择，避免用户误删其他绑定。
    const merged = new Set([...ids, props.target?.id].filter(Boolean));
    form.kbIds = [...merged];
  }
};

const reset = () => {
  form.channelId = '';
  form.accountId = '';
  form.mode = 'auto';
  form.kbIds = isKb.value && props.target?.id ? [props.target.id] : [];
  saveError.value = '';
  fieldError.value = '';
  loadChannels();
  loadRules();
  if (isKb.value) loadBases();
};

watch(
  () => props.open,
  open => {
    if (open) reset();
  }
);

watch(
  () => [form.channelId, form.accountId],
  () => {
    if (props.open) applyExistingRule();
  }
);

// Rules are loaded asynchronously; apply the existing rule's mode once it
// arrives so a quick save cannot overwrite it with the drawer's default.
watch(existingRule, rule => {
  if (props.open && rule) applyExistingRule();
});

const selectedKbNames = computed(() =>
  form.kbIds.map(id => {
    const option = kbOptions.value.find(item => item.value === id);
    return option?.label || id;
  })
);

const toggleKb = id => {
  const index = form.kbIds.indexOf(id);
  if (index >= 0) form.kbIds.splice(index, 1);
  else form.kbIds.push(id);
};

const close = () => {
  if (saving.value) return;
  emit('close');
};

const save = async () => {
  if (saving.value) return;
  fieldError.value = '';
  saveError.value = '';

  if (!form.channelId) {
    fieldError.value = '请选择渠道';
    return;
  }
  if (!props.target?.id) {
    fieldError.value = '缺少绑定目标，请关闭弹窗后重试';
    return;
  }
  if (isKb.value && !form.kbIds.length) {
    fieldError.value = '请至少选择一个知识库（不选等于解绑）';
    return;
  }

  const body = {
    channelId: form.channelId,
    accountId: form.accountId || null,
  };
  // A KB-only save must not create an auto-mode rule on a channel that has no
  // robot: a new rule defaults to mode=off in the store.
  if (!isKb.value) body.mode = form.mode;
  if (isKb.value) {
    body.kbIds = [...form.kbIds];
  } else if (kind.value === 'pipeline') {
    body.pipelineId = props.target.id;
    body.botId = null;
  } else {
    body.botId = props.target.id;
    body.pipelineId = null;
  }

  saving.value = true;
  try {
    const payload = await api.put('/api/console/bindings', { body });
    emit('saved', payload?.rule ?? body);
  } catch (error) {
    saveError.value = errorText(error);
  } finally {
    saving.value = false;
  }
};
</script>

<template>
  <SkybotDrawer
    :open="open"
    title="绑定到渠道"
    :subtitle="targetLabel"
    size="md"
    @close="close"
  >
    <form
      id="skybot-bind-form"
      class="space-y-4"
      novalidate
      @submit.prevent="save"
    >
      <SkybotNotice
        v-if="channelsError"
        tone="error"
        title="渠道目录读取失败"
        :message="channelsError"
      >
        <template #actions>
          <button
            type="button"
            class="px-2 py-1 text-xs border rounded-lg border-n-ruby-9/40 hover:bg-n-ruby-9/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="loadChannels"
          >
            重试
          </button>
        </template>
      </SkybotNotice>

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div class="min-w-0">
          <label
            for="skybot-bind-channel"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            渠道 <span class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>
          <select
            id="skybot-bind-channel"
            v-model="form.channelId"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="saving || channelsLoading || !channels.length"
          >
            <option value="">
              {{ channelsLoading ? '读取渠道…' : '请选择渠道' }}
            </option>
            <option
              v-for="channel in channels"
              :key="channel.id"
              :value="channel.id"
            >
              {{ channel.label || channel.id }}（{{ (channel.accounts || []).length }} 个账号）
            </option>
          </select>
        </div>

        <div class="min-w-0">
          <label
            for="skybot-bind-account"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            账号
          </label>
          <select
            id="skybot-bind-account"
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
            「全部账号」对该渠道所有账号生效。
          </p>
        </div>
      </div>

      <fieldset v-if="!isKb" class="min-w-0">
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

      <div v-if="isKb" class="min-w-0">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-1">
          <span class="text-xs font-medium text-n-slate-11">知识库（可多选）</span>
          <button
            type="button"
            class="text-xs underline-offset-2 hover:underline text-n-blue-11 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            @click="loadBases"
          >
            刷新知识库
          </button>
        </div>

        <div class="border rounded-lg border-n-weak">
          <p v-if="basesLoading" class="px-3 py-2 text-xs text-n-slate-10">读取中…</p>
          <p v-else-if="basesError" class="px-3 py-2 text-xs break-words text-n-ruby-11">
            {{ basesError }}
          </p>
          <div
            v-else-if="kbOptions.length"
            class="overflow-y-auto divide-y max-h-48 divide-n-weak"
          >
            <label
              v-for="option in kbOptions"
              :key="option.value"
              class="flex items-center gap-2 px-3 py-2 text-sm cursor-pointer hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2"
            >
              <input
                type="checkbox"
                class="border rounded border-n-weak"
                :checked="form.kbIds.includes(option.value)"
                :disabled="saving"
                @change="toggleKb(option.value)"
              />
              <span class="min-w-0 break-words text-n-slate-12">{{ option.label }}</span>
            </label>
          </div>
          <p v-else class="px-3 py-2 text-xs text-n-slate-10">
            shukeyun 暂无知识库：可先在「知识库」页创建。
          </p>
        </div>

        <p class="mt-1 text-xs text-n-slate-10">
          已选 {{ form.kbIds.length }} 个：{{ selectedKbNames.join('、') || '无' }}
        </p>
      </div>

      <SkybotNotice
        v-if="existingRule"
        tone="warn"
        :title="
          replacesExistingAgent ? '保存后将顶替现有智能体' : '该渠道已有规则'
        "
        :message="
          `${replacesExistingAgent ? `保存会用「${targetLabel}」顶替该渠道原来的智能体，无需先解绑。` : '保存将更新现有规则。'}` +
          `（模式${existingRule.mode ? ` ${existingRule.mode}` : ''}` +
          `${existingRule.pipelineId ? `、处理器 ${truncate(existingRule.pipelineId, 8)}` : ''}` +
          `${existingRule.botId ? `、机器人 ${truncate(existingRule.botId, 8)}` : ''}` +
          `${Array.isArray(existingRule.kbIds) && existingRule.kbIds.length ? `、知识库 ${existingRule.kbIds.length} 个` : ''}）。`
        "
      />
      <SkybotNotice
        v-else-if="rulesError"
        tone="warn"
        title="现有规则读取失败"
        :message="`${rulesError}；保存会按渠道+账号直接 upsert，可能覆盖已有配置。`"
      />

      <p v-if="fieldError" class="px-3 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11">
        {{ fieldError }}
      </p>
      <SkybotNotice
        v-if="saveError"
        tone="error"
        title="保存失败"
        :message="saveError"
      />
    </form>

    <template #footer>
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
        form="skybot-bind-form"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="saving || !form.channelId"
      >
        <span
          v-if="saving"
          class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
          aria-hidden="true"
        />
        {{ saving ? '保存中…' : '保存绑定' }}
      </button>
    </template>
  </SkybotDrawer>
</template>
