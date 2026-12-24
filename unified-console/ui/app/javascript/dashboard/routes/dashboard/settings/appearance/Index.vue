<script setup>
// 通用设置：外观（主题、字号、展开导航栏）与对话发送方式。
// 主题存 localStorage；字号、侧栏宽度、发送方式存 ui_settings。
import { computed, ref } from 'vue';
import { LocalStorage } from 'shared/helpers/localStorage';
import { LOCAL_STORAGE_KEYS } from 'dashboard/constants/localStorage';
import { setColorTheme } from 'dashboard/helper/themeHelper.js';
import { useUISettings } from 'dashboard/composables/useUISettings';
import SettingsLayout from '../SettingsLayout.vue';
import Switch from 'dashboard/components-next/switch/Switch.vue';

const THEME_OPTIONS = [
  { value: 'light', label: '浅色', icon: 'i-lucide-sun' },
  { value: 'dark', label: '深色', icon: 'i-lucide-moon' },
  { value: 'auto', label: '跟随系统', icon: 'i-lucide-monitor' },
];

const FONT_SIZE_OPTIONS = [
  { value: '14px', label: '紧凑' },
  { value: '16px', label: '标准' },
  { value: '20px', label: '大' },
];

const DEFAULT_SIDEBAR_WIDTH = 200;
const COLLAPSED_SIDEBAR_WIDTH = 56;

const { uiSettings, updateUISettings, isEditorHotKeyEnabled } = useUISettings();

const themeValue = ref(
  LocalStorage.get(LOCAL_STORAGE_KEYS.COLOR_SCHEME) || 'auto'
);

const applyTheme = value => {
  LocalStorage.set(LOCAL_STORAGE_KEYS.COLOR_SCHEME, value);
  const isOSOnDarkMode = window.matchMedia(
    '(prefers-color-scheme: dark)'
  ).matches;
  setColorTheme(isOSOnDarkMode);
};

const currentFontSize = computed(() => uiSettings.value?.font_size || '16px');

const setFontSize = value => {
  updateUISettings({ font_size: value });
  document.documentElement.style.setProperty('font-size', value);
};

const sidebarExpanded = computed({
  get: () =>
    Number(uiSettings.value?.sidebar_width || DEFAULT_SIDEBAR_WIDTH) >= 160,
  set: value => {
    updateUISettings({
      sidebar_width: value ? DEFAULT_SIDEBAR_WIDTH : COLLAPSED_SIDEBAR_WIDTH,
    });
  },
});

const selectTheme = value => {
  themeValue.value = value;
  applyTheme(value);
};

const SEND_KEY_OPTIONS = [
  { key: 'enter', label: 'Enter' },
  { key: 'cmd_enter', label: 'Ctrl+Enter' },
];

const sendKey = computed(() =>
  isEditorHotKeyEnabled('cmd_enter') ? 'cmd_enter' : 'enter'
);

const setSendKey = key => {
  if (sendKey.value === key) return;
  updateUISettings({ editor_message_key: key });
};
</script>

