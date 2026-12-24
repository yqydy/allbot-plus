<script setup>
// 新建机器人：在统一控制台里，“机器人”就是一个独立智能体（SkyBot 处理器 /
// LocalAgent）。只填名称与说明；后端会以默认 shukeyun助手 的配置为模板创建
// 一个新的 pipeline，模型绑定与提示词随模板复制，之后可独立修改、绑定渠道。
import { reactive, ref, watch } from 'vue';

import { api } from '../../console-api';
import { errorText } from './skybot-helpers';
import SkybotDrawer from './SkybotDrawer.vue';
import SkybotNotice from './SkybotNotice.vue';

const props = defineProps({
  open: { type: Boolean, default: false },
});

const emit = defineEmits(['close', 'created']);

const form = reactive({
  name: '',
  description: '',
});

const submitting = ref(false);
const submitError = ref('');
const fieldError = ref('');

const reset = () => {
  form.name = '';
  form.description = '';
  submitError.value = '';
  fieldError.value = '';
};

watch(
  () => props.open,
  open => {
    if (open) reset();
  }
);

const close = () => {
  if (submitting.value) return;
  emit('close');
};

const submit = async () => {
  if (submitting.value) return;
  fieldError.value = '';
  submitError.value = '';

  if (!form.name.trim()) {
    fieldError.value = '请填写机器人名称';
    return;
  }

  submitting.value = true;
  try {
    const payload = await api.skybot('POST', '/agents', {
      body: {
        name: form.name.trim(),
        description: form.description.trim(),
      },
    });
    emit('created', payload);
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
    title="新建机器人"
    subtitle="每个机器人就是一个独立智能体"
    size="md"
    @close="close"
  >
    <form
      id="skybot-agent-form"
      class="space-y-4"
      novalidate
      @submit.prevent="submit"
    >
      <div class="min-w-0">
        <label
          for="skybot-agent-name"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          名称 <span class="text-n-ruby-11" aria-hidden="true">*</span>
        </label>
        <input
          id="skybot-agent-name"
          v-model="form.name"
          type="text"
          maxlength="120"
          placeholder="例如：客服机器人"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <div class="min-w-0">
        <label
          for="skybot-agent-desc"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          说明
        </label>
        <input
          id="skybot-agent-desc"
          v-model="form.description"
          type="text"
          maxlength="500"
          placeholder="可选，仅用于列表展示"
          class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
          :disabled="submitting"
        />
      </div>

      <p class="p-2.5 text-xs border rounded-lg border-n-weak bg-n-alpha-1 text-n-slate-10">
         新机器人是独立智能体：默认沿用 shukeyun助手 的模型绑定与知识库配置，系统提示词使用控制台默认提示词（创建后可编辑），拥有自己的对话记忆；创建后可在列表中手动绑定到任意渠道。
      </p>

      <p v-if="fieldError" class="px-3 py-2 text-xs border rounded-lg border-n-ruby-9/40 bg-n-ruby-9/10 text-n-ruby-11">
        {{ fieldError }}
      </p>
      <SkybotNotice
        v-if="submitError"
        tone="error"
        title="创建失败"
        :message="submitError"
      />
    </form>

    <template #footer>
      <button
        type="button"
        class="px-3 py-2 text-sm border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="submitting"
        @click="close"
      >
        取消
      </button>
      <button
        type="submit"
        form="skybot-agent-form"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="submitting"
      >
        <span
          v-if="submitting"
          class="rounded-full size-3 border-2 border-white/40 border-t-white animate-spin"
          aria-hidden="true"
        />
        {{ submitting ? '创建中…' : '创建' }}
      </button>
    </template>
  </SkybotDrawer>
</template>
