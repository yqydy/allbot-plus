<script setup>
// 新建/编辑定时发送渠道消息：选择渠道账号与会话、填写固定消息、设置发送时间。
import { computed, reactive, ref, watch } from 'vue';

import { api } from '../../console-api';
import { errorText } from '../skybot/skybot-helpers';
import SkybotDrawer from '../skybot/SkybotDrawer.vue';
import SkybotNotice from '../skybot/SkybotNotice.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
  task: { type: Object, default: null },
});

const emit = defineEmits(['close', 'saved']);

const MAX_CONTENT_LENGTH = 4000;
const WEEKDAYS = [
  { value: 0, label: '周日' },
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
];

const toLocalInput = date => {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const defaultOnceInput = (afterMinutes = 10) =>
  toLocalInput(new Date(Date.now() + afterMinutes * 60 * 1000));

const form = reactive({
  channelKey: '',
  conversationId: '',
  content: '',
  scheduleType: 'once',
  runAtLocal: defaultOnceInput(),
  timeOfDay: '09:00',
  weekday: 1,
});

const targets = ref({ channels: [], conversations: [] });
const targetsLoading = ref(false);
const targetsError = ref('');
const submitting = ref(false);
const submitError = ref('');
const fieldError = ref('');

const selectClass =
  'w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60';

const channels = computed(() => targets.value.channels || []);
const conversations = computed(() => targets.value.conversations || []);
const channelConversations = computed(() =>
  conversations.value.filter(item => item.channelKey === form.channelKey)
);
const channelNameOf = key =>
  channels.value.find(item => item.key === key)?.name || key || '';
const conversationNameOf = id =>
  conversations.value.find(item => item.id === id)?.name || '';

const ensureCurrentTargetVisible = () => {
  if (!props.task) return;
  const key = props.task.channelKey
    || `${props.task.channelId || ''}|${props.task.accountId || ''}`;
  const nextChannels = [...targets.value.channels];
  if (key && !nextChannels.some(item => item.key === key)) {
    nextChannels.push({
      key,
      name: props.task.channelName || key,
      channelId: props.task.channelId || '',
      accountId: props.task.accountId || '',
    });
  }
  const nextConversations = [...targets.value.conversations];
  if (
    props.task.conversationId
    && !nextConversations.some(item => item.id === props.task.conversationId)
  ) {
    nextConversations.push({
      id: props.task.conversationId,
      name: props.task.targetName || props.task.conversationId,
      channelKey: key,
      channelId: props.task.channelId || '',
      accountId: props.task.accountId || '',
    });
  }
  targets.value = { channels: nextChannels, conversations: nextConversations };
};

const applyTaskToForm = () => {
  const task = props.task;
  if (!task) {
    form.channelKey = '';
    form.conversationId = '';
    form.content = '';
    form.scheduleType = 'once';
    form.runAtLocal = defaultOnceInput();
    form.timeOfDay = '09:00';
    form.weekday = 1;
    return;
  }
  form.channelKey = task.channelKey || `${task.channelId || ''}|${task.accountId || ''}`;
  form.conversationId = task.conversationId || '';
  form.content = task.content || '';
  form.scheduleType = ['once', 'daily', 'weekly'].includes(task.scheduleType)
    ? task.scheduleType
    : 'once';
  const runAt = Number(task.runAt);
  form.runAtLocal = Number.isFinite(runAt) && runAt > Date.now()
    ? toLocalInput(new Date(runAt))
    : defaultOnceInput();
  form.timeOfDay = task.timeOfDay || '09:00';
  form.weekday = Number.isInteger(Number(task.weekday)) ? Number(task.weekday) : 1;
};

const loadTargets = async () => {
  targetsLoading.value = true;
  targetsError.value = '';
  try {
    const data = await api.get('/api/console/scheduled-messages/targets');
    targets.value = {
      channels: Array.isArray(data?.channels) ? data.channels : [],
      conversations: Array.isArray(data?.conversations) ? data.conversations : [],
    };
  } catch (error) {
    targetsError.value = errorText(error);
  } finally {
    targetsLoading.value = false;
  }
  ensureCurrentTargetVisible();
};

watch(
  () => props.open,
  async open => {
    if (!open) return;
    submitError.value = '';
    fieldError.value = '';
    targets.value = { channels: [], conversations: [] };
    applyTaskToForm();
    await loadTargets();
  }
);

const onChannelChange = () => {
  const stillValid = channelConversations.value.some(
    item => item.id === form.conversationId
  );
  if (!stillValid) form.conversationId = '';
};

const close = () => {
  if (submitting.value) return;
  emit('close');
};

const submit = async () => {
  if (submitting.value) return;
  fieldError.value = '';
  submitError.value = '';

  if (!form.channelKey) {
    fieldError.value = '请选择渠道账号';
    return;
  }
  if (!form.conversationId) {
    fieldError.value = '请选择要发送的会话（联系人）';
    return;
  }
  const content = form.content.trim();
  if (!content) {
    fieldError.value = '请填写消息内容';
    return;
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    fieldError.value = `消息内容不能超过 ${MAX_CONTENT_LENGTH} 字`;
    return;
  }

  const payload = {
    content,
    conversationId: form.conversationId,
    channelKey: form.channelKey,
    channelName: channelNameOf(form.channelKey),
    targetName: conversationNameOf(form.conversationId),
    scheduleType: form.scheduleType,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  };

  if (form.scheduleType === 'once') {
    const runAt = new Date(form.runAtLocal).getTime();
    if (!Number.isFinite(runAt)) {
      fieldError.value = '请选择有效的发送时间';
      return;
    }
    if (runAt <= Date.now()) {
      fieldError.value = '发送时间必须晚于当前时间';
      return;
    }
    payload.runAt = runAt;
  } else {
    if (!/^\d{2}:\d{2}$/.test(form.timeOfDay)) {
      fieldError.value = '请选择有效的发送时刻（HH:mm）';
      return;
    }
    payload.timeOfDay = form.timeOfDay;
    if (form.scheduleType === 'weekly') {
      payload.weekday = Number(form.weekday);
    }
  }

  submitting.value = true;
  try {
    const data = props.task
      ? await api.put(`/api/console/scheduled-messages/${encodeURIComponent(props.task.id)}`, {
          body: payload,
        })
      : await api.post('/api/console/scheduled-messages', { body: payload });
    emit('saved', data?.task || data);
  } catch (error) {
    submitError.value = errorText(error);
  } finally {
    submitting.value = false;
  }
};
</script>

<template>
  <SkybotDrawer
    :open="open"
    :title="task ? '编辑定时发送' : '新建定时发送'"
    subtitle="选择渠道账号与会话，填写固定消息并设置发送时间"
    size="md"
    @close="close"
  >
    <form
      id="scheduled-message-form"
      class="space-y-4"
      novalidate
      @submit.prevent="submit"
    >
      <SkybotNotice
        v-if="targetsError"
        tone="error"
        title="渠道会话读取失败"
        :message="targetsError"
      />

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div class="min-w-0">
          <label
            for="scheduled-channel"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            渠道账号 <span class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>
          <select
            id="scheduled-channel"
            v-model="form.channelKey"
            :disabled="targetsLoading"
            :class="selectClass"
            @change="onChannelChange"
          >
            <option value="" disabled>请选择渠道账号</option>
            <option
              v-for="channel in channels"
              :key="channel.key"
              :value="channel.key"
            >
              {{ channel.name }}
            </option>
          </select>
          <p v-if="!targetsLoading && !channels.length" class="mt-1 text-xs text-n-slate-10">
            暂无可选渠道账号（需先在渠道账号页接入）。
          </p>
        </div>

        <div class="min-w-0">
          <label
            for="scheduled-conversation"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            目标会话 <span class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>
          <select
            id="scheduled-conversation"
            v-model="form.conversationId"
            :disabled="targetsLoading || !form.channelKey"
            :class="selectClass"
          >
            <option value="" disabled>请选择要发送的会话</option>
            <option
              v-for="conversation in channelConversations"
              :key="conversation.id"
              :value="conversation.id"
            >
              {{ conversation.name }}
            </option>
          </select>
          <p
            v-if="form.channelKey && !targetsLoading && !channelConversations.length"
            class="mt-1 text-xs text-n-slate-10"
          >
            该渠道暂无会话可选（仅列出最近 50 条会话）。
          </p>
        </div>
      </div>

      <div class="min-w-0">
        <label
          for="scheduled-content"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          消息内容 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <textarea
          id="scheduled-content"
          v-model="form.content"
          rows="5"
          :maxlength="MAX_CONTENT_LENGTH"
          placeholder="填写要发送的固定消息，例如：您好，今日营业时间为 9:00–18:00。"
          class="w-full px-3 py-2 text-sm leading-relaxed border rounded-lg resize-y bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
          @input="fieldError = ''"
        />
        <p class="mt-1 text-xs text-n-slate-10">
          发送固定文本消息，不会经过 AI 或模板变量；{{ form.content.length }}/{{ MAX_CONTENT_LENGTH }}
        </p>
      </div>

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div class="min-w-0">
          <label
            for="scheduled-plan"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            发送计划
          </label>
          <select id="scheduled-plan" v-model="form.scheduleType" :class="selectClass">
            <option value="once">单次发送</option>
            <option value="daily">每天发送</option>
            <option value="weekly">每周发送</option>
          </select>
        </div>

        <div v-if="form.scheduleType === 'once'" class="min-w-0">
          <label
            for="scheduled-run-at"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            发送时间 <span class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>
          <input
            id="scheduled-run-at"
            v-model="form.runAtLocal"
            type="datetime-local"
            :class="selectClass"
          />
        </div>

        <div v-else-if="form.scheduleType === 'daily'" class="min-w-0">
          <label
            for="scheduled-time"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            每天发送时刻 <span class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>
          <input
            id="scheduled-time"
            v-model="form.timeOfDay"
            type="time"
            :class="selectClass"
          />
        </div>

        <div v-else class="min-w-0">
          <label
            for="scheduled-weekday"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            星期 <span class="text-n-ruby-11" aria-hidden="true">*</span>
          </label>
          <select id="scheduled-weekday" v-model.number="form.weekday" :class="selectClass">
            <option v-for="day in WEEKDAYS" :key="day.value" :value="day.value">
              {{ day.label }}
            </option>
          </select>
        </div>
      </div>

      <div v-if="form.scheduleType === 'weekly'" class="min-w-0">
        <label
          for="scheduled-weekly-time"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          每周发送时刻 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <input
          id="scheduled-weekly-time"
          v-model="form.timeOfDay"
          type="time"
          :class="selectClass"
        />
      </div>

      <p class="text-xs leading-relaxed text-n-slate-10">
        保存后按新时间立即生效；编辑任务会重新启用它。时间按本机本地时区计算。
      </p>

      <SkybotNotice v-if="fieldError" tone="warn" title="无法保存" :message="fieldError" />
      <SkybotNotice v-if="submitError" tone="error" title="保存失败" :message="submitError" />
    </form>

    <template #footer>
      <button
        type="button"
        class="px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="submitting"
        @click="close"
      >
        取消
      </button>
      <button
        type="submit"
        form="scheduled-message-form"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="submitting || targetsLoading"
      >
        <span
          v-if="submitting"
          class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
          aria-hidden="true"
        />
        {{ submitting ? '保存中…' : task ? '保存修改' : '创建定时发送' }}
      </button>
    </template>
  </SkybotDrawer>
</template>
