<script setup>
// 会话级 AI 覆盖：输入或粘贴会话 ID，查询当前覆盖与上下文轮数，并切换 off/auto/suggest。
// 会话下拉来自 Chatwoot 兼容层 /api/v1/accounts/1/conversations（最近 20 条）。
import { computed, onMounted, ref } from 'vue';

import { api, describeError, formatTime } from '../../console-api';
import ModeBadge from './ModeBadge.vue';
import SectionCard from '../SectionCard.vue';

const emit = defineEmits(['notify']);

const MODE_OPTIONS = [
  { value: 'off', label: '关闭', help: '该会话不自动回复' },
  { value: 'suggest', label: '建议', help: '生成建议但不发送' },
  { value: 'auto', label: '自动', help: '直接自动发送' },
];

const conversations = ref([]);
const conversationsLoading = ref(false);
const conversationsError = ref('');

const conversationId = ref('');
const lookup = ref(null);
const looking = ref(false);
const lookupError = ref('');
const applyingMode = ref('');
const clearContext = ref(false);

const recentOptions = computed(() =>
  conversations.value
    .filter(item => item.uuid)
    .slice(0, 20)
    .map(item => ({
      value: item.uuid,
      label: item.label,
    }))
);

const currentOverride = computed(() => lookup.value?.override || null);

const notify = (message, tone = 'success') => emit('notify', { message, tone });

const loadConversations = async () => {
  conversationsLoading.value = true;
  try {
    const payload = await api.get('/api/v1/accounts/1/conversations', {
      query: { page: 1 },
    });
    const list = payload?.data?.payload;
    conversations.value = (Array.isArray(list) ? list : []).slice(0, 20).map(item => {
      const senderName = item?.meta?.sender?.name || item?.meta?.sender?.identifier;
      const lastMessage = item?.messages?.[0]?.content;
      const uuid = item?.uuid || (item?.id !== undefined ? String(item.id) : '');
      const suffix = uuid ? uuid.slice(0, 8) : '未知';
      const label = senderName
        ? `${senderName} · ${suffix}`
        : `${lastMessage ? `${String(lastMessage).slice(0, 24)} · ` : ''}${suffix}`;
      return { id: item?.id, uuid, label, raw: item };
    });
    conversationsError.value = '';
  } catch (error) {
    conversationsError.value = describeError(error);
  } finally {
    conversationsLoading.value = false;
  }
};

const resolveConversationId = value => {
  const text = String(value || '').trim();
  if (!text) return '';
  const matched = conversations.value.find(
    item =>
      String(item.id) === text ||
      String(item.uuid) === text
  );
  return matched?.uuid || text;
};

const lookupConversation = async () => {
  const id = resolveConversationId(conversationId.value);
  if (!id) {
    lookupError.value = '';
    lookup.value = null;
    return;
  }
  if (id !== conversationId.value) conversationId.value = id;

  looking.value = true;
  lookupError.value = '';
  try {
    lookup.value = await api.get(
      `/api/console/ai/conversations/${encodeURIComponent(id)}`
    );
  } catch (error) {
    lookup.value = null;
    lookupError.value = describeError(error);
  } finally {
    looking.value = false;
  }
};

const applyMode = async mode => {
  const id = resolveConversationId(conversationId.value);
  if (!id) {
    notify('请先填写或选择会话 ID', 'error');
    return;
  }
  if (id !== conversationId.value) conversationId.value = id;

  applyingMode.value = mode;
  lookupError.value = '';
  try {
    await api.put(`/api/console/ai/conversations/${encodeURIComponent(id)}`, {
      body: { mode, clearContext: clearContext.value },
    });
    notify(`会话模式已设为「${MODE_OPTIONS.find(item => item.value === mode)?.label || mode}」`);
    await lookupConversation();
    clearContext.value = false;
  } catch (error) {
    lookupError.value = describeError(error);
    notify(describeError(error), 'error');
  } finally {
    applyingMode.value = '';
  }
};

const onSelectRecent = event => {
  conversationId.value = event.target.value;
  lookupConversation();
};

onMounted(loadConversations);
</script>

