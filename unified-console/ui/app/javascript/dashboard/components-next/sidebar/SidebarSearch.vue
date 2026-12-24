<script setup>
// 左上角内联搜索：输入框留在侧栏，结果直接在当前页下方展开，不再跳独立搜索页。
import {
  computed,
  nextTick,
  onBeforeUnmount,
  ref,
  watch,
} from 'vue';
import { useRouter } from 'vue-router';
import { vOnClickOutside } from '@vueuse/components';
import SearchAPI from 'dashboard/api/search';
import { useAccount } from 'dashboard/composables/useAccount';
import {
  buildSearchSections,
  flattenSearchSections,
  searchMenuItems,
  searchResultPath,
} from './sidebar-search.js';

const SEARCH_DEBOUNCE_MS = 300;

const props = defineProps({
  collapsed: { type: Boolean, default: false },
  menuItems: { type: Array, default: () => [] },
});
const emit = defineEmits(['expand']);

const router = useRouter();
const { accountId } = useAccount();

const query = ref('');
const isFocused = ref(false);
const isLoading = ref(false);
const errorMessage = ref('');
const activeIndex = ref(0);
const results = ref({ conversations: [], contacts: [], messages: [] });
const inputRef = ref(null);

let debounceTimer = null;
let requestSeq = 0;
let focusAfterExpand = false;

const trimmedQuery = computed(() => query.value.trim());
const menuMatches = computed(() =>
  searchMenuItems(props.menuItems, trimmedQuery.value)
);
const sections = computed(() =>
  buildSearchSections({ ...results.value, menus: menuMatches.value })
);
const flatRows = computed(() => flattenSearchSections(sections.value));
const hasResults = computed(() => flatRows.value.length > 0);
const showPanel = computed(
  () => !props.collapsed && isFocused.value && trimmedQuery.value.length > 0
);

const clearResults = () => {
  results.value = { conversations: [], contacts: [], messages: [] };
  errorMessage.value = '';
  activeIndex.value = 0;
};

const closePanel = () => {
  isFocused.value = false;
};

const focusInput = async () => {
  await nextTick();
  inputRef.value?.focus();
};

const expandAndFocus = () => {
  focusAfterExpand = true;
  emit('expand');
};

const runSearch = async (text, seq) => {
  try {
    const [conversationResponse, contactResponse, messageResponse] =
      await Promise.all([
        SearchAPI.conversations({ q: text }),
        SearchAPI.contacts({ q: text }),
        SearchAPI.messages({ q: text }),
      ]);
    if (seq !== requestSeq) return;
    results.value = {
      conversations: conversationResponse?.data?.payload?.conversations || [],
      contacts: contactResponse?.data?.payload?.contacts || [],
      messages: messageResponse?.data?.payload?.messages || [],
    };
  } catch {
    if (seq !== requestSeq) return;
    clearResults();
    errorMessage.value = '搜索失败，请稍后重试。';
  } finally {
    if (seq === requestSeq) isLoading.value = false;
  }
};

const scheduleSearch = () => {
  const text = trimmedQuery.value;
  requestSeq += 1;
  const seq = requestSeq;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  clearResults();
  if (!text) {
    isLoading.value = false;
    return;
  }
  isLoading.value = true;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    runSearch(text, seq);
  }, SEARCH_DEBOUNCE_MS);
};

const onFocus = () => {
  isFocused.value = true;
  if (trimmedQuery.value && !isLoading.value) {
    scheduleSearch();
  }
};

const onFocusOut = event => {
  if (!event.currentTarget.contains(event.relatedTarget)) {
    closePanel();
  }
};

const clearSearch = () => {
  query.value = '';
  requestSeq += 1;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  isLoading.value = false;
  clearResults();
  focusInput();
};

const moveActive = offset => {
  if (!flatRows.value.length) return;
  const total = flatRows.value.length;
  activeIndex.value = (activeIndex.value + offset + total) % total;
};

const selectRow = async row => {
  if (!row?.item) return;
  const target = searchResultPath(accountId.value, row);
  closePanel();
  query.value = '';
  clearResults();
  await router.push(target);
};

const onKeydown = event => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    moveActive(1);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    moveActive(-1);
    return;
  }
  if (event.key === 'Enter') {
    const row = flatRows.value[activeIndex.value];
    if (row) {
      event.preventDefault();
      selectRow(row);
    }
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closePanel();
    inputRef.value?.blur();
  }
};

const titleOf = row => {
  if (row.type === 'conversation') {
    return row.item?.contact?.name || row.item?.contact?.identifier || '未命名会话';
  }
  if (row.type === 'contact') {
    return row.item?.name || row.item?.identifier || '未命名联系人';
  }
  if (row.type === 'menu') {
    return row.item?.label || '菜单';
  }
  return row.item?.sender?.name || '消息';
};

const subtitleOf = row => {
  if (row.type === 'conversation') {
    return row.item?.message?.content || row.item?.inbox?.name || '';
  }
  if (row.type === 'contact') {
    return row.item?.identifier || '';
  }
  if (row.type === 'menu') {
    return row.item?.pathLabel || '';
  }
  return row.item?.content || '';
};

const iconOf = row => {
  if (row.type === 'conversation') return 'i-lucide-message-circle';
  if (row.type === 'contact') return 'i-lucide-user-round';
  if (row.type === 'menu') {
    return row.item?.icon || 'i-lucide-corner-down-right';
  }
  return 'i-lucide-message-square-text';
};