<template>
  <SettingsLayout>
    <template #header>
      <header class="min-w-0">
        <h1 class="text-2xl font-semibold text-n-slate-12">通用</h1>
        <p class="mt-1 text-sm text-n-slate-11">
          主题、字号、导航栏与输入框发送方式，修改后立即生效。
        </p>
      </header>
    </template>

    <template #body>
      <div class="space-y-4">
        <div
          class="w-full overflow-hidden border rounded-xl border-n-weak bg-n-card shadow-sm dark:bg-n-solid-1"
        >
          <div class="flex items-start justify-between gap-6 px-4 py-4 sm:px-6">
            <div class="min-w-0">
              <h2 class="text-base font-medium text-n-slate-12">主题</h2>
              <p class="mt-1 text-xs text-n-slate-11">
                选择界面的明暗外观，跟随系统会随操作系统自动切换。
              </p>
            </div>
            <div
              class="flex items-center flex-shrink-0 gap-1 p-1 rounded-xl bg-n-alpha-1"
              role="radiogroup"
              aria-label="主题"
            >
              <button
                v-for="option in THEME_OPTIONS"
                :key="option.value"
                type="button"
                role="radio"
                :aria-checked="themeValue === option.value"
                class="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-lg transition-colors"
                :class="
                  themeValue === option.value
                    ? 'bg-n-solid-1 text-n-slate-12 shadow-sm'
                    : 'text-n-slate-11 hover:text-n-slate-12'
                "
                @click="selectTheme(option.value)"
              >
                <span :class="option.icon" class="size-4" aria-hidden="true" />
                {{ option.label }}
              </button>
            </div>
          </div>

          <div class="mx-4 border-t sm:mx-6 border-n-weak" />

          <div class="flex items-start justify-between gap-6 px-4 py-4 sm:px-6">
            <div class="min-w-0">
              <h2 class="text-base font-medium text-n-slate-12">字号大小</h2>
              <p class="mt-1 text-xs text-n-slate-11">
                调整全局文字大小，窗口布局保持不变。
              </p>
            </div>
            <div
              class="flex items-center flex-shrink-0 gap-1 p-1 rounded-xl bg-n-alpha-1"
              role="radiogroup"
              aria-label="字号大小"
            >
              <button
                v-for="option in FONT_SIZE_OPTIONS"
                :key="option.value"
                type="button"
                role="radio"
                :aria-checked="currentFontSize === option.value"
                class="px-3 py-1.5 text-sm rounded-lg transition-colors"
                :class="
                  currentFontSize === option.value
                    ? 'bg-n-solid-1 text-n-slate-12 shadow-sm'
                    : 'text-n-slate-11 hover:text-n-slate-12'
                "
                @click="setFontSize(option.value)"
              >
                {{ option.label }}
              </button>
            </div>
          </div>

          <div class="mx-4 border-t sm:mx-6 border-n-weak" />

          <div class="flex items-center justify-between gap-6 px-4 py-4 sm:px-6">
            <div class="min-w-0">
              <h2 class="text-base font-medium text-n-slate-12">展开导航栏</h2>
              <p class="mt-1 text-xs text-n-slate-11">
                在左侧导航显示菜单文字，也可以拖动左栏边缘切换；窗口较窄时会自动收起。
              </p>
            </div>
            <Switch v-model="sidebarExpanded" />
          </div>
        </div>

        <div
          class="w-full overflow-hidden border rounded-xl border-n-weak bg-n-card shadow-sm dark:bg-n-solid-1"
        >
          <div class="px-4 pt-4 sm:px-6">
            <h2 class="text-base font-medium text-n-slate-12">对话</h2>
            <p class="mt-1 text-xs text-n-slate-11">输入框的发送方式。</p>
          </div>
          <div
            class="flex flex-col items-start justify-between gap-4 px-4 py-4 sm:flex-row sm:items-center sm:px-6"
          >
            <div class="min-w-0">
              <h2 class="text-base font-medium text-n-slate-12">发送方式</h2>
              <p class="mt-1 text-xs text-n-slate-11">
                Enter 发送时用 Shift+Enter 换行；Ctrl+Enter 发送时 Enter 仅换行。
              </p>
            </div>
            <div
              class="flex items-center flex-shrink-0 gap-1 p-1 rounded-xl bg-n-alpha-1"
              role="radiogroup"
              aria-label="消息发送方式"
            >
              <button
                v-for="option in SEND_KEY_OPTIONS"
                :key="option.key"
                type="button"
                role="radio"
                :aria-checked="sendKey === option.key"
                class="px-3 py-1.5 text-sm rounded-lg transition-colors"
                :class="
                  sendKey === option.key
                    ? 'bg-n-solid-1 text-n-slate-12 shadow-sm'
                    : 'text-n-slate-11 hover:text-n-slate-12'
                "
                @click="setSendKey(option.key)"
              >
                {{ option.label }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </template>
  </SettingsLayout>
</template>