<template>
  <SectionCard
    title="会话覆盖"
    description="为单个会话临时指定 AI 模式，优先级高于渠道规则。会话 ID 使用 AllBot 会话 uuid（从下拉选中会自动填好）。"
  >
    <template #actions>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-1 dark:hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
        :disabled="conversationsLoading"
        @click="loadConversations"
      >
        <span
          class="i-lucide-refresh-cw size-3.5"
          :class="conversationsLoading ? 'animate-spin' : ''"
          aria-hidden="true"
        />
        刷新会话
      </button>
    </template>

    <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div class="min-w-0 space-y-3">
        <div>
          <label
            for="ai-conversation-id"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            会话 ID
          </label>
          <div class="flex flex-wrap gap-2">
            <input
              id="ai-conversation-id"
              v-model="conversationId"
              type="text"
              placeholder="粘贴 AllBot 会话 uuid 或 Chatwoot 会话 id"
              class="flex-1 min-w-0 px-3 py-2 font-mono text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 placeholder:text-n-slate-10 placeholder:font-sans focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9"
              @keydown.enter.prevent="lookupConversation"
            />
            <button
              type="button"
              class="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-white rounded-lg bg-n-blue-9 hover:bg-n-blue-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
              :disabled="looking || !conversationId.trim()"
              @click="lookupConversation"
            >
              {{ looking ? '查询中…' : '查询' }}
            </button>
          </div>
        </div>

        <div>
          <label
            for="ai-conversation-recent"
            class="block mb-1 text-xs font-medium text-n-slate-11"
          >
            最近会话（下拉选择）
          </label>
          <select
            id="ai-conversation-recent"
            class="w-full px-3 py-2 text-sm border rounded-lg bg-n-solid-1 border-n-weak text-n-slate-12 dark:bg-n-solid-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-60"
            :disabled="conversationsLoading || !recentOptions.length"
            :value="conversationId"
            @change="onSelectRecent"
          >
            <option value="">
              {{
                conversationsLoading
                  ? '正在加载会话…'
                  : recentOptions.length
                    ? '选择会话…'
                    : '暂无可选会话'
              }}
            </option>
            <option
              v-for="option in recentOptions"
              :key="option.value"
              :value="option.value"
            >
              {{ option.label }}
            </option>
          </select>
          <p
            v-if="conversationsError"
            class="mt-1 text-xs break-words text-n-ruby-11"
          >
            {{ conversationsError }}
          </p>
          <p class="mt-1 text-xs text-n-slate-10">
            下拉数据来自 Chatwoot 兼容层，最多 20 条。
          </p>
        </div>
      </div>

      <div class="min-w-0">
        <div class="p-3 border rounded-lg border-n-weak bg-n-alpha-1">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <p class="text-xs font-medium text-n-slate-11">当前覆盖</p>
            <ModeBadge
              v-if="currentOverride"
              :mode="currentOverride.mode"
            />
            <span v-else class="text-xs text-n-slate-10">
              未设置（继承渠道规则）
            </span>
          </div>

          <dl class="grid grid-cols-2 gap-3 mt-3 text-xs">
            <div>
              <dt class="text-n-slate-10">上下文轮数</dt>
              <dd class="mt-0.5 text-sm tabular-nums text-n-slate-12">
                {{ lookup?.contextTurns ?? '—' }}
              </dd>
            </div>
            <div>
              <dt class="text-n-slate-10">最近 AI 回复</dt>
              <dd class="mt-0.5 text-sm text-n-slate-12">
                {{ formatTime(lookup?.lastAiReplyAt) }}
              </dd>
            </div>
            <div>
              <dt class="text-n-slate-10">覆盖更新时间</dt>
              <dd class="mt-0.5 text-sm text-n-slate-12">
                {{ formatTime(currentOverride?.updatedAt) }}
              </dd>
            </div>
            <div>
              <dt class="text-n-slate-10">会话 ID</dt>
              <dd
                class="mt-0.5 font-mono text-xs break-all text-n-slate-11"
                :title="conversationId"
              >
                {{ conversationId || '—' }}
              </dd>
            </div>
          </dl>

          <p v-if="lookupError" class="mt-2 text-xs break-words text-n-ruby-11">
            {{ lookupError }}
          </p>
          <p
            v-else-if="!lookup && conversationId"
            class="mt-2 text-xs text-n-slate-10"
          >
            点击「查询」读取该会话的覆盖设置。
          </p>

          <div class="mt-3">
            <p class="mb-1.5 text-xs font-medium text-n-slate-11">
              设为：
            </p>
            <div class="flex flex-wrap gap-2">
              <button
                v-for="mode in MODE_OPTIONS"
                :key="mode.value"
                type="button"
                class="px-2.5 py-1.5 text-xs font-medium border rounded-lg border-n-weak text-n-slate-11 hover:bg-n-alpha-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:cursor-not-allowed disabled:opacity-60"
                :title="mode.help"
                :disabled="!conversationId.trim() || applyingMode !== ''"
                @click="applyMode(mode.value)"
              >
                {{ applyingMode === mode.value ? '写入中…' : mode.label }}
              </button>
            </div>
            <label class="flex items-center gap-2 mt-2 text-xs text-n-slate-11">
              <input
                v-model="clearContext"
                type="checkbox"
                class="border rounded border-n-weak"
              />
              同时清空该会话的 AI 上下文
            </label>
          </div>
        </div>
      </div>
    </div>
  </SectionCard>
</template>
