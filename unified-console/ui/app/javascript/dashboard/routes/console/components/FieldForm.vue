<script setup>
// Declarative form used by the channel bind drawer and the settings page.
//
// fields: [{ key, label, required, secret, placeholder, help, type, options, full }]
//   type: 'text' (default) | 'password' | 'select' | 'textarea'
//   secret: password input with a show/hide toggle + masking
// `secret` fields keep their value in modelValue; use `help` for the
// "已设置，留空表示不修改" hint.
import { reactive, watch } from 'vue';

const props = defineProps({
  fields: { type: Array, default: () => [] },
  modelValue: { type: Object, default: () => ({}) },
  submitLabel: { type: String, default: '保存' },
  loading: { type: Boolean, default: false },
  disabled: { type: Boolean, default: false },
  // Two forms can share a page (e.g. chat model + embedding model). Namespace
  // the DOM ids so `label for=` keeps pointing at its own input.
  idPrefix: { type: String, default: 'field' },
});

const emit = defineEmits(['update:modelValue', 'submit']);

const values = reactive({});
const errors = reactive({});
const revealed = reactive({});

const syncFromModel = model => {
  const next = model && typeof model === 'object' ? model : {};
  Object.keys(next).forEach(key => {
    values[key] =
      next[key] === undefined || next[key] === null ? '' : next[key];
  });
  props.fields.forEach(field => {
    if (values[field.key] === undefined) values[field.key] = '';
  });
  Object.keys(errors).forEach(key => delete errors[key]);
};

watch(() => props.modelValue, syncFromModel, { deep: true, immediate: true });

const setValue = (field, value) => {
  values[field.key] = value;
  if (errors[field.key]) delete errors[field.key];
  emit('update:modelValue', { ...values });
};

const onInput = (field, event) => setValue(field, event.target.value);

const validate = () => {
  Object.keys(errors).forEach(key => delete errors[key]);
  props.fields.forEach(field => {
    if (!field.required) return;
    const value = values[field.key];
    if (value === undefined || value === null || String(value).trim() === '') {
      errors[field.key] = `请填写${field.label || field.key}`;
    }
  });
  return Object.keys(errors).length === 0;
};

const submit = () => {
  if (props.disabled || props.loading) return;
  if (!validate()) return;
  emit('submit', { ...values });
};

defineExpose({ validate });
</script>

<template>
  <form class="space-y-4" novalidate @submit.prevent="submit">
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <div
        v-for="field in fields"
        :key="field.key"
        class="min-w-0"
        :class="field.full ? 'sm:col-span-2' : ''"
      >
        <label
          :for="`${idPrefix}-${field.key}`"
          class="block mb-1 text-xs font-medium text-n-slate-11"
        >
          {{ field.label }}
          <span v-if="field.required" class="text-n-ruby-11" aria-hidden="true">
            *
          </span>
        </label>

        <div v-if="field.type === 'select'">
          <select
            :id="`${idPrefix}-${field.key}`"
            :value="values[field.key]"
            :disabled="disabled || loading"
            class="w-full px-3 py-2 text-sm bg-n-alpha-black2 border rounded-lg border-n-weak text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            @change="onInput(field, $event)"
          >
            <option
              v-for="option in field.options || []"
              :key="option.value"
              :value="option.value"
            >
              {{ option.label || option.value }}
            </option>
          </select>
        </div>

        <div v-else-if="field.type === 'textarea'">
          <textarea
            :id="`${idPrefix}-${field.key}`"
            :value="values[field.key]"
            :placeholder="field.placeholder || ''"
            :disabled="disabled || loading"
            rows="4"
            class="w-full px-3 py-2 text-sm bg-n-alpha-black2 border rounded-lg border-n-weak text-n-slate-12 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            @input="onInput(field, $event)"
          />
        </div>

        <div v-else-if="field.secret" class="flex items-stretch gap-2">
          <input
            :id="`${idPrefix}-${field.key}`"
            :type="revealed[field.key] ? 'text' : 'password'"
            :value="values[field.key]"
            :placeholder="field.placeholder || '留空表示不修改'"
            :autocomplete="field.key === 'apiKey' ? 'new-password' : 'off'"
            :disabled="disabled || loading"
            class="w-full min-w-0 px-3 py-2 font-mono text-sm bg-n-alpha-black2 border rounded-lg border-n-weak text-n-slate-12 placeholder:text-n-slate-10 placeholder:font-sans focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            @input="onInput(field, $event)"
          />
          <button
            type="button"
            class="px-2 text-xs border rounded-lg shrink-0 border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
            :aria-label="revealed[field.key] ? '隐藏内容' : '显示内容'"
            :disabled="disabled || loading"
            @click="revealed[field.key] = !revealed[field.key]"
          >
            <span
              :class="revealed[field.key] ? 'i-lucide-eye-off' : 'i-lucide-eye'"
              class="size-4"
              aria-hidden="true"
            />
          </button>
        </div>

        <div v-else>
          <input
            :id="`${idPrefix}-${field.key}`"
            type="text"
            :value="values[field.key]"
            :placeholder="field.placeholder || ''"
            :disabled="disabled || loading"
            class="w-full px-3 py-2 text-sm bg-n-alpha-black2 border rounded-lg border-n-weak text-n-slate-12 placeholder:text-n-slate-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            @input="onInput(field, $event)"
          />
        </div>

        <p v-if="errors[field.key]" class="mt-1 text-xs text-n-ruby-11">
          {{ errors[field.key] }}
        </p>
        <p v-else-if="field.help" class="mt-1 text-xs text-n-slate-10">
          {{ field.help }}
        </p>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-3">
      <button
        type="submit"
        class="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
        :disabled="disabled || loading"
      >
        <span
          v-if="loading"
          class="rounded-full size-3 animate-spin border-2 border-white/40 border-t-white"
          aria-hidden="true"
        />
        {{ loading ? '提交中…' : submitLabel }}
      </button>
      <slot name="actions" />
    </div>
  </form>
</template>
