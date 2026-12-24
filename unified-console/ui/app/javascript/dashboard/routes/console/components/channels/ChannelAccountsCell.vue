<script setup>
// 渠道账号单元格：状态圆点 + 四态文案 + 详情 + 最后检测时间 + 行内操作。
// 状态四态（online/offline/expired/unknown）与 AllBot ACCOUNT_STATES 对齐：
// 在线 / 离线 / 登录失效 / 未检测。行内提示用统一 helper：expired 红字
// 「登录失效，请重新登录」、offline 灰字「离线」、unknown 琥珀「未检测（detail）」。
// 三个操作都直接打适配层的 /api/console/accounts/... 代理；失败保留上游 HTTP
// 状态与 code，在行内展示，同时通过 toast 提示。
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';

import ConfirmButton from '../ConfirmButton.vue';
import {
  ACCOUNT_ACTION_TEXT,
  accountStateTextOf,
  accountStateToneOf,
  accountStatusNoticeOf,
  accountSummaryOf,
  accountsOf,
  errorText,
  formatError,
  formatRelativeTime,
} from './channel-helpers';
import { api, formatTime } from '../../console-api';

const props = defineProps({
  channel: { type: Object, required: true },
});

const emit = defineEmits(['toast', 'refresh']);

const busy = reactive({});
const errors = reactive({});

// 「12 秒前」需要每秒重算；定时器只在挂载期间存在，卸载即清。
const now = ref(Date.now());
let clockTimer = null;

const accounts = () => accountsOf(props.channel);
const summary = () => accountSummaryOf(props.channel);

// 四态 → 圆点 / 文字颜色。类名必须留在 .vue 里，Tailwind 才扫得到。
const TONE_DOT = {
  green: 'bg-n-green-9',
  gray: 'bg-n-slate-8',
  red: 'bg-n-ruby-9',
  amber: 'bg-n-amber-9',
};

const TONE_TEXT = {
  green: 'text-n-green-11',
  gray: 'text-n-slate-10',
  red: 'text-n-ruby-11',
  amber: 'text-n-amber-11',
};

// 行内提示的色调：expired 红、offline 灰、unknown 琥珀、不支持检测灰。
const TONE_HINT = {
  red: 'text-n-ruby-11',
  amber: 'text-n-amber-11',
  gray: 'text-n-slate-10',
  neutral: 'text-n-slate-10',
  none: '',
};

const stateText = account => accountStateTextOf(account);
const dotClass = account => TONE_DOT[accountStateToneOf(account)] || TONE_DOT.amber;
const stateClass = account =>
  TONE_TEXT[accountStateToneOf(account)] || TONE_TEXT.amber;
const sendableNotice = account => accountStatusNoticeOf(account);
const sendableClass = account =>
  TONE_HINT[sendableNotice(account).tone] || TONE_HINT.neutral;

const checkedLabel = account =>
  account?.checkedAt
    ? `检测于 ${formatRelativeTime(account.checkedAt, now.value)}`
    : '尚未检测';
const checkedTitle = account =>
  account?.checkedAt ? formatTime(account.checkedAt) : '还没有成功检测记录';

// 详情与 lastError 可能重复，重复时只显示一次，避免两行同样的红字。
const lastErrorOf = account =>
  account?.lastError && account.lastError !== account.detail
    ? account.lastError
    : '';

const isBusy = account => Boolean(busy[account.id]);

const notify = (type, text) => emit('toast', { type, text });

onMounted(() => {
  clockTimer = setInterval(() => {
    now.value = Date.now();
  }, 1000);
});

onBeforeUnmount(() => {
  if (clockTimer) clearInterval(clockTimer);
  clockTimer = null;
});