watch(
  () => props.collapsed,
  collapsed => {
    if (collapsed) {
      focusAfterExpand = false;
      closePanel();
    } else if (focusAfterExpand) {
      focusAfterExpand = false;
      focusInput();
    }
  }
);

onBeforeUnmount(() => {
  if (debounceTimer) clearTimeout(debounceTimer);
  requestSeq += 1;
});
</script>

<template>
  <div
    v-on-click-outside="closePanel"
    class="relative min-w-0"
    :class="collapsed ? '' : 'w-full'"
    @focusout="onFocusOut"
  >
    <button
      v-if="collapsed"
      type="button"
      class="flex items-center justify-center rounded-lg outline outline-1 outline-n-weak bg-n-button-color size-8 text-n-slate-11 hover:bg-n-alpha-2 dark:hover:bg-n-slate-9/30"
      title="搜索会话、消息、联系人或菜单"
      aria-label="搜索会话、消息、联系人或菜单"
      @click="expandAndFocus"
    >
      <span class="i-lucide-search size-4" aria-hidden="true" />
    </button>

    <template v-else>
      <div
        class="relative flex items-center w-full h-7 min-w-0 rounded-lg outline outline-1 outline-n-weak bg-n-button-color transition-all duration-100 ease-out focus-within:outline-n-brand"
      >
        <span
          class="i-lucide-search absolute -translate-y-1/2 pointer-events-none size-4 text-n-slate-10 top-1/2 ltr:left-2 rtl:right-2"
          aria-hidden="true"
        />
        <input
          ref="inputRef"
          v-model="query"
          type="search"
          class="reset-base w-full h-full min-w-0 bg-transparent outline-none text-sm text-n-slate-12 placeholder:text-n-slate-10 ltr:pl-8 rtl:pr-8 ltr:pr-8 rtl:pl-8 [&::-webkit-search-cancel-button]:hidden"
          placeholder="搜索消息或菜单"
          title="搜索会话、消息、联系人或菜单"
          aria-label="搜索会话、消息、联系人或菜单"
          aria-autocomplete="list"
          :aria-expanded="showPanel"
          autocomplete="off"
          @input="scheduleSearch"
          @focus="onFocus"
          @keydown="onKeydown"
        />
        <span
          v-if="isLoading"
          class="absolute rounded-full border-2 animate-spin size-3.5 border-n-slate-6 border-t-n-slate-11 ltr:right-2 rtl:left-2"
          aria-hidden="true"
        />
        <button
          v-else-if="query"
          type="button"
          class="absolute flex items-center justify-center rounded text-n-slate-10 hover:text-n-slate-12 size-5 ltr:right-1.5 rtl:left-1.5"
          aria-label="清空搜索"
          @click="clearSearch"
        >
          <span class="i-lucide-x size-3.5" aria-hidden="true" />
        </button>
      </div>

      <div
        v-if="showPanel"
        class="absolute z-[60] w-[340px] max-w-[calc(100vw-2rem)] max-h-[70vh] mt-1.5 overflow-x-hidden overflow-y-auto border shadow-lg rounded-xl border-n-weak bg-n-solid-1 ltr:left-0 rtl:right-0"
        role="listbox"
        aria-label="搜索结果"
      >
        <div
          v-if="errorMessage && !hasResults"
          class="px-3 py-4 text-xs text-n-ruby-11"
        >
          {{ errorMessage }}
        </div>
        <div
          v-else-if="isLoading && !hasResults"
          class="flex items-center gap-2 px-3 py-4 text-xs text-n-slate-11"
        >
          <span
            class="rounded-full border-2 animate-spin size-3.5 border-n-slate-6 border-t-n-slate-11"
            aria-hidden="true"
          />
          正在搜索…
        </div>
        <div
          v-else-if="!hasResults"
          class="px-3 py-4 text-xs text-n-slate-11"
        >
          没有找到相关会话、消息、联系人或菜单
        </div>
        <template v-else>
          <div
            v-if="errorMessage"
            class="px-3 py-2 text-[11px] border-b border-n-weak text-n-ruby-11"
          >
            {{ errorMessage }}
          </div>
          <div
            v-for="section in sections"
            :key="section.key"
            class="py-1 border-b last:border-b-0 border-n-weak"
          >
            <p
              class="px-3 py-1 text-[11px] font-medium text-n-slate-10"
            >
              {{ section.title }}
            </p>
            <button
              v-for="row in section.rows"
              :key="row.key"
              type="button"
              role="option"
              :aria-selected="activeIndex === row.flatIndex"
              class="flex items-start w-full gap-2 px-3 py-2 text-left transition-colors"
              :class="
                activeIndex === row.flatIndex
                  ? 'bg-n-alpha-2'
                  : 'hover:bg-n-alpha-1'
              "
              @mouseenter="activeIndex = row.flatIndex"
              @click="selectRow(row)"
            >
              <span
                :class="iconOf(row)"
                class="flex-shrink-0 mt-0.5 size-3.5 text-n-slate-10"
                aria-hidden="true"
              />
              <span class="min-w-0 flex-1">
                <span
                  class="block text-xs font-medium truncate text-n-slate-12"
                >
                  {{ titleOf(row) }}
                </span>
                <span
                  v-if="subtitleOf(row)"
                  class="block mt-0.5 text-[11px] truncate text-n-slate-11"
                >
                  {{ subtitleOf(row) }}
                </span>
              </span>
            </button>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>