async function run(channel, account, action) {
  if (busy[account.id]) return;
  busy[account.id] = action;
  delete errors[account.id];

  const label = ACCOUNT_ACTION_TEXT[action] || action;

  try {
    const payload = await api.post(
      `/api/console/accounts/${encodeURIComponent(channel.id)}/${encodeURIComponent(account.id)}/${action}`
    );

    if (action === 'status') {
      const state = payload?.account?.state;
      const detail = payload?.account?.detail;
      notify(
        'success',
        `检测完成：${account.label} ${
          state ? accountStateTextOf({ state }) : '状态已更新'
        }${detail ? `（${detail}）` : ''}`
      );
    } else if (action === 'logout') {
      notify('success', `已解绑：${account.label}`);
    } else {
      notify('success', `已请求启动：${account.label}`);
    }

    emit('refresh');
  } catch (error) {
    const info = formatError(error);
    const text = errorText(error);
    errors[account.id] = text;
    notify(
      'error',
      `${label}失败：${info?.message || '未知错误'}${
        info?.code ? `（${info.code}）` : ''
      }`
    );
  } finally {
    delete busy[account.id];
  }
}
</script>

<template>
  <div class="min-w-[13rem]">
    <p class="text-xs text-n-slate-10">{{ summary() }}</p>

    <ul v-if="accounts().length" class="mt-1 space-y-2">
      <li v-for="account in accounts()" :key="account.id" class="min-w-0">
        <div class="flex flex-wrap items-center gap-1.5">
          <span
            class="rounded-full size-1.5 shrink-0"
            :class="dotClass(account)"
            aria-hidden="true"
          />
          <span
            class="max-w-[10rem] text-xs font-medium truncate text-n-slate-12"
            :title="account.label || account.id"
          >
            {{ account.label || account.id }}
          </span>
          <span class="text-[11px] font-medium" :class="stateClass(account)">
            {{ stateText(account) }}
          </span>

          <span class="inline-flex items-center gap-1">
            <button
              type="button"
              class="inline-flex items-center justify-center rounded-md size-5 text-n-slate-10 hover:bg-n-alpha-2 hover:text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-50"
              :aria-label="`检测账号 ${account.label || account.id}`"
              :title="busy[account.id] === 'status' ? '检测中…' : '检测账号状态'"
              :disabled="isBusy(account)"
              @click="run(channel, account, 'status')"
            >
              <span
                v-if="busy[account.id] === 'status'"
                class="rounded-full border-2 size-3 animate-spin border-n-slate-6 border-t-n-slate-11"
                aria-hidden="true"
              />
              <span v-else class="i-lucide-activity size-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              class="inline-flex items-center justify-center rounded-md size-5 text-n-slate-10 hover:bg-n-alpha-2 hover:text-n-slate-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-n-blue-9 disabled:opacity-50"
              :aria-label="`启动账号 ${account.label || account.id}`"
              :title="busy[account.id] === 'launch' ? '启动中…' : '启动（launch）'"
              :disabled="isBusy(account)"
              @click="run(channel, account, 'launch')"
            >
              <span
                v-if="busy[account.id] === 'launch'"
                class="rounded-full border-2 size-3 animate-spin border-n-slate-6 border-t-n-slate-11"
                aria-hidden="true"
              />
              <span v-else class="i-lucide-play size-3.5" aria-hidden="true" />
            </button>

            <ConfirmButton
              danger
              title="解绑账号"
              :message="`解绑 ${account.label || account.id} 会清除本地保存的登录态，需要重新登录才能恢复。确定继续吗？`"
              confirm-label="解绑"
              :disabled="isBusy(account)"
              @confirm="run(channel, account, 'logout')"
            >
              <span class="i-lucide-unlink size-3" aria-hidden="true" />
              解绑
            </ConfirmButton>
          </span>
        </div>

        <p
          class="flex flex-wrap items-center mt-0.5 text-[11px] gap-x-2 gap-y-0.5 text-n-slate-10"
        >
          <span v-if="account.detail" class="break-words">
            {{ account.detail }}
          </span>
          <span :title="checkedTitle(account)">{{ checkedLabel(account) }}</span>
        </p>

        <p
          v-if="sendableNotice(account).text"
          class="mt-0.5 text-[11px] leading-snug break-words"
          :class="sendableClass(account)"
        >
          {{ sendableNotice(account).text }}
        </p>
        <p
          v-if="errors[account.id]"
          class="mt-0.5 text-[11px] leading-snug break-words text-n-ruby-11"
        >
          {{ errors[account.id] }}
        </p>
        <p
          v-else-if="lastErrorOf(account)"
          class="mt-0.5 text-[11px] leading-snug break-words text-n-ruby-11"
        >
          {{ lastErrorOf(account) }}
        </p>
      </li>
    </ul>
  </div>
</template>
